import { once } from 'node:events'
import { chmodSync, mkdtempSync, rmdirSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { listenForAccess } from '../src/lib/access-listener'

it.skipIf(process.platform === 'win32')(
  'listens on a private local socket and never takes over an existing socket',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'access-'))
    const path = join(directory, 'access.sock')
    const env = { SHADOW_ACCESS_SOCKET: path }
    const server = createServer()
    try {
      chmodSync(directory, 0o755)
      expect(() => listenForAccess(server, env)).toThrow('private directory')
      chmodSync(directory, 0o700)
      listenForAccess(server, env)
      await once(server, 'listening')
      expect(statSync(path).isSocket()).toBe(true)
      expect(server.address()).toBe(path)
      const second = createServer()
      const failure = once(second, 'error')
      listenForAccess(second, env)
      const [error] = await failure
      expect(error.code).toBe('EADDRINUSE')
      expect(statSync(path).isSocket()).toBe(true)
    } finally {
      if (server.listening) {
        const done = once(server, 'close')
        server.close()
        await done
      }
      rmdirSync(directory)
    }
  },
)
