import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { sessionNeedsNewChat, sessionWarning } from "../shared/session-health";
import { fetchAgentContextUsage, loadTimeline, sessionHealthFromTimeline } from "./failover";
import {
  COMPACT_SUMMARY_BASELINE_CHARS,
  USE_V2_TIMELINE_CHARS,
  appendShadowHealthLog,
  buildShadowHealthEntry,
  charsBreakdown,
  estimateTimelineCharsLegacy,
  estimateTimelineCharsV2,
  healthFromLoaded,
  isRawBase64Blob,
  latestTimestampMs,
  measureTimeline,
  sliceAfterLastCompaction,
} from "./session-health";
import { ContinuityState } from "./state";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const user = (text: string): AgentTimelineItem => ({ type: "user_message", text });
const assistant = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });

describe("timeline measurement", () => {
  it("counts user turns and the characters that would be resent", () => {
    const timeline: AgentTimelineItem[] = [
      user("hello"),
      assistant("x".repeat(20)),
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { command: "y".repeat(30) }, output: null },
      },
    ];
    const measured = measureTimeline(timeline);
    expect(measured.turnCount).toBe(1);
    expect(measured.timelineChars).toBeGreaterThan(20 + 30);
  });

  it("stays under every warning when the chat is still small and fresh", () => {
    const now = Date.parse("2026-11-27T08:00:00.000Z");
    const health = healthFromLoaded([user("hi"), assistant("ok")], now);
    expect(health.turnCount).toBe(1);
    expect(health.timelineChars).toBe(4);
    expect(sessionNeedsNewChat(sessionWarning(health, DEFAULT_SETTINGS, now))).toBe(false);
  });

  it("reads the latest parseable entry time and ignores garbage", () => {
    expect(latestTimestampMs([])).toBeNull();
    expect(latestTimestampMs([{ timestamp: "nope" }, {}])).toBeNull();
    const later = "2026-11-27T01:02:00.000Z";
    expect(
      latestTimestampMs([{ timestamp: "2026-11-27T00:00:00.000Z" }, { timestamp: later }, { timestamp: 10 }]),
    ).toBe(Date.parse(later));
  });

  it("rebuilds health from a canonical timeline when memory was lost", async () => {
    const paseo = {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                { item: user("one"), timestamp: "2026-11-27T00:00:00.000Z" },
                { item: assistant("aaaa"), timestamp: "not-a-date" },
                { item: user("two"), timestamp: "2026-11-27T01:02:00.000Z" },
              ],
            }),
          },
        }),
      },
    };
    const loaded = await loadTimeline(paseo, "agent-1");
    expect(sessionHealthFromTimeline(loaded)).toEqual({
      lastTurnEndedAt: Date.parse("2026-11-27T01:02:00.000Z"),
      turnCount: 2,
      timelineChars: "one".length + "aaaa".length + "two".length,
    });

    const blank = await loadTimeline(
      {
        agents: {
          ref: () => ({
            timeline: {
              refetch: async () => ({ entries: [{ item: user("only") }] }),
            },
          }),
        },
      },
      "agent-2",
    );
    expect(sessionHealthFromTimeline(blank).lastTurnEndedAt).toBeNull();
    expect(sessionHealthFromTimeline(blank).turnCount).toBe(1);
  });

  it("resets fallback turn and char counters after a completed compaction event", () => {
    const hugeOld = "a".repeat(1_200_000);
    const timeline: AgentTimelineItem[] = [
      user("turn-1"),
      assistant(hugeOld),
      user("turn-2"),
      { type: "compaction", status: "completed", trigger: "manual", preTokens: 330_000 },
      user("after-compact"),
      assistant("short reply"),
    ];

    const sliced = sliceAfterLastCompaction(timeline);
    expect(sliced.compacted).toBe(true);
    expect(sliced.items).toHaveLength(2);

    const measured = measureTimeline(timeline);
    expect(measured).toEqual({
      turnCount: 1,
      timelineChars: COMPACT_SUMMARY_BASELINE_CHARS + "after-compact".length + "short reply".length,
      compacted: true,
    });

    const now = Date.parse("2026-11-27T08:00:00.000Z");
    const warning = sessionWarning(healthFromLoaded(timeline, now), DEFAULT_SETTINGS, now);
    expect(warning.critical).toBe(false);
    expect(warning.size).toBe(false);
    expect(sessionNeedsNewChat(warning)).toBe(false);
  });

  it("ignores in-progress compaction(loading) items", () => {
    const hugeOld = "b".repeat(200_000);
    const timeline: AgentTimelineItem[] = [
      user("turn-1"),
      assistant(hugeOld),
      { type: "compaction", status: "loading", trigger: "auto" },
    ];
    const measured = measureTimeline(timeline);
    expect(measured.compacted).toBeUndefined();
    expect(measured.turnCount).toBe(1);
    expect(measured.timelineChars).toBeGreaterThan(200_000);
  });

  it("resets fallback counters after a /compact user command when no error follows in that turn", () => {
    const hugeOld = "c".repeat(1_200_000);
    const timeline: AgentTimelineItem[] = [
      user("old-1"),
      assistant(hugeOld),
      user("old-2"),
      assistant("old reply"),
      user("  /compact focus on recent edits  "),
      assistant("Compacted context."),
      user("next question"),
      assistant("next answer"),
    ];

    const measured = measureTimeline(timeline);
    expect(measured.compacted).toBe(true);
    expect(measured.turnCount).toBe(1);
    expect(measured.timelineChars).toBe(
      COMPACT_SUMMARY_BASELINE_CHARS +
        "Compacted context.".length +
        "next question".length +
        "next answer".length,
    );
  });

  it("does NOT reset counters when /compact is immediately followed by an error in the same turn", () => {
    const hugeOld = "d".repeat(200_000);
    const timeline: AgentTimelineItem[] = [
      user("old-1"),
      assistant(hugeOld),
      user("/compact"),
      { type: "error", message: "compaction failed" },
      user("follow-up"),
      assistant("ok"),
    ];

    const measured = measureTimeline(timeline);
    expect(measured.compacted).toBeUndefined();
    expect(measured.turnCount).toBe(3);
    expect(measured.timelineChars).toBeGreaterThan(200_000);
  });

  it("falls back to an earlier valid compaction boundary if a later /compact fails with an error", () => {
    const hugeOld = "e".repeat(900_000);
    const timeline: AgentTimelineItem[] = [
      user("ancient"),
      assistant(hugeOld),
      { type: "compaction", status: "completed", trigger: "auto" },
      user("mid-turn"),
      assistant("mid-reply"),
      user("/compact"),
      { type: "error", message: "compact unavailable" },
    ];

    const measured = measureTimeline(timeline);
    expect(measured.compacted).toBe(true);
    expect(measured.turnCount).toBe(2);
    expect(measured.timelineChars).toBeLessThan(40_000);
  });

  it("fetches authoritative host context usage and merges it into sessionHealthFromTimeline", async () => {
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              lastUsage: {
                inputTokens: 12_000,
                contextWindowUsedTokens: 84_000,
                contextWindowMaxTokens: 1_000_000,
              },
            },
          }),
        }),
      },
    };
    const usage = await fetchAgentContextUsage(paseo, "agent-1");
    expect(usage).toEqual({ contextTokens: 84_000, contextMaxTokens: 1_000_000 });

    const health = sessionHealthFromTimeline(
      { items: [user("one"), assistant("x".repeat(1_000_000))], lastTimestampMs: 1_700_000_000_000 },
      usage,
    );
    expect(health.contextTokens).toBe(84_000);
    expect(health.contextMaxTokens).toBe(1_000_000);
  });

  it("remembers a session until the process drops it", () => {
    const state = new ContinuityState();
    expect(state.session("a")).toBeNull();
    state.recordSession("a", { lastTurnEndedAt: 10, turnCount: 2, timelineChars: 40 });
    expect(state.session("a")).toEqual({ lastTurnEndedAt: 10, turnCount: 2, timelineChars: 40 });
  });

  it("caches session health failures with TTL and clears them once a session succeeds", () => {
    let clock = 1_000;
    const state = new ContinuityState(() => clock);
    expect(state.isSessionFailed("agent-fail-1")).toBe(false);

    state.recordSessionFailure("agent-fail-1", 60_000);
    expect(state.isSessionFailed("agent-fail-1")).toBe(true);

    clock += 59_999;
    expect(state.isSessionFailed("agent-fail-1")).toBe(true);

    clock += 1;
    expect(state.isSessionFailed("agent-fail-1")).toBe(false);

    state.recordSessionFailure("agent-fail-1", 60_000);
    expect(state.isSessionFailed("agent-fail-1")).toBe(true);
    state.recordSession("agent-fail-1", { lastTurnEndedAt: clock, turnCount: 1, timelineChars: 12 });
    expect(state.isSessionFailed("agent-fail-1")).toBe(false);
  });
});

