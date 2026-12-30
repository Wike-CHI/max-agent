/** Bounded, deterministic replay of one public codex exec --json event stream.
 * See https://github.com/openai/codex/blob/main/sdk/typescript/src/events.ts
 * Only observations are returned. This code never grants MAX acceptance.
 */
export const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_LINES = 20000;
type Obj = Record<string, unknown>;
export type Todo = { text: string; completed: boolean };
export type Observation = {
  threadId: string;
  state: "completed" | "failed" | "incomplete";
  incompleteTail: boolean;
  plan: Todo[];
  planRevisions: number;
  operations: {
    observed: number;
    finished: number;
    failed: number;
    unresolved: number;
  };
  usage: {
    input: number | null;
    cached: number | null;
    output: number | null;
  } | null;
  events: { line: number; label: string }[];
  ignored: number;
  errorsObserved: number;
  verified: false;
};
function object(value: unknown): Obj | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Obj)
    : null;
}
function id(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)
    ? value
    : null;
}
function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}
function fail(line: number, reason: string): never {
  throw new Error(`第 ${line} 行：${reason}`);
}
function todo(value: unknown, line: number): Todo[] {
  if (!Array.isArray(value) || value.length > 200)
    fail(line, "待办结构不支持。");
  return value.map((item) => {
    const row = object(item);
    if (
      !row ||
      typeof row.text !== "string" ||
      row.text.length > 4096 ||
      typeof row.completed !== "boolean"
    )
      fail(line, "待办项格式不支持。");
    return { text: row.text, completed: row.completed };
  });
}
export function replayCodex(input: string): Observation {
  if (input.length > MAX_REPLAY_BYTES)
    throw new Error("文件超过 8 MiB 回放上限。");
  const rows = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (rows.length > MAX_LINES + 1)
    throw new Error("事件超过 20000 行回放上限。");
  let threadId: string | null = null,
    started = false,
    terminal: "completed" | "failed" | null = null;
  let terminalUsage: Observation["usage"] = null,
    incompleteTail = false,
    plan: Todo[] = [],
    planRevisions = 0;
  let ignored = 0,
    errorsObserved = 0;
  const operations = new Map<
    string,
    "active" | "finished" | "failed" | "unknown"
  >();
  const events: Observation["events"] = [];
  const note = (line: number, label: string) => {
    events.push({ line, label });
    if (events.length > 30) events.shift();
  };
  for (let index = 0; index < rows.length; index++) {
    const line = index + 1,
      raw = rows[index].trim();
    if (!raw) continue;
    if (raw.length > 1024 * 1024) fail(line, "单行超过回放上限。");
    let data: Obj | null;
    try {
      data = object(JSON.parse(raw));
    } catch {
      if (
        index === rows.length - 1 &&
        !input.endsWith("\n") &&
        threadId &&
        started
      ) {
        incompleteTail = true;
        break;
      }
      fail(line, "JSONL 格式无效。");
    }
    if (!data || typeof data.type !== "string") fail(line, "缺少事件类型。");
    const kind = data.type;
    if (kind === "thread.started") {
      if (threadId || !id(data.thread_id))
        fail(line, "须为单一有标识的 CLI 调用。");
      threadId = id(data.thread_id);
      note(line, "会话开始");
      continue;
    }
    if (!threadId)
      fail(line, "不是完整的 Codex CLI JSONL（缺少 thread.started）。");
    if (kind === "turn.started") {
      if (started) fail(line, "本版只支持一个 CLI 调用中的一个 Turn。");
      started = true;
      note(line, "Turn 开始");
      continue;
    }
    if (kind === "turn.completed" || kind === "turn.failed") {
      if (!started) fail(line, "缺少 turn.started。");
      const state = kind === "turn.completed" ? "completed" : "failed";
      const usage = object(data.usage);
      const reading =
        state === "completed" && usage
          ? {
              input: tokenCount(usage.input_tokens),
              cached: tokenCount(usage.cached_input_tokens),
              output: tokenCount(usage.output_tokens),
            }
          : null;
      if (terminal !== null) {
        if (
          terminal !== state ||
          JSON.stringify(terminalUsage) !== JSON.stringify(reading)
        )
          fail(line, "结束事件冲突。");
        continue; // repeated terminal observation, never add usage again
      }
      terminal = state;
      terminalUsage = reading;
      note(line, state === "completed" ? "Turn 完成（非验收）" : "Turn 失败");
      continue;
    }
    if (terminal !== null) {
      // No post-terminal item should replace the last observed plan or outcome.
      ignored++;
      continue;
    }
    if (kind === "error") {
      errorsObserved++;
      note(line, "记录到错误事件");
      continue;
    }
    if (!started) {
      ignored++;
      continue;
    }
    if (
      kind !== "item.started" &&
      kind !== "item.updated" &&
      kind !== "item.completed"
    ) {
      ignored++;
      continue;
    }
    const item = object(data.item);
    const itemId = id(item?.id);
    if (!item || !itemId || typeof item.type !== "string")
      fail(line, "CLI item 格式无效。");
    if (item.type === "todo_list") {
      const next = todo(item.items, line);
      if (JSON.stringify(plan) === JSON.stringify(next)) continue;
      if (
        JSON.stringify(plan.map((t) => t.text)) !==
        JSON.stringify(next.map((t) => t.text))
      )
        planRevisions++;
      plan = next;
      note(
        line,
        `Codex 待办更新（${plan.filter((t) => t.completed).length}/${plan.length} 自报完成）`,
      );
      continue;
    }
    if (
      ![
        "command_execution",
        "file_change",
        "tool_call",
        "mcp_tool_call",
        "collab_tool_call",
      ].includes(item.type)
    ) {
      // In particular, never retain agent/reasoning messages or arbitrary content.
      ignored++;
      continue;
    }
    let state: "active" | "finished" | "failed" | "unknown" = "active";
    if (
      item.status === "failed" ||
      (kind === "item.completed" &&
        item.type === "command_execution" &&
        typeof item.exit_code === "number" &&
        item.exit_code !== 0)
    )
      state = "failed";
    else if (kind === "item.completed") {
      state =
        item.type === "command_execution"
          ? item.status === "completed" && item.exit_code === 0
            ? "finished"
            : "unknown"
          : item.status === "completed"
            ? "finished"
            : "unknown";
    }
    const previous = operations.get(itemId);
    if (previous === state) continue;
    // Do not regress a terminal item based on delayed item.started / item.updated.
    if (previous && previous !== "active" && state === "active") continue;
    operations.set(itemId, state);
    const labels = {
      active: "执行活动",
      finished: "观察到活动结束",
      failed: "观察到活动失败",
      unknown: "活动结局未知",
    };
    note(line, labels[state]);
  }
  if (!threadId || !started)
    throw new Error("未找到完整的 Codex CLI 会话/Turn 起点。");
  const states = [...operations.values()];
  const finished = states.filter((x) => x === "finished").length;
  const failed = states.filter((x) => x === "failed").length;
  return {
    threadId,
    state: incompleteTail ? "incomplete" : (terminal ?? "incomplete"),
    incompleteTail,
    plan: plan.map((t) => ({ ...t, text: t.text.slice(0, 300) })),
    planRevisions,
    operations: {
      observed: states.length,
      finished,
      failed,
      unresolved: states.length - finished - failed,
    },
    usage: incompleteTail ? null : terminalUsage,
    events,
    ignored,
    errorsObserved,
    verified: false,
  };
}
