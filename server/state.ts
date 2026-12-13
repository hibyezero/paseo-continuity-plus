import type { FailoverStatus, ManualFailoverResult, SessionHealth } from "../shared/contracts";
import { providerIdOf } from "../shared/labels";
import { GLOBAL_WINDOW_MS } from "./chain";

export const SESSION_FAILURE_TTL_MS = 10 * 60_000;
export const MANUAL_JOB_TTL_MS = 10 * 60_000;
export const INTERNAL_AGENT_TTL_MS = 60 * 60_000;

interface ManualJobRecord {
  phase: "running" | "done";
  result: ManualFailoverResult | null;
  updatedAt: number;
}

/**
 * In-memory failover state for one plugin process. Lost on reload or daemon
 * restart; durable chain counters live in agent labels instead.
 */
export class ContinuityState {
  private readonly handled = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly cooldowns = new Map<string, number>();
  private failoverTimes: number[] = [];
  /** Chains where all providers are cooling down or unavailable. */
  private readonly exhaustedChains = new Set<string>();
  /** Per-agent session size. Lost on reload; the health RPC rebuilds it on demand. */
  private readonly sessions = new Map<string, SessionHealth>();
  /** Negative cache for agents whose timeline fetch failed (epoch ms until expiry). */
  private readonly sessionFailures = new Map<string, number>();
  /** In-memory tracking for detached manual handoff jobs. */
  private readonly manualJobs = new Map<string, ManualJobRecord>();
  /** Internal helper agents (e.g. summary agents) that must never trigger failover. */
  private readonly internalAgents = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Claims an agent for failover. Returns false if it was already claimed. */
  claim(agentId: string): boolean {
    if (this.handled.has(agentId)) {
      return false;
    }
    this.handled.add(agentId);
    return true;
  }

  release(agentId: string): void {
    this.handled.delete(agentId);
  }

  isHandled(agentId: string): boolean {
    return this.handled.has(agentId);
  }

  /** Marks an agent as having started an active failover attempt. */
  startInFlight(agentId: string): boolean {
    if (this.inFlight.has(agentId)) {
      return false;
    }
    this.inFlight.add(agentId);
    return true;
  }

  finishInFlight(agentId: string): void {
    this.inFlight.delete(agentId);
  }

  isInFlight(agentId: string): boolean {
    return this.inFlight.has(agentId);
  }

  coolDown(provider: string, until: number): void {
    const id = providerIdOf(provider);
    this.cooldowns.set(id, Math.max(until, this.cooldowns.get(id) ?? 0));
  }

  isCoolingDown(provider: string): boolean {
    const until = this.cooldowns.get(providerIdOf(provider));
    return until !== undefined && until > this.now();
  }

  recordFailover(): void {
    this.failoverTimes.push(this.now());
  }

  recentFailovers(): number {
    const cutoff = this.now() - GLOBAL_WINDOW_MS;
    this.failoverTimes = this.failoverTimes.filter((time) => time > cutoff);
    return this.failoverTimes.length;
  }

  /** Mark a chain as exhausted so auto-failover stops retrying it. */
  markChainExhausted(chainId: string): void {
    this.exhaustedChains.add(chainId);
  }

  isChainExhausted(chainId: string): boolean {
    return this.exhaustedChains.has(chainId);
  }

  /** Clear exhausted state and handled set — called when settings change. */
  clearExhaustedChains(): void {
    this.exhaustedChains.clear();
  }

  clearHandled(): void {
    this.handled.clear();
  }

  recordSession(agentId: string, health: SessionHealth): void {
    this.sessionFailures.delete(agentId);
    this.sessions.set(agentId, health);
  }

  session(agentId: string): SessionHealth | null {
    return this.sessions.get(agentId) ?? null;
  }

  recordSessionFailure(agentId: string, ttlMs = SESSION_FAILURE_TTL_MS): void {
    this.sessionFailures.set(agentId, this.now() + ttlMs);
  }

  isSessionFailed(agentId: string): boolean {
    const until = this.sessionFailures.get(agentId);
    if (until === undefined) return false;
    if (until <= this.now()) {
      this.sessionFailures.delete(agentId);
      return false;
    }
    return true;
  }

  private pruneManualJobs(ttlMs = MANUAL_JOB_TTL_MS): void {
    const cutoff = this.now() - ttlMs;
    for (const [agentId, record] of this.manualJobs) {
      if (record.updatedAt <= cutoff) {
        this.manualJobs.delete(agentId);
      }
    }
  }

  startManualJob(agentId: string, ttlMs = MANUAL_JOB_TTL_MS): void {
    this.pruneManualJobs(ttlMs);
    this.manualJobs.set(agentId, {
      phase: "running",
      result: null,
      updatedAt: this.now(),
    });
  }

  finishManualJob(
    agentId: string,
    result: ManualFailoverResult,
    ttlMs = MANUAL_JOB_TTL_MS,
  ): void {
    this.pruneManualJobs(ttlMs);
    this.manualJobs.set(agentId, {
      phase: "done",
      result,
      updatedAt: this.now(),
    });
  }

  getManualJob(agentId: string, ttlMs = MANUAL_JOB_TTL_MS): FailoverStatus {
    this.pruneManualJobs(ttlMs);
    const record = this.manualJobs.get(agentId);
    if (!record) {
      return { phase: "idle", result: null };
    }
    return { phase: record.phase, result: record.result };
  }

  private pruneInternalAgents(): void {
    const now = this.now();
    for (const [agentId, expiresAt] of this.internalAgents) {
      if (expiresAt <= now) {
        this.internalAgents.delete(agentId);
      }
    }
  }

  /** Marks an internal helper agent (such as a summary session) so hooks and failover ignore it. */
  markInternalAgent(agentId: string, ttlMs = INTERNAL_AGENT_TTL_MS): void {
    this.pruneInternalAgents();
    this.internalAgents.set(agentId, this.now() + ttlMs);
  }

  isInternalAgent(agentId: string): boolean {
    const expiresAt = this.internalAgents.get(agentId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.internalAgents.delete(agentId);
      return false;
    }
    return true;
  }
}

