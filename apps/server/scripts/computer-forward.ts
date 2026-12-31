import { createServer } from 'node:net'
import { createWebSocketStream, WebSocket } from 'ws'
import { z } from 'zod'
import {
  accessRequest,
  accessRoutes,
} from '../src/modules/compute/services/computer-access.service'

const [id, remote, local] = process.argv.slice(2)
const base = new URL(process.env.SHADOW_API_URL ?? 'http://127.0.0.1:3002')
const token = process.env.SHADOW_ACCESS_TOKEN
if (
  !token ||
  !z.string().uuid().safeParse(id).success ||
  !(
    base.protocol === 'https:' ||
    (base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname))
  )
)
  throw Error('Specify a trusted SHADOW_API_URL, SHADOW_ACCESS_TOKEN and computer UUID')
const body = accessRequest.parse({ mode: 'port', port: Number(remote) })
const port = z.coerce
  .number()
  .int()
  .min(1024)
  .max(65535)
  .parse(local ?? remote)
const server = createServer(async (socket) => {
  socket.on('error', () => socket.destroy())
  try {
    const res = await fetch(new URL('/api/cloud/computers/' + id + '/access', base), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw Error('Unavailable')
    const { url, protocol } = (await res.json()) as { url: string; protocol: string }
    accessRoutes(JSON.stringify({ target: url }))
    if (socket.destroyed) return
    const ws = new WebSocket(url, ['binary', protocol], {
      handshakeTimeout: 60000,
      perMessageDeflate: false,
    })
    const stream = createWebSocketStream(ws)
    stream.on('error', () => socket.destroy())
    socket.once('close', () => ws.terminate())
    ws.once('close', () => socket.end())
    socket.pipe(stream).pipe(socket)
  } catch {
    socket.destroy()
    console.error('Computer port unavailable')
  }
})
server.maxConnections = 10
server.listen(port, '127.0.0.1', () =>
  console.log('127.0.0.1:' + port + ' -> ' + id + ':' + remote),
)
