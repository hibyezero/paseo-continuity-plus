import type { PaseoApi } from "./paseo-api";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { ContinuitySettings } from "../shared/settings";
import { LABEL, providerIdOf } from "../shared/labels";
import { buildHandoffPrompt, redact, type HandoffMeta } from "./serialize";
import type { ContinuityState } from "./state";

export const SUMMARY_AGENT_TITLE = "Continuity Plus summary";

const SUMMARY_AGENT_TITLES = new Set<string>([
  SUMMARY_AGENT_TITLE,
  "Continuity summary",
]);

export interface InternalAgentCandidate {
  id?: string | null;
  title?: string | null;
  background?: boolean | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}

/**
 * Identifies internal helper agents (our own summary agents and any Paseo
 * background helper agents) that must never trigger failover, health tracking,
 * or auto-checkpoints.
 */
export function isIgnoredInternalAgent(
  agent: InternalAgentCandidate,
  state?: Pick<ContinuityState, "isInternalAgent">,
): boolean {
  if (agent.background === true) return true;
  if (agent.id && state?.isInternalAgent(agent.id)) return true;
  if (agent.metadata?.[LABEL.reason] === "summary") return true;
  if (agent.labels?.[LABEL.reason] === "summary") return true;
  if (typeof agent.title === "string" && SUMMARY_AGENT_TITLES.has(agent.title.trim())) {
    return true;
  }
  return false;
}

interface SummarySource {
  id: string;
  workspaceId: string | null;
  cwd: string;
}

interface ThinkingOptionCandidate {
  id?: string;
}

interface ProviderModelCandidate {
  id?: string;
  aliases?: string[];
  isDefault?: boolean;
  isSelectable?: boolean;
  thinkingOptions?: ThinkingOptionCandidate[];
  thinkingSet?: number;
}

interface ProviderEntryCandidate {
  id?: string;
  provider?: string;
  models?: ProviderModelCandidate[];
  thinkingOptions?: ThinkingOptionCandidate[];
}

const LOWEST_THINKING_EXACT = [
  "off",
  "none",
  "disabled",
  "0",
  "minimal",
  "lowest",
  "min",
  "low",
] as const;

const LOWEST_THINKING_TOKENS = [
  "off",
  "none",
  "disabled",
  "minimal",
  "lowest",
  "low",
] as const;

const SYSTEM_PROMPT =
  "You condense agent transcripts. Do not use any tools and do not touch files. Reply with the summary only.";

const INSTRUCTIONS = [
  "Summarize the transcript below so another coding agent can continue the work without losing context.",
  "The most recent 1–2 turns will be attached verbatim right below your summary as ground truth — do NOT repeat or paraphrase the final turn word-for-word.",
  "Focus on distilling earlier turns: the goal, key decisions and why they were made, exact file paths, numbers/metrics, and configs, rejected approaches/pitfalls, and open blockers or next concrete steps.",
  "Match the user's language. Skip pleasantries. Keep it compact and high-density (typically 400–1,200 words/characters), relaxing length only when multi-step dense data genuinely requires it — do NOT drop key findings just to be short.",
].join("\n");

/**
 * Picks the lowest-effort thinking option ID supported by the summarizer model
 * so summary generation does not burn tens of seconds on deep reasoning.
 * Returns undefined when no low/minimal/off tier is offered.
 */
export function pickLowestThinkingOptionId(
  options: readonly (ThinkingOptionCandidate | string)[] | null | undefined,
): string | undefined {
  if (!Array.isArray(options) || options.length === 0) return undefined;
  const ids = options
    .map((option) => (typeof option === "string" ? option : option?.id))
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  if (ids.length === 0) return undefined;

  const normalized = ids.map((raw) => ({ raw, lower: raw.trim().toLowerCase() }));

  for (const target of LOWEST_THINKING_EXACT) {
    const exact = normalized.find((item) => item.lower === target);
    if (exact) return exact.raw;
  }

  for (const target of LOWEST_THINKING_TOKENS) {
    const tokenMatch = normalized.find((item) =>
      item.lower.split(/[-_:\s/]+/).includes(target),
    );
    if (tokenMatch) return tokenMatch.raw;
  }

  return undefined;
}

function findModelCandidate(
  models: readonly ProviderModelCandidate[] | null | undefined,
  targetModel: string | null,
): ProviderModelCandidate | null {
  if (!Array.isArray(models) || models.length === 0) return null;
  if (targetModel) {
    const exact = models.find(
      (model) => model.id === targetModel || model.aliases?.includes(targetModel),
    );
    if (exact) return exact;
  }
  return (
    models.find((model) => model.isDefault && model.isSelectable !== false) ??
    models.find((model) => model.isSelectable !== false) ??
    models[0] ??
    null
  );
}

function extractEntries(raw: unknown): ProviderEntryCandidate[] {
  if (Array.isArray(raw)) return raw as ProviderEntryCandidate[];
  if (raw && typeof raw === "object") {
    const record = raw as { providers?: unknown; entries?: unknown };
    if (Array.isArray(record.entries)) return record.entries as ProviderEntryCandidate[];
    if (Array.isArray(record.providers)) return record.providers as ProviderEntryCandidate[];
  }
  return [];
}

