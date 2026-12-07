import { describe, expect, it } from "vitest";
import { MESSAGES, resolveLocale, t, type MessageKey } from "./i18n";

function extractPlaceholders(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\{\{(\w+)\}\}/g)) {
    names.add(match[1]!);
  }
  return Array.from(names).sort();
}

describe("i18n dictionaries and locale resolution", () => {
  it("keeps en and zh-CN keys 100% symmetric with non-empty strings", () => {
    const enKeys = Object.keys(MESSAGES.en).sort();
    const zhKeys = Object.keys(MESSAGES["zh-CN"]).sort();
    expect(zhKeys).toEqual(enKeys);

    for (const key of enKeys as MessageKey[]) {
      expect(MESSAGES.en[key].trim().length, `empty en value for ${key}`).toBeGreaterThan(0);
      expect(MESSAGES["zh-CN"][key].trim().length, `empty zh-CN value for ${key}`).toBeGreaterThan(0);
    }
  });

  it("keeps interpolation placeholders 100% identical between en and zh-CN for every key", () => {
    for (const key of Object.keys(MESSAGES.en) as MessageKey[]) {
      const enPlaceholders = extractPlaceholders(MESSAGES.en[key]);
      const zhPlaceholders = extractPlaceholders(MESSAGES["zh-CN"][key]);
      expect(zhPlaceholders, `placeholder mismatch on key "${key}"`).toEqual(enPlaceholders);
    }
  });

  it("resolves auto, explicit en, and explicit zh-CN locales accurately", () => {
    expect(resolveLocale("en", "zh-CN")).toBe("en");
    expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");

    expect(resolveLocale("auto", "zh")).toBe("zh-CN");
    expect(resolveLocale("auto", "zh-CN")).toBe("zh-CN");
    expect(resolveLocale("auto", "zh-Hans")).toBe("zh-CN");
    expect(resolveLocale("auto", "zh_TW")).toBe("zh-CN");
    expect(resolveLocale("auto", "ZH-cn")).toBe("zh-CN");

    expect(resolveLocale("auto", "en")).toBe("en");
    expect(resolveLocale("auto", "en-US")).toBe("en");
    expect(resolveLocale("auto", "ja-JP")).toBe("en");
    expect(resolveLocale("auto", "")).toBe("en");
    expect(resolveLocale("auto", null)).toBe("en");
    expect(resolveLocale("auto", undefined)).toBe("en");
    expect(resolveLocale(undefined, "zh-CN")).toBe("zh-CN");
    expect(resolveLocale(null, "en-GB")).toBe("en");
  });

  it("interpolates placeholders in both English and Simplified Chinese", () => {
    expect(
      t("en", "popover.sessionSummary", { turns: 8, tokens: "84k / 1m tokens", idle: "idle 20m" }),
    ).toBe("8 turns · 84k / 1m tokens · idle 20m");
    expect(
      t("zh-CN", "popover.sessionSummary", {
        turns: 8,
        tokens: "84k / 1m token",
        idle: "闲置 20 分钟",
      }),
    ).toBe("当前会话 8 轮 · 84k / 1m token · 闲置 20 分钟");
    expect(t("zh-CN", "settings.warnQuota.option", { pct: 15 })).toBe("剩余 15%");
    expect(t("en", "settings.warnQuota.option", { pct: 15 })).toBe("15% left");
  });
});
