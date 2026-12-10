import { appendFileSync } from 'node:fs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'max-dsh-local-fixture'
export const inject = ['llm']

/** Explicitly enabled only in the synthetic installation example. */
export function apply(ctx, { audit }) {
  const provider = 'max-dsh-install-fixture'
  const text = 'id,city\n1,"Portland, Maine"\n'
  class FixtureAdapter extends LlmAdapter {
    async *stream({ sessionId }) {
      appendFileSync(audit, JSON.stringify({ kind: 'model', sessionId }) + '\n')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter([provider], new FixtureAdapter()), 'synthetic install provider')
  ctx.on('llm/stream', (options, next) => {
    if (options.provider !== provider || ctx.get('sessionAutoResume') !== undefined) {
      throw new Error('Use the synthetic provider with auto-resume unloaded')
    }
    return next()
  }, { prepend: true })
}
