import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { FailureClass } from "../shared/contracts";
import { userMessages } from "./timeline";

export interface HandoffMeta {
  fromAgentId: string;
  fromProvider: string;
  cwd: string;
  reason: FailureClass;
  evidence: string;
}

export interface HandoffOptions {
  /** Hard ceiling on line count (default 600 when single-read cap is enabled). */
  maxLines?: number;
  /** Hard ceiling on UTF-8 byte size (default 44_000 when single-read cap is enabled). */
  maxBytes?: number;
  /** Enforce single-read ceiling (<=30k chars, <=44k UTF-8 bytes, <=600 lines). */
  enforceSingleReadCap?: boolean;
}

// Reserve 1 char, 1 byte, and 1 line for writeHandoffFile's trailing newline so the file
// on disk strictly obeys <= 30,000 chars, <= 44,000 UTF-8 bytes, and <= 600 lines.
const SINGLE_READ_MAX_CHARS = 30_000 - 1;
const SINGLE_READ_MAX_BYTES = 44_000 - 1;
const SINGLE_READ_MAX_LINES = 600 - 1;

const TASK_CAP = 4_000;
const USER_MSG_CAP = 4_000;
const USER_MSG_TOTAL_LIMIT = 15_000;
const USER_MSG_MIDDLE_CAP = 800;
const LATEST_CONCLUSION_CAP = 8_000;
const RECENT_CONCLUSION_CAP = 4_000;
const OLDER_CONCLUSION_CAP = 1_500;
const PROGRESS_CAP = 300;
const SUB_AGENT_VERDICT_CAP = 3_000;
const FAILED_CMD_CAP = 200;
const FAILED_ERROR_CAP = 300;
const SHELL_OK_CMD_CAP = 200;
const SHELL_OK_TAIL_CAP = 200;
const TOOL_OUTPUT_TAIL = 800;
const TOOL_ERROR_CAP = 300;
const NOTE_CAP = 500;
const MAX_MODIFIED_FILES = 40;
const MAX_READ_FILES = 40;
const MAX_TASK_ITEMS = 30;
const MAX_VERDICTS = 5;

const REASON_TEXT: Record<FailureClass, string> = {
  quota: "usage quota exhausted",
  rate_limit: "rate limited",
  overloaded: "provider overloaded",
  manual: "manual failover requested by the user",
};

const IMPORTANT_SHELL_LINE_RE =
  /\b(?:STATUS|SCORE|PASS|FAIL|MATCH|ERROR|WARN|Tests|Test Files|passed|failed|exit code|speedup|median_ms|VERDICT)\b/i;

const FILE_MODIFY_TOOL_RE = /(?:edit|write|apply_edit|apply_patch|create_file|patch|save_file|replace)/i;
const FILE_READ_TOOL_RE = /(?:^read_file$|^read$|fast_read_slices|read_slices)/i;

export interface FailedActionSummary {
  toolName: string;
  command: string;
  error: string;
  count: number;
}

export interface SubAgentVerdict {
  label: string;
  text: string;
  fromAgentResponse: boolean;
}

interface TurnEntry {
  kind: "conclusion" | "progress" | "noise" | "important";
  text: string;
  /** Raw un-capped text for conclusion items so we can re-cap under tight budgets. */
  rawText?: string;
}

interface ParsedTurn {
  turnIndex: number;
  revIdx: number;
  /** Position among user-bearing turns (0..totalUsers-1), or -1 if no user message. */
  userPos: number;
  rawUserText: string | null;
  entries: TurnEntry[];
}

/**
 * Builds the first prompt for the successor agent from the previous agent's timeline.
 * Removes high-volume tool noise, preserves lifelines (user turns, recent conclusions,
 * modified files, sub-agent verdicts, failed actions, latest task list), and respects
 * single-pass read caps (<=30k chars, <=44KB UTF-8, <=600 lines) in automatic mode.
 */
