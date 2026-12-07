import { afterEach, describe, expect, it, vi } from "vitest";
import type { FailoverStatus } from "../shared/contracts";
import { runManualFailoverAndWait } from "./wait-failover";

afterEach(() => {
  vi.useRealTimers();
});

describe("runManualFailoverAndWait", () => {
  it("returns non-started results directly without polling", async () => {
    const start = vi.fn(async () => ({
      status: "skipped" as const,
      newAgentId: null,
      message: "Already running.",
    }));
    const pollStatus = vi.fn(async (): Promise<FailoverStatus> => ({
      phase: "idle",
      result: null,
    }));

    const result = await runManualFailoverAndWait({
      input: { agentId: "a1" },
      start,
      pollStatus,
    });

    expect(result).toEqual({
      status: "skipped",
      newAgentId: null,
      message: "Already running.",
    });
    expect(pollStatus).not.toHaveBeenCalled();
  });

  it("polls after receiving started until phase === done and returns created result", async () => {
    vi.useFakeTimers();

    const start = vi.fn(async () => ({
      status: "started" as const,
      newAgentId: null,
      message: "Handoff started in background.",
    }));
    const pollStatus = vi
      .fn<() => Promise<FailoverStatus>>()
      .mockResolvedValueOnce({ phase: "running", result: null })
      .mockResolvedValueOnce({ phase: "running", result: null })
      .mockResolvedValueOnce({
        phase: "done",
        result: {
          status: "created",
          newAgentId: "agent-next",
          message: "Continued in successor.",
        },
      });

    const promise = runManualFailoverAndWait({
      input: { agentId: "a1", sameProvider: true, handoff: "file" },
      start,
      pollStatus,
      pollIntervalMs: 1_000,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollStatus).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollStatus).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;
    expect(pollStatus).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      status: "created",
      newAgentId: "agent-next",
      message: "Continued in successor.",
    });
  });

  it("aborts cleanly via AbortSignal and clears pending poll timers", async () => {
    vi.useFakeTimers();

    const controller = new AbortController();
    const start = vi.fn(async () => ({
      status: "started" as const,
      newAgentId: null,
      message: "Handoff started in background.",
    }));
    const pollStatus = vi.fn(async (): Promise<FailoverStatus> => ({
      phase: "running",
      result: null,
    }));

    const promise = runManualFailoverAndWait({
      input: { agentId: "a1" },
      start,
      pollStatus,
      signal: controller.signal,
      pollIntervalMs: 1_000,
    });

    // Wait for start() to resolve and enter the first sleep timer.
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    const result = await promise;
    expect(result).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(pollStatus).not.toHaveBeenCalled();

    // Advancing further time triggers no leaked polls.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pollStatus).not.toHaveBeenCalled();
  });

  it("fails fast if server reports idle after started (e.g. plugin reloaded)", async () => {
    vi.useFakeTimers();

    const start = vi.fn(async () => ({
      status: "started" as const,
      newAgentId: null,
      message: "Handoff started in background.",
    }));
    const pollStatus = vi.fn(async (): Promise<FailoverStatus> => ({
      phase: "idle",
      result: null,
    }));

    const promise = runManualFailoverAndWait({
      input: { agentId: "a1" },
      start,
      pollStatus,
      pollIntervalMs: 500,
    });

    await vi.advanceTimersByTimeAsync(500);
    const result = await promise;
    expect(result?.status).toBe("failed");
    expect(result?.newAgentId).toBeNull();
    expect(pollStatus).toHaveBeenCalledTimes(1);
  });
});
