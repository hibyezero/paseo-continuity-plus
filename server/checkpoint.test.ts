import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";
import {
  lastIndexHeaderReads,
  renderCheckpointMarkdown,
  sanitizeAgentId,
  shouldWriteCheckpoint,
  writeAutoCheckpoint,
} from "./checkpoint";
import { ContinuitySettingsSchema } from "../shared/settings";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function sampleTimeline(): AgentTimelineItem[] {
  return [
    { type: "user_message", text: "Fix the auth flow and secret sk-ant-abcdefghijklmnop1234" },
    {
      type: "tool_call",
      callId: "c1",
      name: "edit_file",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: "D:\\repo\\src\\auth.ts" },
    },
    { type: "assistant_message", text: "Updated auth.ts and verified." },
    { type: "user_message", text: "Now add unit tests" },
    {
      type: "todo",
      items: [
        { text: "Fix auth", completed: true },
        { text: "Add unit tests", completed: false },
      ],
    },
    {
      type: "tool_call",
      callId: "c2",
      name: "write_file",
      status: "completed",
      error: null,
      detail: { type: "write", filePath: "D:\\repo\\src\\auth.test.ts" },
    },
    { type: "assistant_message", text: "Added tests; Bearer secret_token_1234567890abcdef removed." },
  ];
}

describe("checkpoint helpers", () => {
  it("skips trivial 1-turn chat without edit/write/shell", () => {
    const chatOnly: AgentTimelineItem[] = [
      { type: "user_message", text: "hello" },
      { type: "assistant_message", text: "hi" },
    ];
    expect(shouldWriteCheckpoint(1, chatOnly)).toBe(false);
    expect(shouldWriteCheckpoint(2, chatOnly)).toBe(true);
  });

  it("writes on 1-turn chat if edit, write, or shell tool ran", () => {
    const oneTurnEdit: AgentTimelineItem[] = [
      { type: "user_message", text: "fix typo" },
      {
        type: "tool_call",
        callId: "c1",
        name: "edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "README.md" },
      },
      { type: "assistant_message", text: "done" },
    ];
    const oneTurnShell: AgentTimelineItem[] = [
      { type: "user_message", text: "run build" },
      {
        type: "tool_call",
        callId: "c2",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm test", exitCode: 0, output: "ok" },
      },
      { type: "assistant_message", text: "passed" },
    ];
    expect(shouldWriteCheckpoint(1, oneTurnEdit)).toBe(true);
    expect(shouldWriteCheckpoint(1, oneTurnShell)).toBe(true);
  });

  it("parses legacy settings without autoCheckpoint as true", () => {
    const parsed = ContinuitySettingsSchema.parse({ enabled: false });
    expect(parsed.enabled).toBe(false);
    expect(parsed.autoCheckpoint).toBe(true);
  });

  it("sanitizes agent ids against path traversal", () => {
    expect(sanitizeAgentId("../../etc/passwd")).toBe("______etc_passwd");
    expect(sanitizeAgentId("")).toBe("unknown");
  });

  it("redacts secrets and lists touched files and latest todo", () => {
    const md = renderCheckpointMarkdown({
      agentId: "agent-123",
      provider: "claude/claude-sonnet-4",
      cwd: "D:\\repo",
      title: "Fix auth",
      turnCount: 2,
      outcomeKind: "completed",
      timeline: sampleTimeline(),
      now: Date.UTC(2026, 10, 28, 7, 30, 0),
    });
    expect(md).toContain("# Checkpoint: Fix auth");
    expect(md).toContain("- `D:/repo/src/auth.ts`");
    expect(md).toContain("- `D:/repo/src/auth.test.ts`");
    expect(md).toContain("- [x] Fix auth");
    expect(md).toContain("- [ ] Add unit tests");
    expect(md).not.toContain("sk-ant-abcdefghijklmnop1234");
    expect(md).not.toContain("secret_token_1234567890abcdef");
    expect(md).toContain("[REDACTED]");
  });

  it("falls back to first user message as title when title is missing or equals agentId", () => {
    const md = renderCheckpointMarkdown({
      agentId: "agent-uuid-999",
      provider: "antigravity",
      cwd: "D:\\repo",
      title: "agent-uuid-999",
      turnCount: 2,
      outcomeKind: "completed",
      timeline: sampleTimeline(),
    });
    expect(md).toContain("# Checkpoint: Fix the auth flow and secret [REDACTED]");
  });
});

