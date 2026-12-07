import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import { Text, View } from "react-native";
import { t, type LanguageSetting } from "../shared/i18n";
import {
  DEFAULT_SETTINGS,
  type ContinuitySettings,
  continuitySettings,
} from "../shared/settings";
import { ChainEditor } from "./chain-editor";
import { setLanguageSetting, useLocale } from "./locale-store";
import { SummarySettings } from "./summary-settings";

const WARN_PCTS = [5, 10, 15, 20, 30, 50];
const COUNT_OPTIONS = ["1", "2", "3", "4", "5", "8"].map((value) => ({ label: value, value }));
const BUDGET_VALUES = [20_000, 30_000, 40_000, 60_000, 100_000, 150_000, 200_000];

const IDLE_MINUTES = [5, 10, 20, 30, 40, 60, 90, 120, 180, 240];
const IDLE_TURNS = [1, 4, 8, 12, 16, 24, 40];
const TURN_COUNTS = [5, 10, 20, 30, 40, 60, 80, 120, 200];
const TIMELINE_CHARS = [10_000, 20_000, 60_000, 120_000, 200_000, 400_000, 800_000];
const CRITICAL_TOKENS = [60_000, 120_000, 150_000, 180_000, 250_000, 300_000, 500_000];

function selectOptions(current: number, presets: readonly number[], label: (value: number) => string) {
  const values = presets.includes(current) ? [...presets] : [...presets, current].sort((a, b) => a - b);
  return values.map((value) => ({ value: String(value), label: label(value) }));
}

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(continuitySettings);
  const locale = useLocale();
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted, fontSize: 13 }), [theme]);

  const savedLanguage = settings.status === "ready" ? settings.values.language : null;
  useEffect(() => {
    if (savedLanguage) {
      setLanguageSetting(savedLanguage);
    }
  }, [savedLanguage]);

  if (settings.status === "loading") {
    return <Text style={muted}>{t(locale, "common.loading")}</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t(locale, "brand.name")}>
        <SettingsCard>
          <SettingsAction
            label={t(locale, "settings.unreadable")}
            hint={settings.error}
            actionLabel={t(locale, "settings.reset")}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const save = (next: ContinuitySettings) => void settings.save(next, settings.revision);
  const languageOptions: Array<{ value: LanguageSetting; label: string }> = [
    { value: "auto", label: t(locale, "settings.language.auto") },
    { value: "en", label: t(locale, "settings.language.en") },
    { value: "zh-CN", label: t(locale, "settings.language.zhCN") },
  ];
  const warnOptions = WARN_PCTS.map((pct) => ({
    value: String(pct),
    label: t(locale, "settings.warnQuota.option", { pct }),
  }));
  const budgetOptions = selectOptions(values.budgets.automaticChars, BUDGET_VALUES, (chars) =>
    t(locale, "settings.charsK.option", { charsK: chars / 1000 }),
  );

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title={t(locale, "settings.section.language")}>
        <SettingsCard>
          <SettingsSelect
            label={t(locale, "settings.language.label")}
            hint={t(locale, "settings.language.hint")}
            value={values.language}
            options={languageOptions}
            onValueChange={(language) => {
              const nextLang = language as LanguageSetting;
              setLanguageSetting(nextLang);
              save({ ...values, language: nextLang });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t(locale, "settings.section.failover")}>
        <SettingsCard>
          <SettingsSwitch
            label={t(locale, "settings.enable.label")}
            hint={t(locale, "settings.enable.hint")}
            value={values.enabled}
            onValueChange={(enabled) => save({ ...values, enabled })}
          />
          <SettingsSwitch
            label={t(locale, "settings.trigger.quota")}
            value={values.triggers.quota}
            onValueChange={(quota) => save({ ...values, triggers: { ...values.triggers, quota } })}
          />
          <SettingsSwitch
            label={t(locale, "settings.trigger.rateLimit")}
            value={values.triggers.rateLimit}
            onValueChange={(rateLimit) => save({ ...values, triggers: { ...values.triggers, rateLimit } })}
          />
          <SettingsSwitch
            label={t(locale, "settings.trigger.overloaded")}
            hint={t(locale, "settings.trigger.overloadedHint")}
            value={values.triggers.overloaded}
            onValueChange={(overloaded) => save({ ...values, triggers: { ...values.triggers, overloaded } })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t(locale, "settings.section.chain")}
        info={<Text style={muted}>{t(locale, "settings.chain.info")}</Text>}
      >
        <SettingsCard>
          <ChainEditor
            chain={values.chain}
            onChainChange={(chain) => save({ ...values, chain })}
            theme={theme}
          />
          <SettingsSwitch
            label={t(locale, "settings.showPill.label")}
            hint={t(locale, "settings.showPill.hint")}
            value={values.showComposerPill}
            onValueChange={(showComposerPill) => save({ ...values, showComposerPill })}
          />
          <SettingsSelect
            label={t(locale, "settings.warnQuota.label")}
            value={String(values.warnAtRemainingPct)}
            options={warnOptions}
            onValueChange={(value) => save({ ...values, warnAtRemainingPct: Number(value) })}
          />
          <SettingsSwitch
            label={t(locale, "settings.titleBadges.label")}
            value={values.titleBadges}
            onValueChange={(titleBadges) => save({ ...values, titleBadges })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t(locale, "settings.section.session")}
        info={<Text style={muted}>{t(locale, "settings.session.info")}</Text>}
      >
        <SettingsCard>
          <SettingsSelect
            label={t(locale, "settings.warnIdle.label")}
            hint={t(locale, "settings.warnIdle.hint")}
            value={String(values.warnIdleMinutes)}
            options={selectOptions(values.warnIdleMinutes, IDLE_MINUTES, (minutes) =>
              t(locale, "settings.warnIdle.option", { minutes }),
            )}
            onValueChange={(value) => save({ ...values, warnIdleMinutes: Number(value) })}
          />
          <SettingsSelect
            label={t(locale, "settings.warnIdleTurns.label")}
            value={String(values.warnIdleMinTurns)}
            options={selectOptions(values.warnIdleMinTurns, IDLE_TURNS, (turns) =>
              t(locale, "settings.turns.option", { turns }),
            )}
            onValueChange={(value) => save({ ...values, warnIdleMinTurns: Number(value) })}
          />
          <SettingsSelect
            label={t(locale, "settings.warnTurns.label")}
            value={String(values.warnTurnCount)}
            options={selectOptions(values.warnTurnCount, TURN_COUNTS, (turns) =>
              t(locale, "settings.turns.option", { turns }),
            )}
            onValueChange={(value) => save({ ...values, warnTurnCount: Number(value) })}
          />
          <SettingsSelect
            label={t(locale, "settings.warnChars.label")}
            value={String(values.warnTimelineChars)}
            options={selectOptions(values.warnTimelineChars, TIMELINE_CHARS, (chars) =>
              t(locale, "settings.warnChars.option", {
                charsK: chars / 1000,
                tokensK: Math.round(chars / 3500),
              }),
            )}
            onValueChange={(value) => save({ ...values, warnTimelineChars: Number(value) })}
          />
          <SettingsSelect
            label={t(locale, "settings.warnCritical.label")}
            hint={t(locale, "settings.warnCritical.hint")}
            value={String(values.warnCriticalTokens ?? DEFAULT_SETTINGS.warnCriticalTokens)}
            options={selectOptions(
              values.warnCriticalTokens ?? DEFAULT_SETTINGS.warnCriticalTokens,
              CRITICAL_TOKENS,
              (tokens) => t(locale, "settings.warnCritical.option", { tokensK: tokens / 1000 }),
            )}
            onValueChange={(value) => save({ ...values, warnCriticalTokens: Number(value) })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t(locale, "settings.section.context")}>
        <SettingsCard>
          <SettingsSelect
            label={t(locale, "settings.contextMode.label")}
            hint={t(locale, "settings.contextMode.hint")}
            value={values.contextMode}
            options={[
              { label: t(locale, "settings.contextMode.automatic"), value: "automatic" },
              { label: t(locale, "settings.contextMode.full"), value: "full" },
            ]}
            onValueChange={(contextMode) => save({ ...values, contextMode })}
          />
          <SettingsSelect
            label={t(locale, "settings.autoBudget.label")}
            value={String(values.budgets.automaticChars)}
            options={budgetOptions}
            onValueChange={(value) =>
              save({ ...values, budgets: { ...values.budgets, automaticChars: Number(value) } })
            }
          />
          <SettingsSwitch
            label={t(locale, "settings.autoCheckpoint.label")}
            hint={t(locale, "settings.autoCheckpoint.hint")}
            value={values.autoCheckpoint}
            onValueChange={(autoCheckpoint) => save({ ...values, autoCheckpoint })}
          />
          <SummarySettings values={values} save={save} theme={theme} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t(locale, "settings.section.loop")}>
        <SettingsCard>
          <SettingsSelect
            label={t(locale, "settings.maxSwitches.label")}
            value={String(values.maxSwitchesPerChain)}
            options={COUNT_OPTIONS}
            onValueChange={(value) => save({ ...values, maxSwitchesPerChain: Number(value) })}
          />
          <SettingsSelect
            label={t(locale, "settings.maxConsecutive.label")}
            value={String(values.maxConsecutiveFailovers)}
            options={COUNT_OPTIONS}
            onValueChange={(value) => save({ ...values, maxConsecutiveFailovers: Number(value) })}
          />
        </SettingsCard>
      </SettingsSection>
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    </View>
  );
}
