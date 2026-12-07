import { t, type Locale } from "./i18n";

/** Slash command sent to an agent to compact its in-place context window. */
export const COMPACT_COMMAND = "/compact";

export type CompactBlockReason = "running" | "closed" | "initializing";

export type CompactGuard =
  | { ok: true }
  | { ok: false; reason: CompactBlockReason; message: string };

export interface CompactAgentHandleLike {
  refresh(): Promise<{ agent: { status?: string | null } } | null>;
  send(text: string): Promise<void>;
}

export interface CompactPaseoLike {
  agents: {
    ref(agentId: string): CompactAgentHandleLike;
  };
}

export type CompactResult =
  | { ok: true; message: string }
  | { ok: false; blocked?: CompactBlockReason; message: string };

export interface ComposerSnapshotLike {
  readonly context: "agent" | "draft" | "new-workspace";
  readonly prompt: string;
  readonly agent: {
    readonly provider: string | null;
    readonly model: string | null;
    readonly mode: string | null;
    readonly thinking: string | null;
  };
}

export type ComposerSelectorLike = { agentId: string } | { focused: true };

/** Checks whether an agent status allows sending `/compact` safely without colliding with an active turn. */
export function canCompactAgentStatus(
  status: string | null | undefined,
  locale: Locale = "en",
): CompactGuard {
  if (status === "running") {
    return {
      ok: false,
      reason: "running",
      message: t(locale, "compact.errRunning"),
    };
  }
  if (status === "initializing") {
    return {
      ok: false,
      reason: "initializing",
      message: t(locale, "compact.errInitializing"),
    };
  }
  if (status === "closed") {
    return {
      ok: false,
      reason: "closed",
      message: t(locale, "compact.errClosed"),
    };
  }
  return { ok: true };
}

/**
 * Sends `/compact` to the given agent in-place via `paseo.agents.ref(agentId).send("/compact")`.
 * Refuses to collide when the agent is running, initializing, or closed.
 */
export async function compactAgentContext(input: {
  paseo: CompactPaseoLike;
  agentId: string;
  status?: string | null;
  locale?: Locale;
}): Promise<CompactResult> {
  const locale: Locale = input.locale ?? "en";
  const agentId = input.agentId.trim();
  if (!agentId) {
    return { ok: false, message: t(locale, "compact.errNoAgent") };
  }

  let effectiveStatus = input.status;
  const handle = input.paseo.agents.ref(agentId);

  if (effectiveStatus === undefined) {
    try {
      const refreshed = await handle.refresh();
      if (!refreshed) {
        return { ok: false, message: t(locale, "compact.errNotFound") };
      }
      effectiveStatus = refreshed.agent.status ?? null;
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const guard = canCompactAgentStatus(effectiveStatus, locale);
  if (!guard.ok) {
    return { ok: false, blocked: guard.reason, message: guard.message };
  }

  try {
    await handle.send(COMPACT_COMMAND);
    return {
      ok: true,
      message: t(locale, "compact.sentToast"),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Checks whether two composer snapshots describe the same visible draft + agent configuration. */
export function composerMatchesSnapshot(
  left: ComposerSnapshotLike,
  right: ComposerSnapshotLike,
): boolean {
  return (
    left.context === right.context &&
    left.prompt === right.prompt &&
    left.agent.provider === right.agent.provider &&
    left.agent.model === right.agent.model &&
    left.agent.mode === right.agent.mode &&
    left.agent.thinking === right.agent.thinking
  );
}

/**
 * Resolves the exact `agentId` for a composer item using Paseo's public `composers(selector)` API.
 *
 * 1. When a focused agent composer exists and matches the clicked composer's fields, match by
 *    object identity against `resolveComposerBySelector({ agentId })` (Paseo caches the same
 *    `PluginComposer` instance per agent state in `pluginComposersSource`).
 * 2. Otherwise, if exactly one candidate agent matches the composer's fields, return it.
 * 3. When ambiguous (e.g. unfocused split pane with identical provider/model/prompt), return null
 *    so the caller degrades safely instead of compacting the wrong chat.
 */
export function resolveComposerAgentId(input: {
  composer: ComposerSnapshotLike;
  candidateAgentIds: Iterable<string>;
  resolveComposerBySelector: (selector: ComposerSelectorLike) => readonly ComposerSnapshotLike[];
}): string | null {
  if (input.composer.context !== "agent") return null;

  const candidates = Array.from(new Set(input.candidateAgentIds)).filter(Boolean);
  if (candidates.length === 0) return null;

  const focused = input.resolveComposerBySelector({ focused: true })[0] ?? null;
  if (focused && composerMatchesSnapshot(input.composer, focused)) {
    for (const agentId of candidates) {
      const resolved = input.resolveComposerBySelector({ agentId })[0];
      if (resolved === focused) {
        return agentId;
      }
    }
  }

  const matchedByFields: string[] = [];
  for (const agentId of candidates) {
    const resolved = input.resolveComposerBySelector({ agentId })[0];
    if (resolved && composerMatchesSnapshot(input.composer, resolved)) {
      matchedByFields.push(agentId);
      if (matchedByFields.length > 1) return null;
    }
  }
  return matchedByFields.length === 1 ? matchedByFields[0]! : null;
}
