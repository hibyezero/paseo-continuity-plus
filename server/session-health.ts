import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SessionHealth } from "../shared/contracts";
import {
  estimateTokensFromChars,
  overlayContextUsage,
  type ContextUsage,
} from "../shared/session-health";

/**
 * Shadow comparison flag: keep legacy counting active until real-session
 * calibration confirms v2 vs host token peak ratio sits stably within 0.8–1.3.
 */
export const USE_V2_TIMELINE_CHARS = false;

/** Baseline character mass assumed for a post-compaction summary (~8k tokens). */
export const COMPACT_SUMMARY_BASELINE_CHARS = 28_000;
const COMPACT_COMMAND_RE = /^\/compact(?:\s|$)/i;

const IMAGE_BASE64_EQUIVALENT_CHARS = 6_000;
const SUB_AGENT_LOG_TAIL_CHARS = 4_000;
const MAX_WALK_DEPTH = 20;
const SHADOW_LOG_MAX_BYTES = 256 * 1024;
const CONTINUITY_DIR = ".paseo/continuity-plus";
const SHADOW_LOG_FILE = "shadow-health.jsonl";

// Restrict to base64 alphabet + line breaks only (never spaces) so surrounding prose is never swallowed.
const DATA_URI_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{2000,}/g;
const RAW_BASE64_CHAR_RE = /^[A-Za-z0-9+/=\r\n]+$/;

/** Per-workspace write queue to prevent concurrent TOCTOU races on shadow-health.jsonl. */
const shadowQueues = new Map<string, Promise<void>>();

function enqueueShadowWrite<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const prev = shadowQueues.get(key) ?? Promise.resolve();
  const run = prev.then(task, task);
  const cleanup = run.then(
    () => {
      if (shadowQueues.get(key) === cleanup) shadowQueues.delete(key);
    },
    () => {
      if (shadowQueues.get(key) === cleanup) shadowQueues.delete(key);
    },
  );
  shadowQueues.set(key, cleanup);
  return run;
}

export interface BucketStats {
  legacy: number;
  v2: number;
  count: number;
}

export interface TimelineCharsBreakdown {
  legacyTotal: number;
  v2Total: number;
  byItemType: Record<string, BucketStats>;
  byToolDetailType: Record<string, BucketStats>;
  base64Blocks: number;
}

export interface ShadowHealthEntry {
  at: string;
  agentId: string;
  turnCount: number;
  legacyChars: number;
  v2Chars: number;
  estTokensLegacy: number;
  estTokensV2: number;
  ratio: number;
  base64Blocks: number;
  byItemType: Record<string, BucketStats>;
  byToolDetailType: Record<string, BucketStats>;
}

/** Conversation turns are user messages, so a live turn and a reloaded timeline agree. */
export function countTurns(timeline: readonly AgentTimelineItem[]): number {
  let count = 0;
  for (const item of timeline) {
    if (item.type === "user_message") count += 1;
  }
  return count;
}

/** Legacy character mass of the transcript (kept during shadow comparison). */
export function estimateTimelineCharsLegacy(timeline: readonly AgentTimelineItem[]): number {
  let chars = 0;
  for (const item of timeline) chars += itemCharsLegacy(item);
  return chars;
}

/**
 * Revised character mass (v2):
 * (a) edit counts oldString + newString (falling back to unifiedDiff only when both are absent);
 * (b) base64 / data-URI image payloads count as a fixed 6,000 chars per image;
 * (c) unknown / nested tool payloads walk string lengths recursively instead of JSON.stringify;
 * (d) sub_agent counts description + last 4k chars of log.
 * Reasoning and normal tool outputs are preserved to prevent under-reporting.
 */
export function estimateTimelineCharsV2(timeline: readonly AgentTimelineItem[]): number {
  let chars = 0;
  const counter = { base64Blocks: 0 };
  for (const item of timeline) chars += itemCharsV2(item, counter);
  return chars;
}

/** Rough character mass of the transcript. Controlled by USE_V2_TIMELINE_CHARS. */
export function estimateTimelineChars(timeline: readonly AgentTimelineItem[]): number {
  return USE_V2_TIMELINE_CHARS
    ? estimateTimelineCharsV2(timeline)
    : estimateTimelineCharsLegacy(timeline);
}

