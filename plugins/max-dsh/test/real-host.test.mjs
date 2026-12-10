import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { maxMcp } from '../max-mcp.mjs'

const exec = promisify(execFile)
const executable = process.env.MAX_DSH_MAX_EXECUTABLE
  ? resolve(process.env.MAX_DSH_MAX_EXECUTABLE)
  : fileURLToPath(new URL('../../../.venv/bin/max-agent', import.meta.url))
const runtime = process.env.MAX_DSH_RUNTIME
  ? resolve(process.env.MAX_DSH_RUNTIME)
  : fileURLToPath(new URL('./runtime/', import.meta.url))
const dsh = join(runtime, 'node_modules/.bin/dsh')
const plugin = new URL('../index.mjs', import.meta.url).href
const fixture = new URL('./host-fixture.mjs', import.meta.url).href
assert.equal((await exec(dsh, ['--version'])).stdout.trim(), '0.2.3-alpha.4')

async function open(setup, fault) {
  const config = { runtime, audit: setup.audit, release: setup.release, fault, bridge: setup.bridge }
  const observer = join(setup.root, 'observer.mjs')
  await writeFile(observer, `import { observer } from ${JSON.stringify(fixture)};\nexport const { apply, inject } = observer;\n`)
  const patch = join(setup.root, 'fixture.patch.yml')
  await writeFile(patch, JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'max-dsh-fixture', model: 'csv' } },
    { id: 'session-title-llm', disabled: true },
    { insert: [
      { id: 'max-dsh-counting-fixture', name: fixture, config },
      ...(!fault ? [{ id: 'max-dsh', name: plugin, config: setup.bridge }] : []),
      { id: 'max-dsh-observer', name: pathToFileURL(observer).href, config: { cwd: setup.cwd } },
    ] },
  ]))
  const child = spawn(dsh, ['--profile', 'web', '--patch', patch, '--no-open', '--port', '0'], {
    cwd: setup.cwd, env: {
      PATH: process.env.PATH,
      HOME: setup.home,
      DSH_HOME: join(setup.home, 'dsh'),
      DSH_AGENTS_HOME: join(setup.home, 'agents'),
      DSH_TELEMETRY_DISABLED: '1',
    }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let diagnostics = ''
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding('utf8').on('data', text => { diagnostics += text })
  }
  const exited = new Promise(resolve => child.once('close', resolve))
  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 8_000)
    try {
      await exited
    } finally {
      clearTimeout(watchdog)
    }
  }
  setup.closeHosts.add(close)
  function receive(predicate, send) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Timed out waiting for real DSH Host')), 20_000)
      const message = data => { if (predicate(data)) finish(undefined, data) }
      const exit = () => finish(new Error('DSH Host exited before its reply'))
      const finish = (error, data) => {
        clearTimeout(timer)
        child.off('message', message)
        child.off('exit', exit)
        child.off('error', finish)
        // DSH prints an ephemeral loopback login URL. Keep it out of test logs.
        if (error) reject(new Error(`${error.message}\n${diagnostics.replace(/https?:\/\/[^\s]+/g, '[URL removed]')}`))
        else resolve(data)
      }
      child.on('message', message)
      child.once('exit', exit)
      child.once('error', finish)
      if (send) child.send(send, error => { if (error) finish(error) })
    })
  }
  await receive(data => data.loaded === true)
  return {
    close,
    call: (method, retryAfter) => receive(data => 'result' in data || 'error' in data, { method, retryAfter }),
  }
}

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'max-dsh-real-')))
  const closeHosts = new Set()
  t.after(async () => {
    await Promise.allSettled([...closeHosts].map(close => close()))
    await rm(root, { recursive: true, force: true })
  })
  const cwd = join(root, 'workspace')
  const home = join(root, 'home')
  await Promise.all([mkdir(cwd), mkdir(home)])
  const database = join(root, 'max.db')
  const actor = 'max-dsh-operator'
  await exec(executable, ['init-db'], { env: { MAX_AGENT_DB_PATH: database, MAX_AGENT_API_ACTOR: actor } })
  return {
    root, cwd, home, closeHosts, audit: join(root, 'audit.jsonl'), release: join(root, 'release-b'),
    bridge: { workspacePath: cwd, statePath: join(root, 'bindings.db'), database, actor, executable, operation: 'synthetic-csv' },
  }
}

