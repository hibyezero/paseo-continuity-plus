import { usePaseo } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { SettingsRow, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text } from "react-native";
import { t, type Locale } from "../shared/i18n";
import type { ContinuitySettings } from "../shared/settings";
import { Dropdown } from "./dropdown";
import { useLocale } from "./locale-store";

const INPUT_PRESETS = [10_000, 20_000, 30_000, 60_000, 100_000, 120_000, 200_000];

function inputOptions(current: number, locale: Locale) {
  const values = INPUT_PRESETS.includes(current)
    ? [...INPUT_PRESETS]
    : [...INPUT_PRESETS, current].sort((a, b) => a - b);
  return values.map((value) => ({
    label: t(locale, "settings.charsK.option", { charsK: value / 1000 }),
    value: String(value),
  }));
}

interface Props {
  values: ContinuitySettings;
  save: (next: ContinuitySettings) => void;
  theme: PluginTheme;
}

/** Settings rows for the optional LLM summary used when compacting a handoff. */
export function SummarySettings({ values, save, theme }: Props) {
  const paseo = usePaseo();
  const locale = useLocale();
  const { summary } = values;
  const snapshot = useQuery({
    queryKey: ["continuity-plus-providers-snapshot"],
    queryFn: async () => await paseo.providers.snapshot(),
  });
  const providers = (snapshot.data?.entries ?? []).filter((e) => e.enabled && e.status === "ready");
  const selected = providers.find((e) => e.provider === summary.provider);
  const update = (patch: Partial<ContinuitySettings["summary"]>) =>
    save({ ...values, summary: { ...summary, ...patch } });

  return (
    <>
      <SettingsSwitch
        label={t(locale, "settings.summary.enableLabel")}
        hint={t(locale, "settings.summary.enableHint")}
        value={summary.enabled}
        onValueChange={(enabled) => update({ enabled })}
      />
      {summary.enabled ? (
        <>
          <SettingsRow label={t(locale, "settings.summary.providerLabel")}>
            <Dropdown
              theme={theme}
              locale={locale}
              value={summary.provider}
              fallbackLabel={t(locale, "settings.summary.selectProvider")}
              options={providers.map((e) => ({ value: e.provider, label: e.label ?? e.provider }))}
              onChange={(provider) => update({ provider, model: null })}
            />
          </SettingsRow>
          <SettingsRow label={t(locale, "settings.summary.modelLabel")}>
            <Dropdown
              theme={theme}
              locale={locale}
              value={summary.model}
              fallbackLabel={t(locale, "common.defaultModel")}
              options={[
                { value: null, label: t(locale, "common.defaultModel") },
                ...(selected?.models ?? [])
                  .filter((m) => m.isSelectable !== false)
                  .map((m) => ({ value: m.id, label: m.label ?? m.id })),
              ]}
              onChange={(model) => update({ model })}
            />
          </SettingsRow>
          <SettingsSelect
            label={t(locale, "settings.summary.inputSizeLabel")}
            value={String(summary.inputChars)}
            options={inputOptions(summary.inputChars, locale)}
            onValueChange={(value) => update({ inputChars: Number(value) })}
          />
          {!summary.provider ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              {t(locale, "settings.summary.missingProvider")}
            </Text>
          ) : null}
        </>
      ) : null}
    </>
  );
}
