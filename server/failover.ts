import type { PaseoApi } from "./paseo-api";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  TRANSITION_KIND,
  TRANSITION_ROW_ID,
  TRANSITION_VERSION,
  type FailureClass,
  type TransitionCard,
} from "../shared/contracts";
import { LABEL, buildSuccessorTitle, providerIdOf } from "../shared/labels";
import { extractContextUsage, type ContextUsage } from "../shared/session-health";
import type { ChainEntry, ContinuitySettings } from "../shared/settings";
import { checkBreaker, chainPositionFromLabels, nextConsecutive, pickNextEntry } from "./chain";
import { healthFromLoaded, latestTimestampMs } from "./session-health";
import { isIgnoredInternalAgent, summarizeTimeline } from "./summarize";
import { writeHandoffFile } from "./handoff-file";
import { buildHandoffPrompt, enforceSingleReadCaps } from "./serialize";
import type { ContinuityState } from "./state";
import { userMessages } from "./timeline";

export interface FailedAgent {
  id: string;
  workspaceId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  background?: boolean;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface FailoverRequest {
  agent: FailedAgent;
  turnId: string | null;
  timeline: readonly AgentTimelineItem[];
  reason: FailureClass;
  evidence: string;
  resetAt?: number;
  /** Continue on this provider even if the chain would pick another or it is cooling down. */
  targetProvider?: string;
  /**
   * Manual only. Stay on the current provider and keep its model / mode / thinking level.
   * Ignored unless `reason` is `manual`, so automatic failover cannot loop on one provider.
   */
  sameProvider?: boolean;
  handoff?: "inline" | "file";
}

/**
 * Automatic quota / rate-limit failover must never stay on the current provider.
 * A manual compact may, either via `sameProvider` or by targeting the current provider.
 */
export function allowsSameProvider(input: {
  reason: FailureClass;
  sameProvider?: boolean;
  targetProvider?: string;
  currentProvider: string;
}): boolean {
  if (input.reason !== "manual") return false;
  if (input.sameProvider === true) return true;
  if (!input.targetProvider) return false;
  return providerIdOf(input.targetProvider) === providerIdOf(input.currentProvider);
}

/**
 * A one-entry chain can still compact into a new chat on the same model,
 * or move to an explicit target provider selected by the user.
 */
export function failoverBlockedByShortChain(
  chainLength: number,
  sameProvider: boolean,
  targetProvider?: string,
): boolean {
  if (sameProvider) return false;
  if (targetProvider && targetProvider.trim().length > 0) return false;
  return chainLength < 2;
}

/** Same-model compacts stay repeatable; cross-provider failover claims the source once. */
export function shouldClaimSourceAgent(status: string, sameProvider: boolean): boolean {
  return status === "created" && !sameProvider;
}

export type FailoverResult =
  | { status: "created"; newAgentId: string; message: string }
  | { status: "failed" | "exhausted" | "halted" | "skipped"; newAgentId: null; message: string };

interface ResolvedTarget {
  entry: ChainEntry;
  provider: string;
  model: string;
  modeId: string | undefined;
  thinkingOptionId: string | undefined;
}

const TAIL_BUDGET_WITH_SUMMARY = 28_000;
let manualNonce = 0;

const log = (...args: unknown[]) => console.log("[continuity-plus]", ...args);

export async function runFailover(
  paseo: PaseoApi,
  settings: ContinuitySettings,
  state: ContinuityState,
  request: FailoverRequest,
): Promise<FailoverResult> {
  const { agent, reason } = request;
  if (isIgnoredInternalAgent(agent, state)) {
    log("skipping failover for internal helper agent", agent.id);
    return {
      status: "skipped",
      newAgentId: null,
      message: "Internal helper agents are excluded from failover.",
    };
  }

  const fromProvider = providerIdOf(agent.provider);
  const oldHandle = paseo.agents.ref(agent.id);
  const refreshed = await oldHandle.refresh().catch((error: unknown) => {
    log("could not refresh failed agent", agent.id, errorText(error));
    return null;
  });
  const labels = refreshed?.agent.labels ?? {};
  if (
    isIgnoredInternalAgent(
      {
        id: agent.id,
        title: refreshed?.agent.title ?? agent.title,
        background: refreshed?.agent.background ?? agent.background,
        metadata: refreshed?.agent.metadata ?? agent.metadata,
        labels,
      },
      state,
    )
  ) {
    state.markInternalAgent(agent.id);
    log("skipping failover for internal helper agent (verified via refresh)", agent.id);
    return {
      status: "skipped",
      newAgentId: null,
      message: "Internal helper agents are excluded from failover.",
    };
  }

  const card = cardWriter(paseo, agent.id, {
    reason,
    evidence: request.evidence,
    fromProvider,
  });

  if (reason !== "manual") {
    const minutes =
      reason === "quota" ? settings.cooldownMinutes.quota : settings.cooldownMinutes.rateLimit;
    state.coolDown(fromProvider, request.resetAt ?? Date.now() + minutes * 60_000);
  }
  const position = chainPositionFromLabels(agent.id, labels);
  const isSuccessor = Boolean(labels[LABEL.chainId]);
  const madeProgress = !isSuccessor || userMessages(request.timeline).length > 1;
  const same = allowsSameProvider({
    reason,
    sameProvider: request.sameProvider,
    targetProvider: request.targetProvider,
    currentProvider: agent.provider,
  });

  // Manual attempts clear the exhausted state so the user can retry after changing settings.
  // A same-model compact is not a failover hop, so it also skips the circuit breaker.
  if (reason === "manual") {
    state.clearExhaustedChains();
  } else if (state.isChainExhausted(position.chainId)) {
    log("chain already exhausted, skipping auto-failover", position.chainId);
    return {
      status: "exhausted",
      newAgentId: null,
      message: "All providers in the chain have been tried. Add a new provider to your Fallback chain and use /continuity-plus or the composer pill to retry.",
    };
  }

  if (!same) {
    const breaker = checkBreaker({
      position,
      madeProgress,
      settings: {
        ...settings,
        chainLength: settings.chain.length,
      },
      recentFailovers: state.recentFailovers(),
    });
    if (!breaker.ok) {
      state.markChainExhausted(position.chainId);
      await card({ status: "halted", detail: breaker.reason });
      return { status: "halted", newAgentId: null, message: breaker.reason };
    }
  }

  const target = same
    ? await resolveSameProvider(paseo, settings, agent, refreshed?.agent ?? null)
    : await resolveTarget(paseo, settings, state, agent, request.targetProvider);
  if (!target) {
    const message = same
      ? "Could not open a new chat on the current model (no selectable model was found)."
      : "No fallback provider is available (all are cooling down, unavailable, or unconfigured).";
    if (!same) {
      // Lift the mark once the first cooling fallback recovers; stay until manual retry
      // only when nothing is cooling (providers unavailable or unconfigured).
      const fallbacks = settings.chain
        .map((entry) => entry.provider)
        .filter((provider) => providerIdOf(provider) !== fromProvider);
      state.markChainExhausted(position.chainId, state.earliestCooldownEnd(fallbacks));
    }
    await card({ status: same ? "failed" : "exhausted", detail: message });
    return { status: same ? "failed" : "exhausted", newAgentId: null, message };
  }

  await card({ status: "creating", toProvider: target.provider });

  const budget =
    settings.contextMode === "full" ? settings.budgets.fullChars : settings.budgets.automaticChars;
  const meta = {
    fromAgentId: agent.id,
    fromProvider: refreshed?.agent.model ? `${fromProvider}/${refreshed.agent.model}` : fromProvider,
    cwd: agent.cwd,
    reason,
    evidence: request.evidence,
  };
  const enforceCap = settings.contextMode !== "full";
  const summary = await summarizeTimeline(paseo, settings, agent, request.timeline, meta, state);
  const summaryPrefix = summary
    ? `## Summary of the work so far (written by ${summary.by})\n\n${summary.text.trim()}\n\n`
    : "";
  const cappedSummaryPrefix =
    enforceCap && summaryPrefix.length > 8_000
      ? `${summaryPrefix.slice(0, 7_950)}… [summary truncated]\n\n`
      : summaryPrefix;
  // With a summary, keep a generous verbatim tail within the single-read cap as ground truth next to it.
  const effectiveBodyBudget = summary
    ? Math.max(4_000, Math.min(budget, TAIL_BUDGET_WITH_SUMMARY) - cappedSummaryPrefix.length)
    : budget;
  const handoffBody = buildHandoffPrompt(
    request.timeline,
    meta,
    effectiveBodyBudget,
    { enforceSingleReadCap: enforceCap },
  );
  const rawHandoffText = cappedSummaryPrefix ? `${cappedSummaryPrefix}${handoffBody}` : handoffBody;
  const handoffText = enforceCap
    ? enforceSingleReadCaps(rawHandoffText, { maxChars: Math.min(budget, 30_000) })
    : rawHandoffText;
  let prompt = handoffText;
  if (request.handoff === "file") {
    try {
      prompt = await writeHandoffFile(agent.cwd, agent.id, handoffText);
    } catch (error) {
      log("could not write handoff file, sending inline", errorText(error));
    }
  }
  const title = buildSuccessorTitle({
    provider: target.provider,
    model: target.model,
    previousTitle: agent.title,
    fallbackText: userMessages(request.timeline)[0] ?? "",
    badges: settings.titleBadges,
  });
  // Same-model compact does not consume the failover switch budget.
  const sequence = same ? position.sequence : position.sequence + 1;
  const consecutive = same ? 0 : nextConsecutive(position, madeProgress);

  try {
    const workspace = agent.workspaceId
      ? paseo.workspaces.ref(agent.workspaceId)
      : await paseo.workspaces.open(agent.cwd);
    const created = await workspace.agents.create({
      // Manual repeats must not collapse onto the first successor.
      idempotencyKey:
        reason === "manual"
          ? `continuity-plus:${agent.id}:manual:${Date.now()}:${(manualNonce += 1)}`
          : `continuity-plus:${agent.id}:${request.turnId ?? "auto"}`,
      config: {
        provider: `${target.provider}/${target.model}`,
        ...(target.modeId ? { modeId: target.modeId } : {}),
        ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
      },
      title,
      prompt,
      labels: {
        [LABEL.chainId]: position.chainId,
        [LABEL.previousAgentId]: agent.id,
        [LABEL.provider]: target.provider,
        [LABEL.sequence]: String(sequence),
        [LABEL.consecutive]: String(consecutive),
        [LABEL.reason]: reason,
      },
    });
    if (!same) state.recordFailover();
    await card({
      status: "created",
      toProvider: target.provider,
      toAgentId: created.id,
      toTitle: title,
    });
    log("created successor", { from: agent.id, to: created.id, provider: target.provider, reason });
    return {
      status: "created",
      newAgentId: created.id,
      message: `Continued in ${title} (${created.id.slice(0, 8)}).`,
    };
  } catch (error) {
    const message = `Could not create the ${target.provider} agent: ${errorText(error)}`;
    log(message);
    await card({ status: "failed", toProvider: target.provider, detail: message });
    return { status: "failed", newAgentId: null, message };
  }
}

interface AgentSnapshotBits {
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
}

interface CatalogModel {
  id?: string;
  isDefault?: boolean;
  isSelectable?: boolean;
}

interface CatalogMode {
  id?: string;
}

interface CatalogEntry {
  provider?: string;
  enabled?: boolean;
  status?: string;
  models?: CatalogModel[];
  modes?: CatalogMode[];
  defaultModeId?: string | null;
}

/** Keeps the chat's current provider, preferring the live model / mode / thinking level. */
async function resolveSameProvider(
  paseo: PaseoApi,
  settings: ContinuitySettings,
  agent: FailedAgent,
  snapshot: AgentSnapshotBits | null,
): Promise<ResolvedTarget | null> {
  const provider = providerIdOf(agent.provider);
  const catalog = await paseo.providers.snapshot({ cwd: agent.cwd }).catch((error: unknown) => {
    log("provider snapshot failed", errorText(error));
    return null;
  });
  const entries = (catalog?.entries ?? []) as CatalogEntry[];
  const info = entries.find((entry) => providerIdOf(entry.provider ?? "") === provider);
  const models = info?.models?.filter((model) => model.isSelectable !== false && model.id) ?? [];
  const chainEntry = settings.chain.find((entry) => providerIdOf(entry.provider) === provider);
  const model =
    nonEmpty(snapshot?.model) ??
    modelFromProviderField(agent.provider) ??
    chainEntry?.model ??
    models.find((candidate) => candidate.isDefault)?.id ??
    models[0]?.id ??
    null;
  if (!model) {
    log("same-provider handoff has no model", provider);
    return null;
  }
  const modes = info?.modes ?? [];
  const preferredMode = nonEmpty(snapshot?.currentModeId) ?? chainEntry?.modeId;
  const modeId =
    preferredMode && (modes.length === 0 || modes.some((mode) => mode.id === preferredMode))
      ? preferredMode
      : (info?.defaultModeId ?? undefined);
  const thinking = nonEmpty(snapshot?.thinkingOptionId) ?? chainEntry?.thinkingOptionId ?? undefined;
  return {
    entry: chainEntry ?? {
      provider,
      model,
      modeId: modeId ?? null,
      thinkingOptionId: thinking ?? null,
    },
    provider,
    model,
    modeId: modeId ?? undefined,
    thinkingOptionId: thinking ?? undefined,
  };
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function modelFromProviderField(provider: string): string | null {
  const slash = provider.indexOf("/");
  if (slash === -1) return null;
  const model = provider.slice(slash + 1).trim();
  return model.length > 0 ? model : null;
}

async function resolveTarget(
  paseo: PaseoApi,
  settings: ContinuitySettings,
  state: ContinuityState,
  agent: FailedAgent,
  forcedProvider?: string,
): Promise<ResolvedTarget | null> {
  const snapshot = await paseo.providers.snapshot({ cwd: agent.cwd }).catch((error: unknown) => {
    log("provider snapshot failed", errorText(error));
    return null;
  });
  const rawEntries = (snapshot?.entries ?? []) as CatalogEntry[];
  const entries = new Map(rawEntries.map((entry) => [entry.provider, entry]));
  const rejected = new Set<string>();

  for (;;) {
    const forcedId = forcedProvider ? providerIdOf(forcedProvider) : null;
    const entry = pickNextEntry({
      currentProvider: agent.provider,
      chain: forcedId
        ? [
            settings.chain.find((candidate) => providerIdOf(candidate.provider) === forcedId) ?? {
              provider: forcedId,
              model: null,
              modeId: null,
              thinkingOptionId: null,
            },
          ]
        : settings.chain,
      isCoolingDown: (provider) => !forcedId && state.isCoolingDown(provider),
      isAvailable: (provider) => {
        if (rejected.has(provider)) return false;
        const info = entries.get(provider);
        // Without a snapshot we cannot tell; let creation fail visibly instead.
        return snapshot === null || (info !== undefined && info.enabled !== false && info.status === "ready");
      },
    });
    if (!entry) {
      return null;
    }
    const provider = providerIdOf(entry.provider);
    const info = entries.get(provider);
    const models = info?.models?.filter((model) => model.isSelectable !== false) ?? [];
    const model =
      entry.model ?? models.find((candidate) => candidate.isDefault)?.id ?? models[0]?.id ?? null;
    if (!model) {
      log("no model for fallback provider", provider);
      rejected.add(provider);
      continue;
    }
    const modes = info?.modes ?? [];
    const modeId =
      entry.modeId && (modes.length === 0 || modes.some((mode) => mode.id === entry.modeId))
        ? entry.modeId
        : (info?.defaultModeId ?? undefined);
    return {
      entry,
      provider,
      model,
      modeId: modeId ?? undefined,
      thinkingOptionId: entry.thinkingOptionId ?? undefined,
    };
  }
}

function cardWriter(
  paseo: PaseoApi,
  agentId: string,
  base: Pick<TransitionCard, "reason" | "evidence" | "fromProvider">,
) {
  return async (patch: Partial<TransitionCard> & Pick<TransitionCard, "status">) => {
    const data: TransitionCard = {
      toProvider: null,
      toAgentId: null,
      toTitle: null,
      detail: null,
      ...base,
      ...patch,
      at: new Date().toISOString(),
    };
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id: TRANSITION_ROW_ID,
        kind: TRANSITION_KIND,
        version: TRANSITION_VERSION,
        data,
      });
    } catch (error) {
      log("could not append transition card", agentId, errorText(error));
    }
  };
}

