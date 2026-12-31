import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  failoverNowRpc,
  getFailoverStatusRpc,
  getSessionHealthRpc,
  getSettingsRpc,
  type FailoverNowOutput,
  type FailoverStatus,
  type SessionHealth,
} from "./shared/contracts";
import { providerIdOf } from "./shared/labels";
import { extractContextUsage, overlayContextUsage } from "./shared/session-health";
import { DEFAULT_SETTINGS, continuitySettings, type ContinuitySettings } from "./shared/settings";
import { classifyTurn } from "./server/classify";
import {
  allowsSameProvider,
  errorText,
  failoverBlockedByShortChain,
  fetchAgentContextUsage,
  loadLatestTurn,
  loadTimeline,
  runFailover,
  sessionHealthFromTimeline,
  shouldClaimSourceAgent,
} from "./server/failover";
import { writeAutoCheckpoint } from "./server/checkpoint";
import { CooldownStore } from "./server/cooldown-store";
import { addTurnToHealth, needsFullTimeline } from "./server/turn-read";
import {
  appendShadowHealthLog,
  buildShadowHealthEntry,
  measureTimeline,
} from "./server/session-health";
import { ContinuityState } from "./server/state";
import { isIgnoredInternalAgent } from "./server/summarize";

type CooldownPersistence = Pick<CooldownStore, "load" | "save">;
type PaseoApi = PluginHandlerContext["paseo"];

export default function contribute(server: PluginServerContext) {
  return contributeWith(server, new CooldownStore());
}

