import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { ChainPanel } from "./client/chain-panel";
import { createCompactComposerItem } from "./client/compact-composer-item";
import {
  getActiveLocale,
  resetLocaleStore,
  setHostLocaleGetter,
  setLanguageSetting,
  subscribeLocale,
} from "./client/locale-store";
import { SettingsScreen } from "./client/settings-screen";
import { createPillPopover, type LiveUsageStore } from "./client/pill-popover";
import { TransitionCard } from "./client/transition-card";
import { runManualFailoverAndWait } from "./client/wait-failover";
import {
  TRANSITION_KIND,
  TRANSITION_VERSION,
  TransitionCardSchema,
  failoverNowRpc,
  getFailoverStatusRpc,
  getSessionHealthRpc,
  getSettingsRpc,
  type SessionHealth,
} from "./shared/contracts";
import { t } from "./shared/i18n";
import { providerBadge } from "./shared/labels";
import type { ContinuitySettings } from "./shared/settings";
import {
  DEFAULT_CRITICAL_TOKENS,
  extractContextUsage,
  formatContextTokens,
  overlayContextUsage,
  sessionWarnLabel,
  sessionWarning,
  type ContextUsage,
} from "./shared/session-health";
import { formatPct, isLowQuota, summarizeQuota, type UsageProvider } from "./shared/usage";

