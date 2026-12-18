import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { SessionHealth } from "../shared/contracts";
import { countTurns, estimateTimelineChars, sliceAfterLastCompaction } from "./session-health";

/** Below this estimated size a full timeline read is cheap, so every turn keeps doing it. */
export const INCREMENTAL_MIN_CHARS = 200_000;
/** Large sessions still refresh their checkpoint (which needs the full timeline) this often. */
export const CHECKPOINT_EVERY_TURNS = 5;
export const CHECKPOINT_EVERY_MS = 10 * 60_000;

export interface CheckpointMark {
  at: number;
  turnCount: number;
}

export interface TurnReadInput {
  cached: SessionHealth | null;
  /** Turn id the cached measurement already includes; null when the cache came from elsewhere. */
  measuredTurnId: string | null;
  turnId: string | null;
  outcomeKind: string;
  autoCheckpoint: boolean;
  lastCheckpoint: CheckpointMark | null;
  now: number;
}

/** Whether this turn needs the whole timeline instead of just its own items. */
export function needsFullTimeline(input: TurnReadInput): boolean {
  const { cached } = input;
  if (!cached || !input.measuredTurnId || !input.turnId) return true;
  if (cached.timelineChars < INCREMENTAL_MIN_CHARS) return true;
  if (input.autoCheckpoint && checkpointDue(input, cached.turnCount + 1)) return true;
  return false;
}

function checkpointDue(input: TurnReadInput, nextTurnCount: number): boolean {
  if (input.outcomeKind === "failed") return true;
  const last = input.lastCheckpoint;
  if (!last) return true;
  return (
    nextTurnCount - last.turnCount >= CHECKPOINT_EVERY_TURNS || input.now - last.at >= CHECKPOINT_EVERY_MS
  );
}

/**
 * Adds one turn to a cached measurement. Returns null when the turn compacted the session,
 * because the size then has to be re-measured from the full timeline.
 */
export function addTurnToHealth(
  cached: SessionHealth,
  turn: readonly AgentTimelineItem[],
  now: number,
): Pick<SessionHealth, "lastTurnEndedAt" | "turnCount" | "timelineChars" | "compacted"> | null {
  if (sliceAfterLastCompaction(turn).compacted) return null;
  return {
    lastTurnEndedAt: now,
    turnCount: cached.turnCount + countTurns(turn),
    timelineChars: cached.timelineChars + estimateTimelineChars(turn),
    ...(cached.compacted ? { compacted: true } : {}),
  };
}
