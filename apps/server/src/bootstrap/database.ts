import { access } from 'node:fs/promises'
import path from 'node:path'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { db, workerLockClient } from '../db'
import { upgradeComputeDatabase } from '../db/compute-upgrade'
import { assertRuntimeDatabase } from '../db/schema-invariants'
import { logger } from '../infrastructure/logger'

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate)
    return true
  } catch {
    return false
  }
}

async function firstExistingPath(candidates: string[]) {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return null
}

// Schema-only pushes omit authorization, accounting and realtime triggers.
// All API entrypoints and the development bootstrap run the same SQL history.
export async function syncDatabaseSchema() {
  const migrationCandidates = [
    process.env.MIGRATIONS_DIR,
    path.resolve(process.cwd(), 'src/db/migrations'),
    path.resolve(process.cwd(), 'dist/db/migrations'),
    path.resolve(process.cwd(), 'apps/server/migrations'),
    path.resolve(process.cwd(), 'apps/server/src/db/migrations'),
  ].filter((p): p is string => Boolean(p))

  const migrationsPath = await firstExistingPath(migrationCandidates)
  if (!migrationsPath)
    throw new Error(`Migrations folder not found. Tried: ${migrationCandidates.join(', ')}`)
  // Serialize the migrator's journal read as well as its DDL. The migrator
  // needs its own connection and transaction, separate from the lock holder.
  await workerLockClient.begin(async (guard) => {
    await guard`select pg_advisory_xact_lock(hashtextextended('shadow:api-migrations:v1', 0))`
    const [state] = await guard`select to_regclass('users') is not null as populated,
          to_regclass('drizzle.__drizzle_migrations') is not null as tracked`
    if (state?.populated && !state.tracked)
      throw Object.assign(
        new Error(
          'Existing users table without SQL migration history. Verify the database and upgrade a copy first.',
        ),
        { code: 'DATABASE_HISTORY_REQUIRED' },
      )
    logger.info('Running database migrations...')
    try {
      const upgraded = state?.tracked && (await upgradeComputeDatabase(db, migrationsPath))
      if (!upgraded) {
        await migrate(db, { migrationsFolder: migrationsPath })
        await assertRuntimeDatabase(db)
      }
    } catch (error) {
      // Drizzle wraps a PostgreSQL RAISE in a query error. Surface only this
      // known preflight condition, never a SQL statement or account address.
      const source = error instanceof Error ? (error.cause ?? error) : error
      if (source instanceof Error && source.message === 'AMBIGUOUS_ACCOUNT_EMAIL') {
        throw Object.assign(
          new Error('Resolve conflicting account login addresses before migration.'),
          {
            code: 'AMBIGUOUS_ACCOUNT_EMAIL',
          },
        )
      }
      throw error
    }
    logger.info('Database migrations completed')
  })
}