function fakeHighEntropyBase64(length: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[(i * 7 + (i >> 3) * 13) % alphabet.length];
  }
  return out;
}

describe("charsBreakdown and v2 anti-bloat / anti-underreport", () => {
  it("stays in shadow mode until real-session comparison completes", () => {
    expect(USE_V2_TIMELINE_CHARS).toBe(false);
  });

  it("splits legacy and v2 counts by item type and tool detail type", () => {
    const oldStr = "const a = 1;\n".repeat(100);
    const newStr = "const a = 2;\n".repeat(100);
    const diff = `--- a/x.ts\n+++ b/x.ts\n-${oldStr}+${newStr}`;
    const imgBase64 = fakeHighEntropyBase64(120_000);

    const timeline: AgentTimelineItem[] = [
      user("please inspect and edit"),
      { type: "reasoning", text: "thinking ".repeat(500) },
      {
        type: "tool_call",
        callId: "e1",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "src/x.ts", oldString: oldStr, newString: newStr, unifiedDiff: diff },
      },
      {
        type: "tool_call",
        callId: "r1",
        name: "read_file",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "img.jpg", content: `data:image/jpeg;base64,${imgBase64}` },
      },
      {
        type: "tool_call",
        callId: "s1",
        name: "invoke_subagent",
        status: "completed",
        error: null,
        detail: { type: "sub_agent", subAgentType: "research", description: "audit", log: "L".repeat(50_000) },
      },
      {
        type: "tool_call",
        callId: "u1",
        name: "mcp_apply",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { nested: JSON.stringify({ code: 'line1\n"quoted"\n\\path\\file' }) },
          output: 'ok\n"done"',
        },
      },
      assistant("done"),
    ];

    const bd = charsBreakdown(timeline);
    expect(bd.legacyTotal).toBe(estimateTimelineCharsLegacy(timeline));
    expect(bd.v2Total).toBe(estimateTimelineCharsV2(timeline));
    expect(bd.base64Blocks).toBe(1);

    // Reasoning count must NEVER drop in v2.
    expect(bd.byItemType.reasoning?.v2).toBe(bd.byItemType.reasoning?.legacy);
    expect(bd.byItemType.reasoning?.v2).toBe("thinking ".repeat(500).length);

    // Edit no longer triple-counts unifiedDiff when oldString/newString are present.
    expect(bd.byToolDetailType.edit!.v2).toBe("edit_file".length + "src/x.ts".length + oldStr.length + newStr.length);
    expect(bd.byToolDetailType.edit!.v2).toBeLessThan(bd.byToolDetailType.edit!.legacy);

    // Base64 image collapses from ~120k to ~6k.
    expect(bd.byToolDetailType.read!.v2).toBe("read_file".length + "img.jpg".length + 6_000);
    expect(bd.byToolDetailType.read!.legacy).toBeGreaterThan(120_000);

    // Sub-agent only counts description + 4k tail of log.
    expect(bd.byToolDetailType.sub_agent!.v2).toBe(
      "invoke_subagent".length + "research".length + "audit".length + 4_000,
    );
    expect(bd.byToolDetailType.sub_agent!.legacy).toBeGreaterThan(50_000);

    // Unknown tool walks strings instead of JSON.stringify escaping inflation.
    expect(bd.byToolDetailType.unknown!.v2).toBeLessThan(bd.byToolDetailType.unknown!.legacy);
  });

  it("falls back to unifiedDiff on edit when oldString and newString are missing", () => {
    const diff = "@@ -1 +1 @@\n-old\n+new";
    const timeline: AgentTimelineItem[] = [
      {
        type: "tool_call",
        callId: "e2",
        name: "edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "a.ts", unifiedDiff: diff },
      },
    ];
    expect(estimateTimelineCharsV2(timeline)).toBe("edit".length + "a.ts".length + diff.length);
  });

  it("anti-underreport regression: 30 reads of 10k text files MUST exceed 120k", () => {
    const plainText = "export function hello(name: string) { return `hi ${name}`; }\n".repeat(170);
    expect(plainText.length).toBeGreaterThanOrEqual(10_000);
    const timeline: AgentTimelineItem[] = Array.from({ length: 30 }, (_, i) => ({
      type: "tool_call" as const,
      callId: `r-${i}`,
      name: "read_file",
      status: "completed" as const,
      error: null,
      detail: { type: "read" as const, filePath: `src/file-${i}.ts`, content: plainText },
    }));
    const v2 = estimateTimelineCharsV2(timeline);
    expect(v2).toBeGreaterThan(300_000);
    expect(v2).toBeGreaterThan(DEFAULT_SETTINGS.warnTimelineChars);
  });

  it("does not fall back to unifiedDiff when oldString/newString are present as empty strings", () => {
    const diff = "@@ -1 +1 @@\n-huge\n+diff".repeat(50);
    const timeline: AgentTimelineItem[] = [
      {
        type: "tool_call",
        callId: "e-empty",
        name: "edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "a.ts", oldString: "", newString: "", unifiedDiff: diff },
      },
    ];
    expect(estimateTimelineCharsV2(timeline)).toBe("edit".length + "a.ts".length);
  });

  it("does not misclassify repeated characters, fake-prefix blobs, or prose after data URIs", () => {
    expect(isRawBase64Blob("x".repeat(10_000))).toBe(false);
    expect(isRawBase64Blob("abcdef0123456789".repeat(300))).toBe(false);
    // High-entropy prefix followed by repeated padding must NOT trigger raw base64 detection.
    expect(isRawBase64Blob(fakeHighEntropyBase64(600) + "A".repeat(3_000))).toBe(false);
    expect(isRawBase64Blob(fakeHighEntropyBase64(3_000))).toBe(true);

    // Space-separated prose after a data-URI image must still be counted normally.
    const img = `data:image/png;base64,${fakeHighEntropyBase64(2_500)}`;
    const prose = " Important trailing summary after image";
    const timeline: AgentTimelineItem[] = [assistant(`${img}${prose}`)];
    expect(estimateTimelineCharsV2(timeline)).toBe(6_000 + prose.length);
  });

  it("writes shadow comparison entries sequentially without concurrent races", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-shadow-"));
    tempDirs.push(cwd);
    const entries = Array.from({ length: 5 }, (_, i) =>
      buildShadowHealthEntry(`agent-shadow-${i}`, [user("hi"), assistant("hello")], 1_700_000_000_000 + i * 1_000),
    );
    const paths = await Promise.all(entries.map((entry) => appendShadowHealthLog(cwd, entry)));
    expect(paths[0]!.replace(/\\/g, "/")).toContain("/.paseo/continuity-plus/shadow-health.jsonl");
    const raw = await readFile(paths[0]!, "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(5);
    const parsed0 = JSON.parse(lines[0]!) as (typeof entries)[0];
    expect(parsed0.agentId).toBe("agent-shadow-0");
    expect(parsed0.legacyChars).toBe(7);
    expect(parsed0.v2Chars).toBe(7);
    expect(parsed0.estTokensV2).toBe(2);
  });

  it("handles sub_agent and worktree_setup items with missing log gracefully", () => {
    const timeline: AgentTimelineItem[] = [
      {
        type: "tool_call",
        callId: "sa-no-log",
        name: "sub",
        status: "completed",
        error: null,
        detail: { type: "sub_agent", description: "desc" } as unknown as Extract<
          AgentTimelineItem,
          { type: "tool_call" }
        >["detail"],
      },
      {
        type: "tool_call",
        callId: "wt-no-log",
        name: "wt",
        status: "completed",
        error: null,
        detail: { type: "worktree_setup", worktreePath: "/wt", branchName: "main", commands: [] } as unknown as Extract<
          AgentTimelineItem,
          { type: "tool_call" }
        >["detail"],
      },
    ];
    expect(() => estimateTimelineCharsV2(timeline)).not.toThrow();
    expect(estimateTimelineCharsV2(timeline)).toBeGreaterThan(0);
  });
});
