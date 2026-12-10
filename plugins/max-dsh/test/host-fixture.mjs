import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inject as bridgeDependencies, mountBridge } from '../index.mjs'
import { hostSessions } from '../dsh-host.mjs'

export const inject = ['llm', 'agentDefaultModel', ...bridgeDependencies]
export const name = 'max-dsh-counting-fixture'
const rejected = 'id,city\n1,Portland, Maine\n'
const accepted = 'id,city\n1,"Portland, Maine"\n'

export async function apply(ctx, config) {
  const importer = createRequire(join(config.runtime, 'package.json'))
  const { LlmAdapter } = await import(pathToFileURL(importer.resolve('@deepseek-ai/dsh-llm')))
  const record = row => appendFileSync(config.audit, JSON.stringify(row) + '\n')
  class FixtureAdapter extends LlmAdapter {
    async *stream(options) {
      assert.equal(options.provider, 'max-dsh-fixture')
      const first = !existsSync(config.audit) || !readFileSync(config.audit, 'utf8').includes('"kind":"model"')
      record({ kind: 'model', sessionId: options.sessionId })
      if (!first) {
        const deadline = Date.now() + 15_000
        while (!existsSync(config.release) && Date.now() < deadline) await delay(30)
        assert.ok(existsSync(config.release), 'Second fixture turn was never released')
      }
      const reply = first ? rejected : accepted
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['max-dsh-fixture'], new FixtureAdapter()), 'counting fake provider')
  ctx.on('llm/stream', (options, next) => {
    assert.equal(options.provider, 'max-dsh-fixture', 'Every model request must target the local fake')
    return next()
  }, { prepend: true })

  if (config.fault) {
    // The test overlay mounts the identical Host plugin entry against a
    // decorator that drops exactly one successful native reply.
    mountBridge(ctx, config.bridge, (host, scope) => {
      const native = hostSessions(host, scope)
      return {
        ...native,
        async create(row) {
          record({ kind: 'create', sessionId: row.sessionId })
          const receipt = await native.create(row)
          if (config.fault === 'create') throw new Error('injected create receipt loss')
          return receipt
        },
        async prompt(row) {
          record({ kind: 'prompt', sessionId: row.sessionId, requestId: row.requestId, body: row.prompt })
          const receipt = await native.prompt(row)
          if (config.fault === 'prompt') throw new Error('injected prompt receipt loss')
          return receipt
        },
      }
    })
  }
  ctx.provide('maxDshCountingFixture', true)
}

export const observer = {
  inject: ['agentDefaultModel', 'maxDshBridge', 'maxDshCountingFixture', 'workspaceRegistry', 'sessionController', 'sessions'],
  apply(ctx, config) {
    const signal = () => AbortSignal.timeout(5_000)
    async function execute({ method, retryAfter }) {
      assert.equal(ctx.get('sessionAutoResume'), undefined)
      assert.equal(ctx.agentDefaultModel.currentSelection().provider, 'max-dsh-fixture')
      const workspace = ctx.workspaceRegistry.list().find(item => item.path === config.cwd)
        ?? await ctx.workspaceRegistry.create(config.cwd)
      if (method === 'dispatch') return ctx.maxDshBridge.run(undefined, { retryAfter })
      const { items } = await ctx.sessionController.list({}, signal())
      const ids = items.map(item => item.sessionId)
      const members = workspace.sessionIds.filter(id => ids.includes(id))
      const pages = []
      for (const sessionId of members) {
        const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId } }, signal())
        pages.push({ sessionId, events: page.records.map(row => row.event) })
      }
      return { ids, members, pages }
    }
    const listener = message => {
      void execute(message).then(result => process.send({ result }), error => process.send({ error: String(error.stack ?? error) }))
    }
    ctx.effect(() => {
      process.on('message', listener)
      process.send({ loaded: true })
      return () => process.off('message', listener)
    }, 'Fixture IPC only')
  },
}