export interface LoadedTimeline {
  items: AgentTimelineItem[];
  /** Latest entry timestamp in milliseconds, or null when none parse. */
  lastTimestampMs: number | null;
}

/**
 * Loads only the latest turn (`tail`, `limit: 1`, `wholeTurns`). Returns null when the page
 * cannot be trusted as one whole turn for `turnId` (older hosts page by item, a newer turn
 * already started, or `turnId` is unknown); callers then fall back to `loadTimeline`.
 */
export async function loadLatestTurn(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
): Promise<AgentTimelineItem[] | null> {
  if (!turnId) return null;
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true, projection: "canonical" });
  const entries = (page.entries ?? []) as Array<{ item?: AgentTimelineItem; turnId?: string }>;
  // Some rows (e.g. the user message) may carry no turnId; every tagged row must match.
  const tagged = entries.filter((entry) => entry.turnId !== undefined);
  if (tagged.length === 0 || tagged.some((entry) => entry.turnId !== turnId)) return null;
  if (entries.some((entry) => !entry.item)) return null;
  const items = entries.map((entry) => entry.item as AgentTimelineItem);
  return items[0]?.type === "user_message" ? items : null;
}

/** Loads the full canonical timeline for manual failover and session-health fallback. */
export async function loadTimeline(paseo: PaseoApi, agentId: string): Promise<LoadedTimeline> {
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", limit: 0, projection: "canonical" });
  const entries = (page.entries ?? []) as Array<{ item?: AgentTimelineItem; timestamp?: unknown }>;
  const items = entries.map((entry) => entry.item as AgentTimelineItem);
  return { items, lastTimestampMs: latestTimestampMs(entries) };
}

/** Reads authoritative host-reported context window usage via `agents.ref(id).refresh()`. */
export async function fetchAgentContextUsage(
  paseo: PaseoApi,
  agentId: string,
): Promise<ContextUsage> {
  try {
    const handle = paseo.agents?.ref?.(agentId);
    if (!handle || typeof handle.refresh !== "function") {
      return { contextTokens: null, contextMaxTokens: null };
    }
    const refreshed = await handle.refresh();
    return extractContextUsage(refreshed?.agent?.lastUsage);
  } catch {
    return { contextTokens: null, contextMaxTokens: null };
  }
}

/** Session health rebuilt from a canonical timeline after the in-memory record is gone. */
export function sessionHealthFromTimeline(
  loaded: LoadedTimeline,
  usage?: ContextUsage | null,
) {
  return healthFromLoaded(loaded.items, loaded.lastTimestampMs, usage);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
