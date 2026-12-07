import { useAgent, usePaseo, useRpc, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { canCompactAgentStatus, compactAgentContext } from "../shared/compact";
import {
  failoverNowRpc,
  getFailoverStatusRpc,
  getSessionHealthRpc,
  getSettingsRpc,
} from "../shared/contracts";
import { t } from "../shared/i18n";
import { providerBadge, providerIdOf } from "../shared/labels";
import {
  DEFAULT_CRITICAL_TOKENS,
  extractContextUsage,
  formatContextTokens,
  formatIdleDuration,
  hasExactContextTokens,
  overlayContextUsage,
  sessionNeedsNewChat,
  sessionWarning,
  type ContextUsage,
} from "../shared/session-health";
import { formatPct, isLowQuota, summarizeQuota } from "../shared/usage";
import { requestAgentJump } from "./agent-jump";
import { setLanguageSetting, useLocale } from "./locale-store";
import { runManualFailoverAndWait } from "./wait-failover";

export const USAGE_QUERY_KEY = ["continuity-plus-usage"];

export interface LiveUsageStore {
  get(agentId: string): ContextUsage | null;
  subscribe(listener: () => void): () => void;
  refreshHealth?(agentId: string): void;
}

/** Builds the pill popover; `onSwitched` lets the caller open the chain panel. */
export function createPillPopover(
  onSwitched: (input: { workspaceId: string; agentId: string }) => void,
  liveUsageStore?: LiveUsageStore,
) {
  return function PillPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent") return null;
    return <AgentPopover {...props} agentId={props.agentId} />;
  };

  function AgentPopover({
    agentId,
    workspaceId,
    theme,
    close,
  }: PluginButtonContentProps & { agentId: string }) {
    const paseo = usePaseo();
    const toast = useToast();
    const locale = useLocale();
    const queryClient = useQueryClient();
    const failover = useRpc(failoverNowRpc);
    const readFailoverStatus = useRpc(getFailoverStatusRpc);
    const readSettings = useRpc(getSettingsRpc);
    const readHealth = useRpc(getSessionHealthRpc);
    const agent = useAgent(agentId, (a) => {
      const liveUsage = extractContextUsage((a as typeof a & { lastUsage?: unknown }).lastUsage);
      return {
        provider: a.provider,
        model: a.model,
        status: a.status,
        contextTokens: liveUsage.contextTokens,
        contextMaxTokens: liveUsage.contextMaxTokens,
      };
    });
    const subscribedUsage = useSyncExternalStore(
      (onStoreChange) => (liveUsageStore ? liveUsageStore.subscribe(onStoreChange) : () => {}),
      () => liveUsageStore?.get(agentId) ?? null,
      () => null,
    );
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const activeAbortRef = useRef<AbortController | null>(null);

    useEffect(() => {
      return () => {
        activeAbortRef.current?.abort();
        activeAbortRef.current = null;
      };
    }, [agentId]);

    const settings = useQuery({ queryKey: ["continuity-plus-settings"], queryFn: () => readSettings({}) });
    useEffect(() => {
      if (settings.data?.language) {
        setLanguageSetting(settings.data.language);
      }
    }, [settings.data?.language]);
    const usage = useQuery({
      queryKey: USAGE_QUERY_KEY,
      refetchInterval: 60_000,
      queryFn: async () => (await paseo.providers.listUsage()).providers,
    });
    const health = useQuery({
      queryKey: ["continuity-plus-session-health", agentId],
      refetchInterval: 60_000,
      queryFn: async () => {
        const next = await readHealth({ agentId, allowFallback: true });
        setNow(Date.now());
        return next;
      },
    });

    const current = agent?.provider ?? "";
    const currentModel = agent?.model ?? null;
    const currentLabel = providerBadge(current, currentModel).label;
    const running = agent?.status === "running";
    const compactGuard = canCompactAgentStatus(agent?.status, locale);
    const warnAt = settings.data?.warnAtRemainingPct ?? 15;
    const currentQuota = summarizeQuota(usage.data ?? [], current, currentModel);
    const low = isLowQuota(currentQuota, warnAt);
    const liveUsage = useMemo<ContextUsage>(
      () => ({
        contextTokens: agent?.contextTokens ?? subscribedUsage?.contextTokens ?? null,
        contextMaxTokens: agent?.contextMaxTokens ?? subscribedUsage?.contextMaxTokens ?? null,
      }),
      [
        agent?.contextTokens,
        agent?.contextMaxTokens,
        subscribedUsage?.contextTokens,
        subscribedUsage?.contextMaxTokens,
      ],
    );
    const session = useMemo(
      () => overlayContextUsage(health.data, liveUsage),
      [health.data, liveUsage],
    );
    const warning = session && settings.data ? sessionWarning(session, settings.data, now) : null;
    const suggestNew = Boolean(warning && sessionNeedsNewChat(warning));
    const isCritical = Boolean(warning?.critical);
    const hasExactTokens = Boolean(session && hasExactContextTokens(session));
    const criticalK = Math.round((settings.data?.warnCriticalTokens ?? DEFAULT_CRITICAL_TOKENS) / 1000);
    const targets = (settings.data?.chain ?? []).filter(
      (entry) => providerIdOf(entry.provider) !== providerIdOf(current),
    );

    const styles = useMemo(
      () => ({
        box: { padding: 12, gap: 8, minWidth: 276 },
        title: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
        muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
        warn: { color: theme.colors.statusDanger, fontSize: 12 },
        session: {
          color: isCritical
            ? theme.colors.statusDanger
            : suggestNew
              ? theme.colors.statusWarning
              : theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600" as const,
        },
        compactButton: {
          gap: 2,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 8,
          alignItems: "center" as const,
          backgroundColor: theme.colors.accent,
          opacity: compactGuard.ok ? 1 : 0.5,
        },
        compactSubtext: {
          color: theme.colors.accentForeground,
          fontSize: 11,
          opacity: 0.88,
          textAlign: "center" as const,
        },
        sameButton: {
          gap: 2,
          paddingHorizontal: 12,
          paddingVertical: 9,
          borderRadius: 8,
          alignItems: "center" as const,
          backgroundColor: theme.colors.surface1,
          borderWidth: suggestNew ? 2 : 1,
          borderColor: isCritical
            ? theme.colors.statusDanger
            : suggestNew
              ? theme.colors.statusWarning
              : theme.colors.border,
        },
        sameButtonText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600" as const,
        },
        sameSubtext: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          textAlign: "center" as const,
        },
        row: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 8,
          padding: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        rowText: { flex: 1, gap: 2 },
        progressRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
        },
        button: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.colors.accent },
        buttonText: { color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" as const },
      }),
      [theme, suggestNew, isCritical, compactGuard.ok],
    );

    const compactInPlace = async () => {
      if (!compactGuard.ok) {
        setError(compactGuard.message);
        toast.show(compactGuard.message, { variant: "warning" });
        return;
      }
      setBusy("compact");
      setError(null);
      try {
        const result = await compactAgentContext({
          paseo,
          agentId,
          status: agent?.status,
          locale,
        });
        if (!result.ok) {
          setError(result.message);
          toast.show(result.message, { variant: result.blocked ? "warning" : "error" });
          return;
        }
        void queryClient.invalidateQueries({ queryKey: ["continuity-plus-session-health", agentId] });
        liveUsageStore?.refreshHealth?.(agentId);
        toast.show(result.message, { variant: "success" });
        close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        toast.error(msg);
      } finally {
        setBusy(null);
      }
    };

    const move = async (provider: string) => {
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      setBusy(provider);
      setError(null);
      try {
        const result = await runManualFailoverAndWait({
          input: { agentId, targetProvider: provider, handoff: "file" },
          start: failover,
          pollStatus: readFailoverStatus,
          signal: controller.signal,
        });
        if (!result || controller.signal.aborted) return;
        if (result.status !== "created") {
          setError(result.message);
          return;
        }
        onSwitched({ workspaceId, agentId: result.newAgentId ?? agentId });
        if (result.newAgentId) requestAgentJump(result.newAgentId);
        close();
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!controller.signal.aborted) {
          setBusy(null);
        }
      }
    };

    const compactSame = async () => {
      if (!current) return;
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      setBusy("same");
      setError(null);
      try {
        const result = await runManualFailoverAndWait({
          input: {
            agentId,
            targetProvider: providerIdOf(current),
            sameProvider: true,
            handoff: "file",
          },
          start: failover,
          pollStatus: readFailoverStatus,
          signal: controller.signal,
        });
        if (!result || controller.signal.aborted) return;
        if (result.status !== "created" || !result.newAgentId) {
          setError(result.message);
          return;
        }
        onSwitched({ workspaceId, agentId: result.newAgentId });
        requestAgentJump(result.newAgentId);
        close();
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!controller.signal.aborted) {
          setBusy(null);
        }
      }
    };

    return (
      <View style={styles.box}>
        <Text style={styles.session}>
          {health.data && session
            ? `${isCritical ? "🔴 " : suggestNew ? "⚠ " : ""}${t(locale, "popover.sessionSummary", {
                turns: session.turnCount,
                tokens: formatContextTokens(session, locale),
                idle: formatIdleDuration(session.lastTurnEndedAt, now, locale),
              })}`
            : session && hasExactTokens
              ? `${isCritical ? "🔴 " : suggestNew ? "⚠ " : ""}${t(locale, "popover.sessionContextOnly", {
                  tokens: formatContextTokens(session, locale),
                })}`
              : health.isPending
                ? t(locale, "popover.readingSize")
                : t(locale, "popover.sizeUnavailable")}
        </Text>
        {isCritical ? (
          <Text style={styles.warn}>
            {t(locale, hasExactTokens ? "popover.criticalWarnExact" : "popover.criticalWarnEst", {
              criticalK,
            })}
          </Text>
        ) : suggestNew ? (
          <Text style={styles.warn}>{t(locale, "popover.suggestNewWarn")}</Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(locale, "popover.compactBtn")}
          disabled={busy !== null || !compactGuard.ok}
          style={styles.compactButton}
          onPress={() => void compactInPlace()}
        >
          {busy === "compact" ? (
            <ActivityIndicator size="small" color={theme.colors.accentForeground} />
          ) : (
            <>
              <Text style={styles.buttonText}>{t(locale, "popover.compactBtn")}</Text>
              <Text style={styles.compactSubtext}>{t(locale, "popover.compactSubtext")}</Text>
            </>
          )}
        </Pressable>
        {!compactGuard.ok ? (
          <Text style={styles.muted}>{compactGuard.message}</Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(locale, "popover.sameBtn")}
          disabled={busy !== null || !current}
          style={styles.sameButton}
          onPress={() => void compactSame()}
        >
          {busy === "same" ? (
            <ActivityIndicator size="small" color={theme.colors.foreground} />
          ) : (
            <>
              <Text style={styles.sameButtonText}>{t(locale, "popover.sameBtn")}</Text>
              <Text style={styles.sameSubtext}>{t(locale, "popover.sameSubtext")}</Text>
            </>
          )}
        </Pressable>
        <Text style={styles.title}>
          {currentQuota
            ? t(locale, "popover.quotaLeft", {
                provider: currentLabel,
                pct: formatPct(currentQuota.remainingPct),
                window: currentQuota.windowLabel,
              })
            : t(locale, "popover.quotaUnknown", { provider: currentLabel })}
        </Text>
        {low ? (
          <Text style={styles.warn}>{t(locale, "popover.lowQuotaWarn")}</Text>
        ) : null}
        {running ? (
          <Text style={styles.muted}>{t(locale, "popover.runningHint")}</Text>
        ) : null}
        {settings.isPending ? <ActivityIndicator size="small" color={theme.colors.accent} /> : null}
        {targets.length === 0 && settings.data ? (
          <Text style={styles.muted}>{t(locale, "popover.noOtherProvider")}</Text>
        ) : null}
        {targets.map((entry) => {
          const { badge, label } = providerBadge(entry.provider, entry.model);
          const quota = summarizeQuota(usage.data ?? [], entry.provider, entry.model);
          return (
            <View key={entry.provider} style={styles.row}>
              <Text style={styles.title}>{badge}</Text>
              <View style={styles.rowText}>
                <Text style={styles.title}>{label}</Text>
                <Text style={styles.muted}>
                  {quota
                    ? t(locale, "popover.targetQuotaLeft", {
                        pct: formatPct(quota.remainingPct),
                        window: quota.windowLabel,
                      })
                    : t(locale, "popover.targetQuotaUnknown")}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                disabled={busy !== null}
                style={styles.button}
                onPress={() => void move(entry.provider)}
              >
                {busy === entry.provider ? (
                  <ActivityIndicator size="small" color={theme.colors.accentForeground} />
                ) : (
                  <Text style={styles.buttonText}>{t(locale, "popover.compactAndMove")}</Text>
                )}
              </Pressable>
            </View>
          );
        })}
        {busy !== null && busy !== "compact" ? (
          <View style={styles.progressRow}>
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={styles.muted}>{t(locale, "popover.handoffInProgress")}</Text>
          </View>
        ) : null}
        {error ? <Text style={styles.warn}>{error}</Text> : null}
      </View>
    );
  }
}
