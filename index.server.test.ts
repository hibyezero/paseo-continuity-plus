import { describe, expect, it, vi } from "vitest";
import contribute from "./index.server";
import { LABEL } from "./shared/labels";
import { DEFAULT_SETTINGS } from "./shared/settings";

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

  const dispose = contribute(server as never);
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
