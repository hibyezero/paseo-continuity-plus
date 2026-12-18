import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LABEL } from "../shared/labels";
import { DEFAULT_SETTINGS, type ChainEntry } from "../shared/settings";
import {
  allowsSameProvider,
  failoverBlockedByShortChain,
  runFailover,
  shouldClaimSourceAgent,
} from "./failover";
import { ContinuityState } from "./state";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const entry = (provider: string, model: string | null = null): ChainEntry => ({
  provider,
  model,
  modeId: null,
  thinkingOptionId: null,
});

const timeline: AgentTimelineItem[] = [
  { type: "user_message", text: "fix the login" },
  { type: "assistant_message", text: "narrowed it to the session cookie" },
];

const codexCatalog = {
  provider: "codex",
  enabled: true,
  status: "ready",
  models: [
    { id: "gpt-4", isDefault: true, isSelectable: true },
    { id: "gpt-5.4", isSelectable: true },
  ],
  modes: [{ id: "auto" }, { id: "plan" }],
  defaultModeId: "plan",
};

const claudeCatalog = {
  provider: "claude",
  enabled: true,
  status: "ready",
  models: [{ id: "sonnet", isDefault: true, isSelectable: true }],
  modes: [{ id: "default" }],
  defaultModeId: "default",
};

function harness(options: {
  cwd: string;
  model: string | null;
  currentModeId: string | null;
  thinkingOptionId: string | null;
  labels?: Record<string, string>;
  entries: Array<Record<string, unknown>>;
}) {
  const created: Array<{
    idempotencyKey: string;
    config: { provider: string; modeId?: string; thinkingOptionId?: string };
    prompt: string;
    labels: Record<string, string>;
  }> = [];
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            labels: options.labels ?? {},
            model: options.model,
            currentModeId: options.currentModeId,
            thinkingOptionId: options.thinkingOptionId,
          },
        }),
        timeline: { append: async () => ({ seq: 1, epoch: "e" }) },
      }),
    },
    providers: {
      snapshot: async () => ({ entries: options.entries }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (request: (typeof created)[number]) => {
            created.push(request);
            return { id: `new-${created.length}` };
          },
        },
      }),
    },
  };
  return { paseo, created };
}

async function tempDir(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "continuity-failover-"));
  directories.push(cwd);
  return cwd;
}

describe("same-provider gate", () => {
  it("refuses to keep the current provider on any automatic failover", () => {
    expect(
      allowsSameProvider({
        reason: "quota",
        sameProvider: true,
        targetProvider: "codex",
        currentProvider: "codex",
      }),
    ).toBe(false);
    expect(
      allowsSameProvider({ reason: "rate_limit", sameProvider: true, currentProvider: "codex" }),
    ).toBe(false);
    expect(
      allowsSameProvider({
        reason: "overloaded",
        targetProvider: "codex",
        currentProvider: "codex",
      }),
    ).toBe(false);
  });

  it("allows a manual compact onto the current provider, including a one-entry chain", () => {
    expect(allowsSameProvider({ reason: "manual", sameProvider: true, currentProvider: "codex" })).toBe(true);
    expect(
      allowsSameProvider({
        reason: "manual",
        targetProvider: "Codex/gpt-5.4",
        currentProvider: "codex",
      }),
    ).toBe(true);
    expect(
      allowsSameProvider({ reason: "manual", targetProvider: "claude", currentProvider: "codex" }),
    ).toBe(false);
    expect(failoverBlockedByShortChain(1, false)).toBe(true);
    expect(failoverBlockedByShortChain(1, false, "   ")).toBe(true);
    expect(failoverBlockedByShortChain(1, false, "claude")).toBe(false);
    expect(failoverBlockedByShortChain(0, true)).toBe(false);
    expect(failoverBlockedByShortChain(2, false)).toBe(false);
    expect(shouldClaimSourceAgent("created", true)).toBe(false);
    expect(shouldClaimSourceAgent("created", false)).toBe(true);
    expect(shouldClaimSourceAgent("failed", false)).toBe(false);
  });
});

