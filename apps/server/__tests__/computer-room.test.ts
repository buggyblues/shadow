import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import type { Database } from '../src/db'
import * as runtime from '../src/lib/harness-docker'
import type { AccessGrant } from '../src/modules/compute/services/computer-access.service'
import { accessGateway, roomAllows } from '../src/ws/computer-access.gateway'

const grant: AccessGrant = {
  id: 'machine',
  userId: 'owner',
  workspaceId: 'disk',
  hostingId: null,
  spec: { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 },
  lease: 'first',
  generation: 1,
  mode: 'files',
  port: null,
}
const room = { grant, checked: 5000 }

it('expires access at the local deadline even if the timer has not run yet', () => {
  expect(roomAllows(room, grant, 16999)).toBe(true)
  expect(roomAllows(room, grant, 17000)).toBe(false)
  expect(roomAllows(room, grant, 45000)).toBe(false)
  expect(roomAllows(room, grant, 4999)).toBe(false)
  expect(roomAllows({ ...room, draining: true }, grant, 5100)).toBe(false)
})

it('shares the current disk across input modes without sharing it across claims', () => {
  expect(roomAllows(room, { ...grant, mode: 'terminal' }, 5100)).toBe(true)
  expect(roomAllows(room, { ...grant, mode: 'port', port: 8080 }, 5100)).toBe(true)
  for (const change of [
    { id: 'other' },
    { userId: 'other' },
    { workspaceId: 'other' },
    { hostingId: 'other' },
    { lease: 'second' },
    { generation: 2 },
  ]) {
    expect(roomAllows(room, { ...grant, ...change }, 5100)).toBe(false)
  }
})

it('stops listening immediately and bounds shutdown while an admission is stalled', async () => {
  let resume!: (value: string) => void
  const info = new Promise<string>((resolve) => {
    resume = resolve
  })
  const docker = vi.spyOn(runtime, 'docker').mockImplementation(() => info)
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', 'test-access-deadline')
  const gateway = accessGateway({} as Database, 'test', 'sha256:' + 'a'.repeat(64), new Set(), 1)
  try {
    gateway.server.listen(0, '127.0.0.1')
    await once(gateway.server, 'listening')
    expect(docker).toHaveBeenCalledOnce()
    const stopped = gateway.shutdown(30)
    expect(gateway.server.listening).toBe(false)
    expect(await stopped).toBe(false)
    resume('1 1048576000')
    await Promise.resolve()
    expect(docker).toHaveBeenCalledOnce()
  } finally {
    gateway.close()
    docker.mockRestore()
    vi.unstubAllEnvs()
  }
})
