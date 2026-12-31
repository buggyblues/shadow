import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { grantSpaceMembership } from './space-membership'
import { serverJoinRequests } from '../../../db/schema'

export type ServerJoinRequestStatus = 'pending' | 'approved' | 'rejected'

export class ServerJoinRequestDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async findById(id: string) {
    const result = await this.db
      .select()
      .from(serverJoinRequests)
      .where(eq(serverJoinRequests.id, id))
      .limit(1)
    return result[0] ?? null
  }

  async findByServerAndUser(serverId: string, userId: string) {
    const result = await this.db
      .select()
      .from(serverJoinRequests)
      .where(and(eq(serverJoinRequests.serverId, serverId), eq(serverJoinRequests.userId, userId)))
      .limit(1)
    return result[0] ?? null
  }

  async request(serverId: string, userId: string) {
    const now = new Date()
    const result = await this.db
      .insert(serverJoinRequests)
      .values({
        serverId,
        userId,
        status: 'pending',
        requestedAt: now,
        reviewedAt: null,
        reviewedBy: null,
      })
      .onConflictDoUpdate({
        target: [serverJoinRequests.serverId, serverJoinRequests.userId],
        set: {
          // A stale approval must never authorize the next application.
          id: sql`CASE WHEN ${serverJoinRequests.status}='pending' THEN ${serverJoinRequests.id} ELSE gen_random_uuid() END`,
          status: 'pending',
          requestedAt: now,
          reviewedAt: null,
          reviewedBy: null,
        },
      })
      .returning()
    return result[0]!
  }

  async review(
    id: string,
    status: Exclude<ServerJoinRequestStatus, 'pending'>,
    reviewerId: string,
  ) {
    // A receipt becomes visible only at commit, together with membership.
    return this.db.transaction(async (tx) => {
      const [reviewed] = await tx
        .update(serverJoinRequests)
        .set({ status, reviewedAt: new Date(), reviewedBy: reviewerId })
        .where(
          and(
            eq(serverJoinRequests.id, id),
            eq(serverJoinRequests.status, 'pending'),
            sql`EXISTS (
            SELECT 1 FROM members m
            WHERE m.server_id=${serverJoinRequests.serverId} AND m.user_id=${reviewerId}
              AND m.role IN ('owner','admin') AND m.user_id<>${serverJoinRequests.userId}
            FOR SHARE
          )`,
          ),
        )
        .returning()
      if (!reviewed) return null
      if (status === 'approved') {
        await grantSpaceMembership(tx, reviewed.serverId, reviewed.userId)
      }
      return reviewed
    })
  }
}