/** Splits timeline character counts by item type and tool detail type (legacy vs v2). */
export function charsBreakdown(timeline: readonly AgentTimelineItem[]): TimelineCharsBreakdown {
  const byItemType: Record<string, BucketStats> = {};
  const byToolDetailType: Record<string, BucketStats> = {};
  const counter = { base64Blocks: 0 };
  let legacyTotal = 0;
  let v2Total = 0;

  for (const item of timeline) {
    const legacy = itemCharsLegacy(item);
    const v2 = itemCharsV2(item, counter);
    legacyTotal += legacy;
    v2Total += v2;

    const itemBucket = (byItemType[item.type] ??= { legacy: 0, v2: 0, count: 0 });
    itemBucket.legacy += legacy;
    itemBucket.v2 += v2;
    itemBucket.count += 1;

    if (item.type === "tool_call") {
      const detailType = item.detail?.type ?? "unknown";
      const detailBucket = (byToolDetailType[detailType] ??= { legacy: 0, v2: 0, count: 0 });
      detailBucket.legacy += legacy;
      detailBucket.v2 += v2;
      detailBucket.count += 1;
    }
  }

  return {
    legacyTotal,
    v2Total,
    byItemType,
    byToolDetailType,
    base64Blocks: counter.base64Blocks,
  };
}

export function buildShadowHealthEntry(
  agentId: string,
  timeline: readonly AgentTimelineItem[],
  nowMs = Date.now(),
): ShadowHealthEntry {
  const breakdown = charsBreakdown(timeline);
  const turnCount = countTurns(timeline);
  const ratio =
    breakdown.legacyTotal > 0
      ? Number((breakdown.v2Total / breakdown.legacyTotal).toFixed(3))
      : 1;
  return {
    at: new Date(nowMs).toISOString(),
    agentId,
    turnCount,
    legacyChars: breakdown.legacyTotal,
    v2Chars: breakdown.v2Total,
    estTokensLegacy: estimateTokensFromChars(breakdown.legacyTotal),
    estTokensV2: estimateTokensFromChars(breakdown.v2Total),
    ratio,
    base64Blocks: breakdown.base64Blocks,
    byItemType: breakdown.byItemType,
    byToolDetailType: breakdown.byToolDetailType,
  };
}

/** Appends one shadow comparison JSONL record under `.paseo/continuity-plus/shadow-health.jsonl` (only called when PASEO_CONTINUITY_DEBUG_SHADOW=1). */
export async function appendShadowHealthLog(cwd: string, entry: ShadowHealthEntry): Promise<string> {
  return enqueueShadowWrite(cwd, async () => {
    const dir = join(cwd, CONTINUITY_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    });
    const file = join(dir, SHADOW_LOG_FILE);
    let line = `${JSON.stringify(entry)}\n`;
    if (Buffer.byteLength(line, "utf8") > SHADOW_LOG_MAX_BYTES) {
      const compact = {
        at: entry.at,
        agentId: entry.agentId,
        turnCount: entry.turnCount,
        legacyChars: entry.legacyChars,
        v2Chars: entry.v2Chars,
        estTokensLegacy: entry.estTokensLegacy,
        estTokensV2: entry.estTokensV2,
        ratio: entry.ratio,
        base64Blocks: entry.base64Blocks,
      };
      line = `${JSON.stringify(compact)}\n`;
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    const existing = await stat(file).catch(() => null);
    if (existing && existing.size + lineBytes > SHADOW_LOG_MAX_BYTES) {
      const prev = await readFile(file, "utf8").catch(() => "");
      const keptLines = prev.split("\n").filter((l) => l.length > 0);
      let keptBytes = keptLines.reduce((sum, l) => sum + Buffer.byteLength(`${l}\n`, "utf8"), 0);
      while (keptLines.length > 0 && keptBytes + lineBytes > SHADOW_LOG_MAX_BYTES) {
        const dropped = keptLines.shift()!;
        keptBytes -= Buffer.byteLength(`${dropped}\n`, "utf8");
      }
      const nextContent = keptLines.length > 0 ? `${keptLines.join("\n")}\n${line}` : line;
      await writeFile(file, nextContent, "utf8");
    } else {
      await appendFile(file, line, "utf8");
    }
    return file;
  });
}

export interface CompactionSlice {
  items: readonly AgentTimelineItem[];
  compacted: boolean;
}

function hasErrorBeforeNextUserMessage(
  timeline: readonly AgentTimelineItem[],
  startIndex: number,
): boolean {
  for (let j = startIndex; j < timeline.length; j += 1) {
    const next = timeline[j]!;
    if (next.type === "user_message") return false;
    if (next.type === "error") return true;
  }
  return false;
}

