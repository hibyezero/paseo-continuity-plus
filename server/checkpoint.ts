import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { lstat, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  displayPath,
  extractLatestTaskList,
  extractModifiedFiles,
  redact,
  renderTranscript,
} from "./serialize";
import {
  assertSafeTargetFile,
  ensureSafeStorageDir,
  ensureStorageGitignore,
} from "./storage-guard";
import { lastAssistantText, latestTurnItems, userMessages } from "./timeline";

const CHECKPOINTS_SUBDIR = "checkpoints";
const LATEST_FILE = "LATEST.md";

const MAX_TASK_CHARS = 1_500;
const MAX_REPLY_CHARS = 2_500;
const RECENT_ACTIONS_BUDGET = 3_000;
const MAX_TOUCHED_FILES = 30;
const MAX_INDEX_ENTRIES = 15;
const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface CheckpointInput {
  agentId: string;
  provider: string;
  cwd: string;
  title: string;
  turnCount: number;
  outcomeKind: string;
  timeline: readonly AgentTimelineItem[];
  now?: number;
}

export interface CheckpointWriteResult {
  written: boolean;
  checkpointPath?: string;
  latestPath?: string;
}

interface IndexEntry {
  agentId: string;
  updatedAtIso: string;
  updatedAtMs: number;
  title: string;
  provider: string;
  turnCount: number;
  outcomeKind: string;
  checkpointRelPath: string;
}

/** Per-workspace write queue so concurrent turn_ended hooks never race on LATEST.md. */
const cwdQueues = new Map<string, Promise<void>>();

function enqueueForCwd<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const key = displayPath(resolve(cwd)).replace(/\/+$/, "").toLowerCase();
  const prev = cwdQueues.get(key) ?? Promise.resolve();
  const run = prev.then(task, task);
  const cleanup = run.then(
    () => {
      if (cwdQueues.get(key) === cleanup) cwdQueues.delete(key);
    },
    () => {
      if (cwdQueues.get(key) === cleanup) cwdQueues.delete(key);
    },
  );
  cwdQueues.set(key, cleanup);
  return run;
}

/** Returns true if this session has enough substance to warrant a disk checkpoint. */
export function shouldWriteCheckpoint(turnCount: number, timeline: readonly AgentTimelineItem[]): boolean {
  if (turnCount >= 2) return true;
  if (turnCount < 1) return false;
  if (extractModifiedFiles(timeline).length > 0) return true;
  return timeline.some(
    (item) =>
      item.type === "tool_call" &&
      (item.detail.type === "edit" || item.detail.type === "write" || item.detail.type === "shell"),
  );
}

/** Safe single path segment for checkpoint filename; prevents path traversal. */
export function sanitizeAgentId(agentId: string): string {
  const cleaned = agentId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
  return cleaned || "unknown";
}

