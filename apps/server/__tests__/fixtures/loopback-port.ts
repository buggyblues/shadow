import { once } from 'node:events'
import { createServer } from 'node:net'

/** Allocate a loopback port for a child process that cannot inherit a listener. */
export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!address || typeof address === 'string') throw Error('Missing test listener')
  return address.port
}