export function buildHandoffPrompt(
  timeline: readonly AgentTimelineItem[],
  meta: HandoffMeta,
  budgetChars: number,
  options: HandoffOptions = {},
): string {
  const merged = mergeAssistantChunks(timeline);
  const users = userMessages(merged);
  const firstTask = users[0] ?? "";
  const latestRequest = users.length > 1 ? users[users.length - 1]! : "";
  const awaitingChoice = detectAwaitingUserChoice(merged);

  const singleReadCap = options.enforceSingleReadCap ?? budgetChars <= 60_000;
  const charLimit = singleReadCap ? Math.min(budgetChars, SINGLE_READ_MAX_CHARS) : budgetChars;
  const byteLimit =
    options.maxBytes !== undefined
      ? Math.max(1, options.maxBytes - 1)
      : singleReadCap
        ? SINGLE_READ_MAX_BYTES
        : Number.POSITIVE_INFINITY;
  const lineLimit =
    options.maxLines !== undefined
      ? Math.max(1, options.maxLines - 1)
      : singleReadCap
        ? SINGLE_READ_MAX_LINES
        : Number.POSITIVE_INFINITY;

  const headerLines = [
    "# Continuity Plus handoff",
    "",
    `The previous agent (provider \`${meta.fromProvider}\`, agent id \`${meta.fromAgentId}\`) stopped: ${REASON_TEXT[meta.reason]}${meta.evidence ? ` — "${meta.evidence}"` : ""}.`,
    `You are continuing the same task in the same working directory \`${displayPath(meta.cwd)}\`.`,
    "Any file changes the previous agent made are already on disk. Inspect the current state (for example `git status` and `git diff`) before acting.",
    awaitingChoice
      ? "STATUS: AWAITING USER CHOICE. The previous agent has ALREADY answered the latest user request and presented numbered options. Do NOT redo or re-answer the latest user request — confirm you have the context and wait for the user's choice (or act directly if the user already replied with their choice)."
      : "Do not redo work that is already complete. Continue from the latest user request; if the transcript ends mid-step, finish that step.",
    "The sections below were extracted from the previous agent's timeline with pure noise stripped.",
  ];
  const header = headerLines.join("\n");

  const modifiedFiles = extractModifiedFiles(merged, meta.cwd);
  const readFiles = extractReadFiles(merged, meta.cwd);
  const todo = extractLatestTaskList(merged);
  const failedActions = extractFailedActions(merged);
  const verdicts = extractSubAgentVerdicts(merged);
  const turns = buildStructuredTurns(merged);

  const fits = (candidate: string): boolean => {
    if (candidate.length > charLimit) return false;
    if (byteLimit < Number.POSITIVE_INFINITY && Buffer.byteLength(candidate, "utf8") > byteLimit) {
      return false;
    }
    if (lineLimit < Number.POSITIVE_INFINITY && countLines(candidate) > lineLimit) {
      return false;
    }
    return true;
  };

  interface RenderConfig {
    includeNoise: boolean;
    includeProgress: boolean;
    includeReadFiles: boolean;
    olderConclusionCap: number;
    dropOlderConclusionsBeforeRev: number | null;
    verdictCap: number;
    maxVerdicts: number;
    maxFailed: number;
    maxModified: number;
    maxRead: number;
    maxUserMsgCap: number;
    middleUserCap: number;
    latestConclusionCap: number;
    secondLatestConclusionCap: number;
    compactTranscriptOnly: boolean;
  }

  const assemble = (cfg: RenderConfig): string => {
    const parts: string[] = [header];
    if (firstTask) {
      parts.push(section("Original task", cap(firstTask, Math.min(TASK_CAP, cfg.maxUserMsgCap))));
    }
    if (latestRequest && latestRequest !== firstTask) {
      const label = awaitingChoice ? "Latest user request (already answered — awaiting user choice)" : "Latest user request";
      parts.push(section(label, cap(latestRequest, Math.min(TASK_CAP, cfg.maxUserMsgCap))));
    }
    if (modifiedFiles.length > 0 && cfg.maxModified > 0) {
      const shown = modifiedFiles.slice(0, cfg.maxModified);
      const suffix =
        modifiedFiles.length > shown.length
          ? `\n- [… ${modifiedFiles.length - shown.length} more modified files …]`
          : "";
      parts.push(
        section("Files modified", shown.map((file) => `- \`${file}\``).join("\n") + suffix),
      );
    }
    if (todo) {
      parts.push(section("Latest task list", todo));
    }
    if (failedActions.length > 0 && cfg.maxFailed > 0) {
      const shown = failedActions.slice(-cfg.maxFailed);
      const lines = shown.map((a) => {
        const repeat = a.count > 1 ? ` (×${a.count})` : "";
        const cmd = a.command ? `\`${a.command}\`` : "";
        const err = a.error ? ` — ${a.error}` : "";
        return `- **${a.toolName}**${repeat}${cmd ? `: ${cmd}` : ""}${err}`;
      });
      parts.push(section("Failed / blocked actions", lines.join("\n")));
    }
    if (verdicts.length > 0 && cfg.verdictCap > 0 && cfg.maxVerdicts > 0) {
      const shownVerdicts = verdicts.slice(-cfg.maxVerdicts);
      const perVerdictCap = Math.max(400, Math.min(cfg.verdictCap, Math.floor(6_000 / shownVerdicts.length)));
      const blocks = shownVerdicts.map(
        (v) =>
          `### ${v.label}\n\n${v.fromAgentResponse ? cap(v.text, perVerdictCap) : tail(v.text, perVerdictCap)}`,
      );
      parts.push(section("Sub-agent & review verdicts", blocks.join("\n\n")));
    }
    if (cfg.includeReadFiles && readFiles.length > 0 && cfg.maxRead > 0) {
      const shown = readFiles.slice(0, cfg.maxRead);
      const more = readFiles.length > shown.length ? `, … (+${readFiles.length - shown.length})` : "";
      parts.push(section("Files read", shown.map((f) => `\`${f}\``).join(", ") + more));
    }

    const transcriptLines: string[] = [];
    let omittedCount = 0;

    const totalUsers = turns.filter((t) => t.rawUserText !== null).length;
    const compressMiddleByTotal =
      turns.reduce(
        (sum, t) => sum + (t.rawUserText !== null ? Math.min(t.rawUserText.trim().length, USER_MSG_CAP) : 0),
        0,
      ) > USER_MSG_TOTAL_LIMIT;

    for (const turn of turns) {
      if (turn.rawUserText !== null) {
        const isProtectedUser = turn.userPos === 0 || turn.userPos >= totalUsers - 5;
        const userCap = isProtectedUser
          ? cfg.maxUserMsgCap
          : compressMiddleByTotal
            ? Math.min(USER_MSG_MIDDLE_CAP, cfg.middleUserCap)
            : cfg.middleUserCap;
        transcriptLines.push(`USER: ${cap(turn.rawUserText, userCap)}`);
      }
      for (const entry of turn.entries) {
        if (entry.kind === "noise") {
          if (!cfg.includeNoise) {
            omittedCount += 1;
            continue;
          }
          transcriptLines.push(entry.text);
        } else if (entry.kind === "progress") {
          if (!cfg.includeProgress) {
            omittedCount += 1;
            continue;
          }
          transcriptLines.push(entry.text);
        } else if (entry.kind === "conclusion") {
          if (
            cfg.dropOlderConclusionsBeforeRev !== null &&
            turn.revIdx >= cfg.dropOlderConclusionsBeforeRev
          ) {
            omittedCount += 1;
            continue;
          }
          let limit: number;
          if (turn.revIdx === 0) limit = cfg.latestConclusionCap;
          else if (turn.revIdx === 1) limit = cfg.secondLatestConclusionCap;
          else if (turn.revIdx <= 4) limit = Math.min(RECENT_CONCLUSION_CAP, cfg.olderConclusionCap);
          else limit = Math.min(OLDER_CONCLUSION_CAP, cfg.olderConclusionCap);
          const body =
            turn.revIdx === 0 && awaitingChoice
              ? capPreserveTail(entry.rawText ?? entry.text, limit, Math.min(2_000, Math.floor(limit * 0.5)))
              : cap(entry.rawText ?? entry.text, limit);
          transcriptLines.push(`ASSISTANT: ${body}`);
        } else {
          if (cfg.compactTranscriptOnly && turn.revIdx >= 2) {
            omittedCount += 1;
            continue;
          }
          transcriptLines.push(entry.text);
        }
      }
    }

    if (omittedCount > 0) {
      transcriptLines.unshift(
        `[… ${omittedCount} earlier item${omittedCount === 1 ? "" : "s"} omitted …]`,
      );
    }

    parts.push(section("Transcript (oldest first)", transcriptLines.join("\n\n") || "(empty)"));
    return redact(parts.join("\n\n"));
  };

  // Progressive degradation order:
  // 1) Strip noise tools + mid-turn progress narration
  // 2) Drop Files read list
  // 3) Tighten older turn conclusions (revIdx >= 2) to 1,500 -> 800 -> drop oldest conclusions (keeping all user messages)
  // 4) Tighten sub-agent verdicts & failed actions if still over
  // 5) Compress middle user messages while protecting first/latest user & final 2 conclusions
  // 6) Last resort: middle-out hard cap preserving header AND trailing latest conclusion/options.
  const baseCfg: RenderConfig = {
    includeNoise: true,
    includeProgress: true,
    includeReadFiles: true,
    olderConclusionCap: RECENT_CONCLUSION_CAP,
    dropOlderConclusionsBeforeRev: null,
    verdictCap: SUB_AGENT_VERDICT_CAP,
    maxVerdicts: MAX_VERDICTS,
    maxFailed: 20,
    maxModified: MAX_MODIFIED_FILES,
    maxRead: MAX_READ_FILES,
    maxUserMsgCap: USER_MSG_CAP,
    middleUserCap: USER_MSG_CAP,
    latestConclusionCap: LATEST_CONCLUSION_CAP,
    secondLatestConclusionCap: RECENT_CONCLUSION_CAP,
    compactTranscriptOnly: false,
  };

  const levels: Array<Partial<RenderConfig>> = [
    {},
    { includeNoise: false, includeProgress: false },
    { includeNoise: false, includeProgress: false, includeReadFiles: false },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, olderConclusionCap: OLDER_CONCLUSION_CAP },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, olderConclusionCap: 800, compactTranscriptOnly: true },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, olderConclusionCap: 400, dropOlderConclusionsBeforeRev: 4, compactTranscriptOnly: true },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, dropOlderConclusionsBeforeRev: 2, compactTranscriptOnly: true },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, dropOlderConclusionsBeforeRev: 2, verdictCap: 1_500, maxVerdicts: 3, maxFailed: 8, maxModified: 25, compactTranscriptOnly: true },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, dropOlderConclusionsBeforeRev: 2, verdictCap: 800, maxVerdicts: 2, maxFailed: 5, maxModified: 20, middleUserCap: 800, secondLatestConclusionCap: 2_000, compactTranscriptOnly: true },
    { includeNoise: false, includeProgress: false, includeReadFiles: false, dropOlderConclusionsBeforeRev: 2, verdictCap: 500, maxVerdicts: 1, maxFailed: 4, maxModified: 15, maxUserMsgCap: 1_500, middleUserCap: 400, latestConclusionCap: 4_000, secondLatestConclusionCap: 1_000, compactTranscriptOnly: true },
  ];

  let best = "";
  for (const patch of levels) {
    const candidate = assemble({ ...baseCfg, ...patch });
    best = candidate;
    if (fits(candidate)) return candidate;
  }

  return enforceHardCaps(best, charLimit, byteLimit, lineLimit);
}

