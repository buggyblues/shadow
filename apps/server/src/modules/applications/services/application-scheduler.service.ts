import { activeComputeOwner, lockComputeOwner } from '../../../security/compute-account'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { cloudComputers as c } from '../../../db/schema'

import {
  type ComputeHost,
  placementLock,
  reserveContainer,
} from '../../compute/services/compute-capacity'

const expires = sql`clock_timestamp()+interval '30 seconds'`
export function appScheduler(
  db: Database,
  node: string,
  zone: string,
  users: Set<string>,
  slots: number,
) {
  const token = randomUUID()
  const owned = and(
    eq(c.appToken, token),
    eq(c.appNode, node),
    sql`${c.appUntil}>clock_timestamp()`,
  )
  const cooldown = new Map<string, number>()
  const eligible = and(
    isNotNull(c.app),
    inArray(
      c.userId,
      [...users].filter((u) => /^[0-9a-f-]{36}$/i.test(u)),
    ),
    sql`${c.app}->>'domain'='app-'||${c.id}::text||'.'||${zone}`,
  )
  const allocate = (
    tx: Pick<Database, 'execute'>,
    host: ComputeHost,
    id: string,
    generation: number,
  ) => reserveContainer(tx, host, { kind: 'application', token, id, generation, seconds: 30 })
  async function claim(host: ComputeHost) {
    return db.transaction(async (tx) => {
      await tx.execute(placementLock)
      const [used] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(c)
        .where(and(eligible, eq(c.appNode, node), sql`${c.appUntil}>clock_timestamp()`))
      for (const [id, until] of cooldown) if (until <= Date.now()) cooldown.delete(id)
      const free = slots - (used?.n ?? 0)
      if (free > 0) {
        const candidates = await tx
          .select({ id: c.id, userId: c.userId, active: c.appActive, generation: c.appGeneration })
          .from(c)
          .where(
            and(
              eligible,
              activeComputeOwner(c.userId),
              sql`(${c.appUntil} is null or ${c.appUntil}<=clock_timestamp())`,
              cooldown.size
                ? sql`${c.id} not in (${sql.join(
                    [...cooldown.keys()].map((id) => sql`${id}`),
                    sql`,`,
                  )})`
                : undefined,
            ),
          )
          .orderBy(sql`${c.appActive} is null`, c.createdAt, c.id)
          .limit(free)
          .for('update', { skipLocked: true })
        const ids: string[] = []
        for (const candidate of candidates) {
          if (!(await lockComputeOwner(tx, candidate.userId))) continue
          const generation = candidate.active?.generation ?? candidate.generation
          if (!(await allocate(tx, host, candidate.id, generation))) break
          ids.push(candidate.id)
        }
        if (ids.length)
          await tx
            .update(c)
            .set({ appNode: node, appToken: token, appUntil: expires, appHeartbeat: null })
            .where(inArray(c.id, ids))
      }
      return tx.select().from(c).where(and(eligible, owned)).orderBy(c.createdAt, c.id)
    })
  }
  async function admit(host: ComputeHost, id: string, generation: number) {
    return db.transaction(async (tx) => {
      await tx.execute(placementLock)
      const [row] = await tx
        .select({ generation: c.appGeneration, userId: c.userId, active: c.appActive })
        .from(c)
        .where(and(owned, eligible, eq(c.id, id)))
        .for('update')
      if (
        !row ||
        !(await lockComputeOwner(tx, row.userId)) ||
        (row.generation !== generation && row.active?.generation !== generation)
      )
        return false
      return allocate(tx, host, id, generation)
    })
  }
  async function release(id: string) {
    cooldown.set(id, Date.now() + 45000)
    await db
      .update(c)
      .set({ appUntil: null, appHeartbeat: null, appNode: null, appToken: null })
      .where(and(owned, eq(c.id, id)))
  }
  async function renew() {
    return db.transaction(async (tx) => {
      const rows = await tx
        .update(c)
        .set({ appUntil: expires })
        .where(and(eligible, owned))
        .returning({ id: c.id })
      if (!rows.length) return []
      return tx.execute<{ id: string; generation: number }>(sql`
        update cloud_compute_allocations a set expires_at=c.app_until
        from cloud_computers c where a.kind='application' and a.token=${token}
        and a.token=c.app_token and a.resource_id=c.id and c.app_until>clock_timestamp()
        and a.expires_at>clock_timestamp()
        returning a.resource_id as id, a.generation`)
    })
  }
  async function forgetMissing(present: string[]) {
    // Called with a complete Docker listing before any launches in this pass.
    await db.execute(sql`delete from cloud_compute_allocations where token=${token} and kind='application'
      and not exists(select 1 from jsonb_array_elements_text(${JSON.stringify(present)}::jsonb) item
        where item=resource_id::text||':'||generation::text)`)
  }
  async function replaced(id: string) {
    const [newOwner] = await db
      .select({ id: c.id })
      .from(c)
      .where(
        and(
          eq(c.id, id),
          eq(c.appNode, node),
          sql`${c.appToken}<>${token} and ${c.appUntil}>clock_timestamp()`,
        ),
      )
    return !!newOwner
  }
  return { claim, admit, release, renew, owned, token, forgetMissing, replaced }
}
