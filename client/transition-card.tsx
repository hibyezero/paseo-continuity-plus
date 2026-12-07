import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  failoverNowRpc,
  getFailoverStatusRpc,
  type TransitionCard as CardData,
} from "../shared/contracts";
import { t, type MessageKey } from "../shared/i18n";
import { providerBadge } from "../shared/labels";
import { useLocale } from "./locale-store";
import { runManualFailoverAndWait } from "./wait-failover";

const REASON_KEY: Record<CardData["reason"], MessageKey> = {
  quota: "transition.reason.quota",
  rate_limit: "transition.reason.rate_limit",
  overloaded: "transition.reason.overloaded",
  manual: "transition.reason.manual",
};

export function TransitionCard(props: PluginTimelineItemProps<CardData>) {
  const { item, agentId, theme, layout } = props;
  const locale = useLocale();
  const nav = (props as any).navigation;
  const data = item.data;
  const from = providerBadge(data.fromProvider);
  const to = data.toProvider ? providerBadge(data.toProvider) : null;

  const rpc = useRpc(failoverNowRpc);
  const readFailoverStatus = useRpc(getFailoverStatusRpc);
  const [retrying, setRetrying] = useState(false);
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [agentId]);

  const canRetry =
    data.status === "exhausted" || data.status === "failed" || data.status === "halted";

  const handleRetry = async () => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setRetrying(true);
    setRetryMessage(null);
    try {
      const result = await runManualFailoverAndWait({
        input: { agentId },
        start: rpc,
        pollStatus: readFailoverStatus,
        signal: controller.signal,
      });
      if (!result || controller.signal.aborted) return;
      setRetryMessage(result.message);
      if (result.status === "created" && result.newAgentId && nav?.openAgent) {
        nav.openAgent({ agentId: result.newAgentId });
      }
    } catch (err: any) {
      if (!controller.signal.aborted) {
        setRetryMessage(err?.message ?? String(err));
      }
    } finally {
      if (!controller.signal.aborted) {
        setRetrying(false);
      }
    }
  };

  const tone =
    data.status === "created"
      ? theme.colors.statusSuccess
      : data.status === "creating"
        ? theme.colors.accent
        : data.status === "failed"
          ? theme.colors.statusDanger
          : theme.colors.statusWarning;

  const styles = useMemo(
    () => ({
      card: {
        marginVertical: 8,
        padding: layout.compact ? 10 : 12,
        gap: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderLeftWidth: 4,
        borderColor: theme.colors.border,
        borderLeftColor: tone,
        backgroundColor: theme.colors.surface1,
      },
      title: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      body: { color: theme.colors.foreground, fontSize: 13 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      buttonRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        marginTop: 4,
      },
      button: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        alignSelf: "flex-start" as const,
      },
      buttonText: {
        color: theme.colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [theme, layout.compact, tone],
  );

  const headline = (() => {
    switch (data.status) {
      case "creating":
        return t(locale, "transition.headline.creating", {
          from: `${from.badge} ${from.label}`,
          to: to ? `${to.badge} ${to.label}` : t(locale, "transition.fallbackLabel"),
        });
      case "created":
        return t(locale, "transition.headline.created", {
          target: data.toTitle ?? (to ? `${to.badge} ${to.label}` : t(locale, "transition.newAgentLabel")),
        });
      case "failed":
        return t(locale, "transition.headline.failed");
      case "exhausted":
        return t(locale, "transition.headline.exhausted");
      case "halted":
        return t(locale, "transition.headline.halted");
    }
  })();

  return (
    <View style={styles.card} accessibilityRole="summary">
      <Text style={styles.title}>{headline}</Text>
      <Text style={styles.body}>
        {t(locale, "transition.stoppedBody", {
          from: `${from.badge} ${from.label}`,
          reason: t(locale, REASON_KEY[data.reason]),
        })}
      </Text>
      {data.evidence ? <Text style={styles.muted}>{`“${data.evidence}”`}</Text> : null}
      {data.toAgentId ? (
        <Text style={styles.muted}>
          {t(locale, "transition.newAgentHint", { shortId: data.toAgentId.slice(0, 8) })}
        </Text>
      ) : null}
      {data.detail ? <Text style={styles.muted}>{data.detail}</Text> : null}

      {data.status === "created" && data.toAgentId && nav?.openAgent ? (
        <View style={styles.buttonRow}>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={() => nav.openAgent({ agentId: data.toAgentId! })}
          >
            <Text style={styles.buttonText}>{t(locale, "transition.openSuccessor")}</Text>
          </Pressable>
        </View>
      ) : null}

      {canRetry ? (
        <View style={styles.buttonRow}>
          <Pressable
            accessibilityRole="button"
            disabled={retrying}
            style={styles.button}
            onPress={() => void handleRetry()}
          >
            {retrying ? (
              <ActivityIndicator size="small" color={theme.colors.accentForeground} />
            ) : (
              <Text style={styles.buttonText}>{t(locale, "transition.retry")}</Text>
            )}
          </Pressable>
          {retryMessage ? <Text style={styles.muted}>{retryMessage}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}
