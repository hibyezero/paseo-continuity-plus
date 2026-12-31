import { expect, it } from "vitest";
import { contributeWith } from "./index.server";
import { DEFAULT_SETTINGS } from "./shared/settings";
import { failoverNowRpc, getFailoverStatusRpc } from "./shared/contracts";

// Regression: Paseo 0.23.2 disposes the handler-scoped context.paseo right after an RPC/hook
// returns; detached work that kept using it died with "Daemon client closed".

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

const agent = {
  id: "src-agent",
  workspaceId: "ws1",
  parentAgentId: null,
  provider: "pi/some-model",
  model: null,
  cwd: "",
  title: "Writer",
  background: false,
  labels: {},
  metadata: {},
};

const quotaTurn = [
  { item: { type: "user_message", text: "go" }, turnId: "t-1" },
  {
    item: { type: "assistant_message", text: "? Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h." },
    turnId: "t-1",
  },
];

/** A fake daemon API; once `closed` is set every call throws like a disposed host client. */
function fakeApi(name: string) {
  const api = { closed: false, calls: [] as string[], created: [] as unknown[], disposed: 0 };
  const guard = (what: string) => {
    api.calls.push(what);
    if (api.closed) throw new Error("Daemon client closed");
  };
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => (guard("refresh"), { agent }),
        timeline: {
          refetch: async () => (guard("refetch"), { entries: quotaTurn }),
          append: async () => (guard("append"), {}),
        },
      }),
    },
    providers: {
      snapshot: async () => (guard("providers"), {
        entries: [{ provider: "antigravity-cli", enabled: true, status: "ready", models: [{ id: "gemini-4-neon", isDefault: true }] }],
      }),
    },
    workspaces: {
      ref: () => ({
        agents: { create: async (request: unknown) => (guard("create"), api.created.push(request), { id: `${name}-next` }) },
      }),
    },
    dispose: async () => {
      api.disposed += 1;
    },
  };
  return { api, paseo };
}

function harness() {
  const handlers = new Map<unknown, (...args: any[]) => any>();
  const longLived = fakeApi("server");
  const dispose = contributeWith(
    {
      paseo: longLived.paseo,
      registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }), subscribe: () => () => {} }),
      addHook: (name: string, handler: any) => (handlers.set(name, handler), () => {}),
      handle: (contract: unknown, handler: any) => handlers.set(contract, handler),
    } as never,
    { load: async () => ({}), save: async () => {} },
  );
  /** Runs a handler like the 0.23.2 host: fresh scoped client, closed the moment the handler returns. */
  const call = async (key: unknown, ...args: unknown[]) => {
    const scoped = fakeApi("scoped");
    try {
      return { scoped, result: await handlers.get(key)!(...args, { paseo: scoped.paseo }) };
    } finally {
      scoped.api.closed = true;
    }
  };
  return { call, handlers, longLived, dispose };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

it("manual failover keeps running on server.paseo after the RPC's scoped client closes", async () => {
  const h = harness();
  await Promise.resolve();
  const { scoped, result } = await h.call(failoverNowRpc, { agentId: agent.id, targetProvider: "antigravity-cli" });
  expect(result.status).toBe("started");
  await settle();

  const status = await h.handlers.get(getFailoverStatusRpc)!({ agentId: agent.id }, {});
  expect(status).toMatchObject({ phase: "done", result: { status: "created", newAgentId: "server-next" } });
  expect(h.longLived.api.created).toHaveLength(1);
  expect(h.longLived.api.calls).toContain("refetch");
  // The scoped client only served the synchronous validation inside the handler.
  expect(scoped.api.calls).toEqual(["refresh"]);
  expect(scoped.api.created).toHaveLength(0);
  // server.paseo belongs to the host; the plugin must not dispose it.
  expect(h.longLived.api.disposed).toBe(0);
  h.dispose();
});

it("agent.turn.after automatic failover uses server.paseo, not the hook's scoped client", async () => {
  const h = harness();
  await Promise.resolve();
  const { scoped } = await h.call("agent.turn.after", {
    agent: { ...agent, labels: undefined, metadata: {} },
    turnId: "t-1",
    outcome: { kind: "completed" },
  });
  await settle();

  expect(h.longLived.api.created).toHaveLength(1);
  expect(scoped.api.calls).toEqual([]);
  expect(h.longLived.api.disposed).toBe(0);
  h.dispose();
});

it("falls back to context.paseo on hosts without server.paseo", async () => {
  const handlers = new Map<unknown, (...args: any[]) => any>();
  const dispose = contributeWith(
    {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }), subscribe: () => () => {} }),
      addHook: (name: string, handler: any) => (handlers.set(name, handler), () => {}),
      handle: (contract: unknown, handler: any) => handlers.set(contract, handler),
    } as never,
    { load: async () => ({}), save: async () => {} },
  );
  await Promise.resolve();
  const ctx = fakeApi("ctx");
  const result = await handlers.get(failoverNowRpc)!({ agentId: agent.id, targetProvider: "antigravity-cli" }, { paseo: ctx.paseo });
  expect(result.status).toBe("started");
  await settle();
  expect(ctx.api.created).toHaveLength(1);
  dispose();
});
