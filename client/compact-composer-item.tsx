import {
  type PluginComposer,
  type PluginComposerItemProps,
  type PluginComposerSelector,
  useAgent,
  useAgents,
  useComposer,
  useComposers,
  usePaseo,
} from "@getpaseo/plugin/client";
import { Action, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import {
  COMPACT_COMMAND,
  canCompactAgentStatus,
  compactAgentContext,
  resolveComposerAgentId,
} from "../shared/compact";
import { t, type Locale } from "../shared/i18n";
import { useLocale } from "./locale-store";

export interface CompactComposerItemDeps {
  resolveComposers(selector: PluginComposerSelector): readonly PluginComposer[];
  getActiveAgentIds(): readonly string[];
}

/**
 * Builds the minimalist composer toolbar action that compacts the active agent's
 * context in-place via `/compact` without opening the popover.
 */
export function createCompactComposerItem(deps: CompactComposerItemDeps) {
  function AgentScopedCompactAction({
    agentId,
    disabled,
    locale,
    onPress,
  }: {
    agentId: string;
    disabled: boolean;
    locale: Locale;
    onPress: (status: string | null) => Promise<void>;
  }) {
    const status = useAgent(agentId, (agent) => agent.status);
    const guard = canCompactAgentStatus(status, locale);
    const title = guard.ok
      ? t(locale, "compact.actionTitle")
      : guard.reason === "running"
        ? t(locale, "compact.actionRunning")
        : guard.reason === "initializing"
          ? t(locale, "compact.actionInitializing")
          : t(locale, "compact.actionClosed");
    return (
      <Action
        title={title}
        icon="Minimize2"
        disabled={disabled || !guard.ok}
        onPress={() => onPress(status ?? null)}
      />
    );
  }

  return function CompactComposerItem({ host }: PluginComposerItemProps) {
    const composer = useComposer();
    const paseo = usePaseo();
    const toast = useToast();
    const locale = useLocale();
    const agentRefs = useAgents();
    // Subscribe to focused composer changes so liveAgentId stays fresh as focus moves between panes.
    const focusedComposers = useComposers({ focused: true });
    const [busy, setBusy] = useState(false);

    const candidateAgentIds = useMemo(() => {
      const ids = new Set<string>(deps.getActiveAgentIds());
      for (const ref of agentRefs) {
        if (ref.hostId === host.id) ids.add(ref.id);
      }
      return Array.from(ids);
    }, [agentRefs, host.id]);

    const liveAgentId = useMemo(() => {
      if (composer.context !== "agent") return null;
      return resolveComposerAgentId({
        composer,
        candidateAgentIds,
        resolveComposerBySelector: (selector) =>
          "focused" in selector ? focusedComposers : deps.resolveComposers(selector),
      });
    }, [composer, candidateAgentIds, focusedComposers]);

    const triggerCompact = useCallback(
      async (knownStatus?: string | null) => {
        if (busy) return;
        setBusy(true);
        try {
          let targetAgentId = liveAgentId;
          if (!targetAgentId) {
            await composer.focus().catch(() => {});
            targetAgentId = resolveComposerAgentId({
              composer,
              candidateAgentIds,
              resolveComposerBySelector: deps.resolveComposers,
            });
          }

          if (!targetAgentId) {
            composer.setPrompt(COMPACT_COMMAND);
            await composer.focus().catch(() => {});
            toast.show(t(locale, "compact.insertedToast"), { variant: "info" });
            return;
          }

          const result = await compactAgentContext({
            paseo,
            agentId: targetAgentId,
            locale,
            ...(knownStatus !== undefined ? { status: knownStatus } : {}),
          });
          if (!result.ok) {
            toast.show(result.message, { variant: result.blocked ? "warning" : "error" });
            return;
          }
          toast.show(result.message, { variant: "success" });
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      },
      [busy, liveAgentId, composer, candidateAgentIds, paseo, toast, locale],
    );

    if (composer.context !== "agent") return null;

    if (liveAgentId) {
      return (
        <AgentScopedCompactAction
          agentId={liveAgentId}
          disabled={busy}
          locale={locale}
          onPress={(status) => triggerCompact(status)}
        />
      );
    }

    return (
      <Action
        title={t(locale, "compact.actionTitle")}
        icon="Minimize2"
        disabled={busy}
        onPress={() => triggerCompact()}
      />
    );
  };
}
