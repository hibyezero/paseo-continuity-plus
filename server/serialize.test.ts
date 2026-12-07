import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import {
  buildHandoffPrompt,
  detectAwaitingUserChoice,
  enforceSingleReadCaps,
  extractFailedActions,
  extractLatestTaskList,
  extractModifiedFiles,
  extractSubAgentVerdicts,
  redact,
} from "./serialize";

const meta = {
  fromAgentId: "agent-1",
  fromProvider: "codex/gpt-5.4",
  cwd: "/workspace/demo-app",
  reason: "quota" as const,
  evidence: "usage limit reached",
};

function longTimeline(turns: number): AgentTimelineItem[] {
  const items: AgentTimelineItem[] = [{ type: "user_message", text: "ORIGINAL: fix the authentication flow" }];
  for (let index = 0; index < turns; index += 1) {
    items.push({ type: "reasoning", text: `secret thinking ${index}` });
    items.push({ type: "assistant_message", text: `step ${index} part A ` });
    items.push({ type: "assistant_message", text: `part B ${"x".repeat(500)}` });
    items.push({
      type: "tool_call",
      callId: String(index),
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "shell", command: `npm test -- ${index}`, output: "ok\n".repeat(1000), exitCode: 0 },
    });
  }
  items.push({ type: "user_message", text: "LATEST: also update the docs" });
  items.push({ type: "todo", items: [{ text: "write docs", completed: false }, { text: "fix auth", completed: true }] });
  items.push({ type: "assistant_message", text: "Working on docs…" });
  return items;
}

describe("buildHandoffPrompt", () => {
  it("stays within budget and keeps the first and latest user messages", () => {
    const budget = 20_000;
    const prompt = buildHandoffPrompt(longTimeline(200), meta, budget);
    expect(prompt.length).toBeLessThanOrEqual(budget + 200);
    expect(prompt).toContain("ORIGINAL: fix the authentication flow");
    expect(prompt).toContain("LATEST: also update the docs");
    expect(prompt).toMatch(/earlier items? omitted/);
    expect(prompt).toContain("- [ ] write docs");
    expect(prompt).toContain("Working on docs…");
  });

  it("drops reasoning, merges assistant chunks and tails tool output", () => {
    const prompt = buildHandoffPrompt(longTimeline(2), meta, 60_000);
    expect(prompt).not.toContain("secret thinking");
    expect(prompt).toContain("ASSISTANT: step 1 part A part B");
    expect(prompt).toContain("$ npm test -- 1 (exit 0)");
    expect(prompt).toContain("[…]");
  });

  it("mentions the reason, source agent and working directory", () => {
    const prompt = buildHandoffPrompt(longTimeline(1), meta, 60_000);
    expect(prompt).toContain("codex/gpt-5.4");
    expect(prompt).toContain("agent-1");
    expect(prompt).toContain("`/workspace/demo-app`");
    expect(prompt).toContain("usage quota exhausted");
  });

  it("shows a Windows working directory with forward slashes", () => {
    const prompt = buildHandoffPrompt(longTimeline(1), { ...meta, cwd: "D:\\repo\\demo-app" }, 60_000);
    expect(prompt).toContain("`D:/repo/demo-app`");
    expect(prompt).not.toContain("D:\\repo\\demo-app");
  });

  it("redacts secrets in the transcript", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "use key sk-proj-abcdefghijklmnopqrstuvwxyz123456 please" },
    ];
    const prompt = buildHandoffPrompt(timeline, meta, 60_000);
    expect(prompt).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(prompt).toContain("[REDACTED]");
  });
});