async function completed(host, retryAfter) {
  let last
  for (let index = 0; index < 16; index++) {
    const reply = await host.call('dispatch', retryAfter)
    if (reply.error) throw new Error(reply.error)
    last = reply.result
    if (last.max.verification) return last
    await delay(100)
  }
  const inspected = await host.call('inspect')
  const eventTypes = inspected.result?.pages?.flatMap(page => page.events.map(event => ({
    type: event.type, source: event.data?.source?.kind, reason: event.data?.reason?.kind,
  })))
  throw new Error(`MAX did not settle the native Session: ${JSON.stringify({ last, eventTypes })}`)
}

function assertTurn(inspected, result, expected) {
  const records = inspected.pages.find(page => page.sessionId === result.sessionId).events
  assert.ok(records.some(event => event.type === 'permission/preset'))
  assert.ok(records.some(event => event.type === 'sandbox/mode'))
  const admitted = records.filter(event => event.type === 'agent/inbox/spliced'
    && event.data.inserted.some(message => message.source?.rpcId === result.requestId))
  assert.equal(admitted.length, 1)
  const inputs = records.filter(event => event.type === 'user/message'
    && event.data.source?.rpcId === result.requestId)
  assert.equal(inputs.length, 1)
  assert.equal(records.filter(event => event.type === 'turn/end').length, 1)
  assert.equal(result.inbox, 'accepted')
  assert.equal(result.execution, 'completed')
  assert.equal(result.candidate.utf8, expected)
  assert.equal(result.candidate.sha256, createHash('sha256').update(expected).digest('hex'))
  assert.equal(result.candidate.sessionId, result.sessionId)
  assert.ok(records.some(event => event.type === 'assistant/message' && event.seq === result.candidate.seq))
  assert.equal(result.trace.inputSeq, inputs[0].seq)
  assert.deepEqual(result.trace.queued, admitted.map(event => event.seq))
  const verdict = result.max.verification
  assert.equal(verdict.task_id, result.taskId)
  assert.equal(verdict.attempt_id, result.attemptId)
  assert.equal(verdict.criteria_revision, result.criteriaRevision)
  assert.equal(verdict.artifact_digest, result.candidate.sha256)
  assert.equal(verdict.validator, 'max.csv_rows.v1')
}

