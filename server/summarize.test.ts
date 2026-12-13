import { describe, expect, it, vi } from "vitest";
import { LABEL } from "../shared/labels";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { ContinuityState } from "./state";
import {
  isIgnoredInternalAgent,
  pickLowestThinkingOptionId,
  SUMMARY_AGENT_TITLE,
  summarizeTimeline,
} from "./summarize";

const agent = { id: "a1", workspaceId: "w1", cwd: "/tmp/p" };
const meta = { fromAgentId: "a1", fromProvider: "codex", cwd: "/tmp/p", reason: "manual" as const, evidence: "" };
const timeline = [{ type: "user_message", text: "fix the bug" }] as never;
const enabled = {
  ...DEFAULT_SETTINGS,
  summary: { ...DEFAULT_SETTINGS.summary, enabled: true, provider: "ollama", model: "qwen" },
};

function fakePaseo(
  result: object,
  options?: {
    archive?: ReturnType<typeof vi.fn>;
    providers?: Record<string, unknown>;
  },
) {
  const archive = options?.archive ?? vi.fn(async () => ({}));
  const create = vi.fn(
    async (_opts?: {
      config?: Record<string, unknown>;
      prompt: string;
      background?: boolean;
      metadata?: Record<string, unknown>;
      labels?: Record<string, string>;
    }) => ({
      id: "summary-agent-1",
      waitForFinish: async () => result,
      archive,
    }),
  );
  return {
    paseo: {
      workspaces: { ref: () => ({ agents: { create } }) },
      ...(options?.providers ? { providers: options.providers } : {}),
    } as never,
    create,
    archive,
  };
}