export default function contribute(client: PluginClientContext) {
  setHostLocaleGetter(() => client.i18n?.locale);
  const lifetime = new AbortController();

  client.addTimelineRenderer({
    kind: TRANSITION_KIND,
    version: TRANSITION_VERSION,
    schema: TransitionCardSchema,
    Component: TransitionCard,
  });

  client.addWorkspacePanel({
    id: "continuity-plus-chain",
    title: "Continuity Plus chain",
    icon: "Link",
    context: "agent",
    Component: ChainPanel,
  });

  client.addSettingsScreen({
    id: "continuity-plus-settings",
    title: "Continuity Plus",
    icon: "Link",
    Component: SettingsScreen,
  });

  client.addCommandCenterItem({
    id: "continuity-plus-open-chain",
    title: "Continuity Plus: show chain",
    icon: "Link",
    keywords: ["continuity", "continuity-plus", "handoff", "provider", "fallback"],
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("continuity-plus-chain");
    },
  });

  client.addCommandCenterItem({
    id: "continuity-plus-failover-now",
    title: "Continuity Plus: switch to next provider now",
    icon: "ArrowRightLeft",
    keywords: ["continuity", "continuity-plus", "failover", "quota", "rate limit"],
    context: "agent",
    async onSelect({ agent, rpc, openPanel }) {
      const result = await runManualFailoverAndWait({
        input: { agentId: agent.id },
        start: (input) => rpc(failoverNowRpc, input),
        pollStatus: (input) => rpc(getFailoverStatusRpc, input),
        signal: lifetime.signal,
      });
      if (!result) return;
      if (result.status !== "created") throw new Error(result.message);
      openPanel("continuity-plus-chain");
    },
  });

  client.addCommandCenterItem({
    id: "continuity-plus-settings",
    title: "Continuity Plus: settings",
    icon: "Settings",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("continuity-plus-settings");
    },
  });

  client.addSlashCommand({
    name: "continuity-plus",
    description: "Continue this task on the next provider in the Continuity Plus chain",
    argumentHint: "",
    context: "agent",
    async onSubmit({ agent, rpc, openPanel }) {
      const result = await runManualFailoverAndWait({
        input: { agentId: agent.id },
        start: (input) => rpc(failoverNowRpc, input),
        pollStatus: (input) => rpc(getFailoverStatusRpc, input),
        signal: lifetime.signal,
      });
      if (!result) return;
      if (result.status !== "created") throw new Error(result.message);
      openPanel("continuity-plus-chain");
    },
  });

  // Composer pills & compact toolbar action management
  const pills = new Map<string, PluginButtonRegistration>();
  const agents = new Map<string, { provider: string; model: string | null; status?: string }>();
  const liveUsageByAgent = new Map<string, ContextUsage>();
  const liveUsageListeners = new Set<() => void>();

  const notifyLiveUsage = () => {
    for (const listener of liveUsageListeners) listener();
  };

  const updateLiveUsage = (agentId: string, rawLastUsage: unknown) => {
    const next = extractContextUsage(rawLastUsage);
    if (next.contextTokens === null && next.contextMaxTokens === null) return;
    const prev = liveUsageByAgent.get(agentId);
    if (
      prev &&
      prev.contextTokens === next.contextTokens &&
      prev.contextMaxTokens === next.contextMaxTokens
    ) {
      return;
    }
    liveUsageByAgent.set(agentId, next);
    notifyLiveUsage();
  };

  let cachedSettings: ContinuitySettings | null = null;
  let usage: UsageProvider[] = [];
  const healthByAgent = new Map<string, SessionHealth>();
  const healthRequested = new Set<string>();

  const pillPresentation = (agentId: string, provider: string, model: string | null) => {
    const locale = getActiveLocale();
    const settings = cachedSettings;
    const quota = summarizeQuota(usage, provider, model);
    const low = settings !== null && isLowQuota(quota, settings.warnAtRemainingPct);
    const health = overlayContextUsage(healthByAgent.get(agentId), liveUsageByAgent.get(agentId));
    const now = Date.now();
    const warning = settings && health ? sessionWarning(health, settings, now) : null;
    const warnText = warning && health ? sessionWarnLabel(health, warning, now, locale) : null;
    const critical = Boolean(warning?.critical);
    const criticalK = Math.round((settings?.warnCriticalTokens ?? DEFAULT_CRITICAL_TOKENS) / 1000);
    const currentTokens = health ? formatContextTokens(health, locale) : "";
    const name = providerBadge(provider, model).label;
    const quotaText = quota ? `${name} ${formatPct(quota.remainingPct)}` : null;
    return {
      visible: settings ? settings.enabled && settings.showComposerPill : true,
      title: critical
        ? t(locale, "pill.title.critical", { tokens: currentTokens, criticalK })
        : warnText
          ? t(locale, "pill.title.warn", { tokens: currentTokens })
          : currentTokens
            ? t(locale, "pill.title.normal", { tokens: currentTokens })
            : t(locale, "pill.title.default"),
      label: warnText
        ? `${critical ? "🔴" : "⚠"} ${quotaText ?? name} · ${warnText}`
        : quotaText
          ? `${low ? "⚠ " : ""}${quotaText}`
          : t(locale, "brand.pillFallback"),
    };
  };

  const refreshPills = () => {
    for (const [agentId, pill] of pills) {
      const agent = agents.get(agentId);
      if (agent) pill.update(pillPresentation(agentId, agent.provider, agent.model));
    }
  };
  const unsubscribeLocale = subscribeLocale(refreshPills);

  const refreshAgentHealth = (agentId: string) => {
    void client
      .rpc(getSessionHealthRpc, { agentId, allowFallback: false })
      .then((health) => {
        if (!health) return undefined;
        healthByAgent.set(agentId, health);
        const agent = agents.get(agentId);
        const pill = pills.get(agentId);
        if (agent && pill) pill.update(pillPresentation(agentId, agent.provider, agent.model));
        return undefined;
      })
      .catch(() => {});
  };

  const liveUsageStore: LiveUsageStore = {
    get: (agentId) => liveUsageByAgent.get(agentId) ?? null,
    subscribe: (listener) => {
      liveUsageListeners.add(listener);
      return () => {
        liveUsageListeners.delete(listener);
      };
    },
    refreshHealth: (agentId) => {
      refreshAgentHealth(agentId);
    },
  };

  const PillPopover = createPillPopover(
    ({ workspaceId, agentId }) => client.openPanel("continuity-plus-chain", { workspaceId, agentId }),
    liveUsageStore,
  );
  const removeCompactComposerItem = client.addComposerItem({
    id: "continuity-plus-compact-context",
    Component: createCompactComposerItem({
      resolveComposers: (selector) => client.composers(selector),
      getActiveAgentIds: () => Array.from(agents.keys()),
    }),
  });

  const pollHealth = () => {
    for (const agentId of agents.keys()) refreshAgentHealth(agentId);
  };

  const pollUsage = () => {
    client.paseo.providers
      .listUsage()
      .then((result) => {
        usage = result.providers;
        refreshPills();
        return undefined;
      })
      .catch(() => {});
  };

  const registerPill = (agent: {
    id: string;
    workspaceId?: string | null;
    provider: string;
    model?: string | null;
    status?: string;
    lastUsage?: unknown;
  }) => {
    if (lifetime.signal.aborted || !agent.workspaceId) return;
    const agentId = agent.id;
    const workspaceId = agent.workspaceId;
    const model = agent.model ?? null;
    const prev = agents.get(agentId);
    updateLiveUsage(agentId, agent.lastUsage);
    agents.set(agentId, { provider: agent.provider, model, status: agent.status });
    const existing = pills.get(agentId);
    if (existing) {
      existing.update(pillPresentation(agentId, agent.provider, model));
      if (prev?.status === "running" && agent.status && agent.status !== "running") {
        refreshAgentHealth(agentId);
      }
      return;
    }
    if (!healthRequested.has(agentId)) {
      healthRequested.add(agentId);
      refreshAgentHealth(agentId);
    }

    pills.set(
      agentId,
      client.addComposerPill({
        id: "continuity-plus-pill",
        workspaceId,
        agentId,
        button: {
          icon: "ArrowRightLeft",
          ...pillPresentation(agentId, agent.provider, model),
          behavior: { kind: "popover", Content: PillPopover },
        },
      }),
    );
  };

  const removeAllPills = () => {
    for (const pill of pills.values()) pill.remove();
    pills.clear();
    agents.clear();
    healthByAgent.clear();
    healthRequested.clear();
    if (liveUsageByAgent.size > 0) {
      liveUsageByAgent.clear();
      notifyLiveUsage();
    }
  };

  const pollSettings = () => {
    void client
      .rpc(getSettingsRpc, {})
      .then((settings) => {
        cachedSettings = settings;
        setLanguageSetting(settings.language);
        refreshPills();
        return undefined;
      })
      .catch(() => {});
  };

  const poll = () => {
    pollSettings();
    pollUsage();
    pollHealth();
  };
  poll();
  const usageTimer = setInterval(poll, 60_000);

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          removeAllPills();
          for (const { agent } of entries) registerPill(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") {
            registerPill(update.agent);
          } else if ("agentId" in update && typeof update.agentId === "string") {
            pills.get(update.agentId)?.remove();
            pills.delete(update.agentId);
            agents.delete(update.agentId);
            healthByAgent.delete(update.agentId);
            healthRequested.delete(update.agentId);
            if (liveUsageByAgent.delete(update.agentId)) notifyLiveUsage();
          }
        },
      });
      return undefined;
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("[continuity-plus] agent observation failed", error);
    });

  return () => {
    clearInterval(usageTimer);
    lifetime.abort();
    unsubscribeLocale();
    resetLocaleStore();
    removeCompactComposerItem();
    removeAllPills();
  };
}
