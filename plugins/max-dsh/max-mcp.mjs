import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'

export const syntheticGoal = 'Generate a two-row synthetic CSV with one quoted comma'
export const syntheticCriteria = 'csv_rows_v1:[["id","city"],["1","Portland, Maine"]]'

/** Owner-scoped MAX MCP for registration/reads; private stdin for one bound attempt. */
export function maxMcp({ executable, database, actor }) {
  if (![executable, database].every(value => typeof value === 'string' && isAbsolute(value))
    || !/^[a-zA-Z0-9._-]{1,64}$/.test(actor ?? '')) {
    throw new Error('Configure an absolute MAX executable, an absolute fixture database and a MAX actor')
  }
  const env = {
    MAX_AGENT_DB_PATH: database,
    MAX_AGENT_API_ACTOR: actor,
    PYTHONIOENCODING: 'utf-8',
  }
  async function exchange(command, request) {
    const { error, stdout } = await new Promise(resolve => {
      const child = execFile(executable, [command], {
        env, cwd: '/', timeout: 12_000, maxBuffer: 1_048_576, killSignal: 'SIGKILL',
      }, (error, stdout) => resolve({ error, stdout }))
      child.stdin.on('error', () => { /* execFile reports unsuccessful subprocesses */ })
      child.stdin.end(JSON.stringify(request) + '\n')
    })
    if (error) throw new Error(`MAX ${command} subprocess failed`)
    return JSON.parse(stdout)
  }

  async function call(name, args) {
    const response = await exchange('mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    })
    const content = response.result?.content
    if (response.jsonrpc !== '2.0' || response.id !== 1 || response.result?.isError !== false
      || content?.length !== 1 || content[0]?.type !== 'text') {
      throw new Error(`MAX rejected or returned an invalid ${name} result`)
    }
    const body = JSON.parse(content[0].text)
    if (body.ok !== true || body.command !== name || !body.task_id || body.task?.id !== body.task_id
      || body.task.created_by !== actor) throw new Error(`MAX returned an invalid or wrong-owner ${name} task`)
    return body
  }

  async function dispatch(action, row, fields) {
    const { taskId, key, workspaceId, cwd, capability } = row
    const reply = await exchange('dsh-attempt', { action, scope: { taskId, key, workspaceId, cwd, capability }, ...fields })
    if (reply.ok !== true) throw new Error(`MAX rejected DSH ${action}: ${reply.error ?? 'invalid response'}`)
    return reply
  }

  return {
    create: row => call('max_create', {
      goal: syntheticGoal,
      acceptance_criteria: [syntheticCriteria],
      worker_kind: 'dsh_csv',
      worker_payload: {
        max_dsh: {
          protocol: 'max-dsh/csv-v1', workspaceId: row.workspaceId, cwd: row.cwd,
          capabilitySha256: createHash('sha256').update(row.capability).digest('hex'),
        },
      },
      idempotency_key: row.key,
    }),
    status: taskId => call('max_status', { task_id: taskId }),
    events: taskId => call('max_events', { task_id: taskId }),
    open: (row, retryAfter) => dispatch('open', row, { retryAfter }),
    submit: (row, attempt, { candidate, trace }) => dispatch('submit', row, {
      attemptId: attempt.attemptId, criteriaRevision: attempt.criteriaRevision, requestId: attempt.requestId,
      ...candidate, inputSeq: trace.inputSeq, turnEndSeq: trace.turnEndSeq,
    }),
  }
}
