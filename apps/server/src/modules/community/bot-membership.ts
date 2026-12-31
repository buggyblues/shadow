import { and, eq, inArray } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { agents, members, users } from '../../db/schema'
import { lockActiveTenantBots } from '../agents/rental-access'
import { botAdmissionError } from '../agents/services/bot-access'

type Target = { botIds: string[] } | { userId: string }

/** A Space installation names Bot resources. Channel invitations name the IM account
 * and must roll the installation back when the channel grant fails. */
export async function admitSpaceBots(
  tx: DatabaseTransaction,
  serverId: string,
  requesterId: string,
  target: Target,
) {
  const ids = 'botIds' in target ? [...new Set(target.botIds)] : null
  const bots = await tx
    .select({
      id: agents.id,
      userId: agents.userId,
      ownerId: agents.ownerId,
      config: agents.config,
      username: users.username,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
    })
    .from(agents)
    .innerJoin(users, eq(users.id, agents.userId))
    .where(
      and(
        eq(users.isBot, true),
        'userId' in target ? eq(agents.userId, target.userId) : inArray(agents.id, ids!),
      ),
    )
    .orderBy(agents.id)
    .for('share', { of: agents })
  const byId = new Map(bots.map((b) => [b.id, b]))
  const rented = await lockActiveTenantBots(
    tx,
    requesterId,
    bots.filter((b) => b.ownerId !== requesterId).map((b) => b.id),
  )
  const errors = new Map<string, string>()
  const requested = ids ?? bots.map((b) => b.id)
  const allowed = []
  for (const botId of requested) {
    const bot = byId.get(botId)
    if (!bot) {
      errors.set(botId, 'Bot not found')
      continue
    }
    const role = bot.ownerId === requesterId ? 'owner' : rented.has(botId) ? 'tenant' : null
    const error = botAdmissionError(bot.config, serverId, role)
    if (error) errors.set(botId, error)
    else allowed.push(bot)
  }
  // Channel invitations can reuse existing membership, but must always check the grant.
  if (!ids && errors.size) throw Object.assign(new Error([...errors.values()][0]), { status: 403 })
  const inserted = allowed.length
    ? await tx
        .insert(members)
        .values(
          allowed
            .map(({ userId }) => ({ serverId, userId, role: 'member' as const }))
            .sort((a, b) => a.userId.localeCompare(b.userId)),
        )
        .onConflictDoNothing({ target: [members.serverId, members.userId] })
        .returning({ userId: members.userId })
    : []
  const created = new Set(inserted.map((m) => m.userId))
  const added = []
  for (const bot of allowed) {
    if (created.has(bot.userId)) {
      const { id: botId, userId, username, displayName, avatarUrl } = bot
      added.push({ botId, userId, username, displayName, avatarUrl })
    } else if (ids) errors.set(bot.id, 'Bot is already a server member')
  }
  const failed = requested
    .filter((id) => errors.has(id))
    .map((botId) => ({ botId, error: errors.get(botId)! }))
  return { added, failed, matched: bots.length > 0 }
}