/**
 * Slices a canonical timeline after the latest effective compaction boundary so
 * fallback character/turn estimates reset after `/compact` or auto-compaction.
 */
export function sliceAfterLastCompaction(
  timeline: readonly AgentTimelineItem[],
): CompactionSlice {
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i]!;
    if (item.type === "compaction" && item.status === "completed") {
      return { items: timeline.slice(i + 1), compacted: true };
    }
    if (
      item.type === "user_message" &&
      COMPACT_COMMAND_RE.test(item.text.trim()) &&
      !hasErrorBeforeNextUserMessage(timeline, i + 1)
    ) {
      return { items: timeline.slice(i + 1), compacted: true };
    }
  }
  return { items: timeline, compacted: false };
}

export function measureTimeline(
  timeline: readonly AgentTimelineItem[],
): Pick<SessionHealth, "turnCount" | "timelineChars" | "compacted"> {
  const sliced = sliceAfterLastCompaction(timeline);
  const turnCount = countTurns(sliced.items);
  const rawChars = estimateTimelineChars(sliced.items);
  if (sliced.compacted) {
    return {
      turnCount,
      timelineChars: rawChars + COMPACT_SUMMARY_BASELINE_CHARS,
      compacted: true,
    };
  }
  return {
    turnCount,
    timelineChars: rawChars,
  };
}

export function healthFromLoaded(
  items: readonly AgentTimelineItem[],
  lastTimestampMs: number | null,
  usage?: ContextUsage | null,
): SessionHealth {
  const base: SessionHealth = {
    lastTurnEndedAt: lastTimestampMs === null ? null : Math.trunc(lastTimestampMs),
    ...measureTimeline(items),
  };
  return overlayContextUsage(base, usage) ?? base;
}

/** Latest parseable entry timestamp, or null when the page has none. */
export function latestTimestampMs(entries: readonly { timestamp?: unknown }[]): number | null {
  let latest: number | null = null;
  for (const entry of entries) {
    const ms = timestampMs(entry.timestamp);
    if (ms === null) continue;
    if (latest === null || ms > latest) latest = ms;
  }
  return latest;
}

function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function itemCharsLegacy(item: AgentTimelineItem): number {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text.length;
    case "error":
    case "notification":
      return item.message.length;
    case "todo":
      return item.items.reduce((sum, task) => sum + task.text.length, 0);
    case "compaction":
      return 0;
    case "plugin":
      return jsonChars(item.data);
    case "tool_call":
      return item.name.length + jsonChars(item.detail) + jsonChars(item.error);
    default:
      return jsonChars(item);
  }
}

function itemCharsV2(item: AgentTimelineItem, counter: { base64Blocks: number }): number {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return stringContentChars(item.text, counter);
    case "error":
    case "notification":
      return stringContentChars(item.message, counter);
    case "todo":
      return item.items.reduce((sum, task) => sum + task.text.length, 0);
    case "compaction":
      return 0;
    case "plugin":
      return walkContentChars(item.data, counter);
    case "tool_call":
      return (
        item.name.length +
        toolDetailCharsV2(item.detail, counter) +
        walkContentChars(item.error, counter)
      );
    default:
      return walkContentChars(item, counter);
  }
}

