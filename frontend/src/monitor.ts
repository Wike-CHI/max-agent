import type { Status, TaskEvent } from "./model";

export type MonitorStatus = Status & { events?: TaskEvent[] | null };
export type MonitorNode = {
  id: string;
  dependencies: string[];
  status: MonitorStatus;
};
export type MonitorSnapshot = {
  nodes: MonitorNode[];
  signature: string;
  capturedAt: number;
};
export const MAX_MONITOR_NODES = 32;
const terminal = new Set(["succeeded", "failed", "cancelled"]);

export function timestamp(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
      ? value + "Z"
      : value,
  );
  return Number.isFinite(ms) ? ms : null;
}

export function accepted(node: MonitorNode): boolean {
  const result = node.status.verification;
  return (
    node.status.task.status === "succeeded" &&
    typeof result === "object" &&
    result !== null &&
    "passed" in result &&
    result.passed === true
  );
}

/** Count each node once, even when several depend on it. Never silently truncate. */
export async function readMonitorGraph(
  rootId: string,
  read: (id: string) => Promise<MonitorStatus>,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<MonitorSnapshot> {
  const pending = [rootId];
  const discovered = new Set(pending);
  const loaded = new Map<string, MonitorNode>();
  for (let i = 0; i < pending.length; i++) {
    signal.throwIfAborted();
    const id = pending[i];
    const status = await read(id);
    signal.throwIfAborted();
    if (status?.task?.id !== id || !Array.isArray(status.task.dependencies))
      throw new Error("任务图回读不完整，无法计算进度。");
    const dependencies = [...new Set(status.task.dependencies)].sort();
    loaded.set(id, { id, dependencies, status });
    for (const dep of dependencies) {
      if (discovered.has(dep)) continue;
      discovered.add(dep);
      if (discovered.size > MAX_MONITOR_NODES)
        throw new Error("任务图超过本版 32 节点上限；不显示截断后进度。");
      pending.push(dep);
    }
  }
  const nodes: MonitorNode[] = [];
  const visiting = new Set<string>(),
    visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error("任务图包含循环，无法计算进度。");
    visiting.add(id);
    const node = loaded.get(id)!;
    node.dependencies.forEach(visit);
    visiting.delete(id);
    visited.add(id);
    nodes.push(node);
  }
  visit(rootId);
  const signature = JSON.stringify(
    nodes
      .map((n) => [n.id, n.dependencies, n.status.task.acceptance_criteria])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
  return { nodes, signature, capturedAt: now() };
}

export function monitorMetrics(
  snapshot: MonitorSnapshot,
  now = snapshot.capturedAt,
) {
  const { nodes } = snapshot;
  const complete = nodes.filter(accepted).length;
  const blocked = nodes.filter((n) =>
    ["blocked", "waiting_approval", "failed", "cancelled"].includes(
      n.status.task.status,
    ),
  ).length;
  const active = nodes.filter((n) =>
    ["running", "verifying", "leased", "retry_wait"].includes(
      n.status.task.status,
    ),
  ).length;
  const starts = nodes.map((n) => timestamp(n.status.task.created_at));
  const updates = nodes.map((n) => timestamp(n.status.task.updated_at));
  const last =
    updates.every((v) => v !== null) && nodes.length
      ? Math.max(...(updates as number[]))
      : null;
  const start =
    starts.every((v) => v !== null) && nodes.length
      ? Math.min(...(starts as number[]))
      : null;
  const end = nodes.every((n) => terminal.has(n.status.task.status))
    ? last
    : now;
  const elapsed =
    start !== null && end !== null && end >= start ? end - start : null;
  return {
    complete,
    total: nodes.length,
    blocked,
    active,
    pending: nodes.length - complete - blocked - active,
    percent: nodes.length ? (100 * complete) / nodes.length : null,
    elapsed,
    last,
  };
}

export function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "未知";
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return hours
    ? `${hours}h ${minutes % 60}m`
    : minutes
      ? `${minutes}m`
      : "< 1m";
}

export function recentMonitorEvents(snapshot: MonitorSnapshot) {
  return snapshot.nodes
    .flatMap((n) =>
      (n.status.events ?? []).map((event) => ({
        taskId: n.id,
        goal: n.status.task.goal,
        event,
      })),
    )
    .sort(
      (a, b) =>
        (timestamp(b.event.created_at) ?? -Infinity) -
          (timestamp(a.event.created_at) ?? -Infinity) ||
        b.event.id - a.event.id,
    )
    .slice(0, 20);
}
