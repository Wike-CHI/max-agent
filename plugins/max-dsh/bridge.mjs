import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { syntheticCriteria, syntheticGoal } from './max-mcp.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')

/** Local profile state. The operation capability lives only in this database. */
export class Bindings {
  constructor(filename) {
    const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        throw new Error('DSH binding database requires an operator-only regular file')
      }
    } finally {
      closeSync(fd)
    }
    this.db = new DatabaseSync(filename, { timeout: 5_000 })
    this.db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS scope (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        actor TEXT NOT NULL, workspaceId TEXT NOT NULL, cwd TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dsh_operation (
        key TEXT PRIMARY KEY, capability TEXT NOT NULL, taskId TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS dsh_dispatch (
        attemptId TEXT PRIMARY KEY, taskId TEXT NOT NULL,
        sessionId TEXT NOT NULL UNIQUE, requestId TEXT NOT NULL UNIQUE,
        stage TEXT NOT NULL, problem TEXT
      );
    `)
  }

  plan(scope, operation) {
    const { actor, workspaceId, cwd } = scope
    this.db.prepare('INSERT INTO scope VALUES (1, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(actor, workspaceId, cwd)
    const stored = this.db.prepare('SELECT actor, workspaceId, cwd FROM scope').get()
    if (stored.actor !== actor || stored.workspaceId !== workspaceId || stored.cwd !== cwd) {
      throw new Error('Bridge database belongs to another owner or Workspace')
    }
    const key = `max-dsh:p0:${hash(JSON.stringify([actor, workspaceId, operation]))}`
    this.db.prepare('INSERT INTO dsh_operation VALUES (?, ?, NULL) ON CONFLICT(key) DO NOTHING')
      .run(key, randomBytes(32).toString('hex'))
    return { ...this.db.prepare('SELECT * FROM dsh_operation WHERE key = ?').get(key), ...scope }
  }

  register(row, taskId) {
    const result = this.db.prepare(`UPDATE dsh_operation SET taskId = ?
      WHERE key = ? AND (taskId IS NULL OR taskId = ?)`).run(taskId, row.key, taskId)
    if (result.changes !== 1) throw new Error('MAX operation was registered with a different task')
    return { ...row, taskId }
  }

  dispatch(bound) {
    this.db.prepare(`INSERT INTO dsh_dispatch VALUES (?, ?, ?, ?, 'registered', NULL)
      ON CONFLICT(attemptId) DO NOTHING`).run(bound.attemptId, bound.taskId, bound.sessionId, bound.requestId)
    const local = this.db.prepare('SELECT * FROM dsh_dispatch WHERE attemptId = ?').get(bound.attemptId)
    if (local.taskId !== bound.taskId || local.sessionId !== bound.sessionId || local.requestId !== bound.requestId) {
      throw new Error('Persisted dispatch conflicts with the MAX attempt binding')
    }
    return { ...bound, stage: local.stage, problem: local.problem }
  }

  advance(row, stage, problem = null) {
    const result = this.db.prepare(`UPDATE dsh_dispatch SET stage = ?, problem = ?
      WHERE attemptId = ? AND stage = ?`).run(stage, problem, row.attemptId, row.stage)
    if (result.changes !== 1) throw new Error('Binding changed concurrently; retry the same operation')
    return { ...row, stage, problem }
  }

  close() {
    this.db.close()
  }
}

function validateTask(response, row) {
  const task = response.task
  const [criterion, ...extra] = task?.acceptance_criteria ?? []
  const scope = task?.worker_payload?.max_dsh
  if (response.task_id !== task?.id || response.idempotency_key !== row.key
    || (row.taskId !== null && response.task_id !== row.taskId)
    || task?.created_by !== row.actor || task.goal !== syntheticGoal || task.worker_kind !== 'dsh_csv'
    || task.has_side_effects !== false || criterion !== syntheticCriteria || extra.length !== 0
    || scope?.protocol !== 'max-dsh/csv-v1' || scope.workspaceId !== row.workspaceId || scope.cwd !== row.cwd
    || scope.capabilitySha256 !== hash(row.capability)) {
    throw new Error('MAX operation does not own a compatible DSH CSV task')
  }
}

/** A trusted profile calls run explicitly. Only MAX opens and settles attempts. */
export class Bridge {
  constructor({ bindings, sessions, max, scope }) {
    Object.assign(this, { bindings, sessions, max, scope: Object.freeze({ ...scope }) })
  }

  async run(operation, { retryAfter } = {}) {
    if (typeof operation !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(operation)) {
      throw new Error('An operator-provided stable operation ID is required')
    }
    if (retryAfter !== undefined && (typeof retryAfter !== 'string' || !/^[a-f0-9-]{36}$/.test(retryAfter))) {
      throw new Error('retryAfter requires a previous MAX attempt ID')
    }
    let row = this.bindings.plan(this.scope, operation)
    if (row.taskId === null) {
      const registered = await this.max.create(row)
      validateTask(registered, row)
      row = this.bindings.register(row, registered.task_id)
    }
    const { dispatch, active } = await this.max.open(row, retryAfter)
    if (!dispatch) return this.#snapshot(row)
    if (dispatch.taskId !== row.taskId || dispatch.actor !== row.actor
      || dispatch.workspaceId !== row.workspaceId || dispatch.cwd !== row.cwd) {
      throw new Error('MAX dispatch does not match the operation owner or Workspace')
    }
    let attempt = this.bindings.dispatch(dispatch)
    if (active) attempt = await this.#dispatch(attempt)
    const evidence = attempt.stage === 'accepted' ? await this.sessions.evidence(attempt) : undefined
    if (active && evidence?.conflict) this.#block(attempt, 'Session contains unrelated or ambiguous evidence')
    if (active && evidence?.candidate) {
      await this.max.submit(row, attempt, evidence)
    }
    return this.#snapshot(row, attempt, evidence)
  }

  #block(row, problem) {
    this.bindings.advance(row, 'blocked', problem)
    throw new Error(problem)
  }

  async #requiredSession(row) {
    const found = await this.sessions.find(row.sessionId)
    if (found === null) {
      if (row.stage === 'creating') throw new Error('Session creation is unresolved; retry read-only reconciliation')
      return this.#block(row, 'Bound Session is missing')
    }
    if (found.sessionId !== row.sessionId || found.cwd !== row.cwd || found.workspaceId !== row.workspaceId
      || !found.ordinary || found.archived || (row.stage === 'creating' && !found.blank)) {
      return this.#block(row, 'Session ID, Workspace, origin or creation state conflicts with its binding')
    }
    return found
  }

  async #dispatch(attempt) {
    let row = attempt
    if (row.stage === 'blocked') throw new Error(row.problem)
    if (row.stage === 'registered') {
      if (await this.sessions.find(row.sessionId) !== null) {
        return this.#block(row, 'Proposed Session ID is already occupied')
      }
      row = this.bindings.advance(row, 'creating')
      const result = await this.sessions.create(row)
      if (result?.sessionId !== row.sessionId) {
        return this.#block(row, 'Native Session create returned a different or unknown ID')
      }
    }
    const session = await this.#requiredSession(row)
    if (row.stage === 'creating') row = this.bindings.advance(row, 'bound')
    if (row.stage === 'bound' || row.stage === 'prompting') {
      const history = await this.sessions.evidence(row)
      const ownRequest = history.trace?.queued?.length > 0 || history.trace?.inputSeq !== undefined
      if (history.conflict || (!session.blank && !ownRequest)) {
        return this.#block(row, 'Bound Session has unrelated or unrecognized input')
      }
      if (row.stage === 'bound') row = this.bindings.advance(row, 'prompting')
      const receipt = await this.sessions.prompt(row)
      if (receipt?.accepted !== true) return this.#block(row, 'DSH returned an unknown prompt receipt')
      row = this.bindings.advance(row, 'accepted')
    }
    return row
  }

  async #snapshot(row, attempt, evidence) {
    const max = await this.max.events(row.taskId)
    validateTask(max, row)
    const verification = max.events.findLast(event => event.event_type === 'verification'
      && event.payload?.attempt_id === attempt?.attemptId)?.payload ?? null
    const candidate = evidence?.candidate
    const matchesReport = !verification || candidate?.sha256 === verification.artifact_digest
    return {
      taskId: row.taskId, workspaceId: row.workspaceId, attemptId: attempt?.attemptId,
      criteriaRevision: attempt?.criteriaRevision, sessionId: attempt?.sessionId, requestId: attempt?.requestId,
      inbox: attempt?.stage === 'accepted' ? 'accepted' : 'unknown',
      execution: evidence?.running ? 'running' : evidence?.turnEnd ?? 'unobserved',
      candidate: matchesReport ? candidate : undefined, trace: evidence?.trace,
      max: { status: max.status, verification, events: max.events },
    }
  }
}