describe("writeAutoCheckpoint", () => {
  it("writes checkpoint, gitignore, LATEST.md, and prunes stale checkpoints", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-ckpt-"));
    directories.push(cwd);
    const now = Date.UTC(2026, 10, 28, 7, 30, 0);

    const res1 = await writeAutoCheckpoint({
      agentId: "agent-alpha",
      provider: "antigravity/gemini-2.5-pro",
      cwd,
      title: "Alpha task",
      turnCount: 2,
      outcomeKind: "completed",
      timeline: sampleTimeline(),
      now: now - 60_000,
    });
    expect(res1.written).toBe(true);

    // Plant an 8-day-old stale checkpoint to verify auto-pruning.
    const stalePath = join(cwd, ".paseo", "continuity-plus", "checkpoints", "stale-old.md");
    await writeFile(stalePath, "# Checkpoint: Old\n", "utf8");
    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1_000);
    await utimes(stalePath, eightDaysAgo, eightDaysAgo);

    const res2 = await writeAutoCheckpoint({
      agentId: "agent-beta",
      provider: "claude/claude-opus-4",
      cwd,
      title: "Beta task",
      turnCount: 3,
      outcomeKind: "completed",
      timeline: sampleTimeline(),
      now,
    });
    expect(res2.written).toBe(true);

    const gitignore = await readFile(join(cwd, ".paseo", "continuity-plus", ".gitignore"), "utf8");
    expect(gitignore).toBe("*\n");

    const latest = await readFile(res2.latestPath!, "utf8");
    expect(latest).toContain("# Continuity Plus · Latest Checkpoints");
    expect(latest).toContain("Beta task");
    expect(latest).toContain("Alpha task");
    expect(latest).not.toContain("stale-old");
    expect(latest.indexOf("Beta task")).toBeLessThan(latest.indexOf("Alpha task"));

    // Verify stale file was actually removed from disk.
    await expect(readFile(stalePath, "utf8")).rejects.toThrow();
  });

  it("handles concurrent writes to the same cwd cleanly", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-ckpt-race-"));
    directories.push(cwd);
    const now = Date.UTC(2026, 10, 28, 7, 35, 0);

    await Promise.all([
      writeAutoCheckpoint({
        agentId: "race-1",
        provider: "p1",
        cwd,
        title: "Race 1",
        turnCount: 2,
        outcomeKind: "completed",
        timeline: sampleTimeline(),
        now,
      }),
      writeAutoCheckpoint({
        agentId: "race-2",
        provider: "p2",
        cwd,
        title: "Race 2",
        turnCount: 2,
        outcomeKind: "completed",
        timeline: sampleTimeline(),
        now: now + 1_000,
      }),
    ]);

    const latest = await readFile(join(cwd, ".paseo", "continuity-plus", "LATEST.md"), "utf8");
    expect(latest).toContain("Race 1");
    expect(latest).toContain("Race 2");
  });

  it("preserves an existing .gitignore file", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-ckpt-ignore-"));
    directories.push(cwd);
    const baseDir = join(cwd, ".paseo", "continuity-plus");
    await mkdir(baseDir, { recursive: true });
    const customIgnore = "# keep me\ncheckpoints/\n";
    await writeFile(join(baseDir, ".gitignore"), customIgnore, "utf8");

    const res = await writeAutoCheckpoint({
      agentId: "agent-ignore",
      provider: "p1",
      cwd,
      title: "Keep ignore",
      turnCount: 2,
      outcomeKind: "completed",
      timeline: sampleTimeline(),
    });
    expect(res.written).toBe(true);
    expect(await readFile(join(baseDir, ".gitignore"), "utf8")).toBe(customIgnore);
  });

  it("rejects linked checkpoints directory before writing anything outside workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-ckpt-link-ws-"));
    const outside = await mkdtemp(join(tmpdir(), "continuity-ckpt-link-out-"));
    directories.push(cwd, outside);

    const baseDir = join(cwd, ".paseo", "continuity-plus");
    await mkdir(baseDir, { recursive: true });
    await symlink(outside, join(baseDir, "checkpoints"), DIR_LINK_TYPE);

    await expect(
      writeAutoCheckpoint({
        agentId: "agent-linked",
        provider: "p1",
        cwd,
        title: "Linked checkpoints",
        turnCount: 2,
        outcomeKind: "completed",
        timeline: sampleTimeline(),
      }),
    ).rejects.toThrow(/symbolic link/i);

    expect(await readdir(outside)).toEqual([]);
    await expect(readFile(join(baseDir, "LATEST.md"), "utf8")).rejects.toThrow();
  });

  it("rejects linked .paseo/continuity-plus directory before writing anything outside workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-ckpt-base-ws-"));
    const outside = await mkdtemp(join(tmpdir(), "continuity-ckpt-base-out-"));
    directories.push(cwd, outside);

    await mkdir(join(cwd, ".paseo"), { recursive: true });
    await symlink(outside, join(cwd, ".paseo", "continuity-plus"), DIR_LINK_TYPE);

    await expect(
      writeAutoCheckpoint({
        agentId: "agent-linked-base",
        provider: "p1",
        cwd,
        title: "Linked base",
        turnCount: 2,
        outcomeKind: "completed",
        timeline: sampleTimeline(),
      }),
    ).rejects.toThrow(/symbolic link/i);

    expect(await readdir(outside)).toEqual([]);
  });
});

describe("LATEST.md index cache", () => {
  it("re-reads only checkpoint files that changed since the last rebuild", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-ckpt-index-"));
    directories.push(cwd);
    const now = Date.now();
    const write = (agentId: string, turnCount: number) =>
      writeAutoCheckpoint({
        agentId,
        provider: "codex",
        cwd,
        title: `Task ${agentId}`,
        turnCount,
        outcomeKind: "completed",
        timeline: sampleTimeline(),
        now,
      });
    for (const id of ["a1", "a2", "a3", "a4"]) await write(id, 2);
    await write("a2", 5);
    expect(lastIndexHeaderReads).toBe(1);
    const latest = await readFile(join(cwd, ".paseo", "continuity-plus", "LATEST.md"), "utf8");
    for (const id of ["a1", "a2", "a3", "a4"]) expect(latest).toContain(`Task ${id}`);
    expect(latest).toMatch(/Task a2 \| codex \| 5 \|/);
  });
});