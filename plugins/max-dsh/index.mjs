import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { Bindings, Bridge } from './bridge.mjs'
import { hostSessions } from './dsh-host.mjs'
import { maxMcp } from './max-mcp.mjs'
import { mountLocalControl } from './local-control.mjs'

export const name = 'max-dsh'
export const inject = ['sessionController', 'sessions', 'workspaceRegistry']

/** Trusted Host service with optional operator-only Unix socket access. */
export async function apply(ctx, config) {
  const run = mountBridge(ctx, config, hostSessions)
  if (config.socketPath !== undefined) await mountLocalControl(ctx, config.socketPath, run)
}

export function mountBridge(ctx, config, sessionsForScope) {
  const { actor, workspacePath, statePath, operation } = config ?? {}
  if (![workspacePath, statePath].every(value => typeof value === 'string' && isAbsolute(value))) {
    throw new Error('Configure absolute Workspace and bridge database paths')
  }
  if (statePath === config.database) throw new Error('The bridge and MAX databases must be different')
  const max = maxMcp(config)
  const bindings = new Bindings(statePath)
  let bridge
  let closed = false
  let running
  const run = async (id = operation, options) => {
    if (closed) throw new Error('MAX Bridge is unloading')
    if (running) throw new Error('MAX Bridge is busy; retry the same operation')
    const pending = (async () => {
      const cwd = await realpath(workspacePath)
      if (cwd !== workspacePath) throw new Error('Configure the canonical fixture Workspace path')
      const matches = ctx.workspaceRegistry.list().filter(item => item.path === cwd)
      if (matches.length > 1 || (matches.length === 0 && !options?.initializeWorkspace)) {
        throw new Error('Use the configured Workspace or explicitly initialize it')
      }
      const workspace = matches[0] ?? await ctx.workspaceRegistry.create(cwd)
      const scope = { actor, cwd, workspaceId: workspace.id }
      if (bridge && bridge.scope.workspaceId !== scope.workspaceId) {
        throw new Error('The authorized DSH Workspace ID changed')
      }
      bridge ??= new Bridge({ bindings, max, sessions: sessionsForScope(ctx, scope), scope })
      return bridge.run(id, options)
    })()
    running = pending
    try {
      return await pending
    } finally {
      running = undefined
    }
  }
  ctx.effect(() => async () => {
    closed = true
    if (running) await Promise.allSettled([running])
    bindings.close()
  }, 'max-dsh close bindings')
  ctx.provide('maxDshBridge', Object.freeze({ run }))
  return run
}