/** Windows paths use backslashes. A later reader treats `\n` and `\t` as escapes and opens the wrong place. */
export function displayPath(file: string): string {
  return file.replace(/\\/g, "/");
}

function normalizeDisplayPath(file: string, baseCwd?: string): string {
  let normalized = displayPath(file.trim());
  // Fix `/D:/path` leading slash artifacts emitted by some tool wrappers on Windows.
  if (/^\/[A-Za-z]:\//.test(normalized)) {
    normalized = normalized.slice(1);
  }
  if (
    baseCwd &&
    normalized &&
    !/^[A-Za-z]:\//.test(normalized) &&
    !normalized.startsWith("/")
  ) {
    const cleanBase = normalizeDisplayPath(baseCwd).replace(/\/+$/, "");
    normalized = `${cleanBase}/${normalized.replace(/^\.\//, "")}`;
  }
  return normalized;
}

function section(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * Enforces single-read caps on an assembled handoff (including any prepended LLM summary).
 * Trims from the MIDDLE in a converging loop so both the top header/summary and bottom
 * latest conclusion + option menu survive, and guarantees chars, UTF-8 bytes, AND lines
 * simultaneously satisfy the strict ceilings.
 */
export function enforceSingleReadCaps(
  text: string,
  limits: { maxChars?: number; maxBytes?: number; maxLines?: number } = {},
): string {
  const charLimit = limits.maxChars ?? SINGLE_READ_MAX_CHARS;
  const byteLimit =
    limits.maxBytes !== undefined ? Math.max(1, limits.maxBytes - 1) : SINGLE_READ_MAX_BYTES;
  const lineLimit =
    limits.maxLines !== undefined ? Math.max(1, limits.maxLines - 1) : SINGLE_READ_MAX_LINES;
  return enforceHardCaps(text, charLimit, byteLimit, lineLimit);
}

/**
 * Last-resort hard cap: trims from the MIDDLE in a converging loop so both the header/task
 * metadata (top) and the latest turn conclusion + option menu (bottom) survive intact, and
 * re-checks line/char/byte limits together so no pass rebounds another dimension.
 */
function enforceHardCaps(
  text: string,
  charLimit: number,
  byteLimit: number,
  lineLimit: number,
): string {
  const divider = "\n\n[… middle truncated to preserve header and latest turn conclusion …]\n\n";
  const divBytes = Buffer.byteLength(divider, "utf8");
  let current = text;

  // Trim at most one dimension per pass so char/byte slicing never re-inserts a second divider
  // that pushes line count back above lineLimit.
  for (let pass = 0; pass < 8; pass += 1) {
    if (byteLimit < Number.POSITIVE_INFINITY && Buffer.byteLength(current, "utf8") > byteLimit) {
      const budgetBytes = Math.max(0, byteLimit - divBytes);
      if (budgetBytes === 0) {
        current = sliceTailByUtf8Bytes(current, byteLimit);
      } else {
        const headByteBudget = Math.floor(budgetBytes * 0.3);
        const tailByteBudget = budgetBytes - headByteBudget;
        current = `${sliceHeadByUtf8Bytes(current, headByteBudget)}${divider}${sliceTailByUtf8Bytes(current, tailByteBudget)}`;
      }
      continue;
    }

    if (current.length > charLimit) {
      const budget = Math.max(0, charLimit - divider.length);
      if (budget === 0) {
        current = current.slice(0, charLimit);
      } else {
        const headBudget = Math.floor(budget * 0.3);
        const tailBudget = budget - headBudget;
        current = `${current.slice(0, headBudget)}${divider}${current.slice(current.length - tailBudget)}`;
      }
      continue;
    }

    if (lineLimit < Number.POSITIVE_INFINITY && countLines(current) > lineLimit) {
      const lines = current.split("\n");
      const dividerNewlines = 4;
      const budgetLines = Math.max(2, lineLimit - dividerNewlines);
      const headLines = Math.max(1, Math.floor(budgetLines * 0.35));
      const tailLines = Math.max(1, budgetLines - headLines);
      current = `${lines.slice(0, headLines).join("\n")}${divider}${lines.slice(lines.length - tailLines).join("\n")}`;
      continue;
    }

    return current;
  }

  return current;
}

function sliceHeadByUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo);
}

function sliceTailByUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(text.length - mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(text.length - lo);
}

/** Extracts unique modified file paths from edit, write, and unknown tools (including apply_edits). */
export function extractModifiedFiles(
  timeline: readonly AgentTimelineItem[],
  cwd?: string,
): string[] {
  const seen = new Set<string>();
  const inWorkspace: string[] = [];
  const external: string[] = [];
  const cwdPrefix = cwd ? `${normalizeDisplayPath(cwd).replace(/\/+$/, "").toLowerCase()}/` : "";

  const pushPath = (raw: unknown, baseCwd?: string) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const normalized = normalizeDisplayPath(raw, baseCwd ?? cwd);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) return;
    seen.add(key);
    if (cwdPrefix && key.startsWith(cwdPrefix)) {
      inWorkspace.push(normalized);
    } else {
      external.push(normalized);
    }
  };

  for (const item of timeline) {
    if (item.type !== "tool_call") continue;
    const detail = item.detail;
    if (detail.type === "edit" || detail.type === "write") {
      pushPath(detail.filePath);
      continue;
    }
    if (detail.type === "unknown" && detail.input && typeof detail.input === "object") {
      const input = detail.input as Record<string, unknown>;
      const inputCwd = typeof input.cwd === "string" ? input.cwd : cwd;
      if (Array.isArray(input.edits)) {
        const beforeCount = inWorkspace.length + external.length;
        for (const editEntry of input.edits) {
          if (editEntry && typeof editEntry === "object") {
            const rec = editEntry as Record<string, unknown>;
            pushPath(rec.path ?? rec.filePath ?? rec.file_path ?? rec.Path, inputCwd);
          }
        }
        if (inWorkspace.length + external.length > beforeCount) continue;
      }
      if (item.name !== "update_steps" && FILE_MODIFY_TOOL_RE.test(item.name)) {
        pushPath(
          input.path ?? input.filePath ?? input.file_path ?? input.Path ?? input.target_file,
          inputCwd,
        );
      }
    }
  }

  return [...inWorkspace, ...external];
}

