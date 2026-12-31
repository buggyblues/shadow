import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { homeEnvelope, maxProfileBytes } from './computer-envelope'
import { ownsComputer } from './compute-fence'
import type { AccessGrant } from './computer-access.service'

const run = promisify(execFile)
const args = (cid: string) => ['exec', '-i', cid, 'python3', '-I', '/opt/home.py']
export async function retainsLogins(db: Database, g: AccessGrant) {
  if (!g.spec || g.hostingId) return false
  const [row] = await db.execute<{ retain_home: boolean | null; saved: boolean }>(sql`
    select retain_home,home_checkpoint is not null as saved
    from cloud_workstations where ${ownsComputer(g)} and desired='running' and generation=epoch`)
  if (!row) throw Error('Lost private home lease')
  if (row.saved && row.retain_home !== true) throw Error('Missing private home consent')
  return row.retain_home === true
}

// Readers and writers hold a shared lock on the active key until commit.
// A mismatched node must not start with an empty profile or overwrite a good one.
async function checkKey(tx: Pick<Database, 'execute'>, fingerprint: string) {
  await tx.execute(sql`insert into cloud_private_home_policy(singleton,fingerprint)
    values(true,${fingerprint}) on conflict do nothing`)
  const [current] = await tx.execute(sql`select 1 from cloud_private_home_policy
    where singleton and fingerprint=${fingerprint} for share`)
  if (!current) throw Error('Inactive private home key')
}

export async function readHome(db: Database, g: AccessGrant) {
  return homeEnvelope(g, ({ fingerprint, open }) =>
    db.transaction(async (tx) => {
      await checkKey(tx, fingerprint)
      const [row] = await tx.execute<{ data: string | null; home_checkpoint: string | null }>(sql`
      select home_checkpoint,(select encode(sealed,'base64') from cloud_computer_private_homes where computer_id=${g.id}) as data
      from cloud_workstations where ${ownsComputer(g)} and desired='running' and generation=epoch
        and retain_home is true`)
      if (!row) throw Error('Lost private home lease')
      if (!row.data && !row.home_checkpoint) return Buffer.alloc(0)
      if (!row.data || !row.home_checkpoint) throw Error('Private home authentication failed')
      return open(row.home_checkpoint, Buffer.from(row.data, 'base64'))
    }),
  )
}

export async function restoreHome(db: Database, g: AccessGrant, cid: string) {
  const bytes = await readHome(db, g)
  try {
    const task = run('docker', [...args(cid), 'restore'], { timeout: 20000, killSignal: 'SIGKILL' })
    task.child.stdin?.on('error', () => {}).end(bytes)
    await task.catch(() => {
      throw Error('Private home restore failed')
    })
  } finally {
    bytes.fill(0)
  }
}

export async function writeHome(db: Database, g: AccessGrant, stdout: Buffer) {
  if (!stdout.length || stdout.length > maxProfileBytes) throw Error('Invalid private home size')
  return homeEnvelope(g, ({ fingerprint, seal }) =>
    db.transaction(async (tx) => {
      await checkKey(tx, fingerprint)
      const checkpoint = randomUUID()
      const sealed = seal(checkpoint, stdout).toString('base64')
      const [ok] = await tx.execute(sql`
      with live as (
        update cloud_workstations set home_checkpoint=${checkpoint},home_saved_at=clock_timestamp()
        where ${ownsComputer(g)} and phase in ('ready','draining') and retain_home is true
        returning computer_id
      )
      insert into cloud_computer_private_homes(computer_id,sealed)
      select computer_id,decode(${sealed},'base64') from live
      on conflict(computer_id) do update set sealed=excluded.sealed returning computer_id`)
      if (!ok) throw Error('Private home lease changed')
    }),
  )
}

// A successful file-only sync cannot clear a failed private checkpoint.
export async function markLoginFailure(db: Database, g: AccessGrant) {
  await db.execute(sql`
    update cloud_workstations set issue='save_failed'
     where ${ownsComputer(g)} and retain_home is true and phase in ('ready','draining')`)
}

export async function saveHome(db: Database, g: AccessGrant, cid: string, closing = false) {
  const { stdout } = await run('docker', [...args(cid), closing ? 'close-save' : 'save'], {
    timeout: 20000,
    killSignal: 'SIGKILL',
    maxBuffer: maxProfileBytes,
    encoding: 'buffer',
  }).catch(() => {
    throw Error('Private home snapshot failed')
  })
  try {
    await writeHome(db, g, stdout)
  } finally {
    stdout.fill(0)
  }
}
