import { useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowRight,
  Clock3,
  FileCheck2,
  RefreshCw,
} from "lucide-react";
import { ApiError, dateTime, errorText, get, statuses } from "./model";
import {
  accepted,
  duration,
  monitorMetrics,
  readMonitorGraph,
  recentMonitorEvents,
  type MonitorSnapshot,
  type MonitorStatus,
} from "./monitor";

export function TaskMonitor({
  active,
  id,
  token,
  disconnect,
  openTask,
}: {
  active: boolean;
  id: string;
  token: string;
  disconnect: (message?: string) => void;
  openTask: (id: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<MonitorSnapshot | null>(null);
  const [error, setError] = useState("");
  const [scopeChanged, setScopeChanged] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [paused, setPaused] = useState(false);
  const frozen = useRef<string | undefined>(undefined);
  const scopeInvalid = useRef(false);
  function restart() {
    frozen.current = undefined;
    scopeInvalid.current = false;
    setSnapshot(null);
    setScopeChanged(false);
    setError("");
    setLoading(true);
    setPaused(false);
    setNonce((v) => v + 1);
  }

  useEffect(() => {
    if (!active || paused || scopeInvalid.current) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    async function poll() {
      if (!live) return;
      try {
        const next = await readMonitorGraph(
          id,
          (taskId) =>
            get<MonitorStatus>(
              `/v1/tasks/${encodeURIComponent(taskId)}/status`,
              token,
              controller.signal,
            ),
          controller.signal,
        );
        if (!live) return;
        if (frozen.current !== undefined && next.signature !== frozen.current) {
          scopeInvalid.current = true;
          setScopeChanged(true);
          setError("任务依赖范围已变化。保留旧范围，不自动调整进度分母。");
          return;
        }
        frozen.current = next.signature;
        setSnapshot(next);
        setError("");
      } catch (e) {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) {
          disconnect(e.message);
          return;
        }
        setError(
          e instanceof ApiError
            ? errorText(e)
            : e instanceof Error && /任务图/.test(e.message)
              ? e.message
              : errorText(e),
        );
      } finally {
        if (live) setLoading(false);
      }
      if (live && !paused) timer = setTimeout(poll, 8000);
    }
    void poll();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    };
  }, [id, token, nonce, paused, active]);

  const metrics = snapshot ? monitorMetrics(snapshot) : null;
  return (
    <div className="monitor">
      <div className="monitor-heading">
        <div>
          <span className="eyebrow">TASK MONITOR</span>
          <h3>任务依赖与验收进度</h3>
        </div>
        <button onClick={() => setPaused((v) => !v)} aria-pressed={paused}>
          {paused ? "继续刷新" : "暂停刷新"}
        </button>
      </div>
      <p className="monitor-caption">
        以当前任务及其上游依赖为固定范围，等权统计。不是项目全局进度；只有 MAX
        验证通过且任务成功才计完成。
      </p>
      {error && (
        <div className="error" role="alert">
          {error}
          {snapshot && " 当前展示上次快照，数据可能已过期。"}{" "}
          <button
            onClick={
              scopeChanged
                ? restart
                : () => {
                    setPaused(false);
                    setNonce((v) => v + 1);
                  }
            }
          >
            {scopeChanged ? "重新建立范围" : "重试"}
          </button>
        </div>
      )}
      {loading && !paused && (
        <p className="loading" role="status">
          <RefreshCw className="spin" size={16} />
          正在读取任务图…
        </p>
      )}
      {paused && !snapshot && (
        <p className="monitor-caption">已暂停，尚无任务快照。</p>
      )}
      {metrics && snapshot && (
        <>
          <div className="monitor-summary">
            <div className="monitor-progress-title">
              <span>
                <FileCheck2 size={18} /> {metrics.complete}/{metrics.total}{" "}
                已验证
              </span>
              <strong>{metrics.percent?.toFixed(1) ?? "—"}%</strong>
            </div>
            <progress
              max={metrics.total}
              value={metrics.complete}
              aria-label="验收通过的任务数"
            />
            <div className="monitor-stats">
              <span>执行中 {metrics.active}</span>
              <span>待验证或待执行 {metrics.pending}</span>
              <span>失败 / 阻塞 / 取消 {metrics.blocked}</span>
            </div>
            <div className="monitor-stats">
              <span>
                <Clock3 size={13} /> 时间跨度 {duration(metrics.elapsed)}
              </span>
              <span>预计剩余：未知</span>
            </div>
            <p className="monitor-caption">
              最后状态更新{" "}
              {metrics.last === null
                ? "未知"
                : dateTime(new Date(metrics.last).toISOString())}{" "}
              · 快照 {dateTime(new Date(snapshot.capturedAt).toISOString())} ·{" "}
              {paused ? "已暂停刷新" : "约每 8 秒更新一次（读取完成后）"}
            </p>
          </div>
          <h3 className="monitor-section-title">
            依赖拓扑顺序 <span>{metrics.total} 个节点</span>
          </h3>
          <ol className="monitor-nodes">
            {snapshot.nodes.map((node) => {
              const task = node.status.task,
                verified = accepted(node);
              return (
                <li
                  key={node.id}
                  className={
                    verified ? "monitor-node verified" : "monitor-node"
                  }
                >
                  <div className="monitor-node-heading">
                    <strong>{task.goal}</strong>
                    <span className={`badge ${task.status}`}>
                      <i />
                      {statuses[task.status] || task.status}
                    </span>
                  </div>
                  <p className="monitor-node-meta">
                    {verified ? "验收通过" : "未计入完成"} · {task.worker_kind}{" "}
                    · 尝试 {task.attempts}/{task.max_attempts} ·{" "}
                    {dateTime(task.updated_at)}
                  </p>
                  <p className="monitor-node-meta">
                    依赖：
                    {node.dependencies.length
                      ? node.dependencies
                          .map(
                            (dep) =>
                              snapshot.nodes.find((n) => n.id === dep)?.status
                                .task.goal ?? dep,
                          )
                          .join("、")
                      : "无"}
                  </p>
                  {task.result_summary && (
                    <p className="monitor-node-message">
                      {task.result_summary}
                    </p>
                  )}
                  {task.last_error && (
                    <p className="monitor-node-message">
                      最近错误：{task.last_error}
                    </p>
                  )}
                  {node.id !== id && (
                    <button onClick={() => openTask(node.id)}>
                      查看任务及证据 <ArrowRight size={12} />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
          <h3 className="monitor-section-title">
            <Activity size={16} /> 最近事件 <span>最多 20 条</span>
          </h3>
          <div className="timeline">
            {recentMonitorEvents(snapshot).map(({ taskId, goal, event }) => (
              <div className="event" key={`${taskId}:${event.id}`}>
                <i />
                <div>
                  <div className="event-heading">
                    <strong>{event.event_type}</strong>
                    <time>{dateTime(event.created_at)}</time>
                  </div>
                  <p>{goal}</p>
                  <p>{event.message}</p>
                </div>
              </div>
            ))}
          </div>
          {recentMonitorEvents(snapshot).length === 0 && (
            <p className="monitor-caption">当前没有事件记录。</p>
          )}
        </>
      )}
    </div>
  );
}