/** Extracts unique read file paths for compact reporting. */
export function extractReadFiles(
  timeline: readonly AgentTimelineItem[],
  cwd?: string,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushPath = (raw: unknown, baseCwd?: string) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const normalized = normalizeDisplayPath(raw, baseCwd ?? cwd);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) return;
    seen.add(key);
    ordered.push(normalized);
  };

  for (const item of timeline) {
    if (item.type !== "tool_call") continue;
    if (item.detail.type === "read") {
      pushPath(item.detail.filePath);
    } else if (
      item.detail.type === "unknown" &&
      FILE_READ_TOOL_RE.test(item.name) &&
      item.detail.input &&
      typeof item.detail.input === "object"
    ) {
      const input = item.detail.input as Record<string, unknown>;
      const inputCwd = typeof input.cwd === "string" ? input.cwd : cwd;
      pushPath(input.path ?? input.filePath ?? input.file_path ?? input.Path, inputCwd);
      if (Array.isArray(input.outlines)) {
        for (const p of input.outlines) pushPath(p, inputCwd);
      }
      if (Array.isArray(input.slices)) {
        for (const s of input.slices) {
          if (s && typeof s === "object") pushPath((s as Record<string, unknown>).path, inputCwd);
        }
      }
    }
  }
  return ordered;
}

/** Extracts the latest task list from either native `todo` items or `update_steps` tool calls. */
export function extractLatestTaskList(timeline: readonly AgentTimelineItem[]): string | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index]!;
    if (item.type === "todo" && item.items.length > 0) {
      const kept = item.items.slice(-MAX_TASK_ITEMS);
      const omitted = item.items.length - kept.length;
      const lines = kept.map((task) => {
        const status = (task as { status?: string }).status;
        const done = task.completed === true || status === "completed";
        const inProgress = !done && status === "in_progress";
        const mark = done ? "x" : inProgress ? "~" : " ";
        return `- [${mark}] ${cap(oneLine(task.text), 200)}${inProgress ? " (in progress)" : ""}`;
      });
      if (omitted > 0) {
        lines.unshift(`- [… ${omitted} earlier tasks omitted …]`);
      }
      return lines.join("\n");
    }
    if (
      item.type === "tool_call" &&
      item.name === "update_steps" &&
      item.detail.type === "unknown" &&
      item.detail.input &&
      typeof item.detail.input === "object"
    ) {
      const steps = (item.detail.input as Record<string, unknown>).steps;
      if (Array.isArray(steps) && steps.length > 0) {
        const kept = steps.slice(-MAX_TASK_ITEMS);
        const omitted = steps.length - kept.length;
        const lines: string[] = [];
        for (const step of kept) {
          if (!step || typeof step !== "object") continue;
          const rec = step as Record<string, unknown>;
          const title = typeof rec.title === "string" ? cap(oneLine(rec.title), 200) : "";
          if (!title) continue;
          const status = typeof rec.status === "string" ? rec.status : "pending";
          const mark =
            status === "done"
              ? "x"
              : status === "in_progress"
                ? "~"
                : status === "failed"
                  ? "!"
                  : status === "skipped"
                    ? "-"
                    : " ";
          const tag = status === "in_progress" ? " (in progress)" : status === "failed" ? " (failed)" : "";
          lines.push(`- [${mark}] ${title}${tag}`);
        }
        if (lines.length > 0) {
          if (omitted > 0) {
            lines.unshift(`- [… ${omitted} earlier steps omitted …]`);
          }
          return lines.join("\n");
        }
      }
    }
  }
  return null;
}

/** Deduplicates failed or hook-blocked tool actions by tool name + rule/error root cause. */
export function extractFailedActions(timeline: readonly AgentTimelineItem[]): FailedActionSummary[] {
  const byKey = new Map<string, FailedActionSummary>();
  const order: string[] = [];

  for (const item of timeline) {
    if (item.type !== "tool_call") continue;
    const isShellNonZero =
      item.detail.type === "shell" &&
      item.detail.exitCode != null &&
      item.detail.exitCode !== 0;
    if (item.status !== "failed" && !isShellNonZero) continue;

    const command = summarizeToolCommand(item.detail);
    const rawOutput = item.detail.type === "shell" ? (item.detail.output ?? "") : "";
    const rawError = item.error != null ? stringify(item.error) : "";
    const mergedError = mergeOutputAndError(rawOutput, rawError);
    const ruleMatch = mergedError.match(/\bRule:\s*([A-Za-z0-9_.-]+)/);
    const firstErrLine = firstMeaningfulLine(mergedError).slice(0, 80);
    const dedupeKey = ruleMatch
      ? `${item.name}|rule:${ruleMatch[1]}`
      : `${item.name}|${firstErrLine || command.slice(0, 60)}`;

    const existing = byKey.get(dedupeKey);
    if (existing) {
      existing.count += 1;
      existing.command = cap(oneLine(command), FAILED_CMD_CAP);
      existing.error = cap(compactError(mergedError), FAILED_ERROR_CAP);
    } else {
      byKey.set(dedupeKey, {
        toolName: item.name,
        command: cap(oneLine(command), FAILED_CMD_CAP),
        error: cap(compactError(mergedError), FAILED_ERROR_CAP),
        count: 1,
      });
      order.push(dedupeKey);
    }
  }

  return order.map((key) => byKey.get(key)!);
}

