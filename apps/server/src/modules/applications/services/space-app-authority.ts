import { humanCredentialSource } from '../../../security/human-credential'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import type { PolicyService } from '../../identity/services/policy.service'

type Installation = { id: string; serverId: string; updatedAt: Date }
type Binding = {
  userId?: string | null
  actorKind?: string
  ownerId?: string | null
  botId?: string | null
  channelId?: string | null
  authority?: string | null
}
const stamp = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const inactive = () => apiError('SPACE_APP_AUTHORIZATION_EXPIRED', 401)

// An app only sees the digest. The original session, personal token ID and
// credential state never travel to an installation or its outbox.
export class SpaceAppAuthority {
  constructor(private deps: { db: Database; policyService: PolicyService }) {}

  private async sources(app: Installation, who: Binding) {
    const { actorKind: kind, userId, ownerId, botId } = who
    if (!userId || !kind) return []
    const source =
      humanCredentialSource(kind) ??
      (kind === 'bot' && ownerId && botId
        ? sql`
    select a.id as key, jsonb_build_array(a.owner_id,c.issued_at,c.digest,g.id,g.updated_at,g.expires_at)::text as revision
    from agents a join users owner on owner.id=a.owner_id and owner.suspended_at is null and not owner.is_bot
    join agent_credentials c on c.agent_id=a.id and c.owner_id=a.owner_id and c.user_id=a.user_id and c.expires_at>clock_timestamp()
    left join space_app_buddy_grants g on g.space_app_id=i.id and g.buddy_agent_id=a.id
    where u.is_bot and a.status<>'stopped' and a.user_id=u.id and a.id=${botId} and a.owner_id=${ownerId}
      and (g.expires_at is null or g.expires_at>clock_timestamp())
  `
        : null)
    if (!source) return []
    const rows = await this.deps.db.execute<{
      key: string
      revision: string
      member: string
      role: string
      version: string
      updated: Date | string
    }>(sql`
    select source.key,source.revision,m.id as member,m.role,i.updated_at::text as version,i.updated_at as updated
    from space_app_installations i join members m on m.server_id=i.server_id
    join users u on u.id=m.user_id and u.suspended_at is null
    cross join lateral (${source}) source
    where i.id=${app.id} and i.server_id=${app.serverId} and i.status='active' and m.user_id=${userId}`)
    return rows
      .filter((r) => new Date(r.updated).getTime() === app.updatedAt.getTime())
      .map((r) => ({
        key: r.key,
        authority: stamp([kind, userId, app.id, r.version, r.member, r.role, r.key, r.revision]),
      }))
  }

  async channel(app: Installation, userId: string, channelId?: string | null) {
    if (!channelId) return
    const { channel } = await this.deps.policyService.requireChannelRead(userId, channelId)
    if (channel.kind !== 'server' || channel.serverId !== app.serverId || channel.isArchived)
      throw apiError('SPACE_APP_CHANNEL_UNAVAILABLE', 403)
  }

  async issue(app: Installation, actor: Actor, channelId?: string | null) {
    if (actor.kind === 'system' || actor.kind === 'oauth') throw inactive()
    const key =
      actor.kind === 'user' ? actor.sessionId : actor.kind === 'pat' ? actor.tokenId : actor.botId
    if (!key) throw inactive()
    const rows = await this.sources(app, {
      actorKind: actor.kind,
      userId: actor.userId,
      ...(actor.kind === 'bot' ? { botId: actor.botId, ownerId: actor.ownerId } : {}),
    })
    const source = rows.find((r) => r.key === key)
    if (!source) throw inactive()
    await this.channel(app, actor.userId, channelId)
    return source.authority
  }

  async check(app: Installation, binding: Binding) {
    if (
      !binding.authority ||
      !binding.userId ||
      !(await this.sources(app, binding)).some((r) => r.authority === binding.authority)
    )
      throw inactive()
    await this.channel(app, binding.userId, binding.channelId)
  }

  // Remembered approval belongs to this installation, member and approver.
  // A new join, role change or manifest refresh needs a new decision.
  async consent(appId: string, userId: string, approvedBy: string) {
    const [row] = await this.deps.db.execute(sql`select i.id,i.updated_at::text as version,
    m.id as member,m.role,admin.id as approver,admin.role as level,
    bot.owner_id as owner,g.id as grant_id,g.updated_at::text as grant_version,
    u.delegations_revoked_at::text as actor_revision,a.delegations_revoked_at::text as approver_revision
    from space_app_installations i join members m on m.server_id=i.server_id
    join members admin on admin.server_id=i.server_id and admin.user_id=${approvedBy}
    join users u on u.id=m.user_id and u.suspended_at is null
    join users a on a.id=admin.user_id and not a.is_bot and a.suspended_at is null
    left join agents bot on bot.user_id=u.id and u.is_bot
    left join space_app_buddy_grants g on g.space_app_id=i.id and g.buddy_agent_id=bot.id
    where i.id=${appId} and i.status='active' and m.user_id=${userId}`)
    if (!row) throw inactive()
    return stamp(row)
  }
}