/** Same as the default export, with injectable cooldown persistence (tests use an in-memory one). */
export function contributeWith(server: PluginServerContext, cooldownStore: CooldownPersistence) {
  const settingsHandle = server.registerSettings(continuitySettings);
  const state = new ContinuityState();
  let settings: ContinuitySettings = DEFAULT_SETTINGS;
  let stopped = false;
  // Paseo 0.23+ closes a handler's context.paseo as soon as the handler returns, so detached work
  // must use the plugin-lifetime server.paseo (owned and closed by the host). Older hosts lack it
  // and their context client was not scoped.
  const longLived = (scoped: PaseoApi): PaseoApi => (server as { paseo?: PaseoApi }).paseo ?? scoped;

  // Provider cooldowns survive reloads so a long quota reset is not retried right after a restart.
  const restored = cooldownStore
    .load()
    .then((saved) => state.restoreCooldowns(saved))
    .catch(() => undefined);
  state.onCooldownsChanged = () => {
    // Wait for the restore so an early save cannot drop cooldowns persisted by the last run.
    void restored
      .then(() => cooldownStore.save(state.cooldownSnapshot()))
      .catch((error: unknown) => {
        console.error("[continuity-plus] could not persist cooldowns", errorText(error));
      });
  };

  void settingsHandle.read().then((current) => {
    if (current.status === "ready") {
      settings = current.values;
    } else {
      console.error("[continuity-plus] settings invalid, using defaults:", current.error);
    }
  });
  const unsubscribe = settingsHandle.subscribe((next) => {
    if (next.status === "ready") {
      settings = next.values;
      state.clearExhaustedChains();
      state.clearHandled();
    }
  });

  const removeTurnHook = server.addHook("agent.turn.after", async (event, context) => {
    const paseo = longLived(context.paseo);
    if (stopped) return;
    if (isIgnoredInternalAgent(event.agent, state)) return;
    const isSubagent = event.agent.parentAgentId !== null;
    if (isSubagent && !settings.includeSubagents) return;

    // Detached: loading the timeline and agent creation can outlast hook limits.
    void (async () => {
      const agentId = event.agent.id;
      const shadowDebug = process.env.PASEO_CONTINUITY_DEBUG_SHADOW === "1";
      const eventUsage = extractContextUsage((event.agent as { lastUsage?: unknown }).lastUsage);
      const usagePromise =
        eventUsage.contextTokens !== null
          ? Promise.resolve(eventUsage)
          : fetchAgentContextUsage(paseo, agentId);

      // Long sessions read only the finished turn; the full timeline is loaded when the cached
      // size cannot be extended, a checkpoint is due, or a failover actually needs it.
      const cached = state.session(agentId);
      let full: AgentTimelineItem[] | null = null;
      let turn: AgentTimelineItem[] | null = null;
      const wantsFull =
        shadowDebug ||
        needsFullTimeline({
          cached,
          measuredTurnId: state.measuredTurn(agentId),
          turnId: event.turnId,
          outcomeKind: event.outcome.kind,
          autoCheckpoint: settings.autoCheckpoint,
          lastCheckpoint: state.lastCheckpoint(agentId),
          now: Date.now(),
        });
      if (!wantsFull) {
        turn = await loadLatestTurn(paseo, agentId, event.turnId).catch(() => null);
      }
      let measured =
        turn && cached
          ? state.measuredTurn(agentId) === event.turnId
            ? {
                lastTurnEndedAt: cached.lastTurnEndedAt,
                turnCount: cached.turnCount,
                timelineChars: cached.timelineChars,
                ...(cached.compacted ? { compacted: true } : {}),
              }
            : addTurnToHealth(cached, turn, Date.now())
          : null;
      if (!measured) {
        full = (await loadTimeline(paseo, agentId)).items;
        turn = null;
        measured = { lastTurnEndedAt: Date.now(), ...measureTimeline(full) };
      }
      const effectiveUsage = await usagePromise;
      if ((full ? full.length > 0 : true) || effectiveUsage.contextTokens !== null) {
        const base: SessionHealth = measured;
        state.recordSession(agentId, overlayContextUsage(base, effectiveUsage) ?? base);
        state.markMeasuredTurn(agentId, event.turnId);
      }
      if (shadowDebug && full && full.length > 0 && event.agent.cwd) {
        try {
          const shadow = buildShadowHealthEntry(agentId, full);
          console.log("[continuity-plus] health shadow", {
            agentId: shadow.agentId,
            turns: shadow.turnCount,
            legacyChars: shadow.legacyChars,
            v2Chars: shadow.v2Chars,
            estTokensLegacy: shadow.estTokensLegacy,
            estTokensV2: shadow.estTokensV2,
            ratio: shadow.ratio,
            base64Blocks: shadow.base64Blocks,
          });
          await appendShadowHealthLog(event.agent.cwd, shadow);
        } catch (error: unknown) {
          console.error("[continuity-plus] shadow health log failed", agentId, errorText(error));
        }
      }
      if (settings.autoCheckpoint && full) {
        try {
          const res = await writeAutoCheckpoint({
            agentId,
            provider: event.agent.provider,
            cwd: event.agent.cwd,
            title: event.agent.title ?? agentId,
            turnCount: measured.turnCount,
            outcomeKind: event.outcome.kind,
            timeline: full,
          });
          if (res.written) {
            state.recordCheckpoint(agentId, measured.turnCount);
            console.log("[continuity-plus] checkpoint saved", {
              agentId,
              turns: measured.turnCount,
              path: res.checkpointPath,
            });
          }
        } catch (error: unknown) {
          console.error("[continuity-plus] auto checkpoint failed", agentId, errorText(error));
        }
      }

      if (stopped || !settings.enabled || settings.chain.length < 2) return;
      if (event.outcome.kind === "canceled") return;
      if (state.isHandled(agentId) || state.isInFlight(agentId)) return;

      // Only the latest turn matters for classification.
      const classification = classifyTurn(event.outcome, full ?? turn ?? [], settings.triggers);
      if (!classification) return;
      if (!state.startInFlight(agentId)) return;

      console.log("[continuity-plus] failover triggered", {
        agentId,
        provider: event.agent.provider,
        class: classification.class,
        evidence: classification.evidence,
      });

      try {
        const timeline = full ?? (await loadTimeline(paseo, agentId)).items;
        const result = await runFailover(paseo, settings, state, {
          agent: event.agent,
          turnId: event.turnId,
          timeline,
          reason: classification.class,
          evidence: classification.evidence,
          ...(classification.resetAt === undefined ? {} : { resetAt: classification.resetAt }),
        });
        if (result.status === "created") {
          state.claim(event.agent.id);
        } else {
          // If failover did not create a successor (exhausted, halted, failed),
          // release so the user can retry once they configure new providers.
          state.release(event.agent.id);
        }
      } catch (error: unknown) {
        state.release(event.agent.id);
        console.error("[continuity-plus] failover crashed", event.agent.id, errorText(error));
      } finally {
        state.finishInFlight(event.agent.id);
      }
    })().catch((error: unknown) => {
      console.error("[continuity-plus] turn.after processing failed", event.agent.id, errorText(error));
    });
  });

  server.handle(getSettingsRpc, async (): Promise<ContinuitySettings> => {
    return settings;
  });

  server.handle(
    getSessionHealthRpc,
    async ({ agentId, allowFallback }, { paseo }): Promise<SessionHealth | null> => {
      const cached = state.session(agentId);
      if (cached) {
        if (allowFallback === false) return cached;
        const freshUsage = await fetchAgentContextUsage(paseo, agentId);
        const merged = overlayContextUsage(cached, freshUsage) ?? cached;
        if (merged !== cached) state.recordSession(agentId, merged);
        return merged;
      }
      if (allowFallback === false) return null;
      if (state.isSessionFailed(agentId)) return null;
      try {
        const [loaded, usage] = await Promise.all([
          loadTimeline(paseo, agentId),
          fetchAgentContextUsage(paseo, agentId),
        ]);
        const health = sessionHealthFromTimeline(loaded, usage);
        state.recordSession(agentId, health);
        // This baseline may already include a turn whose hook has not run yet; force a full re-read.
        state.markMeasuredTurn(agentId, null);
        return health;
      } catch (error) {
        state.recordSessionFailure(agentId);
        console.error("[continuity-plus] session health fallback failed", agentId, errorText(error));
        return null;
      }
    },
  );

  server.handle(getFailoverStatusRpc, async ({ agentId }): Promise<FailoverStatus> => {
    return state.getManualJob(agentId);
  });

  server.handle(failoverNowRpc, async ({ agentId, targetProvider, handoff, sameProvider }, { paseo }): Promise<FailoverNowOutput> => {
    if (state.isInFlight(agentId)) {
      return { status: "skipped", newAgentId: null, message: "Failover is already in progress for this agent." };
    }
    if (!state.startInFlight(agentId)) {
      return { status: "skipped", newAgentId: null, message: "Failover is already in progress for this agent." };
    }
    let handedOff = false;
    try {
      const handle = paseo.agents.ref(agentId);
      const refreshed = await handle.refresh();
      if (!refreshed) {
        return { status: "failed", newAgentId: null, message: `Agent ${agentId} was not found.` };
      }
      const agent = refreshed.agent;
      const same = allowsSameProvider({
        reason: "manual",
        sameProvider,
        targetProvider,
        currentProvider: providerIdOf(agent.provider),
      });
      if (failoverBlockedByShortChain(settings.chain.length, same, targetProvider)) {
        return {
          status: "skipped",
          newAgentId: null,
          message: "Configure at least two providers in the fallback chain.",
        };
      }
      const runSettings = settings;
      state.startManualJob(agentId);
      handedOff = true;
      const background = longLived(paseo);
      void (async () => {
        try {
          const timeline = await loadTimeline(background, agentId);
          const result = await runFailover(background, runSettings, state, {
            agent: {
              id: agent.id,
              workspaceId: agent.workspaceId ?? null,
              provider: agent.provider,
              cwd: agent.cwd,
              title: agent.title,
            },
            turnId: null,
            timeline: timeline.items,
            reason: "manual",
            evidence: "",
            ...(same ? { sameProvider: true } : {}),
            ...(targetProvider ? { targetProvider } : {}),
            ...(handoff ? { handoff } : {}),
          });
          if (shouldClaimSourceAgent(result.status, same)) {
            state.claim(agentId);
          }
          state.finishManualJob(agentId, result);
        } catch (error: unknown) {
          const message = errorText(error);
          console.error("[continuity-plus] manual failover crashed", agentId, message);
          state.finishManualJob(agentId, { status: "failed", newAgentId: null, message });
        } finally {
          state.finishInFlight(agentId);
        }
      })();
      return {
        status: "started",
        newAgentId: null,
        message: "Handoff started in background.",
      };
    } catch (error) {
      return { status: "failed", newAgentId: null, message: errorText(error) };
    } finally {
      if (!handedOff) {
        state.finishInFlight(agentId);
      }
    }
  });

  return () => {
    stopped = true;
    removeTurnHook();
    unsubscribe();
  };
}