/** Extracts sub-agent and external-review verdicts with a generous 3,000-char cap. */
export function extractSubAgentVerdicts(timeline: readonly AgentTimelineItem[]): SubAgentVerdict[] {
  const verdicts: SubAgentVerdict[] = [];

  for (const item of timeline) {
    if (item.type !== "tool_call") continue;
    const detail = item.detail;
    if (detail.type === "sub_agent") {
      const extracted = extractAgentResponseBody(detail.log ?? "");
      if (!extracted.body) continue;
      const label = [detail.subAgentType, detail.description].filter(Boolean).join(" — ") || item.name;
      verdicts.push({
        label: cap(oneLine(label), 120),
        text: extracted.body,
        fromAgentResponse: extracted.fromTag,
      });
      continue;
    }
    if (isSubAgentResultTool(item)) {
      let label = item.name;
      let raw = "";
      if (detail.type === "plain_text") {
        label = detail.label || item.name;
        raw = detail.text ?? "";
      } else if (detail.type === "unknown") {
        raw = stringify(detail.output ?? detail.input);
      }
      const extracted = extractAgentResponseBody(raw);
      if (!extracted.body) continue;
      verdicts.push({
        label: cap(oneLine(label), 120),
        text: extracted.body,
        fromAgentResponse: extracted.fromTag,
      });
    }
  }

  return verdicts;
}

function isSubAgentResultTool(item: Extract<AgentTimelineItem, { type: "tool_call" }>): boolean {
  if (item.detail.type === "sub_agent") return true;
  if (item.name === "agent_finished" || item.name.includes("agent_finished")) return true;
  if (item.detail.type === "plain_text" && typeof item.detail.text === "string") {
    return item.detail.text.includes("<agent-response>");
  }
  return false;
}

function extractAgentResponseBody(raw: string): { body: string; fromTag: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { body: "", fromTag: false };
  const openTag = trimmed.indexOf("<agent-response>");
  if (openTag !== -1) {
    const start = openTag + "<agent-response>".length;
    const closeTag = trimmed.indexOf("</agent-response>", start);
    const inner = (closeTag === -1 ? trimmed.slice(start) : trimmed.slice(start, closeTag)).trim();
    if (inner) return { body: inner, fromTag: true };
  }
  return { body: trimmed, fromTag: false };
}

/**
 * Detects whether the previous agent already answered the latest user request
 * and ended by presenting numbered choices to the user.
 */
export function detectAwaitingUserChoice(timeline: readonly AgentTimelineItem[]): boolean {
  const merged = mergeAssistantChunks(timeline);
  let lastUserIdx = -1;
  for (let i = merged.length - 1; i >= 0; i -= 1) {
    if (merged[i]!.type === "user_message") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return false;

  const afterUser = merged.slice(lastUserIdx + 1);
  let lastSubstantive: AgentTimelineItem | null = null;
  for (let i = afterUser.length - 1; i >= 0; i -= 1) {
    const item = afterUser[i]!;
    if (item.type === "reasoning" || item.type === "todo" || item.type === "plugin") continue;
    if (item.type === "tool_call" && item.name === "update_steps") continue;
    lastSubstantive = item;
    break;
  }
  if (!lastSubstantive || lastSubstantive.type !== "assistant_message") return false;

  const tailWindow = lastSubstantive.text.slice(-1_800);
  const hasNumericMenu =
    /^\s*(?:1|\[1\])[.)、]\s+\S/m.test(tailWindow) &&
    /^\s*(?:2|\[2\])[.)、]\s+\S/m.test(tailWindow);
  const hasAlphaMenu =
    /^\s*(?:a|A)[.)、]\s+\S/m.test(tailWindow) &&
    /^\s*(?:b|B)[.)、]\s+\S/m.test(tailWindow);
  if (!hasNumericMenu && !hasAlphaMenu) return false;

  return /[？?]|推荐|选|拍板|确认|回复|choose|option|which|prefer|proceed/i.test(tailWindow);
}

