import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'

/** Adapter over the pinned release's documented Host sessionController service. */
export function hostSessions(ctx, scope) {
  async function workspace() {
    const current = ctx.workspaceRegistry.get(scope.workspaceId)
    if (!current || current.path !== scope.cwd || await realpath(current.path) !== current.path) {
      throw new Error('Authorized DSH Workspace is unavailable or changed')
    }
    return current
  }

  async function find(sessionId) {
    const current = await workspace()
    const { items } = await ctx.sessionController.list({}, AbortSignal.timeout(10_000))
    const item = items.find(entry => entry.sessionId === sessionId)
    if (!item) return null
    return {
      sessionId: item.sessionId,
      cwd: item.projections?.workingDirectory ?? item.cwd,
      workspaceId: current.sessionIds.includes(sessionId) ? current.id : undefined,
      ordinary: item.origin === undefined && item.parentSessionId === undefined
        && item.formatStatus !== 'migration-required',
      archived: ctx.workspaceRegistry.archivedSessionIds.includes(sessionId),
      blank: item.blank,
    }
  }

  async function flush(sessionId, { persistedRead = false } = {}) {
    const live = ctx.sessions.get(sessionId)
    // Passive history for an unloaded Session comes from persistence.
    if (!live && persistedRead) return
    if (!live || !await ctx.sessions.flush(live)) {
      throw new Error('The DSH Session durability checkpoint was unavailable')
    }
  }

  return {
    find,
    async create({ sessionId, workspaceId }) {
      await workspace()
      const result = await ctx.sessionController.create({ sessionId, workspaceId })
      if (result.sessionId === sessionId) await flush(sessionId)
      return result
    },
    async prompt({ sessionId, requestId, prompt }) {
      await workspace()
      const receipt = await ctx.sessionController.prompt({
        sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }],
      }, AbortSignal.timeout(10_000))
      if (receipt.accepted === true) await flush(sessionId)
      return receipt
    },
    async evidence({ sessionId, requestId, prompt }) {
      const current = await workspace()
      if (!current.sessionIds.includes(sessionId) || ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
        return { conflict: true }
      }
      const signal = AbortSignal.timeout(10_000)
      const state = await ctx.sessionController.state({ sessionId }, signal)
      const { records, hasMore, cursor } = await ctx.sessionController.events({
        address: { kind: 'session', sessionId }, maxMessages: 32,
      }, signal)
      const events = records.map(record => record.event)
      const inputs = events.filter(event => event.type === 'user/message'
        && ['user', 'retry'].includes(event.data?.source?.kind))
      const insertions = events.filter(event => event.type === 'agent/inbox/spliced'
        && event.data?.inserted?.length > 0)
      const matches = source => source?.kind === 'user'
        && source.rpcId === requestId && source.principal === undefined
      const queued = insertions.filter(event => event.data.inserted.some(message => matches(message.source)))
        .map(event => event.seq)
      const trace = { cursor, queued }
      const unrelated = insertions.some(event => event.data.inserted.some(message => !matches(message.source)))
      if (hasMore || unrelated || inputs.length > 1 || (inputs.length === 1
        && (!matches(inputs[0].data.source) || inputs[0].data.content?.length !== 1
          || inputs[0].data.content[0].type !== 'text' || inputs[0].data.content[0].text !== prompt))) {
        return { trace, conflict: true }
      }
      const input = inputs[0]
      if (input === undefined && (queued.length !== 1 || insertions.length !== 1)) return { trace }
      const anchor = input?.seq ?? queued[0]
      const ends = events.filter(event => event.type === 'turn/end' && event.seq > anchor)
      if (ends.length > 1 || (ends.length === 1
        && events.some(event => event.type === 'turn/start' && event.seq > ends[0].seq))) {
        return { trace: { ...trace, inputSeq: input?.seq } }
      }
      const end = ends[0]
      const response = input && end && events.findLast(event => event.type === 'assistant/message'
        && event.seq > input.seq && event.seq < end.seq)
      const text = response?.data?.message?.content?.filter(part => part.type === 'text')
        .map(part => part.text).join('')
      const candidate = text && queued.length === 1 && end.data?.reason?.kind === 'completed'
        && Buffer.byteLength(text, 'utf8') <= 16_384 ? {
          sessionId, seq: response.seq, mediaType: 'text/csv', utf8: text,
          sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
        } : undefined
      if (candidate) await flush(sessionId, { persistedRead: true })
      return {
        running: end === undefined && state.running,
        turnEnd: end?.data?.reason?.kind,
        candidate,
        trace: { ...trace, inputSeq: input?.seq, turnEndSeq: end?.seq },
      }
    },
  }
}
