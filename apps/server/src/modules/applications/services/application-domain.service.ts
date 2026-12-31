import { resolveTxt } from 'node:dns/promises'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { cloudComputers as c } from '../../../db/schema'
import { customDomain } from '../../../lib/application-contract'

export async function checkProof(name: string, challenge: string, lookup = resolveTxt) {
  try {
    const answers = await lookup('_shadow.' + name)
    return answers.some((parts) => parts.join('') === challenge)
  } catch {
    return false
  }
}

// The conditional update prevents a DNS result from authorizing a later claim.
export async function activateDomain(
  db: Database,
  id: string,
  name: string,
  challenge: string,
  generation: number,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'app-alias:' + name},0))`)
    await tx
      .update(c)
      .set({ appAliasUntil: null })
      .where(and(eq(c.appAlias, name), sql`${c.appAliasUntil}<=clock_timestamp()`))
    const [other] = await tx
      .select({ id: c.id })
      .from(c)
      .where(and(eq(c.appAlias, name), isNotNull(c.appAliasUntil)))
    if (other && other.id !== id) return
    const [registered] = await tx.execute(
      sql`select to_regclass('cloud_computer_apps') as relation`,
    )
    if (registered?.relation) {
      const [used] = await tx.execute(
        sql`select 1 from cloud_computer_apps where alias=${name} and verified_until>clock_timestamp()`,
      )
      if (used) return
    }
    const [current] = await tx
      .update(c)
      .set({ appAliasUntil: sql`clock_timestamp()+interval '24 hours'` })
      .where(
        and(
          eq(c.id, id),
          eq(c.appGeneration, generation),
          eq(c.appAlias, name),
          eq(c.appAliasToken, challenge),
          isNotNull(c.app),
        ),
      )
      .returning({ verifiedUntil: c.appAliasUntil })
    return current
  })
}
export async function refreshDomains(db: Database, zone: string) {
  const rows = await db
    .select({ id: c.id, name: c.appAlias, token: c.appAliasToken, generation: c.appGeneration })
    .from(c)
    .where(
      and(
        sql`${c.appAliasUntil} between clock_timestamp() and clock_timestamp()+interval '12 hours'`,
        sql`right(${c.app}->>'domain',${zone.length + 1})=${'.' + zone}`,
      ),
    )
    .orderBy(c.appAliasUntil)
    .limit(20)
  await Promise.allSettled(
    rows.map(async (r) => {
      if (r.name && r.token && customDomain(r.name, zone) && (await checkProof(r.name, r.token)))
        await activateDomain(db, r.id, r.name, r.token, r.generation)
    }),
  )
}