function buildStructuredTurns(merged: readonly AgentTimelineItem[]): ParsedTurn[] {
  const rawTurns: Array<{ userText: string | null; items: AgentTimelineItem[] }> = [];
  for (const item of merged) {
    if (item.type === "user_message") {
      rawTurns.push({ userText: item.text, items: [] });
    } else {
      if (rawTurns.length === 0) {
        rawTurns.push({ userText: null, items: [] });
      }
      rawTurns[rawTurns.length - 1]!.items.push(item);
    }
  }

  let userPosCounter = 0;
  const totalTurns = rawTurns.length;
  return rawTurns.map((turn, turnIndex) => {
    const revIdx = totalTurns - 1 - turnIndex;
    const userPos = turn.userText !== null ? userPosCounter++ : -1;

    // Identify the final non-empty assistant message in this turn as its conclusion.
    let conclusionIdx = -1;
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      const it = turn.items[i]!;
      if (it.type === "assistant_message" && it.text.trim()) {
        conclusionIdx = i;
        break;
      }
    }

    const entries: TurnEntry[] = [];
    for (let i = 0; i < turn.items.length; i += 1) {
      const item = turn.items[i]!;
      if (item.type === "assistant_message") {
        if (!item.text.trim()) continue;
        if (i === conclusionIdx) {
          entries.push({ kind: "conclusion", text: item.text.trim(), rawText: item.text.trim() });
        } else {
          entries.push({ kind: "progress", text: `ASSISTANT (progress): ${cap(item.text, PROGRESS_CAP)}` });
        }
        continue;
      }
      if (item.type === "error") {
        entries.push({ kind: "important", text: `ERROR: ${cap(item.message, NOTE_CAP)}` });
        continue;
      }
      if (item.type === "notification") {
        entries.push({ kind: "important", text: `NOTE (${item.level}): ${cap(item.message, NOTE_CAP)}` });
        continue;
      }
      if (item.type === "compaction") {
        entries.push({ kind: "important", text: "[context was compacted by the previous provider here]" });
        continue;
      }
      if (item.type !== "tool_call") continue;

      // Skip items already lifted into structured sections.
      if (item.name === "update_steps") continue;
      if (item.detail.type === "read" || FILE_READ_TOOL_RE.test(item.name)) continue;
      if (isSubAgentResultTool(item)) continue;
      const isShellNonZero =
        item.detail.type === "shell" &&
        item.detail.exitCode != null &&
        item.detail.exitCode !== 0;
      if (item.status === "failed" || isShellNonZero) continue;
      if (item.detail.type === "edit" || item.detail.type === "write") continue;
      if (
        item.detail.type === "unknown" &&
        item.detail.input &&
        typeof item.detail.input === "object" &&
        (Array.isArray((item.detail.input as Record<string, unknown>).edits) ||
          FILE_MODIFY_TOOL_RE.test(item.name))
      ) {
        continue;
      }

      if (item.detail.type === "plan") {
        entries.push({ kind: "important", text: `TOOL ${item.name} [${item.status}]: plan:\n${cap(item.detail.text, 2_000)}` });
        continue;
      }
      if (item.detail.type === "shell") {
        const renderedShell = renderCompactOkShell(item.name, item.status, item.detail);
        entries.push({ kind: "noise", text: renderedShell });
        continue;
      }
      const detail = renderToolDetail(item.detail);
      entries.push({
        kind: "noise",
        text: `TOOL ${item.name} [${item.status}]${detail ? `: ${detail}` : ""}`,
      });
    }

    return { turnIndex, revIdx, userPos, rawUserText: turn.userText, entries };
  });
}

function renderCompactOkShell(
  name: string,
  status: string,
  detail: Extract<ToolCallDetail, { type: "shell" }>,
): string {
  const exit = detail.exitCode == null ? "" : ` (exit ${detail.exitCode})`;
  const cmd = cap(oneLine(detail.command), SHELL_OK_CMD_CAP);
  const snippet = compactShellOutput(detail.output ?? "", SHELL_OK_TAIL_CAP);
  return `TOOL ${name} [${status}]: $ ${cmd}${exit}${snippet ? `\n${snippet}` : ""}`;
}

function compactShellOutput(output: string, max: number): string {
  const trimmed = output.trim();
  if (!trimmed || /^Command exited with code 0\.?\s*(No output from the command\.?)?$/i.test(trimmed)) {
    return "";
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0 && !/^Command exited with code 0\.?$/i.test(l.trim()) && !/^Command output:?$/i.test(l.trim()));
  if (lines.length === 0) return "";
  const important = lines.filter((l) => IMPORTANT_SHELL_LINE_RE.test(l));
  if (important.length > 0) {
    const joined = important.slice(-3).join("\n");
    return tail(joined, max);
  }
  return tail(lines.join("\n"), max);
}

function summarizeToolCommand(detail: ToolCallDetail): string {
  switch (detail.type) {
    case "shell":
      return detail.command;
    case "edit":
      return `edit ${displayPath(detail.filePath)}`;
    case "write":
      return `write ${displayPath(detail.filePath)}`;
    case "read":
      return `read ${displayPath(detail.filePath)}`;
    case "search":
      return `search ${detail.query}`;
    case "fetch":
      return `fetch ${detail.url}`;
    case "worktree_setup":
      return `worktree ${detail.branchName}`;
    case "sub_agent":
      return detail.description ?? detail.subAgentType ?? "sub_agent";
    case "plain_text":
      return detail.label ?? detail.text ?? "";
    case "plan":
      return "plan";
    case "unknown":
      return stringify(detail.input);
  }
}

