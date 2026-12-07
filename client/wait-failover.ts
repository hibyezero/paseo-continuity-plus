import type {
  FailoverNowInput,
  FailoverNowOutput,
  FailoverStatus,
  ManualFailoverResult,
} from "../shared/contracts";

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_WAIT_MS = 10 * 60_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;

export interface RunManualFailoverOptions {
  input: FailoverNowInput;
  start: (input: FailoverNowInput) => Promise<FailoverNowOutput>;
  pollStatus: (input: { agentId: string }) => Promise<FailoverStatus>;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  maxWaitMs?: number;
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Triggers a manual failover RPC and, when the server starts it in the background
 * (`status === "started"`), polls `getFailoverStatusRpc` until completion or abort.
 * Returns `null` when aborted via `signal` without interrupting the server-side job.
 */
export async function runManualFailoverAndWait(
  options: RunManualFailoverOptions,
): Promise<ManualFailoverResult | null> {
  const {
    input,
    start,
    pollStatus,
    signal,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
  } = options;

  if (signal?.aborted) return null;

  const initial = await start(input);
  if (signal?.aborted) return null;

  if (initial.status !== "started") {
    return {
      status: initial.status,
      newAgentId: initial.newAgentId,
      message: initial.message,
    };
  }

  const deadline = Date.now() + maxWaitMs;
  let consecutiveErrors = 0;

  while (!signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        status: "failed",
        newAgentId: null,
        message: "Timed out waiting for background handoff to finish.",
      };
    }

    const shouldContinue = await waitWithAbort(Math.min(pollIntervalMs, remaining), signal);
    if (!shouldContinue || signal?.aborted) return null;

    let snapshot: FailoverStatus;
    try {
      snapshot = await pollStatus({ agentId: input.agentId });
      consecutiveErrors = 0;
    } catch (error) {
      if (signal?.aborted) return null;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        return {
          status: "failed",
          newAgentId: null,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      continue;
    }

    if (signal?.aborted) return null;

    if (snapshot.phase === "done") {
      return (
        snapshot.result ?? {
          status: "failed",
          newAgentId: null,
          message: "Background handoff finished without a result.",
        }
      );
    }

    if (snapshot.phase === "idle") {
      return {
        status: "failed",
        newAgentId: null,
        message: "Background handoff state was lost before completion.",
      };
    }
  }

  return null;
}
