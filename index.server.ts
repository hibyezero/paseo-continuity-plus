import type { PluginServerContext } from "@getpaseo/plugin/server";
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
  loadTimeline,
  runFailover,
  sessionHealthFromTimeline,
  shouldClaimSourceAgent,
} from "./server/failover";
import { writeAutoCheckpoint } from "./server/checkpoint";
import {
  appendShadowHealthLog,
  buildShadowHealthEntry,
  measureTimeline,
} from "./server/session-health";
import { ContinuityState } from "./server/state";
import { isIgnoredInternalAgent } from "./server/summarize";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(continuitySettings);
  const state = new ContinuityState();
  let settings: ContinuitySettings = DEFAULT_SETTINGS;
  let stopped = false;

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

  const removeTurnHook = server.addHook("agent.turn.after", async (event, { paseo }) => {
    if (stopped) return;
    if (isIgnoredInternalAgent(event.agent, state)) return;
    const isSubagent = event.agent.parentAgentId !== null;
    if (isSubagent && !settings.includeSubagents) return;

    // Detached: loading full timeline and agent creation can outlast hook limits.
    void (async () => {
      const eventUsage = extractContextUsage((event.agent as { lastUsage?: unknown }).lastUsage);
      const [loaded, refreshedUsage] = await Promise.all([
        loadTimeline(paseo, event.agent.id),
        eventUsage.contextTokens !== null
          ? Promise.resolve(eventUsage)
          : fetchAgentContextUsage(paseo, event.agent.id),
      ]);
      const timeline = loaded.items;
      const measured = measureTimeline(timeline);
      const effectiveUsage = eventUsage.contextTokens !== null ? eventUsage : refreshedUsage;
      if (timeline.length > 0 || effectiveUsage.contextTokens !== null) {
        const base: SessionHealth = {
          lastTurnEndedAt: Date.now(),
          ...measured,
        };
        state.recordSession(event.agent.id, overlayContextUsage(base, effectiveUsage) ?? base);
      }
      if (
        process.env.PASEO_CONTINUITY_DEBUG_SHADOW === "1" &&
        timeline.length > 0 &&
        event.agent.cwd
      ) {
        try {
          const shadow = buildShadowHealthEntry(event.agent.id, timeline);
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
          console.error("[continuity-plus] shadow health log failed", event.agent.id, errorText(error));
        }
      }
      if (settings.autoCheckpoint) {
        try {
          const res = await writeAutoCheckpoint({
            agentId: event.agent.id,
            provider: event.agent.provider,
            cwd: event.agent.cwd,
            title: event.agent.title ?? event.agent.id,
            turnCount: measured.turnCount,
            outcomeKind: event.outcome.kind,
            timeline,
          });
          if (res.written) {
            console.log("[continuity-plus] checkpoint saved", {
              agentId: event.agent.id,
              turns: measured.turnCount,
              path: res.checkpointPath,
            });
          }
        } catch (error: unknown) {
          console.error("[continuity-plus] auto checkpoint failed", event.agent.id, errorText(error));
        }
      }

      if (stopped || !settings.enabled || settings.chain.length < 2) return;
      if (event.outcome.kind === "canceled") return;
      if (state.isHandled(event.agent.id) || state.isInFlight(event.agent.id)) return;

      const classification = classifyTurn(event.outcome, timeline, settings.triggers);
      if (!classification) return;
      if (!state.startInFlight(event.agent.id)) return;

      console.log("[continuity-plus] failover triggered", {
        agentId: event.agent.id,
        provider: event.agent.provider,
        class: classification.class,
        evidence: classification.evidence,
      });

      try {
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
      void (async () => {
        try {
          const timeline = await loadTimeline(paseo, agentId);
          const result = await runFailover(paseo, runSettings, state, {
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
