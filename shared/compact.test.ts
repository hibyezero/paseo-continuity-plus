import { describe, expect, it, vi } from "vitest";
import {
  COMPACT_COMMAND,
  canCompactAgentStatus,
  compactAgentContext,
  resolveComposerAgentId,
  type CompactPaseoLike,
  type ComposerSnapshotLike,
} from "./compact";

function makeSnapshot(overrides: Partial<ComposerSnapshotLike> = {}): ComposerSnapshotLike {
  return {
    context: "agent",
    prompt: "",
    agent: {
      provider: "antigravity",
      model: "gemini-2.5-pro",
      mode: "default",
      thinking: "high",
    },
    ...overrides,
  };
}

describe("canCompactAgentStatus", () => {
  it("allows idle, error, and missing statuses", () => {
    expect(canCompactAgentStatus("idle")).toEqual({ ok: true });
    expect(canCompactAgentStatus("error")).toEqual({ ok: true });
    expect(canCompactAgentStatus(null)).toEqual({ ok: true });
    expect(canCompactAgentStatus(undefined)).toEqual({ ok: true });
  });

  it("blocks running, initializing, and closed agents", () => {
    expect(canCompactAgentStatus("running")).toMatchObject({ ok: false, reason: "running" });
    expect(canCompactAgentStatus("initializing")).toMatchObject({ ok: false, reason: "initializing" });
    expect(canCompactAgentStatus("closed")).toMatchObject({ ok: false, reason: "closed" });
    expect(canCompactAgentStatus("running", "zh-CN")).toEqual({
      ok: false,
      reason: "running",
      message: "当前会话正在运行中，请等待本轮结束后再压缩上下文。",
    });
  });
});

describe("compactAgentContext", () => {
  it("sends /compact when the agent is idle", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();
    const paseo: CompactPaseoLike = {
      agents: { ref: () => ({ send, refresh }) },
    };

    const result = await compactAgentContext({ paseo, agentId: "agent-1", status: "idle" });
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(COMPACT_COMMAND);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refuses to send /compact when status is running", async () => {
    const send = vi.fn();
    const refresh = vi.fn();
    const paseo: CompactPaseoLike = {
      agents: { ref: () => ({ send, refresh }) },
    };

    const result = await compactAgentContext({ paseo, agentId: "agent-1", status: "running" });
    expect(result).toMatchObject({ ok: false, blocked: "running" });
    expect(send).not.toHaveBeenCalled();
  });

  it("refreshes agent status when omitted and blocks if live status is running", async () => {
    const send = vi.fn();
    const refresh = vi.fn().mockResolvedValue({ agent: { status: "running" } });
    const paseo: CompactPaseoLike = {
      agents: { ref: () => ({ send, refresh }) },
    };

    const result = await compactAgentContext({ paseo, agentId: "agent-1" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, blocked: "running" });
    expect(send).not.toHaveBeenCalled();
  });

  it("refreshes agent status when omitted and sends /compact when idle", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn().mockResolvedValue({ agent: { status: "idle" } });
    const paseo: CompactPaseoLike = {
      agents: { ref: () => ({ send, refresh }) },
    };

    const result = await compactAgentContext({ paseo, agentId: "agent-1" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("/compact");
    expect(result.ok).toBe(true);
  });

  it("returns error when send rejects", async () => {
    const send = vi.fn().mockRejectedValue(new Error("daemon disconnected"));
    const paseo: CompactPaseoLike = {
      agents: { ref: () => ({ send, refresh: vi.fn() }) },
    };

    const result = await compactAgentContext({ paseo, agentId: "agent-1", status: "idle" });
    expect(result).toEqual({ ok: false, message: "daemon disconnected" });
  });
});

describe("resolveComposerAgentId", () => {
  it("returns null for non-agent composers", () => {
    const draft = makeSnapshot({ context: "draft" });
    expect(
      resolveComposerAgentId({
        composer: draft,
        candidateAgentIds: ["a1"],
        resolveComposerBySelector: () => [draft],
      }),
    ).toBeNull();
  });

  it("resolves exact agentId by focused object identity even when two split panes share model and prompt", () => {
    const paneA = makeSnapshot();
    const paneB = makeSnapshot();
    const clickedCopyOfPaneB = makeSnapshot();

    const id = resolveComposerAgentId({
      composer: clickedCopyOfPaneB,
      candidateAgentIds: ["agent-a", "agent-b"],
      resolveComposerBySelector: (selector) => {
        if ("focused" in selector) return [paneB];
        return selector.agentId === "agent-a" ? [paneA] : [paneB];
      },
    });
    expect(id).toBe("agent-b");
  });

  it("resolves an unfocused pane when its snapshot uniquely matches one candidate", () => {
    const paneA = makeSnapshot({ prompt: "draft A" });
    const paneB = makeSnapshot({ prompt: "draft B" });
    const clickedCopyOfPaneA = makeSnapshot({ prompt: "draft A" });

    const id = resolveComposerAgentId({
      composer: clickedCopyOfPaneA,
      candidateAgentIds: ["agent-a", "agent-b"],
      resolveComposerBySelector: (selector) => {
        if ("focused" in selector) return [paneB];
        return selector.agentId === "agent-a" ? [paneA] : [paneB];
      },
    });
    expect(id).toBe("agent-a");
  });

  it("returns null instead of guessing when unfocused panes are ambiguous", () => {
    const paneA = makeSnapshot({ prompt: "" });
    const paneB = makeSnapshot({ prompt: "" });
    const otherFocused = makeSnapshot({ prompt: "unrelated" });

    const id = resolveComposerAgentId({
      composer: makeSnapshot({ prompt: "" }),
      candidateAgentIds: ["agent-a", "agent-b"],
      resolveComposerBySelector: (selector) => {
        if ("focused" in selector) return [otherFocused];
        return selector.agentId === "agent-a" ? [paneA] : [paneB];
      },
    });
    expect(id).toBeNull();
  });
});