function mergeOutputAndError(output: string, error: string): string {
  const out = output.trim();
  const err = error.trim();
  if (!out) return err;
  if (!err) return out;
  const probe = err.slice(0, Math.min(80, err.length));
  if (out.includes(probe)) return out;
  const outProbe = out.slice(0, Math.min(80, out.length));
  if (err.includes(outProbe)) return err;
  return `${err} | ${out}`;
}

function compactError(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^Command exited with code/i.test(l) && !/^Command output:?$/i.test(l));
  return lines.join(" | ");
}

function firstMeaningfulLine(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^Command exited with code/i.test(l) && !/^Command output:?$/i.test(l));
  return lines[0] ?? "";
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Renders items newest-first until the budget is spent, then restores chronological order. */
export function renderTranscript(timeline: readonly AgentTimelineItem[], budget: number): string {
  const rendered = mergeAssistantChunks(timeline)
    .map(renderItem)
    .filter((line): line is string => line !== null);

  const kept: string[] = [];
  let used = 0;
  let index = rendered.length - 1;
  for (; index >= 0; index -= 1) {
    const line = rendered[index]!;
    if (used + line.length + 2 > budget) {
      break;
    }
    kept.push(line);
    used += line.length + 2;
  }
  kept.reverse();
  const omitted = index + 1;
  if (omitted > 0) {
    kept.unshift(`[… ${omitted} earlier item${omitted === 1 ? "" : "s"} omitted …]`);
  }
  return kept.join("\n\n");
}

function mergeAssistantChunks(timeline: readonly AgentTimelineItem[]): AgentTimelineItem[] {
  const merged: AgentTimelineItem[] = [];
  for (const item of timeline) {
    const previous = merged[merged.length - 1];
    if (item.type === "assistant_message" && previous?.type === "assistant_message") {
      merged[merged.length - 1] = { ...previous, text: previous.text + item.text };
    } else {
      merged.push(item);
    }
  }
  return merged;
}

function renderItem(item: AgentTimelineItem): string | null {
  switch (item.type) {
    case "user_message":
      return `USER: ${cap(item.text, USER_MSG_CAP)}`;
    case "assistant_message":
      return item.text.trim() ? `ASSISTANT: ${cap(item.text, RECENT_CONCLUSION_CAP)}` : null;
    case "tool_call": {
      if (item.name === "update_steps") return null;
      const detail = renderToolDetail(item.detail);
      const error =
        item.status === "failed" && item.error != null
          ? ` — error: ${cap(stringify(item.error), TOOL_ERROR_CAP)}`
          : "";
      return `TOOL ${item.name} [${item.status}]${detail ? `: ${detail}` : ""}${error}`;
    }
    case "error":
      return `ERROR: ${cap(item.message, NOTE_CAP)}`;
    case "notification":
      return `NOTE (${item.level}): ${cap(item.message, NOTE_CAP)}`;
    case "compaction":
      return "[context was compacted by the previous provider here]";
    case "reasoning":
    case "todo":
    case "plugin":
    default:
      return null;
  }
}

function renderToolDetail(detail: ToolCallDetail): string {
  switch (detail.type) {
    case "shell": {
      const exit = detail.exitCode == null ? "" : ` (exit ${detail.exitCode})`;
      const output = detail.output ? `\n${tail(detail.output, TOOL_OUTPUT_TAIL)}` : "";
      return `$ ${cap(detail.command, 500)}${exit}${output}`;
    }
    case "read":
      return `read ${detail.filePath}`;
    case "edit":
      return `edited ${detail.filePath}`;
    case "write":
      return `wrote ${detail.filePath}`;
    case "search":
      return `search ${cap(detail.query, 200)}${detail.numFiles != null ? ` (${detail.numFiles} files)` : ""}`;
    case "fetch":
      return `fetch ${detail.url}${detail.code != null ? ` (${detail.code})` : ""}`;
    case "worktree_setup":
      return `worktree ${detail.worktreePath} on ${detail.branchName}`;
    case "sub_agent":
      return `sub-agent ${detail.subAgentType ?? ""} ${cap(detail.description ?? "", 200)}`.trim();
    case "plain_text":
      return cap([detail.label, detail.text].filter(Boolean).join(": "), 500);
    case "plan":
      return `plan:\n${cap(detail.text, 2_000)}`;
    case "unknown":
      return cap(stringify(detail.input), 300);
  }
}

function cap(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}… [truncated ${trimmed.length - max} chars]`;
}

/** Keeps both the opening context and the trailing block (e.g. numbered choice menu). */
function capPreserveTail(text: string, max: number, tailReserve: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const marker = `\n… [truncated ${trimmed.length - max} chars] …\n`;
  const usable = Math.max(0, max - marker.length);
  if (usable <= 0) return trimmed.slice(trimmed.length - max);
  const keepTail = Math.min(tailReserve, usable);
  const keepHead = Math.max(0, usable - keepTail);
  if (keepHead === 0) return `${marker.trimStart()}${trimmed.slice(trimmed.length - keepTail)}`;
  return `${trimmed.slice(0, keepHead)}${marker}${trimmed.slice(trimmed.length - keepTail)}`;
}

function tail(text: string, max: number): string {
  const trimmed = text.trimEnd();
  return trimmed.length <= max ? trimmed : `[…] ${trimmed.slice(trimmed.length - max)}`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g,
];

export function redact(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (match, prefix: unknown) =>
      typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  return result;
}
