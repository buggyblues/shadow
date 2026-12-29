import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../db'
import {
  agentHarness,
  agentProvider,
  agentReleaseSql,
  approved,
  type HarnessRelease,
  harnessCatalog,
  studioModel,
  studioProvider,
} from './harness-contract'

const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !v.includes('\0') && Buffer.from(v).toString() === v)
export const turnInput = z
  .object({
    clientId: z.string().uuid(),
    text: text(8192).refine((v) => !!v.trim()),
    revision: z.number().int().positive().max(2147483646),
  })
  .strict()
export const registerRuntime = z
  .object({
    protocol: z.literal(2),
    runtimeOwner: z.string().uuid(),
    provider: agentProvider,
    capabilities: z.record(z.string(), z.boolean()).optional(),
  })
  .strict()
export const turnClaim = z.object({ runtimeOwner: z.string().uuid(), claimId: z.string().uuid() })
export const turnProof = z.object({
  generation: z.number().int().positive(),
  claimId: z.string().uuid(),
})
export const turnEvent = turnProof.extend({
  eventSeq: z.number().int().positive().max(1000000),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'error']),
  activity: text(4096).optional(),
  reply: text(65536).optional(),
})
export function agentRelease(
  catalog: Map<string, HarnessRelease>,
  name = process.env.SHADOW_AGENT_RELEASE,
) {
  const r = name ? catalog.get(name) : undefined
  return r?.releaseId === name && agentHarness(r) ? r : undefined
}

// The older computer queue cannot represent a Studio Bot identity or scope.
export function computerAgentRelease(catalog: Map<string, HarnessRelease>) {
  const release = agentRelease(catalog)
  return agentHarness(release)?.standalone ? release : undefined
}

export function validModelProxy(url?: string) {
  if (!url || url.length > 2048 || !URL.canParse(url)) return false
  const u = new URL(url)
  return u.protocol === 'https:' && url === u.origin + '/v1'
}
export function signingKeyReady(root = process.env.SHADOW_NATIVE_MODEL_SIGNING_KEY) {
  return !!root && /^[a-f0-9]{64}$/.test(root)
}

// Managed drivers use an operator-controlled protocol-compatible
// proxy. Never fall through to a public provider when the proxy is missing.
export function validAgentModel({
  provider,
  studio,
  model,
  modelBaseUrl,
  apiKey,
}: {
  provider: z.infer<typeof agentProvider>
  studio?: boolean
  model: string
  modelBaseUrl?: string
  apiKey: string
}) {
  if (!studio && modelBaseUrl === undefined) return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model)
  if (!studioProvider(provider) || !studioModel(provider, model)) return false
  if (studio && !/^nm1_[a-f0-9]{64}_[a-f0-9]{64}$/.test(apiKey)) return false
  if (apiKey.startsWith('sk-') || !/^[A-Za-z0-9_-]{32,256}$/.test(apiKey)) return false
  return validModelProxy(modelBaseUrl)
}
export function runtimeCredential(lease: string, computerId: string, hostingId: string) {
  return createHmac('sha256', lease)
    .update('shadow-ninoid-v1:' + computerId + ':' + hostingId)
    .digest('hex')
}
export function matchesCredential(value: string, expected: string) {
  return /^[0-9a-f]{64}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected))
}

// The Studio schema is optional. Absence blocks native workers without
// permanently revoking placements while the platform is being installed.
// Evaluate the grant against the hosting (alias s) in the consuming query,
// so that checking membership and selecting a Bot use the same snapshot.
export async function studioGrant(db: Pick<Database, 'execute'>) {
  const [platform] = await db.execute<{ available: boolean }>(sql`
    select to_regclass(format('%I.studio_service_access_v1',current_schema())) is not null
       and to_regclass(format('%I.application_subjects_v1',current_schema())) is not null
       and exists(select 1 from cloud_studio_hostings where revoked_at is null) as available`)
  if (!platform?.available) return
  return sql`exists (
    select 1 from studio_service_access_v1 p
    join application_subjects_v1 a on a.resource_id=p.project_key and a.subject_id=s.bot_id
    where p.project_key=s.project_id and p.actor_id=s.user_id::text
      and p.role in ('owner','editor') and a.actor_id=s.user_id::text
  )`
}

