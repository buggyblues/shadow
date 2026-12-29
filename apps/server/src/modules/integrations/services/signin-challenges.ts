import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { and, count, eq, gt, lte, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { accountSignInChallenges as challenges } from '../../../db/schema'

type Pending = { expires: number }
type Purpose = 'federation' | 'relay' | 'browser' | 'link'
const keyPattern = /^[a-zA-Z0-9_-]{43}$/

// Neither a lookup capability nor a plaintext browser cookie, provider
// profile, verification code or PKCE verifier belongs in the database.
function key(scope: string, id: string) {
  const secret = process.env.JWT_SECRET
  if (!secret) throw Error('Missing session key')
  return Buffer.from(hkdfSync('sha256', secret, id, 'shadow/sign-in/v1/' + scope, 32))
}
function seal(scope: string, id: string, record: Pending) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(scope, id), iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url')
}
function open<T extends Pending>(scope: string, id: string, sealed: string): T | undefined {
  try {
    const data = Buffer.from(sealed, 'base64url')
    const cipher = createDecipheriv('aes-256-gcm', key(scope, id), data.subarray(0, 12))
    cipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString())
  } catch {
    return
  }
}

export const purgeSignInChallenges = (db: Database) =>
  db.delete(challenges).where(lte(challenges.expiresAt, sql`clock_timestamp()`))

// Commit each transition before provider I/O so two API processes cannot
// redeem the same authorization in parallel.
export class SignInChallenges<T extends Pending> {
  private readonly scope: string
  constructor(
    private db: Database,
    purpose: Purpose,
    issuer: string,
    private now: () => number = Date.now,
  ) {
    this.scope = purpose + ':' + issuer
  }

  private digest(id: string) {
    return createHash('sha256')
      .update(this.scope + '/' + id)
      .digest('hex')
  }

  async issue(id: string, item: T) {
    if (!keyPattern.test(id)) return false
    const purpose = this.scope
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${purpose}, 8492))`)
      const now = new Date(this.now())
      if (item.expires <= now.getTime()) return false
      await tx
        .delete(challenges)
        .where(and(eq(challenges.purpose, purpose), lte(challenges.expiresAt, now)))
      const [total] = await tx
        .select({ n: count() })
        .from(challenges)
        .where(eq(challenges.purpose, purpose))
      if (!total || total.n >= 2000) return false
      const [inserted] = await tx
        .insert(challenges)
        .values({
          purpose,
          digest: this.digest(id),
          sealed: seal(purpose, id, item),
          expiresAt: new Date(item.expires),
        })
        .onConflictDoNothing()
        .returning({ digest: challenges.digest })
      return !!inserted
    })
  }

  async change<R>(id: string, transition: (row: T) => { value: R; next?: T } | undefined) {
    if (!keyPattern.test(id)) return
    return this.db.transaction(async (tx) => {
      const filter = and(eq(challenges.digest, this.digest(id)), eq(challenges.purpose, this.scope))
      const [row] = await tx
        .select()
        .from(challenges)
        .where(and(filter, gt(challenges.expiresAt, new Date(this.now()))))
        .for('update')
      if (!row) return
      const current = open<T>(this.scope, id, row.sealed)
      if (!current || current.expires <= this.now()) return
      const result = transition(current)
      if (!result) return
      if (result.next) {
        await tx
          .update(challenges)
          .set({
            sealed: seal(this.scope, id, result.next),
            expiresAt: new Date(result.next.expires),
          })
          .where(filter)
      } else {
        await tx.delete(challenges).where(filter)
      }
      return result.value
    })
  }

  take(id: string, matches: (row: T) => boolean) {
    return this.change(id, (row) => (matches(row) ? { value: row } : undefined))
  }

  async read(id: string) {
    if (!keyPattern.test(id)) return
    const [row] = await this.db
      .select()
      .from(challenges)
      .where(
        and(
          eq(challenges.digest, this.digest(id)),
          eq(challenges.purpose, this.scope),
          gt(challenges.expiresAt, new Date(this.now())),
        ),
      )
    if (!row) return
    const data = open<T>(this.scope, id, row.sealed)
    return data && data.expires > this.now() ? data : undefined
  }
}
