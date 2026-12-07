import type { SessionHealth } from "./contracts";
import { t, type Locale } from "./i18n";

export const CHARS_PER_TOKEN = 3.5;
export const DEFAULT_CRITICAL_TOKENS = 250_000;

/** Thresholds copied from settings. Extra settings fields are ignored. */
export interface SessionThresholds {
  warnIdleMinutes: number;
  warnIdleMinTurns: number;
  warnTurnCount: number;
  warnTimelineChars: number;
  warnCriticalTokens?: number;
}

export interface SessionWarning {
  idle: boolean;
  turns: boolean;
  size: boolean;
  critical: boolean;
}

export interface ContextUsage {
  contextTokens: number | null;
  contextMaxTokens: number | null;
}

/**
 * Safely extracts authoritative context-window occupancy from a Paseo AgentUsage-like
 * object (`agent.lastUsage`). Only finite non-negative numbers for `contextWindowUsedTokens`
 * are accepted — single-turn `inputTokens` is never substituted for total window occupancy.
 */
export function extractContextUsage(usage: unknown): ContextUsage {
  if (!usage || typeof usage !== "object") {
    return { contextTokens: null, contextMaxTokens: null };
  }
  const record = usage as Record<string, unknown>;
  const rawUsed = record.contextWindowUsedTokens;
  const rawMax = record.contextWindowMaxTokens;
  const contextTokens =
    typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed >= 0
      ? Math.round(rawUsed)
      : null;
  const contextMaxTokens =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 0
      ? Math.round(rawMax)
      : null;
  return { contextTokens, contextMaxTokens };
}

/**
 * Overlays live host-reported context usage onto a SessionHealth snapshot as the
 * highest-priority source of truth.
 */
export function overlayContextUsage(
  health: SessionHealth | null | undefined,
  usage: ContextUsage | null | undefined,
): SessionHealth | null {
  const hasUsed =
    typeof usage?.contextTokens === "number" &&
    Number.isFinite(usage.contextTokens) &&
    usage.contextTokens >= 0;
  const hasMax =
    typeof usage?.contextMaxTokens === "number" &&
    Number.isFinite(usage.contextMaxTokens) &&
    usage.contextMaxTokens >= 0;
  if (!health) {
    if (!hasUsed) return null;
    return {
      lastTurnEndedAt: null,
      turnCount: 0,
      timelineChars: 0,
      contextTokens: Math.round(usage!.contextTokens as number),
      ...(hasMax ? { contextMaxTokens: Math.round(usage!.contextMaxTokens as number) } : {}),
    };
  }
  if (!hasUsed && !hasMax) return health;
  return {
    ...health,
    ...(hasUsed ? { contextTokens: Math.round(usage!.contextTokens as number) } : {}),
    ...(hasMax ? { contextMaxTokens: Math.round(usage!.contextMaxTokens as number) } : {}),
  };
}

/** True when `health.contextTokens` carries a valid host-reported non-negative token count. */
export function hasExactContextTokens(
  health: Pick<SessionHealth, "contextTokens">,
): boolean {
  return (
    typeof health.contextTokens === "number" &&
    Number.isFinite(health.contextTokens) &&
    health.contextTokens >= 0
  );
}

/** Rough context token estimate derived from transcript character mass. */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.round(chars / CHARS_PER_TOKEN);
}

/**
 * Authoritative token count when Paseo host reports `contextTokens`; otherwise falls back
 * to the character-mass estimate derived from `timelineChars`.
 */
export function effectiveContextTokens(
  health: Pick<SessionHealth, "timelineChars" | "contextTokens">,
): number {
  if (hasExactContextTokens(health)) {
    return Math.round(health.contextTokens as number);
  }
  return estimateTokensFromChars(health.timelineChars);
}

/**
 * A long-idle chat is only flagged once it has enough turns to be expensive to resend.
 * Turn count, transcript size, and critical context tokens each flag on their own.
 */
export function sessionWarning(
  health: SessionHealth,
  thresholds: SessionThresholds,
  now: number,
): SessionWarning {
  const idleMinutes =
    health.lastTurnEndedAt === null ? 0 : (now - health.lastTurnEndedAt) / 60_000;
  const criticalThreshold = thresholds.warnCriticalTokens ?? DEFAULT_CRITICAL_TOKENS;
  const tokens = effectiveContextTokens(health);
  const size = hasExactContextTokens(health)
    ? tokens >= estimateTokensFromChars(thresholds.warnTimelineChars)
    : health.timelineChars >= thresholds.warnTimelineChars;
  return {
    idle:
      health.lastTurnEndedAt !== null &&
      health.turnCount >= thresholds.warnIdleMinTurns &&
      idleMinutes >= thresholds.warnIdleMinutes,
    turns: health.turnCount >= thresholds.warnTurnCount,
    size,
    critical: tokens >= criticalThreshold,
  };
}

export function sessionNeedsNewChat(warning: SessionWarning): boolean {
  return warning.idle || warning.turns || warning.size || warning.critical;
}

export function formatTimelineChars(chars: number, locale: Locale = "en"): string {
  if (chars < 1000) return t(locale, "health.chars", { count: chars });
  return t(locale, "health.charsK", { count: Math.round(chars / 1000) });
}

