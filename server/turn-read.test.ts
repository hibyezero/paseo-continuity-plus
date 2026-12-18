import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { loadLatestTurn } from "./failover";
import {
  CHECKPOINT_EVERY_MS,
  CHECKPOINT_EVERY_TURNS,
  INCREMENTAL_MIN_CHARS,
  addTurnToHealth,
  needsFullTimeline,
  type TurnReadInput,
} from "./turn-read";

const big = { lastTurnEndedAt: 1, turnCount: 40, timelineChars: INCREMENTAL_MIN_CHARS + 1 };
const now = 1_800_000_000_000;
const base: TurnReadInput = {
  cached: big,
  measuredTurnId: "t-1",
  turnId: "t-2",
  outcomeKind: "completed",
  autoCheckpoint: true,
  lastCheckpoint: { at: now - 60_000, turnCount: 39 },
  now,
};

describe("needsFullTimeline", () => {
  it("reads only the latest turn for a large, already-measured session", () => {
    expect(needsFullTimeline(base)).toBe(false);
  });

  it("reads the full timeline without a trustworthy baseline", () => {
    expect(needsFullTimeline({ ...base, cached: null })).toBe(true);
    expect(needsFullTimeline({ ...base, measuredTurnId: null })).toBe(true);
    expect(needsFullTimeline({ ...base, turnId: null })).toBe(true);
  });

  it("keeps per-turn full reads for small sessions", () => {
    expect(needsFullTimeline({ ...base, cached: { ...big, timelineChars: 1_000 } })).toBe(true);
  });

  it("reads the full timeline when a checkpoint is due", () => {
    expect(needsFullTimeline({ ...base, outcomeKind: "failed" })).toBe(true);
    expect(needsFullTimeline({ ...base, lastCheckpoint: null })).toBe(true);
    expect(
      needsFullTimeline({ ...base, lastCheckpoint: { at: now, turnCount: 41 - CHECKPOINT_EVERY_TURNS } }),
    ).toBe(true);
    expect(
      needsFullTimeline({ ...base, lastCheckpoint: { at: now - CHECKPOINT_EVERY_MS, turnCount: 40 } }),
    ).toBe(true);
    expect(needsFullTimeline({ ...base, autoCheckpoint: false, lastCheckpoint: null })).toBe(false);
  });
});

describe("addTurnToHealth", () => {
  it("adds one turn's size and count", () => {
    const next = addTurnToHealth(
      big,
      [
        { type: "user_message", text: "hello" },
        { type: "assistant_message", text: "world" },
      ],
      now,
    );
    expect(next?.turnCount).toBe(41);
    expect(next?.timelineChars).toBeGreaterThan(big.timelineChars);
    expect(next?.lastTurnEndedAt).toBe(now);
  });

  it("asks for a full re-measure after a compaction", () => {
    expect(
      addTurnToHealth(big, [{ type: "user_message", text: "/compact" }, { type: "assistant_message", text: "ok" }], now),
    ).toBeNull();
  });
});

describe("loadLatestTurn", () => {
  const pageOf = (entries: Array<{ item: AgentTimelineItem; turnId?: string }>) => {
    const calls: unknown[] = [];
    const paseo = {
      agents: { ref: () => ({ timeline: { refetch: async (options: unknown) => (calls.push(options), { entries }) } }) },
    };
    return { paseo: paseo as never, calls };
  };

  it("returns the turn when tagged rows match the finished turn id", async () => {
    const { paseo, calls } = pageOf([
      { item: { type: "user_message", text: "go" } },
      { item: { type: "assistant_message", text: "Individual quota reached" }, turnId: "t-2" },
    ]);
    expect(await loadLatestTurn(paseo, "a", "t-2")).toHaveLength(2);
    expect(calls[0]).toMatchObject({ direction: "tail", limit: 1, wholeTurns: true });
  });

  it("rejects a page from a newer turn, an item-paged host, or an unknown turn id", async () => {
    const newer = pageOf([
      { item: { type: "user_message", text: "next" }, turnId: "t-3" },
      { item: { type: "assistant_message", text: "x" }, turnId: "t-3" },
    ]);
    expect(await loadLatestTurn(newer.paseo, "a", "t-2")).toBeNull();
    const itemPaged = pageOf([{ item: { type: "assistant_message", text: "x" }, turnId: "t-2" }]);
    expect(await loadLatestTurn(itemPaged.paseo, "a", "t-2")).toBeNull();
    const untagged = pageOf([{ item: { type: "user_message", text: "go" } }]);
    expect(await loadLatestTurn(untagged.paseo, "a", "t-2")).toBeNull();
    expect(await loadLatestTurn(untagged.paseo, "a", null)).toBeNull();
  });
});
