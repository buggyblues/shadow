import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer as http2Server } from 'node:http2'
import { createServer as httpsServer } from 'node:https'
import { join } from 'node:path'
import { type Duplex, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'

export const gatewayHost = 'shadow-agent.test'
export const gatewayOrigin = 'https://' + gatewayHost + ':8443'

export type CreativeListener = {
  readonly port: number
  readonly host: string
  readonly signal: AbortSignal
}

// Only the fixture's Creative process receives the unmodified agent bearer.
// Its Host check expects the public test origin, even on the private socket.
export function studioRuntime(
  { port, host, signal }: CreativeListener,
  allowed: (project: string, token: string) => boolean,
) {
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(host)
  )
    throw Error('Expected a private Creative listener and isolated test origin')
  const app = new Hono()
  app.on(['GET', 'POST'], '/:project/bot-runtime/*', async (c) => {
    const incoming = c.req.raw
    const { pathname, search } = new URL(incoming.url)
    const project = /^\/api\/v1\/studio\/projects\/([A-Za-z0-9_-]{1,120})\/bot-runtime\/.+$/u.exec(
      pathname,
    )?.[1]
    if (!project || /%2f|%5c|%00/i.test(pathname)) return c.notFound()
    const auth = incoming.headers.get('authorization')
    if (!auth || !/^Bearer [!-~]{1,4096}$/.test(auth) || !allowed(project, auth.slice(7)))
      return c.json({ error: 'unauthorized' }, 401)
    if (signal.aborted) return c.json({ error: 'creative_closed' }, 503)
    const headers: Record<string, string> = { host, authorization: auth }
    for (const key of [
      'accept',
      'content-type',
      'x-ninoid-turn',
      'x-ninoid-claim',
      'x-ninoid-generation',
    ]) {
      const value = incoming.headers.get(key)
      if (value) headers[key] = value
    }
    // Never follow or relay a redirect, cookie, caller-supplied Host or proxy header.
    return new Promise<Response>((resolve, reject) => {
      const upstream = request(
        {
          hostname: '127.0.0.1',
          port,
          method: incoming.method,
          path: pathname + search,
          headers,
          agent: false,
          signal: AbortSignal.any([signal, incoming.signal, AbortSignal.timeout(60000)]),
        },
        (reply) => {
          const status = reply.statusCode ?? 502
          if (status < 200 || (status >= 300 && status < 400)) {
            reply.destroy()
            reject(Error('Invalid Creative response'))
            return
          }
          const output = new Headers({ 'cache-control': 'no-store' })
          for (const key of ['content-type', 'retry-after', 'content-range']) {
            const value = reply.headers[key]
            if (typeof value === 'string') output.set(key, value)
          }
          const empty = status === 204 || status === 205
          if (empty) reply.resume()
          const body = empty ? null : (Readable.toWeb(reply) as ReadableStream<Uint8Array>)
          resolve(new Response(body, { status, headers: output }))
        },
      )
      upstream.once('error', reject)
      if (incoming.body) void pipeline(incoming.body, upstream).catch(reject)
      else upstream.end()
    }).catch(() => c.json({ error: 'creative_unavailable' }, 502))
  })
  return app
}

// Only the short-lived public certificate is copied to the disposable worker.
export async function agentCertificate(home: string) {
  const config = join(home, 'openssl.cnf')
  const pub = join(home, 'test-ca.pem')
  const priv = join(home, 'test-key.pem')
  await writeFile(
    config,
    [
      '[req]',
      'prompt=no',
      'distinguished_name=dn',
      'x509_extensions=ext',
      '[dn]',
      'CN=' + gatewayHost,
      '[ext]',
      'subjectAltName=DNS:' + gatewayHost,
      'basicConstraints=critical,CA:TRUE',
      'extendedKeyUsage=serverAuth',
    ].join('\n'),
  )
  await promisify(execFile)(
    'openssl',
    [
      'req',
      '-x509',
      '-sha256',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      config,
      '-keyout',
      priv,
      '-out',
      pub,
    ],
    { timeout: 10000 },
  )
  const key = await readFile(priv)
  await unlink(priv)
  await chmod(pub, 0o644)
  return { pub, cert: await readFile(pub), key }
}

// One CONNECT stream per TLS session over docker start -ai. No published
// port, host mounts, arbitrary outbound destinations or keys in the relay.
export const relayScript = `
const { Duplex } = require('node:stream')
const { connect } = require('node:http2')
const { createServer } = require('node:net')
const tunnel = connect('http://shadow-agent.test', {
  createConnection: () => Duplex.from({ readable: process.stdin, writable: process.stdout }),
})
tunnel.on('error', () => process.exit(1))
tunnel.once('close', () => process.exit(0))
process.stdin.once('end', () => process.exit(0))
createServer(socket => {
  const channel = tunnel.request({ ':method': 'CONNECT', ':authority': 'shadow-agent.test:8443' })
  socket.on('error', () => channel.destroy())
  channel.on('error', () => socket.destroy())
  socket.once('close', () => channel.close())
  channel.once('close', () => socket.destroy())
  socket.pipe(channel).pipe(socket)
}).listen(8443, '0.0.0.0', () => tunnel.request({ ':path': '/ready' }).end())
`

export async function connectAgentTunnel(
  pipe: Duplex,
  app: Hono,
  { cert, key }: Awaited<ReturnType<typeof agentCertificate>>,
) {
  const tls = httpsServer({ cert, key }, getRequestListener(app.fetch))
  const tunnel = http2Server({ settings: { maxConcurrentStreams: 32 } })
  const ready = once(tunnel, 'ready', { signal: AbortSignal.timeout(12000) })
  tunnel.on('stream', (channel, headers) => {
    channel.on('error', () => channel.destroy())
    channel.respond()
    if (headers[':method'] === 'CONNECT') tls.emit('connection', channel)
    else {
      channel.end()
      if (headers[':path'] === '/ready') tunnel.emit('ready')
    }
  })
  tunnel.on('sessionError', () => pipe.destroy())
  pipe.on('error', () => pipe.destroy())
  tunnel.emit('connection', pipe)
  await ready
}