function cap(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}… [truncated ${trimmed.length - max} chars]`;
}

function cleanTableCell(text: string, max = 80): string {
  const single = text.replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

export function renderCheckpointMarkdown(input: CheckpointInput): string {
  const nowIso = new Date(input.now ?? Date.now()).toISOString();
  const users = userMessages(input.timeline);
  const firstTask = users[0] ?? "";
  const latestRequest = users.length > 1 ? users[users.length - 1]! : "";
  const touched = extractModifiedFiles(input.timeline, input.cwd).slice(0, MAX_TOUCHED_FILES);
  const todo = extractLatestTaskList(input.timeline);
  const latestItems = latestTurnItems(input.timeline);
  const latestReply = lastAssistantText(latestItems) || lastAssistantText(input.timeline);
  const recentActions = renderTranscript(latestItems, RECENT_ACTIONS_BUDGET);

  const rawTitle =
    input.title && input.title.trim() && input.title.trim() !== input.agentId
      ? input.title
      : firstTask || input.agentId;

  const lines: string[] = [
    `# Checkpoint: ${cleanTableCell(rawTitle, 120)}`,
    "",
    `- **Agent ID**: \`${input.agentId}\``,
    `- **Provider**: \`${input.provider}\``,
    `- **Updated**: ${nowIso}`,
    `- **Turns**: ${input.turnCount}`,
    `- **Last outcome**: ${input.outcomeKind}`,
    `- **Working dir**: \`${displayPath(input.cwd)}\``,
    "",
    "> Auto-saved by Continuity Plus on turn end (0 LLM tokens). Read this and inspect `git status` / `git diff` to resume seamlessly.",
  ];

  if (firstTask) {
    lines.push("", "## Original task", "", cap(firstTask, MAX_TASK_CHARS));
  }
  if (latestRequest && latestRequest !== firstTask) {
    lines.push("", "## Latest user request", "", cap(latestRequest, MAX_TASK_CHARS));
  }
  if (touched.length > 0) {
    lines.push("", "## Files touched", "", ...touched.map((p) => `- \`${p}\``));
  }
  if (todo) {
    lines.push("", "## Latest task list", "", todo);
  }
  if (latestReply) {
    lines.push("", "## Latest reply", "", cap(latestReply, MAX_REPLY_CHARS));
  }
  if (recentActions) {
    lines.push("", "## Latest turn actions", "", recentActions);
  }

  return `${redact(lines.join("\n"))}\n`;
}

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await assertSafeTargetFile(targetPath);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx" });
  try {
    await assertSafeTargetFile(targetPath);
    await rename(tmpPath, targetPath);
  } catch (err: unknown) {
    // Windows rename over existing file can occasionally throw EPERM/EACCES under antivirus or handle races.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM" || code === "EACCES" || code === "EEXIST") {
      try {
        await assertSafeTargetFile(targetPath);
        await writeFile(targetPath, content, "utf8");
        return;
      } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function parseMetaField(md: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = md.match(new RegExp(`^- \\*\\*${escaped}\\*\\*: (.+)$`, "m"));
  return match ? match[1]!.replace(/^`|`$/g, "").trim() : "";
}

/**
 * Parsed index rows keyed by checkpoint file path, reused while the file's mtime and size are
 * unchanged. Each rebuild still lists the directory and stats every file (cheap), so pruning and
 * files written by other processes behave as before, but only new or changed files are read.
 */
const indexCache = new Map<string, { mtimeMs: number; size: number; entry: IndexEntry }>();
const INDEX_CACHE_MAX = 2_000;

/** Test hook: drops cached index rows. */
export function clearCheckpointIndexCache(): void {
  indexCache.clear();
}

/** Number of checkpoint files whose header was read during the last rebuild (for tests). */
export let lastIndexHeaderReads = 0;

async function rebuildLatestIndex(baseDir: string, checkpointsDir: string, nowMs: number): Promise<string> {
  const entries: IndexEntry[] = [];
  const dirInfo = await lstat(checkpointsDir).catch(() => null);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return join(baseDir, LATEST_FILE);
  }
  const names = await readdir(checkpointsDir).catch(() => [] as string[]);
  const seen = new Set<string>();
  lastIndexHeaderReads = 0;

  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const full = join(checkpointsDir, name);
    try {
      const info = await lstat(full);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      const cached = indexCache.get(full);
      if (nowMs - info.mtimeMs > PRUNE_AGE_MS) {
        const head = (await readFile(full, "utf8")).slice(0, 2_048);
        if (head.startsWith("# Checkpoint:")) {
          await rm(full, { force: true }).catch(() => {});
        }
        indexCache.delete(full);
        continue;
      }
      seen.add(full);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        entries.push(cached.entry);
        continue;
      }
      lastIndexHeaderReads += 1;
      const head = (await readFile(full, "utf8")).slice(0, 2_048);
      const titleMatch = head.match(/^# Checkpoint: (.+)$/m);
      const agentId = parseMetaField(head, "Agent ID") || name.slice(0, -3);
      const provider = parseMetaField(head, "Provider") || "-";
      const updatedAtIso = parseMetaField(head, "Updated") || new Date(info.mtimeMs).toISOString();
      const parsedMs = Date.parse(updatedAtIso);
      const turnCount = Number.parseInt(parseMetaField(head, "Turns"), 10) || 0;
      const outcomeKind = parseMetaField(head, "Last outcome") || "-";
      const entry: IndexEntry = {
        agentId,
        updatedAtIso,
        updatedAtMs: Number.isFinite(parsedMs) ? parsedMs : info.mtimeMs,
        title: titleMatch ? titleMatch[1]!.trim() : agentId,
        provider,
        turnCount,
        outcomeKind,
        checkpointRelPath: `${CHECKPOINTS_SUBDIR}/${name}`,
      };
      indexCache.set(full, { mtimeMs: info.mtimeMs, size: info.size, entry });
      entries.push(entry);
    } catch {
      // Ignore transient unreadable checkpoint files.
    }
  }

  // Forget rows for files that disappeared from this directory, and cap the cache.
  for (const key of indexCache.keys()) {
    if (key.startsWith(checkpointsDir) && !seen.has(key)) indexCache.delete(key);
  }
  while (indexCache.size > INDEX_CACHE_MAX) {
    const oldest = indexCache.keys().next().value;
    if (oldest === undefined) break;
    indexCache.delete(oldest);
  }

  entries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const top = entries.slice(0, MAX_INDEX_ENTRIES);

  const lines: string[] = [
    "# Continuity Plus · Latest Checkpoints",
    "",
    "> Auto-maintained by Continuity Plus after each substantive turn (0 LLM tokens; keeps up to 15 sessions from the last 7 days). Read this table and open the matching checkpoint file to resume in a new chat or after a disconnect.",
    "",
    "| Updated (UTC) | Session Title | Provider | Turns | Outcome | Checkpoint |",
    "|---|---|---|---:|---|---|",
    ...top.map(
      (e) =>
        `| ${cleanTableCell(e.updatedAtIso, 24)} | ${cleanTableCell(e.title, 48)} | ${cleanTableCell(e.provider, 32)} | ${e.turnCount} | ${cleanTableCell(e.outcomeKind, 16)} | \`${e.checkpointRelPath}\` |`,
    ),
    "",
  ];

  const latestPath = join(baseDir, LATEST_FILE);
  await atomicWriteUtf8(latestPath, redact(lines.join("\n")));
  return latestPath;
}

/**
 * Persists a compact, redacted checkpoint for the current session under
 * `<cwd>/.paseo/continuity-plus/checkpoints/<safeId>.md` and refreshes `LATEST.md`.
 */
export async function writeAutoCheckpoint(input: CheckpointInput): Promise<CheckpointWriteResult> {
  if (!input.cwd || !shouldWriteCheckpoint(input.turnCount, input.timeline)) {
    return { written: false };
  }
  const nowMs = input.now ?? Date.now();
  return enqueueForCwd(input.cwd, async () => {
    const baseDir = await ensureSafeStorageDir(input.cwd);
    const checkpointsDir = await ensureSafeStorageDir(input.cwd, [CHECKPOINTS_SUBDIR]);
    await ensureStorageGitignore(baseDir);

    const safeId = sanitizeAgentId(input.agentId);
    const checkpointPath = join(checkpointsDir, `${safeId}.md`);
    const markdown = renderCheckpointMarkdown({ ...input, now: nowMs });
    await atomicWriteUtf8(checkpointPath, markdown);
    const latestPath = await rebuildLatestIndex(baseDir, checkpointsDir, nowMs);
    return { written: true, checkpointPath, latestPath };
  });
}
