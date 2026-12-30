import { describe, expect, it } from "vitest";
import { replayCodex, MAX_REPLAY_BYTES } from "./codexReplay";

const begin = [
  { type: "thread.started", thread_id: "fixture-1" },
  { type: "turn.started" },
];
const encode = (events: object[]) =>
  events.map((e) => JSON.stringify(e)).join("\n") + "\n";
const plan = (items: object[]) => ({
  type: "item.updated",
  item: { id: "plan-1", type: "todo_list", items },
});
const step = (text: string, completed: boolean) => ({ text, completed });
const cmd = (id: string, type: string, status: string, code?: unknown) => ({
  type,
  item: {
    id,
    type: "command_execution",
    status,
    exit_code: code,
    command: "must-not-retain",
    aggregated_output: "must-not-retain",
  },
});
const complete = {
  type: "turn.completed",
  usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 40 },
};

describe("Codex observation replay", () => {
  it("replaces latest plan, deduplicates operations, uses real reported token fields and separates acceptance", () => {
    const input = encode([
      ...begin,
      plan([step("A", false), step("B", false)]),
      cmd("command-1", "item.started", "in_progress"),
      cmd("command-1", "item.completed", "completed", 0),
      cmd("command-1", "item.completed", "completed", 0),
      plan([step("A", true), step("B", false), step("C", false)]),
      plan([step("A", true), step("B", true), step("C", false)]),
      complete,
      complete,
    ]);
    const out = replayCodex(input);
    expect(out).toMatchObject({
      threadId: "fixture-1",
      state: "completed",
      planRevisions: 2,
      operations: { observed: 1, finished: 1, failed: 0, unresolved: 0 },
      usage: { input: 120, cached: 0, output: 40 },
      verified: false,
    });
    expect(out.plan.filter((t) => t.completed)).toHaveLength(2);
    expect(replayCodex(input)).toEqual(out); // full repeated snapshot is replacement, not cumulative
    expect(JSON.stringify(out)).not.toContain("must-not-retain");
  });
  it("distinguishes command failure and unresolved completion without exit code", () => {
    const out = replayCodex(
      encode([
        ...begin,
        cmd("a", "item.completed", "completed", 1),
        cmd("b", "item.completed", "completed"),
        cmd("c", "item.started", "in_progress"),
        complete,
      ]),
    );
    expect(out.operations).toEqual({
      observed: 3,
      finished: 0,
      failed: 1,
      unresolved: 2,
    });
    expect(out.verified).toBe(false);
  });
  it("does not regress completed items on repeated starts", () => {
    expect(
      replayCodex(
        encode([
          ...begin,
          cmd("a", "item.completed", "completed", 0),
          cmd("a", "item.started", "in_progress"),
        ]),
      ).operations.finished,
    ).toBe(1);
  });
  it("reports failed and incomplete turns honestly; error events alone do not prove terminal state", () => {
    const err = { type: "error", message: "should-not-display" };
    const failed = replayCodex(
      encode([
        ...begin,
        err,
        { type: "turn.failed", error: { message: "should-not-display" } },
      ]),
    );
    expect(failed.state).toBe("failed");
    expect(failed.usage).toBeNull();
    expect(replayCodex(encode([...begin, err])).state).toBe("incomplete");
    expect(JSON.stringify(failed)).not.toContain("should-not-display");
  });
  it("ignores partial trailing JSON but refuses completion; valid final line without newline works", () => {
    expect(replayCodex(encode([...begin, complete]) + '{"type":').state).toBe(
      "incomplete",
    );
    expect(
      replayCodex(encode([...begin, complete]) + '{"type":').incompleteTail,
    ).toBe(true);
    expect(replayCodex(encode([...begin, complete]).trimEnd()).state).toBe(
      "completed",
    );
  });
  it("rejects invalid full lines, missing thread and concatenated invocations", () => {
    expect(() => replayCodex(encode(begin) + "not-json\n")).toThrow("JSONL");
    expect(() =>
      replayCodex(encode([{ type: "turn.started" }, complete])),
    ).toThrow("thread.started");
    expect(() =>
      replayCodex(encode([...begin, complete, ...begin, complete])),
    ).toThrow("单一");
    expect(() =>
      replayCodex(encode([...begin, { type: "turn.started" }])),
    ).toThrow("一个");
  });
  it("rejects conflicting terminal outcomes and keeps unknown token fields unknown", () => {
    expect(() =>
      replayCodex(encode([...begin, complete, { type: "turn.failed" }])),
    ).toThrow("冲突");
    const out = replayCodex(
      encode([
        ...begin,
        {
          type: "turn.completed",
          usage: {
            input_tokens: -1,
            cached_input_tokens: "12",
            output_tokens: true,
          },
        },
      ]),
    );
    expect(out.usage).toEqual({ input: null, cached: null, output: null });
  });
  it("never retains raw agent, reasoning, command, tool arguments or arbitrary error content", () => {
    const out = replayCodex(
      encode([
        ...begin,
        {
          type: "item.completed",
          item: { id: "r", type: "reasoning", text: "PRIVATE_EXAMPLE" },
        },
        {
          type: "item.completed",
          item: { id: "m", type: "agent_message", text: "PRIVATE_EXAMPLE" },
        },
        {
          type: "item.completed",
          item: {
            id: "t",
            type: "mcp_tool_call",
            arguments: { example: "PRIVATE_EXAMPLE" },
            status: "completed",
          },
        },
        complete,
      ]),
    );
    expect(JSON.stringify(out)).not.toContain("PRIVATE_EXAMPLE");
    expect(out.ignored).toBe(2);
  });
  it("displays no fabricated plan and rejects oversized / invalid plans", () => {
    expect(replayCodex(encode([...begin, complete])).plan).toEqual([]);
    expect(() =>
      replayCodex(
        encode([...begin, plan([{ text: "bad", completed: "true" }])]),
      ),
    ).toThrow("待办项");
    expect(() => replayCodex("x".repeat(MAX_REPLAY_BYTES + 1))).toThrow("上限");
  });
  it("does not accept post-terminal plan replacement", () => {
    const out = replayCodex(
      encode([
        ...begin,
        plan([step("A", false)]),
        complete,
        plan([step("A", true)]),
      ]),
    );
    expect(out.plan).toEqual([step("A", false)]);
    expect(out.verified).toBe(false);
  });
});
