import { sql } from 'drizzle-orm'
import { type MigrationMeta, readMigrationFiles } from 'drizzle-orm/migrator'
import type { Database } from './index'
import { assertRuntimeDatabase } from './schema-invariants'

// Both releases share 0000–0170. The Linux release then shipped three files
// whose SQL occurs at 0187, 0191 and 0209 in the unified journal. Drizzle
// only compares the newest timestamp, so it would skip the intervening DDL.
const common = 171
const compute = [
  { time: 1798412760000, index: 187 },
  { time: 1798417410000, index: 191 },
  { time: 1798452280000, index: 209 },
]
// The first drive rollout had one extra trailing newline. Its recorded
// checksum stays in the database as evidence of the exact SQL executed.
const initialDriveHash = '5340a2833c22f881195810f21639f172d3c75085b45a2d716406698f18ff5b33'
type Applied = { hash: string; created_at: string }

export function computeUpgradePlan(applied: Applied[], files: MigrationMeta[]) {
  const conflict = () => {
    throw Object.assign(
      new Error(
        'Unrecognized cloud computer migration history. Check the source release before upgrading.',
      ),
      { code: 'COMPUTE_HISTORY_CONFLICT' },
    )
  }
  const size = applied.length - common
  if (size < 1 || size > compute.length || files.length <= 209) conflict()
  const existing = new Map<number, number>()
  for (const [i, row] of applied.entries()) {
    const fork = compute[i - common]
    const index = fork?.index ?? i
    const file = files[index]!
    const expectedTime = fork?.time ?? file.folderMillis
    if (
      Number(row.created_at) !== expectedTime ||
      (row.hash !== file.hash && !(index === 187 && row.hash === initialDriveHash))
    )
      conflict()
    if (fork) existing.set(index, expectedTime)
  }
  return files.slice(common).map((file, i) => ({ file, appliedAt: existing.get(i + common) }))
}

// Called under the same advisory lock as ordinary startup migrations.
export async function upgradeComputeDatabase(db: Database, migrationsFolder: string) {
  const [fork] = await db.execute(sql`select 1 from drizzle.__drizzle_migrations
    where created_at in (${compute[0]!.time}, ${compute[1]!.time}) limit 1`)
  if (!fork) return false
  const files = readMigrationFiles({ migrationsFolder })
  await db.transaction(async (tx) => {
    await tx.execute(sql`lock table drizzle.__drizzle_migrations in share row exclusive mode`)
    const rows = await tx.execute<Applied>(
      sql`select hash, created_at from drizzle.__drizzle_migrations order by created_at`,
    )
    const plan = computeUpgradePlan(rows, files)
    for (const { file, appliedAt } of plan) {
      if (appliedAt !== undefined) {
        if (appliedAt !== file.folderMillis)
          await tx.execute(
            sql`update drizzle.__drizzle_migrations set created_at=${file.folderMillis} where created_at=${appliedAt}`,
          )
        continue
      }
      for (const statement of file.sql) await tx.execute(sql.raw(statement))
      await tx.execute(sql`insert into drizzle.__drizzle_migrations(hash, created_at)
        values (${file.hash}, ${file.folderMillis})`)
    }
    await assertRuntimeDatabase(tx)
  })
  return true
}
