import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { classifyTurn, parseResetAt } from "./classify";

const ALL = { quota: true, rateLimit: true, overloaded: false };
const user = (text: string): AgentTimelineItem => ({ type: "user_message", text });
const assistant = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });
const failed = (message: string, code?: string) =>
  ({ kind: "failed", error: code ? { message, code } : { message } }) as const;
const completed = { kind: "completed" } as const;

describe("classifyTurn", () => {
  it("detects insufficient_quota on a failed outcome", () => {
    const result = classifyTurn(
      failed("429 insufficient_quota: You exceeded your current quota"),
      [user("fix it")],
      ALL,
    );
    expect(result?.class).toBe("quota");
  });

  it('detects a Codex usage limit phrased with "has been reached"', () => {
    const result = classifyTurn(
      failed("Codex error: The usage limit has been reached"),
      [
        user("fix it"),
        {
          type: "error",
          message:
            "[System Error] Codex error: The usage limit has been reached (stopReason=error, model=openai-codex/gpt-5.4)",
        } as AgentTimelineItem,
      ],
      ALL,
    );
    expect(result?.class).toBe("quota");
  });

  it("detects a Claude usage-limit status line on a completed turn and parses the epoch", () => {
    const now = 1_759_000_000_000;
    const result = classifyTurn(
      completed,
      [user("fix it"), assistant("Claude AI usage limit reached|1759300000")],
      ALL,
      now,
    );
    expect(result?.class).toBe("quota");
    expect(result?.resetAt).toBe(1_759_300_000_000);
  });

  it("detects an Antigravity 'Individual quota reached' status line and its compound reset", () => {
    const now = 1_759_000_000_000;
    const result = classifyTurn(
      completed,
      [
        user("fix it"),
        assistant(
          "? Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49h49m16s.",
        ),
      ],
      ALL,
      now,
    );
    expect(result?.class).toBe("quota");
    expect(result?.resetAt).toBe(now + (49 * 3600 + 49 * 60 + 16) * 1000);
  });

  it("detects rate limits from an error item in the latest turn", () => {
    const result = classifyTurn(
      failed("turn failed"),
      [user("go"), { type: "error", message: "rate_limit_error: Too many requests" }],
      ALL,
    );
    expect(result?.class).toBe("rate_limit");
  });

  it("ignores a 400-character Chinese test summary on a completed turn", () => {
    const report = "回归测试完成。".repeat(54) + "429 个用例已通过，剩余用例等待补齐输入。".padEnd(22, "。");
    expect(report).toHaveLength(400);
    expect(classifyTurn(completed, [user("run tests"), assistant(report)], ALL)).toBeNull();
  });

  it.each([
    "529 tests passed.",
    "Rate limit and quota checks passed.",
    "529 tests passed. The rate limit and quota checks passed too.",
    "配额测试通过。错误样例为「rate_limit_error: Too many requests」。",
    "HTTP 429 Too Many Requests is the expected result in this test.",
    "Claude AI usage limit reached|1759300000 was the fixture.",
    "Individual quota reached. This is the expected fixture output.",
    "> HTTP 529 Overloaded",
    "`HTTP 429 Too Many Requests`",
  ])("ignores completed assistant reports and quotations: %s", (report) => {
    expect(
      classifyTurn(completed, [user("run tests"), assistant(report)], { ...ALL, overloaded: true }),
    ).toBeNull();
  });

  it.each([
    ["HTTP 429 Too Many Requests", "rate_limit"],
    ["HTTP 429", "rate_limit"],
    ["rate_limit_exceeded", "rate_limit"],
    ["You've hit your usage limit. Try again in 10 minutes.", "quota"],
    ["[System Error] Codex error: The usage limit has been reached (stopReason=error, model=openai-codex/gpt-5.4)", "quota"],
    ["HTTP 529 Overloaded", "overloaded"],
    ["rate_limit_error: Too many requests", "rate_limit"],
  ])("detects the standalone provider status %s", (status, expected) => {
    expect(
      classifyTurn(completed, [user("go"), assistant(status)], { ...ALL, overloaded: true })?.class,
    ).toBe(expected);
  });

  it("detects structured error items on completed turns", () => {
    expect(
      classifyTurn(completed, [user("go"), { type: "error", message: "request failed with HTTP 429" }], ALL)?.class,
    ).toBe("rate_limit");
  });

  it("ignores long assistant text that merely discusses rate limits", () => {
    const essay = `Implemented the rate limit handler. ${"It returns 429 when the quota is exceeded. ".repeat(20)}`;
    expect(classifyTurn(completed, [user("add rate limiting"), assistant(essay)], ALL)).toBeNull();
  });

  it("ignores rate-limit text that only appears in tool output", () => {
    const tool: AgentTimelineItem = {
      type: "tool_call",
      callId: "1",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "grep -r 429 .", output: "HTTP 429 Too Many Requests" },
    };
    expect(classifyTurn(completed, [user("search"), tool, assistant("Done.")], ALL)).toBeNull();
  });

  it("ignores errors from earlier turns", () => {
    const timeline: AgentTimelineItem[] = [
      user("first"),
      { type: "error", message: "429 Too Many Requests" },
      user("second"),
      assistant("All good now."),
    ];
    expect(classifyTurn(completed, timeline, ALL)).toBeNull();
  });

  it("never fires on canceled turns", () => {
    expect(
      classifyTurn(
        { kind: "canceled", reason: "usage limit reached" },
        [user("x"), { type: "error", message: "HTTP 429 Too Many Requests" }],
        ALL,
      ),
    ).toBeNull();
  });

  it("respects disabled triggers", () => {
    expect(
      classifyTurn(failed("rate limited"), [user("x")], { ...ALL, rateLimit: false }),
    ).toBeNull();
    expect(classifyTurn(failed("overloaded_error"), [user("x")], ALL)).toBeNull();
    expect(
      classifyTurn(failed("overloaded_error"), [user("x")], { ...ALL, overloaded: true })?.class,
    ).toBe("overloaded");
  });

  it("ignores plain failures unrelated to limits", () => {
    expect(classifyTurn(failed("ENOENT: no such file"), [user("x")], ALL)).toBeNull();
  });
});

describe("parseResetAt", () => {
  const now = new Date(2026, 8, 30, 10, 0, 0).getTime();
  it("parses relative durations", () => {
    expect(parseResetAt("Please try again in 20 minutes", now)).toBe(now + 20 * 60_000);
  });
  it("parses compound durations", () => {
    expect(parseResetAt("Resets in 49h49m16s.", now)).toBe(
      now + (49 * 3600 + 49 * 60 + 16) * 1000,
    );
    expect(parseResetAt("try again in 1 day, 2 hours and 5 minutes", now)).toBe(
      now + (86_400 + 2 * 3600 + 5 * 60) * 1000,
    );
    expect(parseResetAt("retry in 1.5h", now)).toBe(now + 1.5 * 3_600_000);
  });
  it("parses clock times, rolling to tomorrow when already past", () => {
    expect(parseResetAt("limit resets at 3pm", now)).toBe(
      new Date(2026, 8, 30, 15, 0, 0).getTime(),
    );
    expect(parseResetAt("resets 9am", now)).toBe(new Date(2026, 9, 1, 9, 0, 0).getTime());
  });
});
