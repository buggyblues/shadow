import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../../db'
import type { AccountSession } from '../../identity/services/platform-account.service'

export type ProjectQuery = Parameters<Parameters<Database['transaction']>[0]>[0]
type Query = Pick<Database, 'execute'>
export class ProjectError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 503,
    readonly code: string,
  ) {
    super(code)
  }
}
export function unavailable(): never {
  throw new ProjectError(404, 'PROJECT_OR_RESOURCE_UNAVAILABLE')
}
export function forbidden(): never {
  throw new ProjectError(403, 'PROJECT_ACTION_FORBIDDEN')
}
export type ProjectRole = 'owner' | 'editor' | 'viewer'
export const projectKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
export const directoryInput = z.object({
  after: projectKey.or(z.literal('')).default(''),
  q: z
    .string()
    .max(128)
    .trim()
    .refine((v) => !v.includes('\0'))
    .default(''),
  selected: projectKey.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .default('100')
    .transform(Number),
})
export const messageInput = z
  .object({
    clientId: z.string().uuid(),
    content: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .refine((v) => !v.includes('\0')),
  })
  .strict()
export const machineInput = z.object({ computerId: z.string().uuid().nullable() }).strict()
export type ProjectMessage = {
  id: string
  authorId: string
  name: string
  content: string
  createdAt: string
}
type ProjectSummary = {
  projectId: string
  name: string
  role: ProjectRole
  spaceId: string | null
  unread: number
  computerId: string | null
  workspaceId: string | null
}

export async function projectServicesReady(db: Query) {
  const [row] = await db.execute<{ ready: boolean }>(
    sql`SELECT to_regclass(format('%I.studio_service_access_v1',current_schema())) IS NOT NULL
       AND to_regclass(format('%I.project_channel_reads',current_schema())) IS NOT NULL
       AND to_regclass(format('%I.project_channel_mutes',current_schema())) IS NOT NULL
       AND to_regclass(format('%I.project_bookmarks',current_schema())) IS NOT NULL
       AND to_regclass(format('%I.project_attachment_objects',current_schema())) IS NOT NULL AS ready`,
  )
  return !!row?.ready
}
export async function listProjectServices(
  db: Query,
  user: string,
  { after, q, limit, selected }: z.infer<typeof directoryInput>,
) {
  // Resolve the current conversation independently of pagination or search,
  // under the same access view and statement snapshot. A private link and a
  // missing project both yield selected: null. No full-directory fetch.
  const match = q ? sql`AND (project_key=${q} OR strpos(lower(name),lower(${q}))>0)` : sql``
  const extra = selected
    ? sql`
    UNION ALL
    SELECT project_key,name,role,space_id,true FROM studio_service_access_v1
    WHERE actor_id=${user} AND project_key=${selected}
      AND NOT EXISTS (SELECT 1 FROM page WHERE project_key=${selected})`
    : sql``
  const rows = await db.execute<ProjectSummary & { extra: boolean }>(sql`
  WITH page AS (
    SELECT project_key,name,role,space_id,false AS extra FROM studio_service_access_v1
    WHERE actor_id=${user} AND project_key>${after} ${match}
    ORDER BY project_key LIMIT ${limit + 1}
  ), visible AS (
    SELECT * FROM page ${extra}
  ), unread AS (
    SELECT c.project_key, count(*)::int AS total
    FROM visible v JOIN channels c ON c.project_key=v.project_key AND c.kind='project' AND NOT c.is_archived
    JOIN project_channel_reads r ON r.channel_id=c.id AND r.user_id=${user}::uuid
    JOIN messages m ON m.channel_id=c.id AND m.project_position>r.through_position
      AND m.author_id<>r.user_id AND m.project_deleted_at IS NULL
    GROUP BY c.project_key
  )
  SELECT a.project_key AS "projectId",a.name,a.role,a.space_id AS "spaceId",computer.id AS "computerId",computer.workspace_id AS "workspaceId",
    coalesce(unread.total,0) AS unread,a.extra
  FROM visible a LEFT JOIN unread ON unread.project_key=a.project_key
  LEFT JOIN project_computers pc ON pc.project_key=a.project_key AND pc.user_id=${user}::uuid
  LEFT JOIN cloud_computers computer ON computer.id=pc.computer_id AND computer.user_id=pc.user_id AND computer.destroyed_at IS NULL
  ORDER BY a.extra,a.project_key`)
  const items: ProjectSummary[] = []
  let nextCursor: string | null = null
  let current: ProjectSummary | null = null
  for (const { extra, ...item } of rows) {
    if (item.projectId === selected) current = item
    if (extra) continue
    if (items.length < limit) items.push(item)
    else nextCursor = items[limit - 1]!.projectId
  }
  return { items, nextCursor, ...(selected && { selected: current }) }
}

// Serialize with the same rows that project archive, changes of membership
// and account revocation lock. A message does not grant a subscription.
export async function lockProjectScope(
  tx: ProjectQuery,
  session: Pick<AccountSession, 'sessionId' | 'userId'>,
  key: string,
) {
  const current = await tx.execute(sql`SELECT 1 FROM platform_account_sessions
     WHERE id=${session.sessionId} AND actor_id=${session.userId} AND expires_at>clock_timestamp() FOR SHARE`)
  if (!current.length) return
  const [project] = await tx.execute<{ space_id: string | null; guests: boolean }>(
    sql`SELECT space_id, to_regclass(format('%I.platform_project_guests_v1',current_schema())) IS NOT NULL as guests FROM application_projects_v1 WHERE id=${key} FOR SHARE`,
  )
  if (!project) return
  if (project.space_id)
    await tx.execute(
      sql`SELECT id FROM application_spaces_v1 WHERE id=${project.space_id} FOR SHARE`,
    )
  return project
}

export async function withProject<T>(
  db: Database,
  session: Pick<AccountSession, 'sessionId' | 'userId'>,
  key: string,
  run: (tx: ProjectQuery, role: ProjectRole) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    const target = await lockProjectScope(tx, session, key)
    if (!target) return
    if (target.guests) {
      await tx.execute(sql`SELECT invitation_id FROM platform_project_guests_v1 WHERE
        project_key=${key} AND actor_id=${session.userId} FOR SHARE`)
    }
    const [available] = await tx.execute<{ role: ProjectRole }>(
      sql`SELECT role FROM studio_service_access_v1 WHERE project_key=${key} AND actor_id=${session.userId}`,
    )
    if (!available) return
    return run(tx, available.role)
  })
}
export async function associateComputer(
  tx: Query,
  key: string,
  user: string,
  computerId: string | null,
) {
  if (!computerId) {
    await tx.execute(
      sql`DELETE FROM project_computers WHERE project_key=${key} AND user_id=${user}::uuid`,
    )
    return { computerId: null }
  }
  const owned =
    await tx.execute(sql`SELECT id FROM cloud_computers WHERE id=${computerId}::uuid AND user_id=${user}::uuid
      AND workspace_id IS NOT NULL AND destroyed_at IS NULL FOR SHARE`)
  if (!owned.length) return
  await tx.execute(sql`INSERT INTO project_computers(project_key,user_id,computer_id) VALUES(${key},${user}::uuid,${computerId}::uuid)
  ON CONFLICT(project_key,user_id) DO UPDATE SET computer_id=excluded.computer_id,updated_at=clock_timestamp()`)
  return { computerId }
}