describe("redact", () => {
  it("masks common token shapes but keeps the Bearer prefix", () => {
    expect(redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe("Authorization: Bearer [REDACTED]");
    expect(redact("ghp_abcdefghijklmnopqrstuvwxyz0123")).toBe("[REDACTED]");
    expect(redact("AKIAABCDEFGHIJKLMNOP")).toBe("[REDACTED]");
  });
});

/**
 * High-fidelity synthetic fixture representing a realistic multi-turn session:
 * 5 turns, repository research, 10-round benchmark loop noise, batch apply_edits,
 * 5-point external review verdict, duplicate safety-hook blocks, repeated update_steps,
 * and a concluding 5-option menu awaiting user confirmation.
 */
export function buildRealisticAuditFixture(): AgentTimelineItem[] {
  const reviewVerdict = [
    "**Blockers: none**",
    "",
    "**Suggestions**",
    "1. pr.diff scope does not match the summary; verify before merging.",
    "2. Trailing slash handling on Windows differs between os.path.exists('file.py/') and pathlib; strip trailing slashes on non-root paths.",
    "3. Remove unused _fname variable and redundant ignore_set dead code.",
    "4. Do not silently drop already-scanned entries on os.scandir errors; log to stderr instead.",
    "5. Deduplicate shared policy docs (docs/architecture.md and docs/release-checklist.md) into one source of truth with normalized LF endings.",
  ].join("\n");

  const items: AgentTimelineItem[] = [
    // Turn 1
    { type: "user_message", text: "Evaluate these 7 benchmark repositories and summarize which patterns we should adopt." },
    {
      type: "tool_call",
      callId: "r-1",
      name: "read_file",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/D:/repo/demo-app/docs/guide.md", content: "guide".repeat(100) },
    },
    {
      type: "tool_call",
      callId: "r-2",
      name: "read_file",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/D:/repo/demo-app/scripts/README.md", content: "scripts".repeat(100) },
    },
    {
      type: "tool_call",
      callId: "sh-fetch",
      name: "run_command",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "python -X utf8 -c \"fetch_metadata()\"",
        exitCode: 0,
        output: '{"rgb":{"red":247,"green":233,"blue":213}}\n'.repeat(80),
      },
    },
    {
      type: "tool_call",
      callId: "us-1",
      name: "update_steps",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          steps: [
            { status: "in_progress", title: "Parse source links and metadata" },
            { status: "pending", title: "Inspect all 7 candidate repositories" },
          ],
        },
        output: "OK",
      },
    },
    {
      type: "tool_call",
      callId: "sh-err1",
      name: "run_command",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "python -X utf8 -c \"print(f'[{i}|{b.get(\\\"'title')}')\"",
        exitCode: 1,
        output: "Command exited with code 1.\nSyntaxError: unterminated string literal (detected at line 33)",
      },
    },
    {
      type: "tool_call",
      callId: "sh-err2",
      name: "run_command",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "python -X utf8 -c \"print(f'{r[\\'stars\\']:,}')\"",
        exitCode: 1,
        output: "ParserError: Missing argument in parameter list.",
      },
    },
    { type: "assistant_message", text: "Fetched source metadata; checking all 7 repositories next." },
    {
      type: "assistant_message",
      text: [
        "Summary of the 7 candidate repositories — 1 direct adoption, 1 partial pattern borrow, 3 skip:",
        "- repo-alpha: lightweight and modular, recommended for direct adoption.",
        "- repo-beta: borrow the blind-review checklist only without the wrapper package.",
        "- repo-gamma: deprecated for our target runtime, skip.",
        "- repo-delta: high setup overhead and incompatible license, skip.",
        "- repo-epsilon: borrow the three-file benchmark ratchet loop idea only.",
      ].join("\n"),
    },

    // Turn 2
    { type: "user_message", text: "Explain options 1 and 3 in plain terms before we touch anything." },
    {
      type: "assistant_message",
      text: "Option 1 adopts the lightweight review checklist; Option 3 runs a 3-file benchmark ratchet loop.\n1. (Recommended) Start with Option 1\n2. Try Option 3 first\n3. Run Option 1 and Option 3 together",
    },

    // Turn 3 (10-round experiment + hook block)
    { type: "user_message", text: "Pick 3: run Option 1 and Option 3 together." },
    ...Array.from({ length: 10 }, (_, idx): AgentTimelineItem[] => [
      {
        type: "tool_call",
        callId: `us-loop-${idx}`,
        name: "update_steps",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { steps: [{ status: "in_progress", title: `Run benchmark round ${idx + 1}` }] },
          output: "OK",
        },
      },
      {
        type: "tool_call",
        callId: `ed-loop-${idx}`,
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/D:/repo/demo-app/tmp/bench-demo/target.py" },
      },
      {
        type: "tool_call",
        callId: `ev-loop-${idx}`,
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "python -X utf8 D:\\repo\\demo-app\\tmp\\bench-demo\\eval.py",
          exitCode: 0,
          output: `Command exited with code 0.\nSTATUS: PASS | median_ms=${1000 - idx * 70} | speedup=${(idx + 1) * 6}x | SCORE: ${100 + idx * 35}`,
        },
      },
    ]).flat(),
    {
      type: "tool_call",
      callId: "hook-block-1",
      name: "run_command",
      status: "failed",
      error:
        "tool call denied by pre-tool hook: BLOCKED by Safety Net\nReason: git checkout -- discards uncommitted changes permanently. Use 'git stash' first.\nRule: git.checkout-double-dash",
      detail: {
        type: "shell",
        command: "git -C D:\\repo\\demo-app\\tmp\\bench-demo checkout -- target.py",
        output:
          "tool call denied by pre-tool hook: BLOCKED by Safety Net\nReason: git checkout -- discards uncommitted changes permanently. Use 'git stash' first.\nRule: git.checkout-double-dash",
      },
    },
    {
      type: "tool_call",
      callId: "hook-block-2",
      name: "run_command",
      status: "failed",
      error:
        "tool call denied by pre-tool hook: BLOCKED by Safety Net\nReason: git checkout -- discards uncommitted changes permanently. Use 'git stash' first.\nRule: git.checkout-double-dash",
      detail: {
        type: "shell",
        command: "git -C D:\\repo\\demo-app\\tmp\\bench-demo checkout -- other.py",
        output:
          "tool call denied by pre-tool hook: BLOCKED by Safety Net\nReason: git checkout -- discards uncommitted changes permanently. Use 'git stash' first.\nRule: git.checkout-double-dash",
      },
    },
    {
      type: "assistant_message",
      text: "Completed the 10-round ratchet on check-links.py: latency dropped from 14,117ms to 216ms (65x speedup) with zero parity drift under --strict; switched rollback to git stash push after Safety Net blocked git checkout --.",
    },

    // Turn 4 (batch apply_edits + external review + delivery)
    { type: "user_message", text: "Pick 1: land the ready improvements now." },
    {
      type: "tool_call",
      callId: "apply-1",
      name: "batch_apply_edits",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          cwd: "D:\\repo\\demo-app",
          edits: [
            { path: "docs/architecture.md", hunks: [{ target: "a", replacement: "b" }] },
            { path: "docs/release-checklist.md", hunks: [{ target: "c", replacement: "d" }] },
            { path: "scripts/check-links.py", hunks: [{ target: "e", replacement: "f" }] },
          ],
        },
        output: "Applied edits to 3 file(s)",
      },
    },
    {
      type: "tool_call",
      callId: "ext-rev",
      name: "agent_finished",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "External review: check-links and policy docs",
        text: `Agent rev-1042 finished.\n\n<agent-response>\n${reviewVerdict}\n</agent-response>`,
      },
    },
    {
      type: "tool_call",
      callId: "us-final",
      name: "update_steps",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          steps: [
            { status: "done", title: "Merge faster check-links.py and update review policy" },
            { status: "done", title: "Run external blind review and address all 5 notes" },
            { status: "done", title: "Re-verify tests and report delivery summary" },
          ],
        },
        output: "OK",
      },
    },
    {
      type: "assistant_message",
      text: "Landed both improvements: docs/architecture.md now points to docs/release-checklist.md as the single source of truth, and scripts/check-links.py runs in 270.4ms with all 5 review items addressed. Note: files are not committed yet.",
    },

    // Turn 5 (awaiting user choice)
    {
      type: "user_message",
      text: "What concrete follow-up upgrades can we apply across the rest of the toolchain right away?",
    },
    {
      type: "assistant_message",
      text: [
        "Audited the active scripts and compiled 5 immediate upgrades:",
        "1. Speed up config-check.py, weekly-audit.py, and index-verify.py together",
        "2. Benchmark-optimize local-search.py indexing latency",
        "3. Upgrade card-template-renderer.mjs styling presets",
        "4. Add an automated style-lint feedback gate to the docs pipeline",
        "5. Extract scripts/bench_scaffold.py as a reusable template",
        "",
        "### Which upgrade would you like to start with?",
        "",
        "1. **(Recommended) Upgrade 1 (batch speed-up of config-check.py + weekly-audit.py + index-verify.py)**",
        "2. **Upgrade 2 (optimize local-search.py indexing)**",
        "3. **Upgrade 4 (automated style-lint gate)**",
        "4. **Upgrade 5 (reusable bench_scaffold.py template)**",
        "5. **Open a fresh chat for Upgrade 3 (card-template-renderer.mjs)**",
      ].join("\n"),
    },
  ];
  return items;
}

