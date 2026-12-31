import { and, desc, eq, sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor, DatabaseTransaction } from '../../../db'
import {
  agentListings,
  agents,
  channels,
  messages,
  products,
  rentalContracts,
  servers,
  shops,
} from '../../../db/schema'
import { userRewardLogs, userTaskClaims } from '../../../db/schema/task-center'
import { spaceChannel } from '../../messaging/channel-visibility'

function normalizeReferenceKey(referenceId: string | null | undefined) {
  const trimmed = referenceId?.trim()
  return trimmed ? trimmed : '__none__'
}

export class TaskCenterDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async eligible(userId: string, taskKey: string, db: DatabaseExecutor = this.db) {
    switch (taskKey) {
      case 'create_server':
        return (
          (
            await db
              .select({ id: servers.id })
              .from(servers)
              .where(eq(servers.ownerId, userId))
              .limit(1)
          ).length > 0
        )
      case 'create_channel':
        return (
          (
            await db
              .select({ id: servers.id })
              .from(servers)
              .innerJoin(channels, eq(channels.serverId, servers.id))
              .where(
                and(eq(servers.ownerId, userId), spaceChannel(), eq(channels.isArchived, false)),
              )
              .groupBy(servers.id)
              .having(sql`count(*) > 1`)
              .limit(1)
          ).length > 0
        )
      case 'first_message':
        return (
          (
            await db
              .select({ id: messages.id })
              .from(messages)
              .where(eq(messages.authorId, userId))
              .limit(1)
          ).length > 0
        )
      case 'create_bot':
        return (
          (
            await db
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.ownerId, userId))
              .limit(1)
          ).length > 0
        )
      case 'list_bot':
        return (
          (
            await db
              .select({ id: agentListings.id })
              .from(agentListings)
              .where(
                and(eq(agentListings.ownerId, userId), eq(agentListings.listingStatus, 'active')),
              )
              .limit(1)
          ).length > 0
        )
      case 'rent_bot':
        return (
          (
            await db
              .select({ id: rentalContracts.id })
              .from(rentalContracts)
              .where(
                and(eq(rentalContracts.tenantId, userId), eq(rentalContracts.status, 'completed')),
              )
              .limit(1)
          ).length > 0
        )
      case 'list_product':
        return (
          (
            await db
              .select({ id: products.id })
              .from(products)
              .innerJoin(shops, eq(products.shopId, shops.id))
              .innerJoin(servers, eq(shops.serverId, servers.id))
              .where(and(eq(servers.ownerId, userId), eq(products.status, 'active')))
              .limit(1)
          ).length > 0
        )
      default:
        return false
    }
  }

  async taskClaim(userId: string, taskKey: string, tx?: DatabaseTransaction) {
    const where = and(
      eq(userTaskClaims.userId, userId),
      eq(userTaskClaims.taskKey, taskKey),
      eq(userTaskClaims.cycleKey, 'once'),
    )
    const query = (tx ?? this.db).select().from(userTaskClaims).where(where).limit(1)
    const [claim] = await (tx ? query.for('update') : query)
    if (!claim) return null
    const [reward] = await (tx ?? this.db)
      .select({ id: userRewardLogs.id })
      .from(userRewardLogs)
      .where(
        and(
          eq(userRewardLogs.userId, userId),
          eq(userRewardLogs.rewardKey, `task:${taskKey}`),
          eq(userRewardLogs.referenceKey, claim.id),
        ),
      )
      .limit(1)
    return { ...claim, paid: !!reward }
  }

  async createTaskClaim(
    data: {
      userId: string
      taskKey: string
      cycleKey?: string
      rewardAmount: number
      rewardType?: string
      metadata?: Record<string, unknown>
    },
    tx: DatabaseTransaction,
  ) {
    const r = await tx
      .insert(userTaskClaims)
      .values({
        userId: data.userId,
        taskKey: data.taskKey,
        cycleKey: data.cycleKey ?? 'once',
        rewardAmount: data.rewardAmount,
        rewardType: data.rewardType ?? 'shrimp_coin',
        metadata: data.metadata ?? {},
      })
      .onConflictDoNothing()
      .returning()
    return r[0] ?? null
  }

  async createRewardLog(
    data: {
      userId: string
      rewardKey: string
      referenceId?: string | null
      amount: number
      note?: string
      metadata?: Record<string, unknown>
      isRepeatable?: boolean
    },
    tx: DatabaseTransaction,
  ) {
    const r = await tx
      .insert(userRewardLogs)
      .values({
        userId: data.userId,
        rewardKey: data.rewardKey,
        referenceId: data.referenceId ?? null,
        referenceKey: normalizeReferenceKey(data.referenceId),
        amount: data.amount,
        note: data.note,
        metadata: data.metadata ?? {},
        isRepeatable: data.isRepeatable ?? false,
      })
      .onConflictDoNothing()
      .returning()
    return r[0] ?? null
  }

  async rewardTotals(userId: string, rewardKey: string) {
    const r = await this.db
      .select({
        count: sql<number>`count(*)::int`,
        amount: sql<number>`coalesce(sum(${userRewardLogs.amount}),0)`.mapWith(Number),
      })
      .from(userRewardLogs)
      .where(and(eq(userRewardLogs.userId, userId), eq(userRewardLogs.rewardKey, rewardKey)))
    return r[0] ?? { count: 0, amount: 0 }
  }

  async listRewardLogs(userId: string, limit = 50, offset = 0) {
    return this.db
      .select()
      .from(userRewardLogs)
      .where(eq(userRewardLogs.userId, userId))
      .orderBy(desc(userRewardLogs.createdAt), desc(userRewardLogs.id))
      .limit(limit)
      .offset(offset)
  }
}
