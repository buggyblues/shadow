import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { closeDatabaseConnections, db } from '../src/db'
import { docker } from '../src/lib/harness-docker'
import { collectDrive, manageDrive } from '../src/modules/compute/services/computer-drive.service'

const id = z.string().uuid()
const input = z.union([
  z.tuple([
    z.literal('plan'),
    id,
    z.coerce.number().int().min(16).max(65536),
    z.coerce.number().int().min(64).max(2000000),
    z.coerce.number().int().min(1).max(1024),
  ]),
  z.tuple([z.literal('unplan'), id]),
  z.tuple([z.literal('collect'), id]),
  z.tuple([
    z.literal('provision'),
    id,
    id,
    z.coerce.number().int().min(16).max(65536),
    z.coerce.number().int().min(64).max(2000000),
  ]),
  z.tuple([z.enum(['check', 'stats', 'backup', 'verify-backup', 'recover']), id, id]),
])
try {
  const args = input.parse(process.argv.slice(2))
  const [op, target] = args
  if (
    !process.env.DATABASE_URL ||
    (op !== 'collect' &&
      !process.env.SHADOW_ACCESS_USERS?.split(',')
        .map((s) => s.trim())
        .includes(target))
  )
    throw Error()
  const user = target
  if (args[0] === 'collect') {
    const daemon = await docker('info', '--format', '{{.ID}}')
    if (!daemon) throw Error()
    const receipt = await collectDrive(db, daemon, args[1])
    if (!receipt) throw Error('No eligible retired disk')
    console.log(JSON.stringify({ op, ...receipt }))
  } else if (args[0] === 'plan') {
    const [, , size, entries, count] = args
    await db.execute(sql`insert into cloud_drive_plans(user_id,capacity_mib,max_entries,max_drives)
       values (${user},${size},${entries},${count})
       on conflict(user_id) do update set capacity_mib=excluded.capacity_mib,
         max_entries=excluded.max_entries,max_drives=excluded.max_drives`)
    console.log('Drive plan set for future personal computers')
  } else if (args[0] === 'unplan') {
    await db.execute(sql`delete from cloud_drive_plans where user_id=${user}`)
    console.log('Drive plan removed for future personal computers')
  } else {
    const [operation, , computer, mib, files] = args
    const daemon = await docker('info', '--format', '{{.ID}}')
    if (!daemon) throw Error()
    const usage = await manageDrive(
      db,
      { daemon, user, computer },
      operation === 'provision' ? { op: operation, mib, files } : { op: operation },
    )
    console.log(JSON.stringify({ op, usage }))
  }
} catch {
  // Never log SQL parameters: the binding includes a sealed key.
  console.error(
    'Cannot manage the offline drive. Check the owner, node, grant, capacity, key and disk. Expected collect DISK, plan USER MiB ENTRIES COUNT, unplan USER, provision USER COMPUTER MiB ENTRIES, or (check|stats|backup|verify-backup|recover) USER COMPUTER.',
  )
  process.exitCode = 1
} finally {
  await closeDatabaseConnections()
}
