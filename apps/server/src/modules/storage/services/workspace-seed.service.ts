import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import type { Database } from '../../../db'
import { maxTransfer } from '../../../lib/workspace-limits'
import { verifiedBytes } from '../../../lib/workspace-transfer'
import { readSnapshot } from './sandbox-workspace.service'

type Source = { userId: string; workspaceId: string; revision?: number }
async function* seed(db: Database, g: Source) {
  const head = await readSnapshot(db, g.userId, g.workspaceId, g.revision)
  if (!head) throw Error('Missing workspace')
  const entries = [
    ...head.files.map(({ name, content }) => ({ name, bytes: Buffer.byteLength(content) })),
    ...head.objects,
  ]
  if (entries.reduce((sum, x) => sum + x.bytes, 0) > maxTransfer) throw Error('Workspace too large')
  yield Buffer.from(JSON.stringify(entries) + '\n')
  for (const f of head.files) yield Buffer.from(f.content)
  for (const entry of head.objects) yield* verifiedBytes(g.userId, entry)
  yield Buffer.from('END')
}

export async function seedContainer(db: Database, g: Source, cid: string) {
  const job = spawn('docker', ['exec', '-i', cid, 'python3', '/opt/bridge.py', 'seed'], {
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 45000,
  })
  await Promise.all([
    new Promise<void>((resolve, reject) => {
      job.once('error', reject)
      job.once('close', (code) => (code === 0 ? resolve() : reject(Error('Seed failed'))))
    }),
    pipeline(seed(db, g), job.stdin),
  ])
}
