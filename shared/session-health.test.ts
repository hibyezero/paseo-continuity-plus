import { describe, expect, it } from "vitest";
import { ContinuitySettingsSchema, DEFAULT_SETTINGS } from "./settings";
import {
  effectiveContextTokens,
  estimateTokensFromChars,
  extractContextUsage,
  formatContextTokens,
  formatContextTokensShort,
  formatEstimatedTokens,
  formatEstimatedTokensShort,
  formatIdleDuration,
  formatTokenCompact,
  hasExactContextTokens,
  overlayContextUsage,
  sessionNeedsNewChat,
  sessionWarnLabel,
  sessionWarning,
  type SessionThresholds,
} from "./session-health";
import { SessionHealthSchema, type SessionHealth } from "./contracts";

const now = Date.parse("2026-11-27T08:00:00.000Z");
const thresholds: SessionThresholds = DEFAULT_SETTINGS;

function health(patch: Partial<SessionHealth> = {}): SessionHealth {
  return {
    lastTurnEndedAt: now,
    turnCount: 1,
    timelineChars: 1_000,
    ...patch,
  };
}

describe("session warning", () => {
  it("flags a chat that has been idle long enough and already has enough turns", () => {
    const warning = sessionWarning(
      health({ lastTurnEndedAt: now - 20 * 60_000, turnCount: 4 }),
      thresholds,
      now,
    );
    expect(warning.idle).toBe(true);
    expect(warning.turns).toBe(false);
    expect(warning.size).toBe(false);
    expect(sessionNeedsNewChat(warning)).toBe(true);
    expect(sessionWarnLabel(health({ lastTurnEndedAt: now - 20 * 60_000, turnCount: 4 }), warning, now)).toBe(
      "idle 20m",
    );
  });

  it("does not flag idle time that is just under the threshold", () => {
    const warning = sessionWarning(
      health({ lastTurnEndedAt: now - 20 * 60_000 + 1, turnCount: 4 }),
      thresholds,
      now,
    );
    expect(warning.idle).toBe(false);
    expect(sessionNeedsNewChat(warning)).toBe(false);
  });

  it("does not flag a long idle chat that is still short", () => {
    const warning = sessionWarning(
      health({ lastTurnEndedAt: now - 3 * 60 * 60_000, turnCount: 3 }),
      thresholds,
      now,
    );
    expect(warning.idle).toBe(false);
    expect(sessionNeedsNewChat(warning)).toBe(false);
  });

  it("does not treat a missing timestamp as idle", () => {
    const warning = sessionWarning(
      health({ lastTurnEndedAt: null, turnCount: 4 }),
      thresholds,
      now,
    );
    expect(warning.idle).toBe(false);
    expect(formatIdleDuration(null, now)).toBe("idle unknown");
  });

  it("flags turn count at the threshold and not one below", () => {
    expect(sessionWarning(health({ turnCount: 30 }), thresholds, now).turns).toBe(true);
    expect(sessionWarning(health({ turnCount: 29 }), thresholds, now).turns).toBe(false);
    expect(sessionNeedsNewChat(sessionWarning(health({ turnCount: 29 }), thresholds, now))).toBe(false);
  });

  it("flags transcript size at the threshold and not one below", () => {
    expect(sessionWarning(health({ timelineChars: 120_000 }), thresholds, now).size).toBe(true);
    expect(sessionWarning(health({ timelineChars: 119_999 }), thresholds, now).size).toBe(false);
    expect(sessionNeedsNewChat(sessionWarning(health({ timelineChars: 119_999 }), thresholds, now))).toBe(false);
  });

  it("can flag turns and size together without calling a fresh chat idle", () => {
    const current = health({ turnCount: 30, timelineChars: 180_000 });
    const warning = sessionWarning(current, thresholds, now);
    expect(warning).toEqual({ idle: false, turns: true, size: true, critical: false });
    expect(sessionWarnLabel(current, warning, now)).toBe("30 turns · ~51k tok");
  });

  it("formats estimated tokens and triggers critical strong warning at 250k tokens", () => {
    expect(estimateTokensFromChars(1_814_000)).toBe(518_286);
    expect(formatEstimatedTokens(1_814_000)).toBe("~518k tokens (est.)");
    expect(formatEstimatedTokens(120_000)).toBe("~34k tokens (est.)");
    expect(formatEstimatedTokens(14_000)).toBe("~4.0k tokens (est.)");
    expect(formatEstimatedTokens(700)).toBe("~200 tokens (est.)");
    expect(formatEstimatedTokensShort(1_814_000)).toBe("~518k tok");

    // Just below 250k tokens (249,999 * 3.5 = 874,996.5 -> 874,995 rounds to 249,999).
    const justBelow = health({ timelineChars: 874_995 });
    const warnBelow = sessionWarning(justBelow, thresholds, now);
    expect(warnBelow.size).toBe(true);
    expect(warnBelow.critical).toBe(false);
    expect(sessionWarnLabel(justBelow, warnBelow, now)).toBe("~250k tok");

    // At 250k tokens (875,000 / 3.5 = 250,000).
    const atCritical = health({ timelineChars: 875_000 });
    const warnCritical = sessionWarning(atCritical, thresholds, now);
    expect(warnCritical.critical).toBe(true);
    expect(sessionNeedsNewChat(warnCritical)).toBe(true);
    expect(sessionWarnLabel(atCritical, warnCritical, now)).toBe("~250k tok · new chat");

    // Large transcript sample (~518k est tokens).
    const huge = health({ turnCount: 14, timelineChars: 1_814_000 });
    const warnHuge = sessionWarning(huge, thresholds, now);
    expect(warnHuge.critical).toBe(true);
    expect(sessionWarnLabel(huge, warnHuge, now)).toBe("~518k tok · new chat");
  });

  it("prefers authoritative contextTokens over stale timelineChars and clears false critical/size warnings", () => {
    // Huge stale timelineChars (~429k est), but host reports real post-compact 20k / 1m tokens.
    const greenAfterCompact = health({
      turnCount: 12,
      timelineChars: 1_500_000,
      contextTokens: 20_000,
      contextMaxTokens: 1_000_000,
    });
    expect(hasExactContextTokens(greenAfterCompact)).toBe(true);
    expect(effectiveContextTokens(greenAfterCompact)).toBe(20_000);
    const greenWarn = sessionWarning(greenAfterCompact, thresholds, now);
    expect(greenWarn).toEqual({ idle: false, turns: false, size: false, critical: false });
    expect(sessionNeedsNewChat(greenWarn)).toBe(false);
    expect(sessionWarnLabel(greenAfterCompact, greenWarn, now)).toBeNull();

    // Real 84k / 1m tokens clears critical red alert even if old timelineChars was 1.5M chars,
    // and uses exact token count for size warning when threshold is lower or higher.
    const postCompact84k = health({
      turnCount: 12,
      timelineChars: 1_500_000,
      contextTokens: 84_000,
      contextMaxTokens: 1_000_000,
    });
    const defaultWarn84k = sessionWarning(postCompact84k, thresholds, now);
    expect(defaultWarn84k.critical).toBe(false);
    expect(defaultWarn84k.size).toBe(true);
    expect(sessionWarnLabel(postCompact84k, defaultWarn84k, now)).toBe("84k tok");

    // With a 350k-char (100k token) size threshold, 84k real tokens clears BOTH critical and size.
    const relaxedThresholds: SessionThresholds = { ...thresholds, warnTimelineChars: 350_000 };
    const relaxedWarn = sessionWarning(postCompact84k, relaxedThresholds, now);
    expect(relaxedWarn.size).toBe(false);
    expect(relaxedWarn.critical).toBe(false);
    expect(sessionNeedsNewChat(relaxedWarn)).toBe(false);

    // Real 260k triggers critical even if timelineChars is tiny.
    const exactCritical = health({
      turnCount: 4,
      timelineChars: 1_000,
      contextTokens: 260_000,
      contextMaxTokens: 1_000_000,
    });
    const critWarn = sessionWarning(exactCritical, thresholds, now);
    expect(critWarn.critical).toBe(true);
    expect(critWarn.size).toBe(true);
    expect(sessionWarnLabel(exactCritical, critWarn, now)).toBe("260k tok · new chat");
  });

  it("extracts only finite non-negative contextWindowUsedTokens and ignores single-turn inputTokens", () => {
    expect(extractContextUsage(undefined)).toEqual({ contextTokens: null, contextMaxTokens: null });
    expect(extractContextUsage({ inputTokens: 120_000, outputTokens: 2_000 })).toEqual({
      contextTokens: null,
      contextMaxTokens: null,
    });
    expect(
      extractContextUsage({
        inputTokens: 12_000,
        contextWindowUsedTokens: 84_123.6,
        contextWindowMaxTokens: 1_000_000,
      }),
    ).toEqual({
      contextTokens: 84_124,
      contextMaxTokens: 1_000_000,
    });
    expect(
      extractContextUsage({
        contextWindowUsedTokens: -5,
        contextWindowMaxTokens: Number.NaN,
      }),
    ).toEqual({
      contextTokens: null,
      contextMaxTokens: null,
    });

    // Overlay merges live host usage on top of cached health or synthesizes minimal health.
    const base = health({ timelineChars: 1_200_000 });
    const merged = overlayContextUsage(base, { contextTokens: 84_000, contextMaxTokens: 1_000_000 });
    expect(merged?.contextTokens).toBe(84_000);
    expect(merged?.contextMaxTokens).toBe(1_000_000);
    expect(merged?.timelineChars).toBe(1_200_000);

    const synthetic = overlayContextUsage(null, { contextTokens: 84_000, contextMaxTokens: 1_000_000 });
    expect(synthetic).toEqual({
      lastTurnEndedAt: null,
      turnCount: 0,
      timelineChars: 0,
      contextTokens: 84_000,
      contextMaxTokens: 1_000_000,
    });
    expect(overlayContextUsage(null, { contextTokens: null, contextMaxTokens: 1_000_000 })).toBeNull();
  });

  it("formats exact host tokens without estimate suffix and preserves fallback estimate formatting", () => {
    expect(formatTokenCompact(0)).toBe("0");
    expect(formatTokenCompact(850)).toBe("850");
    expect(formatTokenCompact(4_200)).toBe("4.2k");
    expect(formatTokenCompact(4_000)).toBe("4k");
    expect(formatTokenCompact(84_000)).toBe("84k");
    expect(formatTokenCompact(1_000_000)).toBe("1m");
    expect(formatTokenCompact(1_250_000)).toBe("1.3m");

    const exactWithMax = health({
      timelineChars: 1_500_000,
      contextTokens: 84_000,
      contextMaxTokens: 1_000_000,
    });
    expect(formatContextTokens(exactWithMax)).toBe("84k / 1m tokens");
    expect(formatContextTokensShort(exactWithMax)).toBe("84k tok");

    const exactNoMax = health({ timelineChars: 1_500_000, contextTokens: 84_000 });
    expect(formatContextTokens(exactNoMax)).toBe("84k tokens");
    expect(formatContextTokensShort(exactNoMax)).toBe("84k tok");

    const fallback = health({ timelineChars: 1_814_000 });
    expect(formatContextTokens(fallback)).toBe("~518k tokens (est.)");
    expect(formatContextTokensShort(fallback)).toBe("~518k tok");

    const compactedFallback = health({ timelineChars: 28_000, compacted: true });
    expect(formatContextTokens(compactedFallback)).toBe("post-compact ~8.0k tokens (est.)");
    expect(formatContextTokensShort(compactedFallback)).toBe("~8.0k tok");

    // Backward-compatible schema parsing.
    expect(
      SessionHealthSchema.parse({ lastTurnEndedAt: now, turnCount: 2, timelineChars: 100 }),
    ).toEqual({ lastTurnEndedAt: now, turnCount: 2, timelineChars: 100 });
    expect(
      SessionHealthSchema.parse({
        lastTurnEndedAt: now,
        turnCount: 2,
        timelineChars: 100,
        contextTokens: 84_000,
        contextMaxTokens: 1_000_000,
        compacted: true,
      }),
    ).toMatchObject({ contextTokens: 84_000, contextMaxTokens: 1_000_000, compacted: true });
  });
});