function toolDetailCharsV2(detail: ToolCallDetail, counter: { base64Blocks: number }): number {
  switch (detail.type) {
    case "edit": {
      const hasOldOrNew =
        typeof detail.oldString === "string" || typeof detail.newString === "string";
      const bodyChars = hasOldOrNew
        ? stringContentChars(detail.oldString ?? "", counter) +
          stringContentChars(detail.newString ?? "", counter)
        : stringContentChars(detail.unifiedDiff ?? "", counter);
      return detail.filePath.length + bodyChars;
    }
    case "read":
      return detail.filePath.length + stringContentChars(detail.content ?? "", counter);
    case "write":
      return detail.filePath.length + stringContentChars(detail.content ?? "", counter);
    case "shell":
      return (
        detail.command.length +
        (detail.cwd?.length ?? 0) +
        stringContentChars(detail.output ?? "", counter)
      );
    case "sub_agent":
      return (
        (detail.subAgentType?.length ?? 0) +
        stringContentChars(detail.description ?? "", counter) +
        Math.min((detail.log ?? "").length, SUB_AGENT_LOG_TAIL_CHARS)
      );
    case "search":
      return (
        detail.query.length +
        stringContentChars(detail.content ?? "", counter) +
        (detail.filePaths ? detail.filePaths.reduce((sum, p) => sum + p.length, 0) : 0) +
        (detail.webResults
          ? detail.webResults.reduce((sum, r) => sum + r.title.length + r.url.length, 0)
          : 0) +
        (detail.annotations ? detail.annotations.reduce((sum, a) => sum + a.length, 0) : 0)
      );
    case "fetch":
      return (
        detail.url.length +
        stringContentChars(detail.prompt ?? "", counter) +
        stringContentChars(detail.result ?? "", counter)
      );
    case "plan":
      return stringContentChars(detail.text, counter);
    case "plain_text":
      return (detail.label?.length ?? 0) + stringContentChars(detail.text ?? "", counter);
    case "worktree_setup":
      return (
        detail.worktreePath.length +
        detail.branchName.length +
        Math.min((detail.log ?? "").length, SUB_AGENT_LOG_TAIL_CHARS)
      );
    case "unknown":
      return (
        walkContentChars(detail.input, counter) + walkContentChars(detail.output, counter)
      );
  }
}

function hasBase64Diversity(slice: string): boolean {
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  const unique = new Set<number>();
  for (let i = 0; i < slice.length; i += 1) {
    const code = slice.charCodeAt(i);
    if (code === 10 || code === 13) continue;
    if (code >= 65 && code <= 90) hasUpper = true;
    else if (code >= 97 && code <= 122) hasLower = true;
    else if (code >= 48 && code <= 57) hasDigit = true;
    unique.add(code);
  }
  return hasUpper && hasLower && hasDigit && unique.size >= 16;
}

/** Detects standalone raw base64 blobs while avoiding false positives on repeated chars or plain English. */
export function isRawBase64Blob(text: string): boolean {
  if (text.length < 2_000) return false;
  if (!RAW_BASE64_CHAR_RE.test(text)) return false;
  const mid = Math.floor(text.length / 2);
  return (
    hasBase64Diversity(text.slice(0, 512)) &&
    hasBase64Diversity(text.slice(Math.max(0, mid - 128), mid + 128)) &&
    hasBase64Diversity(text.slice(Math.max(0, text.length - 256)))
  );
}

export function stringContentChars(text: string, counter?: { base64Blocks: number }): number {
  if (!text) return 0;
  if (text.includes("data:image/")) {
    let blocks = 0;
    let total = 0;
    let lastIndex = 0;
    DATA_URI_IMAGE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DATA_URI_IMAGE_RE.exec(text)) !== null) {
      total += match.index - lastIndex;
      total += IMAGE_BASE64_EQUIVALENT_CHARS;
      blocks += 1;
      lastIndex = match.index + match[0].length;
    }
    if (blocks > 0) {
      total += text.length - lastIndex;
      if (counter) counter.base64Blocks += blocks;
      return total;
    }
  }
  if (isRawBase64Blob(text)) {
    if (counter) counter.base64Blocks += 1;
    return IMAGE_BASE64_EQUIVALENT_CHARS;
  }
  return text.length;
}

function walkContentChars(
  value: unknown,
  counter: { base64Blocks: number },
  depth = 0,
  seen?: WeakSet<object>,
): number {
  if (value == null) return 0;
  if (typeof value === "string") return stringContentChars(value, counter);
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (typeof value !== "object") return 0;

  const visited = seen ?? new WeakSet<object>();
  if (visited.has(value)) return 0;
  visited.add(value);

  if (depth >= MAX_WALK_DEPTH) {
    // At max depth, still count direct primitive values so leaf strings are not silently dropped.
    let leaf = 0;
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") leaf += stringContentChars(entry, counter);
        else if (typeof entry === "number" || typeof entry === "boolean") leaf += String(entry).length;
      }
    } else {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        leaf += key.length;
        if (typeof entry === "string") leaf += stringContentChars(entry, counter);
        else if (typeof entry === "number" || typeof entry === "boolean") leaf += String(entry).length;
      }
    }
    return leaf;
  }

  let total = 0;
  if (Array.isArray(value)) {
    for (const entry of value) {
      total += walkContentChars(entry, counter, depth + 1, visited);
    }
    return total;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    total += key.length + walkContentChars(entry, counter, depth + 1, visited);
  }
  return total;
}

function jsonChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value == null) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}
