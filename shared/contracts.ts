import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ContinuitySettingsSchema } from "./settings";

export const TRANSITION_KIND = "continuity-plus-transition";
export const TRANSITION_VERSION = 1;
export const TRANSITION_ROW_ID = "continuity-plus-transition";

export const FailureClassSchema = z.enum(["quota", "rate_limit", "overloaded", "manual"]);
export type FailureClass = z.output<typeof FailureClassSchema>;

export const TransitionStatusSchema = z.enum([
  "creating",
  "created",
  "failed",
  "exhausted",
  "halted",
]);
export type TransitionStatus = z.output<typeof TransitionStatusSchema>;

export const TransitionCardSchema = z.object({
  status: TransitionStatusSchema,
  reason: FailureClassSchema,
  evidence: z.string(),
  fromProvider: z.string(),
  toProvider: z.string().nullable(),
  toAgentId: z.string().nullable(),
  toTitle: z.string().nullable(),
  detail: z.string().nullable(),
  at: z.string(),
});
export type TransitionCard = z.output<typeof TransitionCardSchema>;

export const ManualFailoverResultSchema = z.object({
  status: z.enum(["created", "failed", "exhausted", "halted", "skipped"]),
  newAgentId: z.string().nullable(),
  message: z.string(),
});
export type ManualFailoverResult = z.output<typeof ManualFailoverResultSchema>;

export const FailoverNowInputSchema = z.object({
  agentId: z.string().min(1),
  /** Provider to continue on; omitted picks the next ready provider in the chain. */
  targetProvider: z.string().min(1).optional(),
  /**
   * Manual only. Open the successor on the current provider and model.
   * Automatic quota / rate-limit failover ignores this and never stays on the same provider.
   */
  sameProvider: z.boolean().optional(),
  /** "file" writes a compacted handoff file and points the successor at it. */
  handoff: z.enum(["inline", "file"]).optional(),
});
export type FailoverNowInput = z.input<typeof FailoverNowInputSchema>;

export const FailoverNowOutputSchema = z.object({
  status: z.enum(["started", "created", "failed", "exhausted", "halted", "skipped"]),
  newAgentId: z.string().nullable(),
  message: z.string(),
});
export type FailoverNowOutput = z.output<typeof FailoverNowOutputSchema>;

export const failoverNowRpc = defineRpc({
  name: "continuity-plus.failover-now",
  input: FailoverNowInputSchema,
  output: FailoverNowOutputSchema,
});

export const FailoverStatusSchema = z.object({
  phase: z.enum(["idle", "running", "done"]),
  result: ManualFailoverResultSchema.nullable(),
});
export type FailoverStatus = z.output<typeof FailoverStatusSchema>;

export const getFailoverStatusRpc = defineRpc({
  name: "continuity-plus.failover-status",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: FailoverStatusSchema,
});

export const SessionHealthSchema = z.object({
  /** Epoch milliseconds when the last turn ended. Null when the timeline has no timestamps. */
  lastTurnEndedAt: z.number().int().nullable(),
  turnCount: z.number().int().nonnegative(),
  timelineChars: z.number().int().nonnegative(),
  /** Authoritative context window token occupancy reported by Paseo host (`lastUsage.contextWindowUsedTokens`). */
  contextTokens: z.number().int().nonnegative().nullable().optional(),
  /** Context window maximum token capacity reported by Paseo host (`lastUsage.contextWindowMaxTokens`). */
  contextMaxTokens: z.number().int().nonnegative().nullable().optional(),
  /** True when the fallback timeline estimator sliced after a compaction boundary. */
  compacted: z.boolean().optional(),
});
export type SessionHealth = z.output<typeof SessionHealthSchema>;

export const getSessionHealthRpc = defineRpc({
  name: "continuity-plus.session-health",
  input: z.object({
    agentId: z.string().min(1),
    /**
     * When false, only return cached in-memory health without loading the full
     * timeline (avoids waking persisted agent sessions during background polling).
     */
    allowFallback: z.boolean().optional(),
  }),
  output: SessionHealthSchema.nullable(),
});

export const getSettingsRpc = defineRpc({
  name: "continuity-plus.get-settings",
  input: z.object({}),
  output: ContinuitySettingsSchema,
});