// Published drivers can be selected at creation. Rollouts are available only
// to an existing Bot on the same driver. A catalog entry alone grants neither.
export function studioReleases(catalog: Map<string, HarnessRelease>) {
  const entries: { release: HarnessRelease; selectable: boolean }[] = []
  const selected = new Set<string>()
  const read = (value?: string) =>
    new Set(
      (value ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
    )
  for (const name of read(
    [process.env.SHADOW_AGENT_RELEASE, process.env.SHADOW_NATIVE_DRIVERS].join(','),
  )) {
    const other = agentRelease(catalog, name)
    const provider = agentHarness(other)?.id
    if (!other || !studioProvider(provider) || selected.has(provider)) continue
    selected.add(provider)
    entries.push({ release: other, selectable: true })
  }
  for (const name of read(process.env.SHADOW_NATIVE_ROLLOUTS)) {
    const release = agentRelease(catalog, name)
    const provider = agentHarness(release)?.id
    if (!release || !studioProvider(provider) || !selected.has(provider)) continue
    if (!entries.some((e) => e.release.releaseId === name))
      entries.push({ release, selectable: false })
  }
  return entries
}

// Only lease credentials reach the Worker. The proxy checks the live
// Studio claim and project authorization for each inference.
export function nativeModelCredential(
  model: string,
  runtime: string,
  root = process.env.SHADOW_NATIVE_MODEL_SIGNING_KEY,
) {
  if (root === undefined) return undefined
  if (!signingKeyReady(root) || !agentProvider.options.some((id) => studioModel(id, model)))
    return undefined
  const hash = createHash('sha256').update(runtime).digest('hex')
  const mac = createHmac('sha256', Buffer.from(root, 'hex'))
    .update('ninoid-native-v1/' + hash + '/' + model)
    .digest('hex')
  return 'nm1_' + hash + '_' + mac
}

// Studio uses the model on the approved Bot binding. Only the private queue has a node default.
// A lease-specific credential is minted again on placement and never stored in the project.
export async function managedBindings(db: Pick<Database, 'execute'>, onlyHosting?: string) {
  const catalog = harnessCatalog()
  const name = computerAgentRelease(catalog)?.releaseId ?? null
  const url = process.env.SHADOW_AGENT_ORIGIN,
    network = process.env.SHADOW_AGENT_NETWORK
  const privateModel = process.env.SHADOW_AGENT_MODEL,
    key = process.env.SHADOW_AGENT_MODEL_KEY,
    proxy = process.env.SHADOW_AGENT_MODEL_BASE_URL
  if (!url || !network || (!key && !process.env.SHADOW_NATIVE_MODEL_SIGNING_KEY)) return []
  const grant = await studioGrant(db)
  const rows = await db.execute<{
    id: string
    hostingId: string
    userId: string
    revision: number
    workspaceId: string
    release: HarnessRelease
    token: string | null
    studioProject: string | null
    studioBot: string | null
    studioModel: string | null
    computerAccess: 'isolated' | 'workspace' | 'desktop' | null
  }>(sql`
 with placements as (
   select c.id as computer_id,c.user_id,c.hosting_id,c.seed_revision as revision,
          null::text as project_id,null::text as bot_id,null::text as computer_access,null::text as model
   from cloud_computers c where c.agent_enabled and c.hosting_id is not null
     and not exists(select 1 from cloud_studio_hostings s where s.hosting_id=c.hosting_id)
   union all
   select s.computer_id,s.user_id,s.hosting_id,s.revision,s.project_id,s.bot_id,s.computer_access,s.model
   from cloud_studio_hostings s where s.revoked_at is null
     and ${grant ?? sql`false`}
 )
 select c.id,h.id as "hostingId",c.user_id as "userId",b.revision,c.workspace_id as "workspaceId",
  r.release,l.token,b.project_id as "studioProject",b.bot_id as "studioBot",
  b.computer_access as "computerAccess",b.model as "studioModel"
 from placements b join cloud_computers c on c.id=b.computer_id and c.user_id=b.user_id
 join cloud_hostings h on h.id=b.hosting_id and h.user_id=b.user_id
 join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
 left join cloud_harness_leases l on l.hosting_id=h.id and l.expires_at>clock_timestamp()
 where c.destroyed_at is null and c.workspace_id is not null
 and (b.project_id is not null or r.release->>'releaseId'=${name}) and ${agentReleaseSql(sql`r.release`)}
 ${onlyHosting ? sql`and h.id=${onlyHosting}` : sql``}`)
  const additional = new Map(
    studioReleases(catalog).map(({ release }) => [release.releaseId, release]),
  )
  return rows.flatMap(
    ({ id, token, release, studioProject, studioBot, studioModel, computerAccess, ...row }) => {
      const pin = agentHarness(release)
      if (!pin) return []
      if (!approved(studioProject ? additional : catalog, release)) return []
      const agentToken = token ? runtimeCredential(token, id, row.hostingId) : 'awaiting-placement'
      const model = studioProject ? studioModel : privateModel
      if (!model) return []
      const apiKey = studioProject ? nativeModelCredential(model, agentToken) : key
      if (!apiKey) return []
      const provider = pin.id
      if (!studioProject && !pin.standalone) return []
      const modelBaseUrl = studioProject ? proxy : undefined
      if (!validAgentModel({ provider, studio: !!studioProject, model, modelBaseUrl, apiKey }))
        return []
      return [
        {
          ...row,
          releaseId: pin.releaseId,
          imageId: release.imageId,
          provider,
          modelBaseUrl,
          url,
          network,
          apiKey,
          model,
          ...(studioProject && {
            studio: true as const,
            computerId: id,
            computerAccess: computerAccess ?? ('isolated' as const),
          }),
          project: studioProject ?? id,
          agentId: studioBot ?? row.hostingId,
          visibilityScope: 'project/' + (studioProject ?? id),
          agentToken,
        },
      ]
    },
  )
}