function findEntryThinkingOptions(
  entries: readonly ProviderEntryCandidate[],
  provider: string,
  model: string | null,
  thinkingSets?: ReadonlyArray<{ options?: ThinkingOptionCandidate[] }>,
): ThinkingOptionCandidate[] | null {
  const targetProvider = providerIdOf(provider);
  const entry = entries.find(
    (candidate) => providerIdOf(candidate.provider ?? candidate.id ?? "") === targetProvider,
  );
  if (!entry) return null;
  const matchedModel = findModelCandidate(entry.models, model);
  if (matchedModel) {
    if (Array.isArray(matchedModel.thinkingOptions) && matchedModel.thinkingOptions.length > 0) {
      return matchedModel.thinkingOptions;
    }
    if (
      typeof matchedModel.thinkingSet === "number" &&
      Array.isArray(thinkingSets?.[matchedModel.thinkingSet]?.options) &&
      (thinkingSets?.[matchedModel.thinkingSet]?.options?.length ?? 0) > 0
    ) {
      return thinkingSets![matchedModel.thinkingSet]!.options!;
    }
  }
  if (Array.isArray(entry.thinkingOptions) && entry.thinkingOptions.length > 0) {
    return entry.thinkingOptions;
  }
  return null;
}

/**
 * Best-effort lookup of the summarizer model's lowest thinking tier via the
 * Paseo providers API. Silently returns undefined when unsupported or on error.
 */
async function resolveLowestThinkingOption(
  paseo: PaseoApi,
  provider: string,
  model: string | null,
  cwd: string,
): Promise<string | undefined> {
  const providersApi = paseo?.providers;
  if (!providersApi) return undefined;

  if (typeof providersApi.list === "function") {
    try {
      const listed = await providersApi.list();
      const options = findEntryThinkingOptions(extractEntries(listed), provider, model);
      if (options) return pickLowestThinkingOptionId(options);
    } catch {
      // Best-effort lookup: fall through silently.
    }
  }

  if (typeof providersApi.snapshot === "function") {
    try {
      const snap = await providersApi.snapshot({ cwd });
      const fromEntries = findEntryThinkingOptions(extractEntries(snap?.entries), provider, model);
      if (fromEntries) return pickLowestThinkingOptionId(fromEntries);
      const compact = snap?.compactSnapshot as
        | { entries?: ProviderEntryCandidate[]; thinkingSets?: Array<{ options?: ThinkingOptionCandidate[] }> }
        | undefined;
      if (compact?.entries) {
        const fromCompact = findEntryThinkingOptions(
          compact.entries,
          provider,
          model,
          compact.thinkingSets,
        );
        if (fromCompact) return pickLowestThinkingOptionId(fromCompact);
      }
    } catch {
      // Best-effort lookup: fall through silently.
    }
  }

  if (typeof providersApi.listModels === "function") {
    try {
      const listed = await providersApi.listModels(provider, { cwd });
      const matchedModel = findModelCandidate(listed?.models, model);
      if (Array.isArray(matchedModel?.thinkingOptions) && matchedModel.thinkingOptions.length > 0) {
        return pickLowestThinkingOptionId(matchedModel.thinkingOptions);
      }
    } catch {
      // Best-effort lookup: ignore silently.
    }
  }

  return undefined;
}

/**
 * Condenses the timeline with the configured summarizer model. Returns null when
 * disabled or on any failure, so the caller falls back to the plain transcript.
 */
export async function summarizeTimeline(
  paseo: PaseoApi,
  settings: ContinuitySettings,
  agent: SummarySource,
  timeline: readonly AgentTimelineItem[],
  meta: HandoffMeta,
  state?: Pick<ContinuityState, "markInternalAgent">,
): Promise<{ text: string; by: string } | null> {
  const { summary } = settings;
  if (!summary.enabled || !summary.provider) return null;
  const by = summary.model ? `${summary.provider}/${summary.model}` : summary.provider;
  try {
    const source = buildHandoffPrompt(timeline, meta, summary.inputChars, {
      enforceSingleReadCap: false,
    });
    const thinkingOptionId = await resolveLowestThinkingOption(
      paseo,
      summary.provider,
      summary.model,
      agent.cwd,
    );
    const workspace = agent.workspaceId
      ? paseo.workspaces.ref(agent.workspaceId)
      : await paseo.workspaces.open(agent.cwd);
    const handle = await workspace.agents.create({
      config: {
        provider: by,
        systemPrompt: SYSTEM_PROMPT,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      },
      background: true,
      title: SUMMARY_AGENT_TITLE,
      prompt: `${INSTRUCTIONS}\n\n${source}`,
      labels: { [LABEL.provider]: summary.provider, [LABEL.reason]: "summary" },
      metadata: { [LABEL.provider]: summary.provider, [LABEL.reason]: "summary" },
    });
    if (typeof handle?.id === "string" && handle.id.length > 0) {
      state?.markInternalAgent(handle.id);
    }
    try {
      const result = await handle.waitForFinish(summary.timeoutSeconds * 1000);
      const text = result.lastMessage?.trim();
      if (result.status !== "idle" || !text) {
        console.log("[continuity-plus] summary unusable", { status: result.status, error: result.error });
        return null;
      }
      return { text: redact(text), by };
    } finally {
      await handle.archive().catch(() => {});
    }
  } catch (error) {
    console.log("[continuity-plus] summary failed, using plain transcript", error);
    return null;
  }
}