describe("structured handoff extraction, tiered rendering, and awaiting-choice detection", () => {
  it("extracts modified files from unknown apply_edits, latest update_steps, deduped failures, and full sub-agent verdicts", () => {
    const fixture = buildRealisticAuditFixture();
    const modified = extractModifiedFiles(fixture, "D:\\repo\\demo-app");
    expect(modified).toContain("D:/repo/demo-app/docs/architecture.md");
    expect(modified).toContain("D:/repo/demo-app/docs/release-checklist.md");
    expect(modified).toContain("D:/repo/demo-app/scripts/check-links.py");

    const tasks = extractLatestTaskList(fixture);
    expect(tasks).toContain("- [x] Merge faster check-links.py and update review policy");
    expect(tasks).toContain("- [x] Re-verify tests and report delivery summary");
    expect(tasks).not.toContain("Parse source links");

    const failed = extractFailedActions(fixture);
    const safetyBlock = failed.find((f) => f.error.includes("git.checkout-double-dash"));
    expect(safetyBlock).toBeDefined();
    expect(safetyBlock!.count).toBe(2);

    const verdicts = extractSubAgentVerdicts(fixture);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.text).toContain("1. pr.diff");
    expect(verdicts[0]!.text).toContain("5. Deduplicate shared policy docs");
  });

  it("renders realistic fixture cleanly within single-read caps while preserving all lifelines", () => {
    const fixture = buildRealisticAuditFixture();
    const out = buildHandoffPrompt(
      fixture,
      { ...meta, cwd: "D:\\repo\\demo-app", reason: "manual", evidence: "" },
      60_000,
    );

    // Fits single read_file call (<=30k chars, <=44k UTF-8 bytes, <=600 lines).
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(44_000);
    expect(out.split("\n").length).toBeLessThanOrEqual(600);

    // Structured sections present.
    expect(out).toContain("## Files modified");
    expect(out).toContain("docs/architecture.md");
    expect(out).toContain("docs/release-checklist.md");
    expect(out).toContain("## Latest task list");
    expect(out).toContain("## Failed / blocked actions");
    expect(out).toContain("(×2)");
    expect(out).toContain("## Sub-agent & review verdicts");
    expect(out).toContain("5. Deduplicate shared policy docs");

    // Intermediate update_steps JSON spam removed.
    expect(out).not.toContain("TOOL update_steps");

    // All 5 user messages preserved verbatim.
    expect(out).toContain("Evaluate these 7 benchmark repositories");
    expect(out).toContain("Explain options 1 and 3 in plain terms");
    expect(out).toContain("Pick 3: run Option 1 and Option 3 together.");
    expect(out).toContain("Pick 1: land the ready improvements now.");
    expect(out).toContain("What concrete follow-up upgrades can we apply");

    // Final 5-option menu intact and NOT truncated.
    expect(out).toContain("5. **Open a fresh chat for Upgrade 3");

    // Header rewritten for awaiting user choice.
    expect(out).toContain("STATUS: AWAITING USER CHOICE");
    expect(out).toContain("Do NOT redo or re-answer the latest user request");
  });

  it("detects awaiting user choice only when final assistant turn ends with numbered options", () => {
    expect(detectAwaitingUserChoice(buildRealisticAuditFixture())).toBe(true);

    // Mid-step (tool_call after user, no final choice menu) -> false.
    expect(
      detectAwaitingUserChoice([
        { type: "user_message", text: "fix the bug" },
        { type: "assistant_message", text: "Working on it." },
        {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "failed",
          error: "timeout",
          detail: { type: "shell", command: "npm test", exitCode: 1 },
        },
      ]),
    ).toBe(false);

    // Numbered summary without question/choice prompt -> false.
    expect(
      detectAwaitingUserChoice([
        { type: "user_message", text: "what did you change" },
        { type: "assistant_message", text: "Done:\n1. Fixed foo\n2. Fixed bar" },
      ]),
    ).toBe(false);
  });

  it("degrades noise and older turns first while keeping all user messages and final 2 conclusions under CJK UTF-8 byte cap", () => {
    const heavy: AgentTimelineItem[] = [];
    for (let t = 0; t < 8; t += 1) {
      heavy.push({ type: "user_message", text: `用户指令第${t}轮：关键约束标记U${t}` });
      heavy.push({ type: "assistant_message", text: `轮中播报第${t}轮`.repeat(20) });
      heavy.push({
        type: "tool_call",
        callId: `sh-${t}`,
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: `echo run ${t}`, exitCode: 0, output: "杂项输出\n".repeat(400) },
      });
      heavy.push({
        type: "assistant_message",
        text: `第${t}轮收尾结论头C${t}：` + "中文正文内容。".repeat(450) + `尾标END${t}`,
      });
    }

    const out = buildHandoffPrompt(heavy, meta, 30_000);
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(44_000);
    expect(out.split("\n").length).toBeLessThanOrEqual(600);

    // Every single user turn preserved.
    for (let t = 0; t < 8; t += 1) {
      expect(out).toContain(`关键约束标记U${t}`);
    }
    // Last 2 conclusions intact (including tail markers).
    expect(out).toContain("尾标END7");
    expect(out).toContain("尾标END6");
  });

  it("preserves BOTH header and trailing latest conclusion/options when middle-out hard cap triggers under extreme CJK payload", () => {
    const extreme: AgentTimelineItem[] = [];
    for (let t = 0; t < 6; t += 1) {
      extreme.push({
        type: "user_message",
        text: `长中文用户消息第${t}轮：` + "这是一段极长的中文需求与背景约束。".repeat(160),
      });
      extreme.push({
        type: "assistant_message",
        text:
          t === 5
            ? `末轮核心结论：` +
              "最终落盘细节说明。".repeat(300) +
              "\n\n请拍板下一步选哪一项？\n1. （推荐）选项Alpha\n2. 选项Beta"
            : `历史第${t}轮结论：` + "历史分析内容。".repeat(250),
      });
    }

    const out = buildHandoffPrompt(extreme, meta, 30_000);
    // Even with writeHandoffFile's trailing newline, file on disk stays strictly <= 44,000 bytes & <= 600 lines.
    const onDisk = `${out}\n`;
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(Buffer.byteLength(onDisk, "utf8")).toBeLessThanOrEqual(44_000);
    expect(onDisk.split("\n").length).toBeLessThanOrEqual(600);

    // Header AND trailing latest choice menu MUST both survive.
    expect(out).toContain("# Continuity Plus handoff");
    expect(out).toContain("STATUS: AWAITING USER CHOICE");
    expect(out).toContain("1. （推荐）选项Alpha");
    expect(out).toContain("2. 选项Beta");
  });

  it("preserves trailing numbered choice menu when final conclusion exceeds 8,000 chars", () => {
    const longConclusion =
      "前置长文分析。".repeat(1_600) +
      "\n\n### 请确认下一步选哪个？\n1. （推荐）执行方案一\n2. 执行方案二\n3. 暂缓观察";
    expect(longConclusion.length).toBeGreaterThan(11_000);
    const out = buildHandoffPrompt(
      [
        { type: "user_message", text: "给出详细对比并列选项" },
        { type: "assistant_message", text: longConclusion },
      ],
      meta,
      30_000,
    );
    expect(out).toContain("STATUS: AWAITING USER CHOICE");
    expect(out).toContain("1. （推荐）执行方案一");
    expect(out).toContain("3. 暂缓观察");
  });

  it("actually triggers middle-out hard cap on huge multi-turn CJK input and keeps header + trailing menu within strict caps", () => {
    const massive: AgentTimelineItem[] = [];
    for (let t = 0; t < 45; t += 1) {
      massive.push({
        type: "user_message",
        text: `第${t}轮长需求\n` + "中文业务背景与约束行。\n".repeat(40),
      });
      massive.push({
        type: "assistant_message",
        text:
          t === 44
            ? "末轮最终汇总\n" +
              "细节行\n".repeat(20) +
              "请拍板选哪项？\n1. （推荐）最终选项A\n2. 最终选项B"
            : `第${t}轮回复`,
      });
    }

    const out = buildHandoffPrompt(massive, meta, 30_000);
    const onDisk = `${out}\n`;
    expect(out).toContain("middle truncated");
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(Buffer.byteLength(onDisk, "utf8")).toBeLessThanOrEqual(44_000);
    expect(onDisk.split("\n").length).toBeLessThanOrEqual(600);
    expect(out).toContain("# Continuity Plus handoff");
    expect(out).toContain("STATUS: AWAITING USER CHOICE");
    expect(out).toContain("1. （推荐）最终选项A");
    expect(out).toContain("2. 最终选项B");
  });

  it("caps prepended LLM summary + handoff body strictly within single-read limits", () => {
    const hugeSummary = `## Summary of the work so far (written by helper)\n\n${"摘要正文。\n".repeat(4_000)}\n\n`;
    const body = buildHandoffPrompt(buildRealisticAuditFixture(), { ...meta, cwd: "D:\\repo\\demo-app" }, 15_000);
    const capped = enforceSingleReadCaps(`${hugeSummary}${body}`, { maxChars: 30_000 });
    const onDisk = `${capped}\n`;
    expect(capped.length).toBeLessThanOrEqual(30_000);
    expect(Buffer.byteLength(onDisk, "utf8")).toBeLessThanOrEqual(44_000);
    expect(onDisk.split("\n").length).toBeLessThanOrEqual(600);
    expect(capped).toContain("5. **Open a fresh chat for Upgrade 3");
  });

  it("keeps the latest 30 tasks when todo list exceeds 30 items and tolerates missing sub_agent log", () => {
    const manyTodos = Array.from({ length: 40 }, (_, i) => ({
      text: `Task #${i + 1}`,
      completed: i < 38,
      status: i === 38 ? "in_progress" : i < 38 ? "completed" : "pending",
    }));
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "run all tasks" },
      { type: "todo", items: manyTodos as unknown as Array<{ text: string; completed: boolean }> },
      {
        type: "tool_call",
        callId: "sa-missing-log",
        name: "invoke_subagent",
        status: "completed",
        error: null,
        detail: { type: "sub_agent", subAgentType: "research", description: "check" } as unknown as Extract<
          AgentTimelineItem,
          { type: "tool_call" }
        >["detail"],
      },
    ];
    const tasks = extractLatestTaskList(timeline);
    expect(tasks).toContain("10 earlier tasks omitted");
    expect(tasks).toContain("- [~] Task #39 (in progress)");
    expect(tasks).toContain("- [ ] Task #40");
    expect(tasks).not.toContain("Task #1\n");

    expect(() => buildHandoffPrompt(timeline, meta, 30_000)).not.toThrow();
  });

  it("recognizes todo items that use status='completed' or status='in_progress'", () => {
    const timeline: AgentTimelineItem[] = [
      {
        type: "todo",
        items: [
          { text: "step done", completed: false, status: "completed" } as unknown as { text: string; completed: boolean },
          { text: "step active", completed: false, status: "in_progress" } as unknown as { text: string; completed: boolean },
        ],
      },
    ];
    const tasks = extractLatestTaskList(timeline);
    expect(tasks).toContain("- [x] step done");
    expect(tasks).toContain("- [~] step active (in progress)");
  });
});
