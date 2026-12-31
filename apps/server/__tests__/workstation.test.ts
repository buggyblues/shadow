import { expect, it } from 'vitest'
import type { workstations } from '../src/db/schema'
import { appEntry } from '../src/lib/application-contract'
import { standard } from '../src/lib/computer-runtime'
import { starter, starterFiles } from '../src/lib/project-starters'
import { transition } from '../src/modules/compute/services/workstation.service'

const live: typeof workstations.$inferSelect = {
  ...standard,
  computerId: 'one',
  generation: 7,
  phase: 'ready',
  desired: 'running',
  token: 'lease',
  daemon: 'host',
  epoch: 7,
  expiresAt: new Date(),
  lastActiveAt: null,
  lastSyncAt: null,
  issue: null,
  nextCheck: new Date(),
}
it('keeps a running disk fenced through restart and rejects duplicate, stale and unsafe commands', () => {
  expect(transition(live, { generation: 7, action: 'restart' })).toMatchObject({
    phase: 'draining',
    desired: 'running',
    generation: 8,
  })
  expect(transition(live, { generation: 6, action: 'sleep' })).toBeUndefined()
  expect(transition(live, { generation: 7, action: 'wake' })).toBeUndefined()
  expect(transition(live, { generation: 7, action: 'resize', spec: standard })).toBeUndefined()
  expect(
    transition({ ...live, phase: 'draining' }, { generation: 7, action: 'restart' }),
  ).toBeUndefined()
  expect(
    transition(
      { ...live, phase: 'stopped', desired: 'sleeping', token: null },
      { generation: 7, action: 'wake' },
    ),
  ).toMatchObject({ phase: 'starting', generation: 8 })
})
it('ships offline starters with resolvable application entry points', () => {
  expect(starterFiles()).toEqual([])
  expect(starter.options.map((t) => appEntry(starterFiles(t), 'auto'))).toEqual([
    undefined,
    'index.html',
    'server.mjs',
    'app.py',
  ])
})
