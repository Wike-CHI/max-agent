import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bindings, Bridge } from '../bridge.mjs'
import { syntheticCriteria, syntheticGoal } from '../max-mcp.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'max-dsh-mock-'))
  const scope = { actor: 'operator', workspaceId: 'fixture', cwd: dir }
  const filename = join(dir, 'bridge.sqlite')
  let bindings = new Bindings(filename)
  t.after(async () => {
    bindings.close()
    await rm(dir, { recursive: true, force: true })
  })
  const native = new Map()
  const prompts = []
  const admitted = new Set()
  let creates = 0
  let task
  let open
  let registrations = 0
  const attempt = {
    ...scope, taskId: 'task', attemptId: 'attempt', criteriaRevision: 'revision',
    sessionId: 'session', requestId: 'request', prompt: 'immutable MAX prompt',
  }
  const stage = row => bindings.db.prepare('SELECT stage FROM dsh_dispatch WHERE attemptId = ?')
    .get(row.attemptId).stage
  const faults = {}
  const sessions = {
    find: async id => native.get(id) ?? null,
    create: async row => {
      ++creates
      assert.equal(stage(row), 'creating')
      assert.ok(row.sessionId && row.requestId && row.prompt)
      if (faults.beforeCreate) throw new Error('lost before create')
      native.set(row.sessionId, { ...scope, sessionId: row.sessionId, blank: true, ordinary: true })
      if (faults.create) throw new Error('lost create receipt')
      return { sessionId: faults.redirect ?? row.sessionId }
    },
    prompt: async row => {
      assert.equal(stage(row), 'prompting')
      assert.equal(row.requestId, attempt.requestId)
      assert.equal(row.prompt, attempt.prompt)
      prompts.push([row.sessionId, row.requestId, row.prompt])
      native.get(row.sessionId).blank = false
      admitted.add(row.requestId)
      if (faults.prompt) throw new Error('lost prompt receipt')
      return { accepted: true }
    },
    evidence: async row => ({
      trace: { cursor: 0, queued: admitted.has(row.requestId) ? [0] : [] },
    }),
  }
  const max = {
    create: async row => {
      assert.equal(row.taskId, null)
      if (!task) registrations++
      task ??= {
        task_id: 'task', status: 'ready', idempotency_key: row.key, approval_required: false,
        task: {
          id: 'task', created_by: scope.actor, goal: syntheticGoal,
          worker_kind: 'dsh_csv', has_side_effects: false, acceptance_criteria: [syntheticCriteria],
          worker_payload: { max_dsh: {
            protocol: 'max-dsh/csv-v1', workspaceId: row.workspaceId, cwd: row.cwd,
            capabilitySha256: createHash('sha256').update(row.capability).digest('hex'),
          } },
        },
      }
      if (faults.max) throw new Error('lost MAX response')
      return task
    },
    open: async row => {
      assert.equal(row.taskId, task.task_id)
      open ??= { dispatch: attempt, active: true }
      if (faults.open) throw new Error('lost MAX claim response')
      return open
    },
    events: async () => ({ ...task, verification: null, events: [] }),
  }
  return {
    faults, native, prompts, admitted, max, sessions, scope, filename,
    get creates() { return creates },
    get registrations() { return registrations },
    bridge: () => new Bridge({ bindings, max, sessions, scope }),
    restart: () => {
      bindings.close()
      bindings = new Bindings(filename)
      return new Bridge({ bindings, max, sessions, scope })
    },
  }
}

test('Mock: creation response loss only recovers by read, using the planned ID', async t => {
  const f = await fixture(t)
  f.faults.create = true
  await assert.rejects(f.bridge().run('op'), /lost create receipt/)
  const [id] = f.native.keys()
  const result = await f.restart().run('op')
  assert.equal(result.sessionId, id)
  assert.equal(result.inbox, 'accepted')
  assert.equal(result.execution, 'unobserved')
  assert.equal(result.max.verification, null)
  assert.equal(f.creates, 1)
})

test('Mock: prompt response loss preserves Session, request and body across reopen', async t => {
  const f = await fixture(t)
  f.faults.prompt = true
  await assert.rejects(f.bridge().run('op'), /lost prompt receipt/)
  f.faults.prompt = false
  const restarted = f.restart()
  const result = await restarted.run('op')
  await restarted.run('op')
  assert.equal(result.inbox, 'accepted')
  assert.equal(f.prompts.length, 2)
  assert.deepEqual(f.prompts[0], f.prompts[1])
  assert.equal(f.admitted.size, 1)
  assert.equal(f.creates, 1)
})

test('Mock: unknown creation stays read-only when the proposed Session is missing', async t => {
  const f = await fixture(t)
  f.faults.beforeCreate = true
  await assert.rejects(f.bridge().run('op'), /lost before create/)
  await assert.rejects(f.restart().run('op'), /unresolved/)
  assert.equal(f.creates, 1)
  assert.equal(f.prompts.length, 0)
})

test('Mock: different actual ID permanently blocks the binding', async t => {
  const f = await fixture(t)
  f.faults.redirect = 'wrong-session'
  await assert.rejects(f.bridge().run('op'), /different or unknown ID/)
  await assert.rejects(f.restart().run('op'), /different or unknown ID/)
  assert.equal(f.creates, 1)
  assert.equal(f.prompts.length, 0)
})

test('Mock: an existing binding never prompts after losing Workspace membership', async t => {
  const f = await fixture(t)
  f.faults.prompt = true
  await assert.rejects(f.bridge().run('op'), /lost prompt receipt/)
  for (const session of f.native.values()) session.workspaceId = 'elsewhere'
  await assert.rejects(f.restart().run('op'), /Workspace/)
  assert.equal(f.creates, 1)
  assert.equal(f.prompts.length, 1)
})

test('Mock: a changed owner or Workspace cannot reuse the same state file', async t => {
  const f = await fixture(t)
  await f.bridge().run('op')
  const bindings = new Bindings(f.filename)
  t.after(() => bindings.close())
  const bridge = new Bridge({ bindings, sessions: f.sessions, max: f.max, scope: { ...f.scope, actor: 'another' } })
  await assert.rejects(bridge.run('op'), /another owner or Workspace/)
  assert.equal(f.creates, 1)
})

test('Mock: MAX response loss reuses registration key and does not create prematurely', async t => {
  const f = await fixture(t)
  f.faults.max = true
  await assert.rejects(f.bridge().run('op'), /lost MAX response/)
  assert.equal(f.creates, 0)
  f.faults.max = false
  const result = await f.restart().run('op')
  assert.equal(result.taskId, 'task')
  assert.equal(f.registrations, 1)
  assert.equal(f.creates, 1)
})

test('Mock: a different input after binding prevents prompt recovery', async t => {
  const f = await fixture(t)
  f.faults.prompt = true
  await assert.rejects(f.bridge().run('op'), /lost prompt receipt/)
  f.admitted.clear()
  await assert.rejects(f.restart().run('op'), /unrelated or unrecognized input/)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.creates, 1)
})

test('Mock: MAX claim response loss recovers the committed attempt without re-registration', async t => {
  const f = await fixture(t)
  f.faults.open = true
  await assert.rejects(f.bridge().run('op'), /lost MAX claim response/)
  assert.equal(f.creates, 0)
  f.faults.open = false
  const result = await f.restart().run('op')
  assert.equal(result.attemptId, 'attempt')
  assert.equal(result.sessionId, 'session')
  assert.equal(f.registrations, 1)
  assert.equal(f.creates, 1)
})
