import { lstatSync } from 'node:fs'
import type { Server } from 'node:http'
import { dirname, isAbsolute } from 'node:path'
import { z } from 'zod'

// Outside development only a same-host reverse proxy needs this socket.
// Never unlink an existing entry here. A second worker must not evict a live one.
export function listenForAccess(server: Server, env: NodeJS.ProcessEnv = process.env) {
  const path = env.SHADOW_ACCESS_SOCKET
  if (!path)
    return server.listen(
      z.coerce
        .number()
        .int()
        .min(1)
        .max(65535)
        .parse(env.SHADOW_ACCESS_PORT ?? 3710),
      '127.0.0.1',
    )
  const dir = lstatSync(dirname(path))
  if (
    !isAbsolute(path) ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    (dir.mode & 0o077) !== 0
  )
    throw Error('Use a private directory for the access socket')
  return server.listen(path)
}
