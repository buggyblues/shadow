// Only forked by the isolated creative integration suite. Runs independently
// so a blocking import CLI can authenticate against the real HTTP routes.
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { getRequestListener } from '@hono/node-server'
import { accountFixture } from './account-site'

const schema = process.env.NINOID_FIXTURE_SCHEMA ?? process.env.SHADOW_FIXTURE_SCHEMA
if (
  !schema ||
  !process.send ||
  !process.env.NINOID_TEST_DATABASE_URL ||
  process.env.NINOID_TEST_DATABASE_URL !== process.env.DATABASE_URL
)
  throw Error('Private fixture requires a parent and a test database')
const upstream = Number(process.env.NINOID_FIXTURE_PORT ?? process.env.SHADOW_FIXTURE_PORT ?? 0)
const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
if (!address || typeof address === 'string') throw Error('Missing local account listener')
const origin = 'http://127.0.0.1:' + address.port
const publicOrigin =
  process.env.NINOID_FIXTURE_ORIGIN ?? process.env.SHADOW_FIXTURE_ORIGIN ?? origin
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(publicOrigin) || !URL.canParse(publicOrigin))
  throw Error('Invalid private gateway origin')
process.env.SHADOW_ACCOUNT_ORIGIN = publicOrigin
if (process.env.NINOID_TEST_WORKSPACE_BUCKET && process.env.NINOID_S3_BUCKET) {
  if (process.env.NINOID_S3_ENDPOINT) {
    const endpoint = new URL(process.env.NINOID_S3_ENDPOINT)
    const tls = endpoint.protocol === 'https:'
    process.env.MINIO_ENDPOINT = endpoint.hostname
    process.env.MINIO_PORT = endpoint.port || (tls ? '443' : '80')
    process.env.MINIO_USE_SSL = String(tls)
    process.env.MINIO_ACCESS_KEY = process.env.NINOID_S3_ACCESS_KEY_ID ?? ''
    process.env.MINIO_SECRET_KEY = process.env.NINOID_S3_SECRET_ACCESS_KEY ?? ''
  }
  process.env.SHADOW_WORKSPACE_BUCKET = process.env.NINOID_TEST_WORKSPACE_BUCKET
  process.env.SHADOW_CREATIVE_BUCKET = process.env.NINOID_S3_BUCKET
}
// Cold community runs use two browser sessions in one disposable schema.
// Keep the CLI-only fixtures small, and never route other business modules here.
const inbox =
  process.env.NINOID_TEST_INBOX === '1' &&
  upstream > 0 &&
  /^cold_community_[0-9a-f]{24}$/.test(schema)
const tables = [
  'agents',
  'agent_listings',
  'rental_contracts',
  'friendships',
  'channels',
  'channel_members',
  'servers',
  'members',
  'messages',
  'conversation_reads',
  'message_submissions',
  'attachments',
  'reactions',
  'threads',
  'message_interactive_submissions',
]
const site = await accountFixture(publicOrigin, inbox ? tables : [], schema)
if (inbox) {
  // Keep search_path private while resolving the peer presence enum in directory queries.
  await site.client`CREATE DOMAIN user_status AS public.user_status`
  const { createAppContainer } = await import('../../src/bootstrap/services')
  const { businessRoutes } = await import('../../src/bootstrap/business')
  site.app.route('/api/v1/business', businessRoutes(createAppContainer(site.db)))
}
const handle = getRequestListener(site.app.fetch)
const account =
  /^\/api\/v1\/(?:session|sessions(?:\/[^/]+)?|me(?:\/permissions)?|creators\/(?:[^/]+|by-handle\/[^/]+)|notification-center(?:\/read-all|\/[^/]+\/read)?)\/?$/
server.on('request', (req, res) => {
  const path = req.url?.split('?')[0] ?? ''
  if (
    !upstream ||
    path.startsWith('/api/auth/') ||
    account.test(path) ||
    (inbox && /^\/api\/v1\/business\/(?:friends|channels|messages)(?:\/|$)/.test(path)) ||
    /^\/api\/v1\/hosted-apps(?:\/|$)/.test(path)
  ) {
    void handle(req, res)
    return
  }
  const relay = request(
    { host: '127.0.0.1', port: upstream, path: req.url, headers: req.headers, method: req.method },
    (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(res)
    },
  )
  relay.on('error', () => {
    if (!res.headersSent) res.writeHead(502)
    res.end()
  })
  res.on('close', () => relay.destroy())
  req.pipe(relay)
})
// Hand the original HTTP upgrade to the same private Studio listener. Forward
// the response verbatim so rejected sessions and WebSocket frames stay intact.
const tunnels = new Set<Duplex>()
server.on('upgrade', (req, socket, head) => {
  if (
    !upstream ||
    req.method !== 'GET' ||
    (!req.url?.startsWith('/api/v1/') && req.url !== '/device/v2/connect') ||
    req.headers.upgrade?.toLowerCase() !== 'websocket'
  ) {
    socket.destroy()
    return
  }
  const relay = connect(upstream, '127.0.0.1')
  const close = () => {
    tunnels.delete(socket)
    relay.destroy()
    socket.destroy()
  }
  tunnels.add(socket)
  socket.once('error', close).once('close', close)
  relay.once('error', close).once('close', close)
  relay.write(`GET ${req.url} HTTP/1.1\r\n`)
  for (let i = 0; i < req.rawHeaders.length; i += 2)
    relay.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`)
  relay.write('\r\n')
  if (head.length) relay.write(head)
  socket.pipe(relay).pipe(socket)
})
try {
  process.send({ origin })
  if (process.connected) await once(process, 'disconnect')
} finally {
  for (const socket of tunnels) socket.destroy()
  server.closeAllConnections()
  await new Promise<void>((done) => server.close(() => done()))
  await site.close()
}
