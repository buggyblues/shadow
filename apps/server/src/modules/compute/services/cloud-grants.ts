import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { applicationZone } from '../../../lib/application-contract'
import { cloudUsers, workspaceUsers } from '../../../lib/cloud-users'
import { codeUsers } from '../../../lib/sandbox-contract'
import { workspaceBucket } from '../../../lib/workspace-objects'
import { accessRoutes } from './computer-access.service'

// The account and resource handlers must agree on grants. These are deployment
// settings, independent of platform roles and project membership.
export function cloudGrants(
  allowed = process.env.SHADOW_SANDBOX_USERS ?? '',
  operators = process.env.SHADOW_HARNESS_USERS ?? '',
  workspaces = process.env.SHADOW_WORKSPACE_USERS ?? '',
) {
  const storage = workspaceUsers(allowed, workspaces)
  const access = cloudUsers(allowed)
  const hosting = cloudUsers(operators)
  const programmers = new Set(codeUsers())
  const interactive = cloudUsers(process.env.SHADOW_ACCESS_USERS ?? '')
  const publishers = cloudUsers(process.env.SHADOW_APP_USERS ?? '')
  const zone = applicationZone()
  const routes = accessRoutes()
  const canRunCode = (id: string) => access.has(id) && programmers.has(id)
  const canPublish = (id: string) => !!zone && publishers.has(id) && canRunCode(id)
  const canAccess = (id: string) => routes.size > 0 && interactive.has(id) && canRunCode(id)
  const canLaunch = (id: string) => canAccess(id) && !!workspaceBucket()
  const grants = (id: string) => ({
    workspaces: storage.has(id),
    sandbox: access.has(id),
    code: canRunCode(id),
    computers: access.has(id),
    launch: canLaunch(id),
    apps: canPublish(id),
    harness: hosting.has(id),
  })

  // Report only whether a configured interactive worker accepts this actor.
  // Expired leases, unrouted nodes and other users' capacity are private.
  async function permissions(db: Pick<Database, 'execute'>, id: string) {
    const current = grants(id)
    let computerWorkerOnline = false
    if (current.launch) {
      const [row] = await db.execute<{ online: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM cloud_access_nodes
          WHERE daemon IN (${sql.join(
            [...routes.keys()].map((daemon) => sql`${daemon}`),
            sql`, `,
          )})
            AND expires_at > clock_timestamp() AND slots > 0
            AND users_allowed @> jsonb_build_array(${id}::text)
        ) AS online`)
      computerWorkerOnline = !!row?.online
    }
    return { grants: current, computerWorkerOnline }
  }

  return {
    access,
    hosting,
    zone,
    routes,
    canRunCode,
    canPublish,
    canAccess,
    canLaunch,
    grants,
    permissions,
  }
}
