import { describe, expect, it, vi } from "vitest";
import { contributeWith } from "./index.server";
import { LABEL } from "./shared/labels";
import { DEFAULT_SETTINGS } from "./shared/settings";

function memoryCooldowns(initial: Record<string, number> = {}) {
  const saved: Array<Record<string, number>> = [];
  return {
    saved,
    load: async () => ({ ...initial }),
    save: async (snapshot: Readonly<Record<string, number>>) => {
      saved.push({ ...snapshot });
    },
  };
}

type TurnAfterHandler = (event: Record<string, unknown>, ctx: { paseo: unknown }) => Promise<void> | void;

function createServerHarness(settingsOverride?: Partial<typeof DEFAULT_SETTINGS>) {
  let turnAfter: TurnAfterHandler | null = null;
  const settings = {
    ...DEFAULT_SETTINGS,
    enabled: true,
    autoCheckpoint: true,
    chain: [
      { provider: "pi", model: "magpie/opencode-zen-free/muse-ember-1.1-free", modeId: null, thinkingOptionId: null },
      { provider: "antigravity-cli", model: "gemini-4-neon", modeId: null, thinkingOptionId: null },
    ],
    ...settingsOverride,
  };
  const server = {
    registerSettings: vi.fn(() => ({
      read: async () => ({ status: "ready", values: settings }),
      subscribe: () => () => {},
    })),
    addHook: vi.fn((name: string, handler: TurnAfterHandler) => {
      if (name === "agent.turn.after") turnAfter = handler;
      return () => {};
    }),
    handle: vi.fn(),
  };

  const dispose = contributeWith(server as never, memoryCooldowns());
  return {
    getTurnAfter: () => turnAfter,
    dispose,
  };
}

describe("agent.turn.after internal helper guard", () => {
  it("completely ignores summary/background 429 failures without loading timeline or spawning failover", async () => {
    const { getTurnAfter, dispose } = createServerHarness();
    // Flush async settingsHandle.read().then(...)
    await Promise.resolve();
    await Promise.resolve();

    const turnAfter = getTurnAfter();
    expect(turnAfter).toBeTypeOf("function");

    const refetch = vi.fn(async () => ({ entries: [] }));
    const createAgent = vi.fn(async () => ({ id: "should-not-spawn" }));
    const paseo = {
      agents: {
        ref: () => ({
          refresh: vi.fn(async () => ({ agent: { labels: {} } })),
          timeline: { refetch, append: vi.fn(async () => ({})) },
        }),
      },
      workspaces: {
        ref: () => ({ agents: { create: createAgent } }),
      },
    };

    const cases = [
      {
        id: "sum-title",
        workspaceId: "ws1",
        parentAgentId: null,
        provider: "pi/magpie/opencode-zen-free/muse-ember-1.1-free",
        cwd: "/tmp/no-write",
        title: "Continuity Plus summary",
        background: false,
        metadata: {},
      },
      {
        id: "sum-meta",
        workspaceId: "ws1",
        parentAgentId: null,
        provider: "pi/magpie/opencode-zen-free/muse-ember-1.1-free",
        cwd: "/tmp/no-write",
        title: "Custom summary title",
        background: false,
        metadata: { [LABEL.reason]: "summary" },
      },
      {
        id: "bg-other-plugin",
        workspaceId: "ws1",
        parentAgentId: null,
        provider: "pi/magpie/opencode-zen-free/muse-ember-1.1-free",
        cwd: "/tmp/no-write",
        title: "Other plugin background helper",
        background: true,
        metadata: {},
      },
    ];

    for (const agent of cases) {
      await turnAfter!(
        {
          agent,
          turnId: `turn-${agent.id}`,
          outcome: { kind: "error", message: "HTTP 429 insufficient_quota" },
        },
        { paseo },
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(refetch).not.toHaveBeenCalled();
    expect(createAgent).not.toHaveBeenCalled();
    dispose();
  });
});

describe("agent.turn.after incremental reads", () => {
  it("reads only the latest turn of a large session and loads the full timeline only to fail over", async () => {
    const cooldowns = memoryCooldowns();
    let turnAfter: TurnAfterHandler | null = null;
    const settings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      autoCheckpoint: false,
      summary: { ...DEFAULT_SETTINGS.summary, enabled: false },
      chain: [
        { provider: "pi", model: null, modeId: null, thinkingOptionId: null },
        { provider: "antigravity-cli", model: "gemini-4-neon", modeId: null, thinkingOptionId: null },
      ],
    };
    const server = {
      registerSettings: vi.fn(() => ({
        read: async () => ({ status: "ready", values: settings }),
        subscribe: () => () => {},
      })),
      addHook: vi.fn((name: string, handler: TurnAfterHandler) => {
        if (name === "agent.turn.after") turnAfter = handler;
        return () => {};
      }),
      handle: vi.fn(),
    };
    const dispose = contributeWith(server as never, cooldowns);
    await Promise.resolve();
    await Promise.resolve();

    const history = [
      { item: { type: "user_message", text: "start" }, turnId: "t-1", timestamp: "2026-12-18T00:00:00Z" },
      { item: { type: "assistant_message", text: "x".repeat(250_000) }, turnId: "t-1", timestamp: "2026-12-18T00:00:01Z" },
    ];
    let tail: Array<Record<string, unknown>> = [];
    const refetch = vi.fn(async (options: { limit?: number }) =>
      options.limit === 0 ? { entries: history } : { entries: tail },
    );
    const created: unknown[] = [];
    const paseo = {
      agents: {
        ref: () => ({
          refresh: vi.fn(async () => ({ agent: { labels: {}, model: null } })),
          timeline: { refetch, append: vi.fn(async () => ({})) },
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "antigravity-cli", enabled: true, status: "ready", models: [{ id: "gemini-4-neon", isDefault: true }] },
          ],
        }),
      },
      workspaces: {
        ref: () => ({ agents: { create: async (request: unknown) => (created.push(request), { id: "next-agent" }) } }),
      },
    };
    const agent = {
      id: "long-agent",
      workspaceId: "ws1",
      parentAgentId: null,
      provider: "pi/some-model",
      cwd: "",
      title: "Long task",
      background: false,
      metadata: {},
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    const fullReads = () => refetch.mock.calls.filter(([options]) => options.limit === 0).length;

    await turnAfter!({ agent, turnId: "t-1", outcome: { kind: "completed" } }, { paseo });
    await settle();
    expect(fullReads()).toBe(1);

    tail = [
      { item: { type: "user_message", text: "continue" }, turnId: "t-2" },
      { item: { type: "assistant_message", text: "done" }, turnId: "t-2" },
    ];
    await turnAfter!({ agent, turnId: "t-2", outcome: { kind: "completed" } }, { paseo });
    await settle();
    expect(fullReads()).toBe(1);
    expect(refetch).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1, wholeTurns: true }));
    expect(created).toHaveLength(0);

    tail = [
      { item: { type: "user_message", text: "more" }, turnId: "t-3" },
      {
        item: {
          type: "assistant_message",
          text: "? Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49h49m16s.",
        },
        turnId: "t-3",
      },
    ];
    const before = Date.now();
    await turnAfter!({ agent, turnId: "t-3", outcome: { kind: "completed" } }, { paseo });
    await settle();
    expect(fullReads()).toBe(2);
    expect(created).toHaveLength(1);
    const saved = cooldowns.saved.at(-1)!;
    expect(saved.pi).toBeGreaterThanOrEqual(before + (49 * 3600 + 49 * 60 + 16) * 1000);
    dispose();
  });
});
