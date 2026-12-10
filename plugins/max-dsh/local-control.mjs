import { chmod, realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute } from 'node:path'

async function readRun(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024) throw new Error('Request exceeds 1024 bytes')
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const fields = ['operation', 'retryAfter', 'initializeWorkspace']
  if (!body || Object.keys(body).some(key => !fields.includes(key))
    || typeof body.operation !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(body.operation)
    || (body.retryAfter !== undefined
      && (typeof body.retryAfter !== 'string' || !/^[a-f0-9-]{36}$/.test(body.retryAfter)))
    || (body.initializeWorkspace !== undefined && typeof body.initializeWorkspace !== 'boolean')) {
    throw new Error('Expected operation and optional retryAfter or initializeWorkspace')
  }
  return body
}

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' })
  response.end(JSON.stringify(body) + '\n')
}

/** Operator-only HTTP over a filesystem Unix socket. No TCP listener is created. */
export async function mountLocalControl(ctx, socketPath, run) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath)
    || socketPath.includes('\0') || Buffer.byteLength(socketPath) > 100 || !process.getuid) {
    throw new Error('Configure a short absolute filesystem Unix socket path')
  }
  const dir = dirname(socketPath)
  const info = await stat(dir)
  if (await realpath(dir) !== dir || !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Socket parent must be a canonical operator-owned private directory')
  }

  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/run') {
      reply(response, 404, { error: 'Use POST /run' })
      return
    }
    let parameters
    try {
      parameters = await readRun(request)
    } catch {
      reply(response, 400, { error: 'Expected a small JSON object with a valid operation and options' })
      return
    }
    try {
      const { operation, ...options } = parameters
      reply(response, 200, await run(operation, options))
    } catch (error) {
      reply(response, 409, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  server.setTimeout(45_000, socket => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })
  try {
    await chmod(socketPath, 0o600)
  } catch (error) {
    server.close()
    throw error
  }
  ctx.effect(() => () => new Promise(resolve => server.close(resolve)), 'max-dsh close local control')
}