describe("runFailover same-model compact", () => {
  it("opens a new chat on the current model even when the chain has one entry and the breaker is already tripped", async () => {
    const cwd = await tempDir();
    const { paseo, created } = harness({
      cwd,
      model: "gpt-5.4",
      currentModeId: "auto",
      thinkingOptionId: "high",
      labels: {
        [LABEL.chainId]: "chain-1",
        [LABEL.sequence]: "3",
        [LABEL.consecutive]: "2",
      },
      entries: [codexCatalog],
    });
    const state = new ContinuityState();
    for (let index = 0; index < 5; index += 1) state.recordFailover();
    const settings = { ...DEFAULT_SETTINGS, chain: [entry("codex")] };
    const request = {
      agent: {
        id: "agent-12345678",
        workspaceId: "ws",
        provider: "codex/gpt-5.4",
        cwd,
        title: "Keep going",
      },
      turnId: null,
      timeline,
      reason: "manual" as const,
      evidence: "",
      sameProvider: true,
      targetProvider: "codex",
      handoff: "file" as const,
    };

    const first = await runFailover(paseo, settings, state, request);
    const second = await runFailover(paseo, settings, state, request);

    expect(first.status).toBe("created");
    expect(second.status).toBe("created");
    expect(created).toHaveLength(2);
    expect(created[0]?.config).toEqual({
      provider: "codex/gpt-5.4",
      modeId: "auto",
      thinkingOptionId: "high",
    });
    expect(created[0]?.prompt).toContain(".paseo/continuity-plus/handoff-");
    expect(created[0]?.labels[LABEL.sequence]).toBe("3");
    expect(created[0]?.labels[LABEL.consecutive]).toBe("0");
    expect(created[0]?.idempotencyKey).not.toBe(created[1]?.idempotencyKey);
    expect(state.recentFailovers()).toBe(5);
    expect(state.isChainExhausted("chain-1")).toBe(false);
  });

  it("does not loop automatic failover back onto the only configured provider", async () => {
    const cwd = await tempDir();
    const { paseo, created } = harness({
      cwd,
      model: "gpt-5.4",
      currentModeId: "auto",
      thinkingOptionId: "high",
      entries: [codexCatalog],
    });
    const state = new ContinuityState();
    const result = await runFailover(paseo, { ...DEFAULT_SETTINGS, chain: [entry("codex")] }, state, {
      agent: {
        id: "agent-12345678",
        workspaceId: "ws",
        provider: "codex",
        cwd,
        title: "Keep going",
      },
      turnId: "turn-1",
      timeline,
      reason: "quota",
      evidence: "usage limit reached",
      sameProvider: true,
      targetProvider: "codex",
      handoff: "inline",
    });
    expect(result.status).toBe("exhausted");
    expect(result.newAgentId).toBeNull();
    expect(created).toHaveLength(0);
    expect(state.isChainExhausted("agent-12345678")).toBe(true);
    expect(state.recentFailovers()).toBe(0);
  });

  it("keeps automatic failover on the next provider when sameProvider is set by mistake", async () => {
    const cwd = await tempDir();
    const { paseo, created } = harness({
      cwd,
      model: "gpt-5.4",
      currentModeId: "auto",
      thinkingOptionId: null,
      entries: [codexCatalog, claudeCatalog],
    });
    const state = new ContinuityState();
    const result = await runFailover(
      paseo,
      { ...DEFAULT_SETTINGS, chain: [entry("codex"), entry("claude", "sonnet")] },
      state,
      {
        agent: {
          id: "agent-12345678",
          workspaceId: "ws",
          provider: "codex",
          cwd,
          title: "Keep going",
        },
        turnId: "turn-1",
        timeline,
        reason: "rate_limit",
        evidence: "429",
        sameProvider: true,
        handoff: "inline",
      },
    );
    expect(result.status).toBe("created");
    expect(created[0]?.config.provider).toBe("claude/sonnet");
    expect(created[0]?.config.provider.startsWith("codex/")).toBe(false);
    expect(state.recentFailovers()).toBe(1);
  });

  it("follows an explicit manual target that is a different provider", async () => {
    const cwd = await tempDir();
    const { paseo, created } = harness({
      cwd,
      model: "gpt-5.4",
      currentModeId: "auto",
      thinkingOptionId: null,
      entries: [codexCatalog, claudeCatalog],
    });
    const result = await runFailover(
      paseo,
      { ...DEFAULT_SETTINGS, chain: [entry("codex"), entry("claude", "sonnet")] },
      new ContinuityState(),
      {
        agent: {
          id: "agent-12345678",
          workspaceId: "ws",
          provider: "codex",
          cwd,
          title: "Keep going",
        },
        turnId: null,
        timeline,
        reason: "manual",
        evidence: "",
        targetProvider: "claude",
        handoff: "inline",
      },
    );
    expect(result.status).toBe("created");
    expect(created[0]?.config.provider).toBe("claude/sonnet");
  });

  it("allows same-model compact even when the fallback chain is completely empty", async () => {
    const cwd = await tempDir();
    const { paseo, created } = harness({
      cwd,
      model: "gpt-5.4",
      currentModeId: "auto",
      thinkingOptionId: null,
      entries: [codexCatalog],
    });
    const result = await runFailover(paseo, { ...DEFAULT_SETTINGS, chain: [] }, new ContinuityState(), {
      agent: {
        id: "agent-empty-chain",
        workspaceId: "ws",
        provider: "codex/gpt-5.4",
        cwd,
        title: "Empty chain compact",
      },
      turnId: null,
      timeline,
      reason: "manual",
      evidence: "",
      sameProvider: true,
      handoff: "file",
    });
    expect(result.status).toBe("created");
    expect(created).toHaveLength(1);
    expect(created[0]?.config.provider).toBe("codex/gpt-5.4");
  });

  it("never fails over or cools down providers for internal summary agents", async () => {
    const cwd = await tempDir();
    const state = new ContinuityState();
    const { paseo, created } = harness({
      cwd,
      model: "muse-ember-1.1-free",
      currentModeId: null,
      thinkingOptionId: null,
      labels: { [LABEL.provider]: "pi", [LABEL.reason]: "summary" },
      entries: [codexCatalog, claudeCatalog],
    });
    const settings = {
      ...DEFAULT_SETTINGS,
      chain: [entry("pi"), entry("codex", "gpt-5.4"), entry("claude", "sonnet")],
    };

    // Case 1: caught by refreshed labels even if title was altered and state was empty
    const byLabels = await runFailover(paseo, settings, state, {
      agent: {
        id: "summary-by-labels",
        workspaceId: "ws",
        provider: "pi/muse-ember-1.1-free",
        cwd,
        title: "Renamed helper",
      },
      turnId: "t-429",
      timeline,
      reason: "quota",
      evidence: "HTTP 429 insufficient_quota",
    });
    expect(byLabels.status).toBe("skipped");
    expect(created).toHaveLength(0);
    expect(state.isCoolingDown("pi")).toBe(false);
    expect(state.recentFailovers()).toBe(0);
    expect(state.isInternalAgent("summary-by-labels")).toBe(true);

    // Case 2: caught immediately by title/background before refresh
    const byTitle = await runFailover(paseo, settings, state, {
      agent: {
        id: "summary-by-title",
        workspaceId: "ws",
        provider: "pi/muse-ember-1.1-free",
        cwd,
        title: "Continuity Plus summary",
      },
      turnId: "t-429-2",
      timeline,
      reason: "quota",
      evidence: "HTTP 429 insufficient_quota",
    });
    expect(byTitle.status).toBe("skipped");
    expect(created).toHaveLength(0);
    expect(state.isCoolingDown("pi")).toBe(false);
    expect(state.recentFailovers()).toBe(0);
  });
});