function formatEstimatedTokenNumber(tokens: number, locale: Locale): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (locale === "zh-CN") {
    if (tokens < 100_000) return `${(tokens / 10_000).toFixed(1)} 万`;
    return `${Math.round(tokens / 10_000)} 万`;
  }
  if (tokens < 999_500) return `${Math.round(tokens / 1_000)}k`;
  return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}m`;
}

function formatEstimatedTokenShortNumber(tokens: number, locale: Locale): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (locale === "zh-CN") {
    if (tokens < 100_000) return `${(tokens / 10_000).toFixed(1)}万`;
    return `${Math.round(tokens / 10_000)}万`;
  }
  if (tokens < 999_500) return `${Math.round(tokens / 1_000)}k`;
  return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}m`;
}

/** Human-facing popover estimate, e.g. "~518k tokens (est.)" or "约 52 万 token（估）". */
export function formatEstimatedTokens(chars: number, locale: Locale = "en"): string {
  const tokens = estimateTokensFromChars(chars);
  return t(locale, "health.estTokens", { value: formatEstimatedTokenNumber(tokens, locale) });
}

/** Compact pill suffix for estimated tokens. */
export function formatEstimatedTokensShort(chars: number, locale: Locale = "en"): string {
  const tokens = estimateTokensFromChars(chars);
  return t(locale, "health.estTokensShort", {
    value: formatEstimatedTokenShortNumber(tokens, locale),
  });
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

/** Compact human token count aligned with Paseo host display, e.g. "84k", "1m", "4.2k". */
export function formatTokenCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const rounded = Math.round(tokens);
  if (rounded < 1_000) return String(rounded);
  if (rounded < 9_950) return `${trimTrailingZero((rounded / 1_000).toFixed(1))}k`;
  if (rounded < 999_500) return `${Math.round(rounded / 1_000)}k`;
  return `${trimTrailingZero((rounded / 1_000_000).toFixed(1))}m`;
}

/**
 * Human-facing context token label for popover & tooltips.
 * Uses exact Paseo host usage when available, falling back to estimated text otherwise.
 */
export function formatContextTokens(
  health: Pick<SessionHealth, "timelineChars" | "contextTokens" | "contextMaxTokens" | "compacted">,
  locale: Locale = "en",
): string {
  if (hasExactContextTokens(health)) {
    const used = formatTokenCompact(health.contextTokens as number);
    const hasMax =
      typeof health.contextMaxTokens === "number" &&
      Number.isFinite(health.contextMaxTokens) &&
      health.contextMaxTokens > 0;
    return hasMax
      ? t(locale, "health.exactTokensWithMax", {
          used,
          max: formatTokenCompact(health.contextMaxTokens as number),
        })
      : t(locale, "health.exactTokens", { used });
  }
  const est = formatEstimatedTokens(health.timelineChars, locale);
  return health.compacted ? t(locale, "health.postCompact", { est }) : est;
}

/**
 * Compact pill token label.
 * Exact host usage: "84k tok" (no "~" prefix).
 * Fallback estimate: "~51k tok" (en) / "~5.1万 tok" (zh-CN).
 */
export function formatContextTokensShort(
  health: Pick<SessionHealth, "timelineChars" | "contextTokens">,
  locale: Locale = "en",
): string {
  if (hasExactContextTokens(health)) {
    return t(locale, "health.exactTokensShort", {
      used: formatTokenCompact(health.contextTokens as number),
    });
  }
  return formatEstimatedTokensShort(health.timelineChars, locale);
}

export function formatIdleDuration(
  lastTurnEndedAt: number | null,
  now: number,
  locale: Locale = "en",
): string {
  if (lastTurnEndedAt === null) return t(locale, "health.idleUnknown");
  const minutes = Math.max(0, Math.floor((now - lastTurnEndedAt) / 60_000));
  if (minutes < 1) return t(locale, "health.activeJustNow");
  if (minutes < 60) return t(locale, "health.idleMinutes", { minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? t(locale, "health.idleHours", { hours })
    : t(locale, "health.idleHoursMinutes", { hours, minutes: rest });
}

/** Short pill suffix. Null when nothing is over the threshold. */
export function sessionWarnLabel(
  health: SessionHealth,
  warning: SessionWarning,
  now: number,
  locale: Locale = "en",
): string | null {
  if (!sessionNeedsNewChat(warning)) return null;
  const parts: string[] = [];
  if (warning.turns) parts.push(t(locale, "health.warnTurns", { turns: health.turnCount }));
  if (warning.critical) {
    parts.push(
      t(locale, "health.warnCritical", {
        tokens: formatContextTokensShort(health, locale),
      }),
    );
  } else if (warning.size) {
    parts.push(formatContextTokensShort(health, locale));
  }
  if (warning.idle) {
    const minutes =
      health.lastTurnEndedAt === null
        ? 0
        : Math.max(0, Math.floor((now - health.lastTurnEndedAt) / 60_000));
    parts.push(
      minutes >= 60
        ? t(locale, "health.warnIdleHours", { hours: Math.floor(minutes / 60) })
        : t(locale, "health.warnIdleMinutes", { minutes }),
    );
  }
  return parts.join(" · ");
}
