import { providerIdOf } from "./labels";

/** The subset of a provider usage report that the pill needs. */
export interface UsageWindow {
  id?: string;
  label: string;
  shortLabel?: string | null;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
}

export interface UsageProvider {
  providerId: string;
  status: "available" | "unavailable" | "error";
  windows: ReadonlyArray<UsageWindow>;
}

export interface QuotaSummary {
  /** Remaining share of the tightest quota window, 0–100. */
  remainingPct: number;
  windowLabel: string;
  resetsAt: string | null;
}

interface ModelScope {
  /** Broad provider/model families mentioned in a model id or quota window label. */
  families: Set<string>;
  /** Narrower sub-families within a family (e.g. Claude sonnet/opus/haiku, Codex spark). */
  subfamilies: Set<string>;
}

const FAMILY_RULES: ReadonlyArray<{ family: string; pattern: RegExp }> = [
  { family: "gemini", pattern: /\bgemini\b|gemini/i },
  { family: "claude", pattern: /\bclaude\b|claude|\bsonnet\b|\bopus\b|\bhaiku\b/i },
  { family: "gpt", pattern: /\bgpt\b|gpt[-_\s]?\d|chatgpt|\bcodex\b|\bo[134](?=[-_\s.]|$)/i },
  { family: "grok", pattern: /\bgrok\b|grok/i },
  { family: "kimi", pattern: /\bkimi\b|kimi/i },
  { family: "deepseek", pattern: /\bdeepseek\b|deepseek/i },
  { family: "qwen", pattern: /\bqwen\b|qwen/i },
  { family: "minimax", pattern: /\bminimax\b|minimax/i },
  { family: "glm", pattern: /\bglm\b|glm[-_\s]?\d/i },
  { family: "llama", pattern: /\bllama\b|llama/i },
];

const SUBFAMILY_RULES: ReadonlyArray<{ subfamily: string; pattern: RegExp }> = [
  { subfamily: "claude:sonnet", pattern: /\bsonnet\b|sonnet/i },
  { subfamily: "claude:opus", pattern: /\bopus\b|opus/i },
  { subfamily: "claude:haiku", pattern: /\bhaiku\b|haiku/i },
  { subfamily: "gpt:spark", pattern: /\bspark\b|spark/i },
  { subfamily: "gemini:pro", pattern: /\bgemini[\s_-]*(?:\d+(?:\.\d+)?[\s_-]*)?pro\b/i },
  { subfamily: "gemini:flash", pattern: /\bgemini[\s_-]*(?:\d+(?:\.\d+)?[\s_-]*)?flash\b/i },
];

const GLOBAL_WINDOW_RE = /\ball\s+models?\b|\bglobal\b|\boverall\b/i;

/** Extracts the model part from an explicit model arg or a "provider/model" string. */
export function modelIdOf(provider: string, model?: string | null): string | null {
  if (typeof model === "string" && model.trim().length > 0) {
    return model.trim();
  }
  const slash = provider.indexOf("/");
  if (slash === -1) return null;
  const extracted = provider.slice(slash + 1).trim();
  return extracted.length > 0 ? extracted : null;
}

function detectScope(text: string): ModelScope {
  const families = new Set<string>();
  const subfamilies = new Set<string>();
  for (const rule of FAMILY_RULES) {
    if (rule.pattern.test(text)) families.add(rule.family);
  }
  for (const rule of SUBFAMILY_RULES) {
    if (rule.pattern.test(text)) subfamilies.add(rule.subfamily);
  }
  return { families, subfamilies };
}

function windowText(window: UsageWindow): string {
  return [window.id, window.label, window.shortLabel].filter(Boolean).join(" ");
}

function setsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

/**
 * Selects the windows applicable to `model` so a multi-family provider (e.g.
 * Antigravity reporting both Gemini and Claude/GPT buckets, or Claude reporting
 * separate Sonnet/Opus buckets) never attributes an unrelated family's 0% bucket
 * to the active model.
 */
function selectWindowsForModel(
  windows: readonly UsageWindow[],
  model: string | null,
): readonly UsageWindow[] {
  if (!model) return windows;
  const target = detectScope(model);
  if (target.families.size === 0 && target.subfamilies.size === 0) {
    return windows;
  }

  const exactMatches: UsageWindow[] = [];
  const genericWindows: UsageWindow[] = [];

  for (const window of windows) {
    const text = windowText(window);
    if (GLOBAL_WINDOW_RE.test(text)) {
      genericWindows.push(window);
      continue;
    }

    const winScope = detectScope(text);

    // Window does not name any specific model family (e.g. "5h", "Weekly", "Monthly").
    if (winScope.families.size === 0 && winScope.subfamilies.size === 0) {
      genericWindows.push(window);
      continue;
    }

    // Window names specific family/families: only keep if it overlaps the active model's family.
    if (winScope.families.size > 0 && !setsOverlap(winScope.families, target.families)) {
      continue;
    }

    // If the window targets a specific subfamily (e.g. Opus only) and the active model has
    // a known different subfamily (e.g. Sonnet), exclude the mismatched subfamily bucket.
    if (
      winScope.subfamilies.size > 0 &&
      target.subfamilies.size > 0 &&
      !setsOverlap(winScope.subfamilies, target.subfamilies)
    ) {
      continue;
    }

    exactMatches.push(window);
  }

  // Prefer exact family matches + unscoped generic windows; never fall back to explicitly
  // foreign family buckets (e.g. "Claude and GPT · Weekly" when running Gemini).
  if (exactMatches.length > 0) {
    return [...exactMatches, ...genericWindows];
  }
  return genericWindows;
}

/** Returns the tightest quota window for a provider (scoped to `model` when known), or null when usage is unknown. */
export function summarizeQuota(
  providers: readonly UsageProvider[],
  provider: string,
  model?: string | null,
): QuotaSummary | null {
  const id = providerIdOf(provider);
  const report = providers.find((candidate) => providerIdOf(candidate.providerId) === id);
  if (!report || report.status !== "available") return null;

  const resolvedModel = modelIdOf(provider, model);
  const scopedWindows = selectWindowsForModel(report.windows, resolvedModel);

  let tightest: QuotaSummary | null = null;
  for (const window of scopedWindows) {
    const remaining =
      window.remainingPct ?? (window.usedPct == null ? null : 100 - window.usedPct);
    if (remaining == null) continue;
    const clamped = Math.min(100, Math.max(0, remaining));
    if (!tightest || clamped < tightest.remainingPct) {
      tightest = { remainingPct: clamped, windowLabel: window.label, resetsAt: window.resetsAt ?? null };
    }
  }
  return tightest;
}

export function isLowQuota(summary: QuotaSummary | null, warnAtRemainingPct: number): boolean {
  return summary !== null && summary.remainingPct <= warnAtRemainingPct;
}

export function formatPct(pct: number): string {
  return `${Math.round(pct)}%`;
}
