import { visibleChannelTopic } from '../channel-visibility'
import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { channelJoinRequests, channelMembers } from '../../../db/schema'

export type ChannelJoinRequestStatus = 'pending' | 'approved' | 'rejected'

export class ChannelJoinRequestDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async findById(id: string) {
    const result = await this.db
      .select()
      .from(channelJoinRequests)
      .where(eq(channelJoinRequests.id, id))
      .limit(1)
    return result[0] ?? null
  }

  async findByChannelAndUser(channelId: string, userId: string) {
    const result = await this.db
      .select()
      .from(channelJoinRequests)
      .where(
        and(eq(channelJoinRequests.channelId, channelId), eq(channelJoinRequests.userId, userId)),
      )
      .limit(1)
    return result[0] ?? null
  }

  async request(channelId: string, userId: string) {
    return this.db.transaction(async (tx) => {
      const [grant] =
        await tx.execute(sql`SELECT m.id FROM channels c JOIN members m ON m.server_id=c.server_id
        WHERE m.user_id=${userId} AND c.id=${channelId} AND c.kind='server' AND ${visibleChannelTopic(sql`c.topic`)}
          AND c.is_private AND NOT c.is_shop_support AND NOT c.is_archived FOR SHARE OF m,c`)
      if (!grant) throw Object.assign(new Error('Channel is unavailable'), { status: 403 })
      const now = new Date()
      const result = await tx
        .insert(channelJoinRequests)
        .values({
          channelId,
          userId,
          status: 'pending',
          requestedAt: now,
          reviewedAt: null,
          reviewedBy: null,
        })
        .onConflictDoUpdate({
          target: [channelJoinRequests.channelId, channelJoinRequests.userId],
          set: {
            // A stale approval must never authorize the next application.
            id: sql`CASE WHEN ${channelJoinRequests.status}='pending' THEN ${channelJoinRequests.id} ELSE gen_random_uuid() END`,
            status: 'pending',
            requestedAt: now,
            reviewedAt: null,
            reviewedBy: null,
          },
        })
        .returning()
      return result[0]!
    })
  }

  async review(
    id: string,
    status: Exclude<ChannelJoinRequestStatus, 'pending'>,
    reviewerId: string,
  ) {
    return this.db.transaction(async (tx) => {
      // Lock live membership while deciding. A demotion, removal or a
      // competing decision cannot grant access via a stale inbox action.
      const [reviewed] = await tx
        .update(channelJoinRequests)
        .set({ status, reviewedAt: new Date(), reviewedBy: reviewerId })
        .where(
          and(
            eq(channelJoinRequests.id, id),
            eq(channelJoinRequests.status, 'pending'),
            sql`EXISTS (
            SELECT 1 FROM channels c
            JOIN members reviewer ON reviewer.server_id=c.server_id AND reviewer.user_id=${reviewerId}
            JOIN members applicant ON applicant.server_id=c.server_id AND applicant.user_id=${channelJoinRequests.userId}
            WHERE c.id=${channelJoinRequests.channelId} AND c.kind='server' AND ${visibleChannelTopic(sql`c.topic`)}
              AND c.is_private AND NOT c.is_shop_support AND NOT c.is_archived AND reviewer.user_id<>applicant.user_id
              AND (reviewer.role IN ('owner','admin') OR EXISTS(
                SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.user_id=reviewer.user_id FOR SHARE))
            FOR SHARE OF c,reviewer,applicant
          )`,
          ),
        )
        .returning()
      if (!reviewed) return null
      if (status === 'approved') {
        await tx
          .insert(channelMembers)
          .values({ channelId: reviewed.channelId, userId: reviewed.userId })
          .onConflictDoNothing()
      }
      return reviewed
    })
  }
}
