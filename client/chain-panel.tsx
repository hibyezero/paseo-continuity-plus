import { type PluginAgentPanelProps, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import { failoverNowRpc, getFailoverStatusRpc } from "../shared/contracts";
import { t } from "../shared/i18n";
import { LABEL, providerBadge } from "../shared/labels";
import { subscribeAgentJump } from "./agent-jump";
import { useLocale } from "./locale-store";
import { runManualFailoverAndWait } from "./wait-failover";

interface ChainRow {
  id: string;
  title: string;
  provider: string;
  model: string | null;
  sequence: number;
  createdAt: string;
  archived: boolean;
}

export function ChainPanel({ agentId, theme, layout, navigation }: PluginAgentPanelProps) {
  const paseo = usePaseo();
  const locale = useLocale();
  const rpc = useRpc(failoverNowRpc);
  const readFailoverStatus = useRpc(getFailoverStatusRpc);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [agentId]);

  useEffect(() => {
    return subscribeAgentJump((nextAgentId) => {
      navigation?.openAgent({ agentId: nextAgentId });
    });
  }, [navigation]);

  const chain = useQuery({
    queryKey: ["continuity-plus-chain", agentId],
    refetchInterval: 10_000,
    queryFn: async (): Promise<ChainRow[]> => {
      const self = await paseo.agents.ref(agentId).refresh();
      const chainId = self?.agent.labels[LABEL.chainId] ?? agentId;
      const [root, members] = await Promise.all([
        paseo.agents.ref(chainId).refresh().catch(() => null),
        paseo.agents.list({
          filter: { labels: { [LABEL.chainId]: chainId }, includeArchived: true },
          page: { limit: 100 },
        }),
      ]);
      const agents = [
        ...(root ? [root.agent] : []),
        ...members.entries.map((entry) => entry.agent).filter((agent) => agent.id !== chainId),
      ];
      return agents
        .map((agent) => ({
          id: agent.id,
          title: agent.title ?? agent.id.slice(0, 8),
          provider: agent.provider,
          model: agent.model ?? null,
          sequence: Number(agent.labels[LABEL.sequence] ?? 0) || 0,
          createdAt: agent.createdAt,
          archived: Boolean(agent.archivedAt),
        }))
        .sort((a, b) => a.sequence - b.sequence || a.createdAt.localeCompare(b.createdAt));
    },
  });

  const handleSwitch = async () => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setSwitching(true);
    setSwitchError(null);
    try {
      const result = await runManualFailoverAndWait({
        input: { agentId },
        start: rpc,
        pollStatus: readFailoverStatus,
        signal: controller.signal,
      });
      if (!result || controller.signal.aborted) return;
      if (result.status === "created" && result.newAgentId && navigation) {
        navigation.openAgent({ agentId: result.newAgentId });
      } else if (result.status !== "created") {
        setSwitchError(result.message);
      }
    } catch (err: any) {
      if (!controller.signal.aborted) {
        setSwitchError(err?.message ?? String(err));
      }
    } finally {
      if (!controller.signal.aborted) {
        setSwitching(false);
      }
    }
  };

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 20, gap: 10 },
      heading: { color: theme.colors.foreground, fontSize: layout.compact ? 17 : 19, fontWeight: "600" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
      errorText: { color: theme.colors.statusDanger, fontSize: 12, flex: 1 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      current: { borderColor: theme.colors.accent },
      badge: { color: theme.colors.foreground, fontSize: 18, width: 22, textAlign: "center" as const },
      rowText: { flex: 1, gap: 2 },
      title: { color: theme.colors.foreground, fontSize: 14 },
      button: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.colors.accent },
      buttonText: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" as const },
      switchBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        marginVertical: 4,
      },
    }),
    [theme, layout.compact],
  );

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.heading}>{t(locale, "chainPanel.heading")}</Text>
      <View style={styles.switchBar}>
        <Pressable
          accessibilityRole="button"
          disabled={switching}
          style={styles.button}
          onPress={() => void handleSwitch()}
        >
          {switching ? (
            <ActivityIndicator size="small" color={theme.colors.accentForeground} />
          ) : (
            <Text style={styles.buttonText}>{t(locale, "chainPanel.switchNow")}</Text>
          )}
        </Pressable>
        {switching ? (
          <Text style={styles.muted}>{t(locale, "popover.handoffInProgress")}</Text>
        ) : null}
        {switchError ? <Text style={styles.errorText}>{switchError}</Text> : null}
      </View>
      {chain.isPending ? <Text style={styles.muted}>{t(locale, "common.loading")}</Text> : null}
      {chain.isError ? <Text style={styles.muted}>{String(chain.error)}</Text> : null}
      {chain.data && chain.data.length <= 1 ? (
        <Text style={styles.muted}>{t(locale, "chainPanel.empty")}</Text>
      ) : null}
      {chain.data?.map((row, index) => {
        const { badge, label } = providerBadge(row.provider, row.model);
        const isCurrent = row.id === agentId;
        return (
          <View key={row.id} style={isCurrent ? [styles.row, styles.current] : styles.row}>
            <Text style={styles.badge}>{badge}</Text>
            <View style={styles.rowText}>
              <Text style={styles.title} numberOfLines={2}>
                {row.title}
              </Text>
              <Text style={styles.muted}>
                {`${index + 1}. ${label}${row.model ? ` · ${row.model}` : ""}${isCurrent ? t(locale, "chainPanel.thisChat") : ""}${row.archived ? t(locale, "chainPanel.archived") : ""}`}
              </Text>
            </View>
            {!isCurrent && navigation ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t(locale, "chainPanel.openLabel", { title: row.title })}
                style={styles.button}
                onPress={() => navigation.openAgent({ agentId: row.id })}
              >
                <Text style={styles.buttonText}>{t(locale, "common.open")}</Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  );
}
