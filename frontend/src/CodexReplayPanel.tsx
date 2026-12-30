import { useRef, useState, type ChangeEvent } from "react";
import { Activity, ArrowLeft, FileCheck2, Upload } from "lucide-react";
import { MAX_REPLAY_BYTES, replayCodex, type Observation } from "./codexReplay";

const states = {
  completed: "Turn 已结束",
  failed: "Turn 失败",
  incomplete: "未观察到完整结束事件",
};
const number = (n: number | null | undefined) =>
  n == null ? "未知" : n.toLocaleString("zh-CN");

export function CodexReplay({ onBack }: { onBack: () => void }) {
  const [result, setResult] = useState<Observation | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  async function importFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const current = ++generation.current;
    setResult(null);
    setError("");
    setLoading(true);
    try {
      if (file.size > MAX_REPLAY_BYTES)
        throw new Error("请选择 8 MiB 以内的 JSONL 文件。");
      const observation = replayCodex(await file.text());
      if (current === generation.current) setResult(observation);
    } catch (e) {
      if (current === generation.current)
        setError(e instanceof Error ? e.message : "无法读取该文件。");
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }
  const completed = result?.plan.filter((t) => t.completed).length ?? 0;
  return (
    <main className="replay-shell">
      <header className="replay-header">
        <span className="logo">M</span>
        <div>
          <div className="eyebrow">MAX / CODEX ADAPTER P1</div>
          <h1>Codex 事件回放</h1>
        </div>
        <button onClick={onBack}>
          <ArrowLeft size={16} /> 返回 Console
        </button>
      </header>
      <section className="replay-card">
        <h2>导入 CLI 事件快照</h2>
        <p>
          选择由 Codex CLI 结构化输出保存的单次 JSONL
          文件。仅在浏览器内回放，不发请求、不执行任务、不扫描桌面会话。
        </p>
        <label className="replay-upload">
          <Upload size={18} />
          选择 JSONL 文件
          <input
            aria-label="选择 JSONL 文件"
            type="file"
            accept=".jsonl,.ndjson,.txt,application/json"
            onChange={importFile}
          />
        </label>
        <button
          disabled={!result && !error && !loading}
          onClick={() => {
            generation.current++;
            setResult(null);
            setError("");
            setLoading(false);
          }}
        >
          清除回放
        </button>
        {loading && <p role="status">正在读取本地快照…</p>}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
      </section>
      {result && (
        <section className="replay-card">
          <div className="monitor-heading">
            <div>
              <span className="eyebrow">OBSERVED / NOT VERIFIED</span>
              <h3>{states[result.state]}</h3>
            </div>
            <span className="badge">快照 · 非实时</span>
          </div>
          <p className="monitor-caption">
            Thread ID: <code>{result.threadId}</code> · MAX
            验收：未确认（执行结束不等于成功交付）
          </p>
          {result.incompleteTail && (
            <p className="error">
              文件尾部未写完整；待文件完整后重新选择。当前不得认定 Turn 完成。
            </p>
          )}
          <div className="monitor-summary">
            <div className="monitor-progress-title">
              <span>
                <FileCheck2 size={18} /> Codex 自报待办
              </span>
              <strong>
                {result.plan.length
                  ? `${completed}/${result.plan.length}`
                  : "未记录"}
              </strong>
            </div>
            {result.plan.length > 0 && (
              <>
                <progress
                  max={result.plan.length}
                  value={completed}
                  aria-label="Codex 自报待办完成数"
                />
                <p className="monitor-caption">
                  计划范围版本：{result.planRevisions} · 不是验收百分比 ·
                  预计剩余：未知
                </p>
              </>
            )}
          </div>
          <ol className="monitor-nodes">
            {result.plan.map((t, i) => (
              <li
                key={i}
                className={`monitor-node${t.completed ? " verified" : ""}`}
              >
                <div className="monitor-node-heading">
                  <strong>{t.text}</strong>
                  <span className="badge">
                    {t.completed ? "自报完成" : "待完成"}
                  </span>
                </div>
              </li>
            ))}
          </ol>
          {!result.plan.length && (
            <p className="monitor-caption">
              CLI 未记录 todo_list，不推断进度。
            </p>
          )}
          <h3 className="monitor-section-title">执行观察</h3>
          <div className="replay-grid">
            <div>
              <small>活动数（去重）</small>
              <b>{result.operations.observed}</b>
            </div>
            <div>
              <small>观察到失败</small>
              <b>{result.operations.failed}</b>
            </div>
            <div>
              <small>结局未知 / 未结束</small>
              <b>{result.operations.unresolved}</b>
            </div>
            <div>
              <small>输入 Token</small>
              <b>{number(result.usage?.input)}</b>
            </div>
            <div>
              <small>缓存输入 Token</small>
              <b>{number(result.usage?.cached)}</b>
            </div>
            <div>
              <small>输出 Token</small>
              <b>{number(result.usage?.output)}</b>
            </div>
          </div>
          <p className="monitor-caption">
            活动、Token 来自可识别事件；成本未知。跳过或未识别事件{" "}
            {result.ignored} 条，错误事件 {result.errorsObserved} 条。
          </p>
          <h3 className="monitor-section-title">
            <Activity size={16} /> 最近事件顺序
            <span>最多 30 条 · 不含原始内容</span>
          </h3>
          <div className="timeline">
            {result.events.map((e) => (
              <div className="event" key={e.line}>
                <i />
                <div>
                  <div className="event-heading">
                    <strong>{e.label}</strong>
                    <small>#{e.line}</small>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