describe("settings compatibility", () => {
  it("fills the default warning and summary thresholds when an older settings document omits them", () => {
    const parsed = ContinuitySettingsSchema.parse({
      enabled: false,
      chain: [{ provider: "codex" }],
    });
    expect(parsed.enabled).toBe(false);
    expect(parsed.language).toBe("auto");
    expect(parsed.chain[0]?.model).toBeNull();
    expect(parsed.warnIdleMinutes).toBe(20);
    expect(parsed.warnIdleMinTurns).toBe(4);
    expect(parsed.warnTurnCount).toBe(30);
    expect(parsed.warnTimelineChars).toBe(120_000);
    expect(parsed.warnCriticalTokens).toBe(250_000);
    expect(parsed.budgets.automaticChars).toBe(30_000);
    expect(parsed.summary.enabled).toBe(false);
    expect(parsed.summary.inputChars).toBe(120_000);
    expect(DEFAULT_SETTINGS.warnIdleMinutes).toBe(20);
    expect(DEFAULT_SETTINGS.warnIdleMinTurns).toBe(4);
    expect(DEFAULT_SETTINGS.warnCriticalTokens).toBe(250_000);
    expect(DEFAULT_SETTINGS.summary.inputChars).toBe(120_000);
  });

  it("rejects thresholds outside the documented ranges", () => {
    expect(() => ContinuitySettingsSchema.parse({ warnIdleMinutes: 4 })).toThrow();
    expect(() => ContinuitySettingsSchema.parse({ warnIdleMinutes: 241 })).toThrow();
    expect(ContinuitySettingsSchema.parse({ warnIdleMinutes: 5 }).warnIdleMinutes).toBe(5);
    expect(ContinuitySettingsSchema.parse({ warnIdleMinutes: 240 }).warnIdleMinutes).toBe(240);
    expect(() => ContinuitySettingsSchema.parse({ warnIdleMinTurns: 0 })).toThrow();
    expect(() => ContinuitySettingsSchema.parse({ warnIdleMinTurns: 101 })).toThrow();
    expect(() => ContinuitySettingsSchema.parse({ warnTurnCount: 4 })).toThrow();
    expect(() => ContinuitySettingsSchema.parse({ warnTurnCount: 201 })).toThrow();
    expect(() => ContinuitySettingsSchema.parse({ warnTimelineChars: 9_999 })).toThrow();
    expect(() => ContinuitySettingsSchema.parse({ warnTimelineChars: 1_000_001 })).toThrow();
    expect(ContinuitySettingsSchema.parse({ warnTimelineChars: 1_000_000 }).warnTimelineChars).toBe(1_000_000);
    expect(ContinuitySettingsSchema.parse({ language: "zh-CN" }).language).toBe("zh-CN");
    expect(() => ContinuitySettingsSchema.parse({ language: "fr" })).toThrow();
  });

  it("formats session health strings cleanly in Simplified Chinese when locale is zh-CN", () => {
    const exact = health({
      turnCount: 30,
      timelineChars: 180_000,
      contextTokens: 84_000,
      contextMaxTokens: 1_000_000,
    });
    expect(formatContextTokens(exact, "zh-CN")).toBe("84k / 1m token");
    expect(formatContextTokensShort(exact, "zh-CN")).toBe("84k tok");

    const fallback = health({ timelineChars: 1_814_000 });
    expect(formatContextTokens(fallback, "zh-CN")).toBe("约 52 万 token（估）");
    expect(formatContextTokensShort(fallback, "zh-CN")).toBe("~52万 tok");
    expect(formatContextTokens(health({ timelineChars: 28_000, compacted: true }), "zh-CN")).toBe(
      "压缩后约 8.0k token（估）",
    );
    expect(formatIdleDuration(now - 20 * 60_000, now, "zh-CN")).toBe("闲置 20 分钟");
    expect(formatIdleDuration(null, now, "zh-CN")).toBe("闲置未知");

    const warn = sessionWarning(health({ turnCount: 30, timelineChars: 875_000 }), thresholds, now);
    expect(sessionWarnLabel(health({ turnCount: 30, timelineChars: 875_000 }), warn, now, "zh-CN")).toBe(
      "30 轮 · ~25万 tok · 建议换窗",
    );
  });
});
