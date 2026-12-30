import { describe, expect, it, vi } from "vitest";
import {
  accepted,
  duration,
  monitorMetrics,
  readMonitorGraph,
  recentMonitorEvents,
  type MonitorStatus,
} from "./monitor";
import type { Task } from "./model";

const task = (
  id: string,
  dependencies: string[] = [],
  status = "pending",
  proof: unknown = null,
): MonitorStatus => ({
  status,
  verification: proof,
  task: {
    id,
    goal: id,
    dependencies,
    status,
    worker_kind: "mock",
    created_at: "2026-12-30T00:00:00",
    updated_at: "2026-12-30T00:05:00",
    attempts: 1,
    max_attempts: 3,
    acceptance_criteria: ["worker_ok"],
    last_error: null,
    result_summary: null,
    failure_class: null,
    tags: [],
    issue_ref: null,
  } satisfies Task,
  events: [
    {
      id: id.charCodeAt(0),
      created_at: "2026-12-30T00:05:01",
      event_type: "created",
      message: "sample",
      payload: {},
    },
  ],
});
const read = (tasks: Record<string, MonitorStatus>) =>
  vi.fn(async (id: string) => {
    if (!tasks[id]) throw new Error("missing");
    return tasks[id];
  });
const signal = () => new AbortController().signal;
const now = () => Date.parse("2026-12-30T01:07:00Z");

describe("task monitor", () => {
  it("deduplicates shared dependencies and orders each dependency before its consumers", async () => {
    const loader = read({
      root: task("root", ["b", "a"], "running"),
      a: task("a", ["c"], "succeeded", { passed: true }),
      b: task("b", ["c"], "blocked"),
      c: task("c", [], "succeeded", { passed: true }),
    });
    const snapshot = await readMonitorGraph("root", loader, signal(), now);
    expect(snapshot.nodes.map((n) => n.id)).toEqual(["c", "a", "b", "root"]);
    expect(loader).toHaveBeenCalledTimes(4);
    expect(monitorMetrics(snapshot)).toMatchObject({
      complete: 2,
      total: 4,
      blocked: 1,
      active: 1,
      pending: 0,
      percent: 50,
      elapsed: 4020000,
    });
    expect(recentMonitorEvents(snapshot)).toHaveLength(4);
  });
  it("requires a successful task and exact verification result", async () => {
    for (const [status, result] of [
      ["succeeded", null],
      ["succeeded", { passed: "true" }],
      ["running", { passed: true }],
      ["failed", { passed: true }],
      ["succeeded", { passed: false }],
    ] as const) {
      const snapshot = await readMonitorGraph(
        "a",
        read({ a: task("a", [], status, result) }),
        signal(),
        now,
      );
      expect(accepted(snapshot.nodes[0])).toBe(false);
      expect(monitorMetrics(snapshot).percent).toBe(0);
    }
  });
  it("does not use current time to grow a finished graph's elapsed time", async () => {
    const snapshot = await readMonitorGraph(
      "a",
      read({ a: task("a", [], "succeeded", { passed: true }) }),
      signal(),
      now,
    );
    expect(monitorMetrics(snapshot).elapsed).toBe(300000);
    expect(duration(monitorMetrics(snapshot).elapsed)).toBe("5m");
  });
  it("reports missing and invalid timestamps honestly", async () => {
    const node = task("a");
    node.task.created_at = "unknown";
    const snapshot = await readMonitorGraph(
      "a",
      read({ a: node }),
      signal(),
      now,
    );
    expect(duration(monitorMetrics(snapshot).elapsed)).toBe("未知");
  });
  it("rejects incomplete dependencies instead of inflating progress", async () => {
    await expect(
      readMonitorGraph("a", read({ a: task("a", ["missing"]) }), signal()),
    ).rejects.toThrow("missing");
    await expect(
      readMonitorGraph("a", read({ a: task("wrong") }), signal()),
    ).rejects.toThrow("任务图回读不完整");
  });
  it("rejects cycles and oversized graphs instead of returning a partial graph", async () => {
    await expect(
      readMonitorGraph(
        "a",
        read({ a: task("a", ["b"]), b: task("b", ["a"]) }),
        signal(),
      ),
    ).rejects.toThrow("循环");
    const ids = Array.from({ length: 32 }, (_, i) => "node" + i);
    await expect(
      readMonitorGraph("root", read({ root: task("root", ids) }), signal()),
    ).rejects.toThrow("32");
  });
  it("freeze signature ignores status changes but detects changed committed criteria and edges", async () => {
    const a = task("a", ["b"]),
      b = task("b");
    const before = await readMonitorGraph("a", read({ a, b }), signal());
    a.task.status = "running";
    const after = await readMonitorGraph("a", read({ a, b }), signal());
    expect(after.signature).toBe(before.signature);
    a.task.acceptance_criteria.push("file_exists:proof");
    const revised = await readMonitorGraph("a", read({ a, b }), signal());
    expect(revised.signature).not.toBe(before.signature);
    a.task.dependencies = [];
    expect(
      (await readMonitorGraph("a", read({ a, b }), signal())).signature,
    ).not.toBe(before.signature);
  });
  it("never reads after cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const loader = read({ a: task("a") });
    await expect(
      readMonitorGraph("a", loader, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(loader).not.toHaveBeenCalled();
  });
});
