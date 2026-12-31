import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { FailureClass } from "../shared/contracts";
import type { ContinuitySettings } from "../shared/settings";
import { lastAssistantText, latestTurnItems } from "./timeline";

export interface Classification {
  class: Exclude<FailureClass, "manual">;
  evidence: string;
  /** Epoch milliseconds when the provider said the limit resets, if stated. */
  resetAt?: number;
}

const QUOTA = [
  /insufficient[_ ]quota/i,
  /usage limit (?:reached|exceeded)/i,
  // Codex phrases it with "has been" in the middle: "The usage limit has been reached
  // (stopReason=error, model=openai-codex/gpt-5.4)". Without this the failover stays blind.
  /usage limit\b[\s\S]{0,24}\breached\b/i,
  /you(?:'|’)?ve (?:hit|reached) your (?:usage |weekly |daily |monthly |session )?limit/i,
  /out of credits/i,
  /credit balance is too low/i,
  // Antigravity (agy acp): "Individual quota reached. ... Resets in 49h49m16s."
  /quota\s+(?:exceeded|exhausted|reached)/i,
  /exceeded your current quota/i,
  /resource[_ ]exhausted/i,
  /usage_limit/i,
];

const RATE_LIMIT = [/\b429\b/, /rate[_ ]limit(?:ed|_error|_exceeded)?\b/i, /too many requests/i];

const OVERLOADED = [/overloaded(?:_error)?/i, /\b529\b/, /over capacity/i, /at capacity/i];

// Match the whole provider status when the timeline carries it as unstructured text.
const STATUS_LINE = [
  /^Claude AI usage limit reached(?:\|\d{10,13})?\.?$/i,
  /^(?:\[System Error\] )?Codex error: The usage limit has been reached(?: \(stopReason=error, model=[\w./-]+\))?\.?$/i,
  /^You['’]ve (?:hit|reached) your (?:usage |weekly |daily |monthly |session )?limit\.?(?: (?:Please )?try again in \d+(?:\.\d+)? (?:seconds?|minutes?|hours?|days?)\.?)?$/i,
  /^(?:[?⚠]\uFE0F? )?Individual quota reached\.?(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in (?:\d+[dhms])+\.?)?$/i,
  /^(?:HTTP )?429[: ]+Too Many Requests\.?$/i,
  /^(?:HTTP )?529[: ]+(?:Overloaded|Overloaded Error|Service Overloaded)\.?$/i,
  /^HTTP (?:429|529)$/i,
  /^rate_limit_(?:error|exceeded)(?:: Too Many Requests)?\.?$/i,
  /^overloaded_error(?:: Overloaded)?\.?$/i,
];

export function classifyTurn(
  outcome: PluginTurnOutcome,
  timeline: readonly AgentTimelineItem[],
  triggers: ContinuitySettings["triggers"],
  now: number = Date.now(),
): Classification | null {
  if (outcome.kind === "canceled") {
    return null;
  }

  const evidence: string[] = [];
  if (outcome.kind === "failed") {
    evidence.push([outcome.error.code, outcome.error.message].filter(Boolean).join(": "));
  }

  const turn = latestTurnItems(timeline);
  for (const item of turn) {
    if (item.type === "error") {
      evidence.push(item.message);
    } else if (
      item.type === "notification" &&
      (item.level === "error" ||
        (item.level !== "info" && STATUS_LINE.some((pattern) => pattern.test(item.message.trim()))))
    ) {
      evidence.push(item.message);
    }
  }

  const assistant = lastAssistantText(turn);
  if (STATUS_LINE.some((pattern) => pattern.test(assistant))) {
    evidence.push(assistant);
  }

  const ordered: Array<[Classification["class"], RegExp[], boolean]> = [
    ["quota", QUOTA, triggers.quota],
    ["rate_limit", RATE_LIMIT, triggers.rateLimit],
    ["overloaded", OVERLOADED, triggers.overloaded],
  ];

  for (const text of evidence) {
    for (const [failureClass, patterns, enabled] of ordered) {
      if (!enabled || !patterns.some((pattern) => pattern.test(text))) {
        continue;
      }
      const resetAt = parseResetAt(text, now);
      return {
        class: failureClass,
        evidence: compact(text, 300),
        ...(resetAt === undefined ? {} : { resetAt }),
      };
    }
  }
  return null;
}

/** Best-effort parse of "resets at 3pm", "|1759300000", or "try again in 20 minutes". */
export function parseResetAt(text: string, now: number): number | undefined {
  const epoch = text.match(/\|(\d{10,13})\b/);
  if (epoch) {
    const value = Number(epoch[1]);
    const millis = value < 1e12 ? value * 1000 : value;
    if (millis > now) {
      return millis;
    }
  }

  // One or more "<n><unit>" parts: "20 minutes", "49h49m16s", "1 day, 2 hours and 5 minutes".
  const UNIT = String.raw`(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)`;
  const PART = String.raw`\d+(?:\.\d+)?\s*${UNIT}(?![a-z])`;
  const relative = text.match(
    new RegExp(String.raw`(?:try again|retry|resets?) in (${PART}(?:(?:\s*,\s*|\s+and\s+|\s*)${PART})*)`, "i"),
  );
  if (relative) {
    let total = 0;
    for (const part of relative[1]!.matchAll(new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(${UNIT})(?![a-z])`, "gi"))) {
      const unit = part[2]!.toLowerCase();
      const factor = unit.startsWith("d")
        ? 86_400_000
        : unit.startsWith("h")
          ? 3_600_000
          : unit.startsWith("m")
            ? 60_000
            : 1000;
      total += Number(part[1]) * factor;
    }
    return now + total;
  }

  const clock = text.match(/resets?(?: at)? (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (clock) {
    let hours = Number(clock[1]);
    const minutes = clock[2] ? Number(clock[2]) : 0;
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "pm" && hours < 12) hours += 12;
    if (meridiem === "am" && hours === 12) hours = 0;
    if (hours > 23 || minutes > 59) {
      return undefined;
    }
    const reset = new Date(now);
    reset.setHours(hours, minutes, 0, 0);
    if (reset.getTime() <= now) {
      reset.setDate(reset.getDate() + 1);
    }
    return reset.getTime();
  }
  return undefined;
}

function compact(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : single.slice(0, max - 1) + "…";
}