describe("summarizeTimeline", () => {
  it("is skipped when disabled or without a provider", async () => {
    const { paseo, create } = fakePaseo({});
    expect(await summarizeTimeline(paseo, DEFAULT_SETTINGS, agent, timeline, meta)).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it("returns the redacted summary and archives the helper agent", async () => {
    const { paseo, create, archive } = fakePaseo({
      status: "idle",
      lastMessage: "Done: key sk-abcdefghijklmnop1234 removed",
    });
    const result = await summarizeTimeline(paseo, enabled, agent, timeline, meta);
    expect(result?.by).toBe("ollama/qwen");
    expect(result?.text).not.toContain("sk-abcdefghijklmnop1234");
    expect(create).toHaveBeenCalledOnce();
    expect(archive).toHaveBeenCalledOnce();
  });

  it("falls back to null on timeout", async () => {
    const { paseo } = fakePaseo({ status: "timeout", lastMessage: null, error: null });
    expect(await summarizeTimeline(paseo, enabled, agent, timeline, meta)).toBeNull();
  });

  it("instructs adaptive length preserving detailed conclusions and bypasses 30k single-read cap", async () => {
    const { paseo, create } = fakePaseo({ status: "idle", lastMessage: "Summary ok" });
    const longTimeline = Array.from({ length: 12 }, (_, idx) => [
      { type: "user_message", text: `Task step ${idx + 1}: ${"x".repeat(2500)}` },
      { type: "assistant_message", text: `Conclusion ${idx + 1}: ${"y".repeat(2500)}` },
    ]).flat() as never;
    const settings = {
      ...enabled,
      summary: { ...enabled.summary, inputChars: 55_000 },
    };
    const result = await summarizeTimeline(paseo, settings, agent, longTimeline, meta);
    expect(result?.text).toBe("Summary ok");
    const call = create.mock.calls[0]?.[0];
    expect(call?.prompt).not.toContain("Under 800 words");
    expect(call?.prompt).toContain("do NOT drop key findings");
    expect(call?.prompt).toContain("1–2 turns will be attached verbatim");
    expect(call?.prompt).toContain("400–1,200");
    // Input budget 55k should not be squeezed below 30k by single-read cap.
    expect(call?.prompt.length).toBeGreaterThan(35_000);
  });

  it("picks the lowest thinking option via providers.list() (minimal over low/high)", async () => {
    const { paseo, create } = fakePaseo(
      { status: "idle", lastMessage: "Fast summary" },
      {
        providers: {
          list: vi.fn(async () => ({
            providers: [
              {
                provider: "ollama",
                models: [
                  {
                    id: "qwen",
                    thinkingOptions: [
                      { id: "high" },
                      { id: "medium" },
                      { id: "low" },
                      { id: "minimal" },
                    ],
                  },
                ],
              },
            ],
          })),
        },
      },
    );
    const result = await summarizeTimeline(paseo, enabled, agent, timeline, meta);
    expect(result?.text).toBe("Fast summary");
    expect(create.mock.calls[0]?.[0]?.config?.thinkingOptionId).toBe("minimal");
  });

  it("picks low thinking option via providers.snapshot() when providers.list() is absent", async () => {
    const { paseo, create } = fakePaseo(
      { status: "idle", lastMessage: "Snapshot summary" },
      {
        providers: {
          snapshot: vi.fn(async () => ({
            entries: [
              {
                provider: "ollama",
                models: [
                  {
                    id: "qwen",
                    thinkingOptions: [{ id: "high" }, { id: "low" }],
                  },
                ],
              },
            ],
          })),
        },
      },
    );
    const result = await summarizeTimeline(paseo, enabled, agent, timeline, meta);
    expect(result?.text).toBe("Snapshot summary");
    expect(create.mock.calls[0]?.[0]?.config?.thinkingOptionId).toBe("low");
  });

  it("degrades gracefully when providers.list() throws or returns only high thinking options", async () => {
    const throwing = fakePaseo(
      { status: "idle", lastMessage: "Still works" },
      {
        providers: {
          list: vi.fn(async () => {
            throw new Error("daemon busy");
          }),
        },
      },
    );
    const res1 = await summarizeTimeline(throwing.paseo, enabled, agent, timeline, meta);
    expect(res1?.text).toBe("Still works");
    expect(throwing.create.mock.calls[0]?.[0]?.config).not.toHaveProperty("thinkingOptionId");

    const highOnly = fakePaseo(
      { status: "idle", lastMessage: "No low tier" },
      {
        providers: {
          list: vi.fn(async () => ({
            providers: [
              {
                provider: "ollama",
                models: [{ id: "qwen", thinkingOptions: [{ id: "medium" }, { id: "high" }] }],
              },
            ],
          })),
        },
      },
    );
    const res2 = await summarizeTimeline(highOnly.paseo, enabled, agent, timeline, meta);
    expect(res2?.text).toBe("No low tier");
    expect(highOnly.create.mock.calls[0]?.[0]?.config).not.toHaveProperty("thinkingOptionId");
  });

  it("marks summary agents as background with metadata/labels and registers id in state", async () => {
    const state = new ContinuityState();
    const { paseo, create } = fakePaseo({ status: "idle", lastMessage: "Condensed" });
    const res = await summarizeTimeline(paseo, enabled, agent, timeline, meta, state);
    expect(res?.text).toBe("Condensed");
    const opts = create.mock.calls[0]?.[0];
    expect(opts?.background).toBe(true);
    expect(opts?.labels?.[LABEL.reason]).toBe("summary");
    expect(opts?.metadata?.[LABEL.reason]).toBe("summary");
    expect(state.isInternalAgent("summary-agent-1")).toBe(true);
  });
});

describe("isIgnoredInternalAgent", () => {
  it("detects background helpers, tracked ids, metadata, labels, and summary titles", () => {
    const state = new ContinuityState();
    state.markInternalAgent("tracked-id");

    expect(isIgnoredInternalAgent({ id: "a", background: true })).toBe(true);
    expect(isIgnoredInternalAgent({ id: "tracked-id" }, state)).toBe(true);
    expect(isIgnoredInternalAgent({ id: "b", metadata: { [LABEL.reason]: "summary" } })).toBe(true);
    expect(isIgnoredInternalAgent({ id: "c", labels: { [LABEL.reason]: "summary" } })).toBe(true);
    expect(isIgnoredInternalAgent({ id: "d", title: SUMMARY_AGENT_TITLE })).toBe(true);
    expect(isIgnoredInternalAgent({ id: "e", title: "Continuity summary" })).toBe(true);
    expect(
      isIgnoredInternalAgent({
        id: "normal-user-agent",
        title: "Fix login bug",
        background: false,
        metadata: {},
        labels: {},
      }, state),
    ).toBe(false);
  });
});

describe("pickLowestThinkingOptionId", () => {
  it("orders off > none > minimal > lowest > low and ignores medium/high", () => {
    expect(pickLowestThinkingOptionId([{ id: "low" }, { id: "off" }, { id: "minimal" }])).toBe("off");
    expect(pickLowestThinkingOptionId([{ id: "low" }, { id: "none" }])).toBe("none");
    expect(pickLowestThinkingOptionId([{ id: "high" }, { id: "lowest" }, { id: "low" }])).toBe("lowest");
    expect(pickLowestThinkingOptionId([{ id: "effort_low" }, { id: "effort_high" }])).toBe("effort_low");
    expect(pickLowestThinkingOptionId([{ id: "medium" }, { id: "high" }])).toBeUndefined();
    expect(pickLowestThinkingOptionId([])).toBeUndefined();
  });
});