describe("exhausted chain recovery", () => {
  it("lifts the exhausted mark once the earliest cooling fallback recovers", async () => {
    const cwd = await tempDir();
    let now = 1_800_000_000_000;
    const state = new ContinuityState(() => now);
    state.coolDown("claude", now + 60 * 60_000);
    const { paseo, created } = harness({
      cwd,
      model: "gpt-5.4",
      currentModeId: null,
      thinkingOptionId: null,
      entries: [codexCatalog, claudeCatalog],
    });
    const result = await runFailover(
      paseo,
      { ...DEFAULT_SETTINGS, chain: [entry("codex"), entry("claude", "sonnet")] },
      state,
      {
        agent: { id: "agent-cooling", workspaceId: "ws", provider: "codex", cwd, title: "t" },
        turnId: "turn-1",
        timeline,
        reason: "quota",
        evidence: "Individual quota reached",
        resetAt: now + 50 * 60 * 60_000,
      },
    );
    expect(result.status).toBe("exhausted");
    expect(created).toHaveLength(0);
    expect(state.isChainExhausted("agent-cooling")).toBe(true);
    now += 60 * 60_000 + 1;
    expect(state.isChainExhausted("agent-cooling")).toBe(false);
    expect(state.isCoolingDown("codex")).toBe(true);
  });

  it("keeps a circuit-breaker halt until a manual retry", () => {
    let now = 1_800_000_000_000;
    const state = new ContinuityState(() => now);
    state.markChainExhausted("chain-x");
    now += 365 * 24 * 60 * 60_000;
    expect(state.isChainExhausted("chain-x")).toBe(true);
    state.clearExhaustedChains();
    expect(state.isChainExhausted("chain-x")).toBe(false);
  });
});
