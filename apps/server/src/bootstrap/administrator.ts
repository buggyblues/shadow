import { hash } from 'bcryptjs'
import { sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor } from '../db'
import { users } from '../db/schema'
import { logger } from '../infrastructure/logger'
import { normalizeEmail } from '../modules/identity/services/account-credentials'
import { accountPassword, registerSchema } from '../modules/identity/validation/auth.schema'

type Settings = Readonly<Record<string, string | undefined>>

const bootstrap = registerSchema.pick({ email: true, username: true }).extend({
  email: registerSchema.shape.email.max(128),
  password: accountPassword,
})

export function firstOperatorCredentials(env: Settings) {
  if (!env.ADMIN_PASSWORD) return
  const parsed = bootstrap.safeParse({
    email: normalizeEmail(env.ADMIN_EMAIL ?? ''),
    username: env.ADMIN_USERNAME || 'admin',
    password: env.ADMIN_PASSWORD,
  })
  // Validation errors and credentials must not appear in logs.
  if (!parsed.success) throw Error('Invalid initial administrator settings')
  return parsed.data
}

async function hasAccounts(store: DatabaseExecutor) {
  return Boolean((await store.select({ id: users.id }).from(users).limit(1))[0])
}

// This initializes a new installation. Existing operators, credentials and
// revocations must survive a restart, even if the original secrets are still set.
export async function seedAdminAccount(db: Database, env: Settings = process.env) {
  if (!env.ADMIN_PASSWORD) return 'disabled'
  if (await hasAccounts(db)) return 'populated'
  const settings = firstOperatorCredentials(env)
  if (!settings) return 'disabled'
  const passwordHash = await hash(settings.password, 12)
  const created = await db.transaction(async (tx) => {
    // Serialize with ordinary registrations and with other starting processes.
    // The empty check outside this transaction is just a startup fast path.
    await tx.execute(sql`lock table ${users} in share row exclusive mode`)
    if (await hasAccounts(tx)) return false
    await tx.insert(users).values({
      email: settings.email,
      username: settings.username ?? 'admin',
      passwordHash,
      displayName: 'Admin',
      isAdmin: true,
    })
    return true
  })
  if (!created) return 'populated'
  logger.info('Created initial operator on an empty installation')
  return 'created'
}