async function auditLog(filename) {
  return (await readFile(filename, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
}

for (const mode of ['normal', 'create', 'prompt']) {
  test(`Real Host + MAX same-task CSV Verification: ${mode}`, { timeout: 100_000 }, async t => {
    const fixture = await setup(t)
    let host
    if (mode === 'normal') {
      host = await open(fixture)
    } else {
      const first = await open(fixture, mode)
      const dropped = await first.call('dispatch')
      assert.match(dropped.error ?? '', new RegExp(`injected ${mode} receipt loss`))
      assert.equal((await first.call('inspect')).result.members.length, 1)
      if (mode === 'prompt') {
        let finished = false
        for (let attempt = 0; attempt < 50 && !finished; attempt++) {
          const inspected = await first.call('inspect')
          assert.equal(inspected.error, undefined)
          finished = inspected.result.pages[0].events.some(event =>
            event.type === 'turn/end' && event.data.reason?.kind === 'completed')
          if (!finished) await delay(100)
        }
        assert.equal(finished, true, 'Admitted turn must settle before the restart control')
      }
      await first.close()
      host = await open(fixture, 'observe')
    }

    const a = await completed(host)
    assertTurn((await host.call('inspect')).result, a, 'id,city\n1,Portland, Maine\n')
    assert.equal(a.max.status, 'retry_wait')
    assert.equal(a.max.verification.passed, false)
    assert.match(a.max.verification.checks[0].detail, /expected 2 fields, found 3/)
    await host.close()

    host = await open(fixture, mode === 'normal' ? undefined : 'observe')
    const readA = await host.call('dispatch')
    assert.equal(readA.error, undefined)
    const replayA = readA.result
    assert.equal(replayA.attemptId, a.attemptId)
    assert.deepEqual(replayA.max.verification, a.max.verification)
    const startedB = await host.call('dispatch', a.attemptId)
    assert.equal(startedB.error, undefined)
    const b = startedB.result
    assert.equal(b.taskId, a.taskId)
    assert.equal(b.criteriaRevision, a.criteriaRevision)
    assert.notEqual(b.attemptId, a.attemptId)
    assert.notEqual(b.sessionId, a.sessionId)
    assert.notEqual(b.requestId, a.requestId)
    assert.equal(b.max.status, 'running')
    assert.equal(b.max.verification, null, 'A verdict must never authenticate B')

    const state = new DatabaseSync(fixture.bridge.statePath, { readOnly: true })
    const operation = {
      ...state.prepare('SELECT * FROM dsh_operation').get(),
      ...state.prepare('SELECT actor, workspaceId, cwd FROM scope').get(),
    }
    state.close()
    const owner = maxMcp(fixture.bridge)
    await assert.rejects(owner.submit(operation, a, a), /another attempt, revision, Session or request/)
    await assert.rejects(owner.submit(operation, b, { ...a, candidate: {
      ...a.candidate, sessionId: b.sessionId, sha256: '0'.repeat(64),
    } }), /digest does not match/)
    await assert.rejects(owner.submit(operation, b, { ...a, candidate: {
      ...a.candidate, sessionId: b.sessionId, passed: true,
    } }), /Invalid DSH dispatch request/)
    await assert.rejects(owner.submit({ ...operation, workspaceId: 'another' }, b, a), /capability does not match/)
    await assert.rejects(owner.submit({ ...operation, taskId: b.sessionId }, b, a), /capability does not match/)
    const wrongOwner = maxMcp({ ...fixture.bridge, actor: 'different-owner' })
    await assert.rejects(wrongOwner.submit(operation, b, a), /capability does not match/)
    await assert.rejects(wrongOwner.status(a.taskId), /MAX rejected/)
    assert.equal((await owner.status(a.taskId)).status, 'running')

    await writeFile(fixture.release, 'release fixture response')
    const accepted = await completed(host, a.attemptId)
    assert.equal(accepted.attemptId, b.attemptId)
    assert.equal(accepted.max.status, 'succeeded')
    assert.equal(accepted.max.verification.passed, true)
    const inspected = (await host.call('inspect')).result
    assert.deepEqual(new Set(inspected.ids), new Set([a.sessionId, b.sessionId]))
    assert.deepEqual(new Set(inspected.members), new Set([a.sessionId, b.sessionId]))
    assertTurn(inspected, accepted, 'id,city\n1,"Portland, Maine"\n')

    const replay = await completed(host, a.attemptId)
    await assert.rejects(owner.submit(operation, accepted, accepted), /current unexpired MAX attempt/)
    assert.equal(replay.max.verification.report_id, accepted.max.verification.report_id)
    const persisted = await owner.events(a.taskId)
    assert.equal(persisted.task.created_by, fixture.bridge.actor)
    assert.equal(persisted.task.attempts, 2)
    assert.equal(persisted.events.filter(event => event.event_type === 'created').length, 1)
    const verdicts = persisted.events.filter(event => event.event_type === 'verification')
    assert.deepEqual(verdicts.map(event => [event.payload.attempt_id, event.payload.passed]),
      [[a.attemptId, false], [b.attemptId, true]])
    assert.equal(persisted.events.filter(event => event.event_type === 'status_changed'
      && event.payload.to === 'succeeded').length, 1)
    const outputs = persisted.events.filter(event => event.event_type === 'worker_output')
      .map(event => event.payload.outputs)
    assert.deepEqual(outputs.map(output => output.bound_csv_artifact.attempt_id), [a.attemptId, b.attemptId])
    assert.deepEqual(outputs.map(output => output.dsh_host_artifact),
      [a, accepted].map(result => ({
        sessionId: result.sessionId, requestId: result.requestId, workspaceId: result.workspaceId,
        seq: result.candidate.seq, inputSeq: result.trace.inputSeq, turnEndSeq: result.trace.turnEndSeq,
        mediaType: 'text/csv', sha256: result.candidate.sha256,
      })))
    const audit = await auditLog(fixture.audit)
    assert.deepEqual(audit.filter(event => event.kind === 'model').map(event => event.sessionId), [a.sessionId, b.sessionId])
    if (mode !== 'normal') {
      assert.deepEqual(audit.filter(event => event.kind === 'create').map(event => event.sessionId), [a.sessionId, b.sessionId])
      const prompts = audit.filter(event => event.kind === 'prompt' && event.sessionId === a.sessionId)
      assert.equal(prompts.length, mode === 'prompt' ? 2 : 1)
      for (const entry of prompts) assert.deepEqual(entry, prompts[0])
      assert.equal(prompts[0].requestId, a.requestId)
    }
    t.diagnostic(JSON.stringify({
      taskId: a.taskId, attempts: [a, accepted].map(result => ({
        attemptId: result.attemptId, sessionId: result.sessionId, requestId: result.requestId,
        seq: result.candidate.seq, sha256: result.candidate.sha256,
        reportId: result.max.verification.report_id, passed: result.max.verification.passed,
      })), criteriaRevision: a.criteriaRevision, logicalClosures: 1, modelCalls: 2,
    }))
    await host.close()
  })
}
