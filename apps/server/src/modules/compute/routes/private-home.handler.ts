import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Database } from '../../../db'

const change = z
  .object({
    generation: z.number().int().positive().max(2147483646),
    action: z.enum(['retain', 'forget']),
  })
  .strict()

// Mounted after the human-only account guard. This API cannot export a profile,
// change another machine or turn on persistence while a guest is running.
export function privateHomeControl(
  db: Database,
  configured = Boolean(
    process.env.SHADOW_PRIVATE_HOME_KEY_FILE &&
      process.env.SHADOW_PRIVATE_HOME_KEY_FILE !== process.env.SHADOW_SESSION_KEY_FILE,
  ),
) {
  const h = new Hono()
  h.on(['GET', 'PUT'], '/:id/private-home', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const id = c.req.param('id')
    const session = c.get('platformAccount')
    if (!session || session.userId !== c.get('user').userId)
      return c.json({ error: 'account_required' }, 401)
    const owner = session.userId
    if (!z.string().uuid().safeParse(id).success) return c.json({ error: 'invalid_request' }, 400)
    const write = c.req.method === 'PUT'
    const input = write ? change.safeParse(await c.req.json().catch(() => null)) : undefined
    if (input && !input.success) return c.json({ error: 'invalid_request' }, 400)
    const command = input?.success ? input.data : undefined
    return db.transaction(async (tx) => {
      const [row] = await tx.execute<{
        generation: number
        retain_home: boolean | null
        saved: number | null
        offline: boolean
        has_data: boolean
      }>(sql`
        select w.generation,w.retain_home,floor(extract(epoch from w.home_saved_at)*1000)::float8 as saved,
          w.phase in ('stopped','failed') and w.desired<>'running' and w.token is null as offline,
          exists(select from cloud_computer_private_homes where computer_id=w.computer_id) as has_data
        from cloud_computers c join cloud_workstations w on w.computer_id=c.id
        where c.id=${id} and c.user_id=${owner} and c.destroyed_at is null
        ${write ? sql`for update of c,w` : sql``}`)
      if (!row) return c.json({ error: 'not_found' }, 404)
      if (!command)
        return c.json({
          generation: row.generation,
          enabled: row.retain_home === true,
          available: configured,
          canChange: row.offline,
          savedAt: row.saved,
          hasData: row.has_data,
        })
      if (row.generation !== command.generation) return c.json({ error: 'stale_generation' }, 409)
      if (!row.offline) return c.json({ error: 'not_stopped' }, 409)
      const retain = command.action === 'retain'
      if (retain && !configured) return c.json({ error: 'private_home_disabled' }, 409)
      // The same workstation locks serialize this change with workload_create_v1.
      // Revoke old tool grants permanently so clearing a profile cannot make
      // project code capable of operating an owner's desktop again. Keep
      // conversations, tasks and project-only execution intact.
      if (retain || row.retain_home || row.has_data)
        await tx.execute(sql`
        update cloud_studio_hostings set computer_access='isolated'
        where computer_id=${id} and user_id=${owner} and revoked_at is null
          and computer_access in ('desktop','workspace')`)
      if (!retain)
        await tx.execute(sql`delete from cloud_computer_private_homes where computer_id=${id}`)
      await tx.execute(sql`update cloud_workstations set generation=generation+1,retain_home=${retain},
        home_checkpoint=case when ${retain} then home_checkpoint end,
        home_saved_at=case when ${retain} then home_saved_at end where computer_id=${id}`)
      return c.json({ generation: row.generation + 1, enabled: retain })
    })
  })
  return h
}
