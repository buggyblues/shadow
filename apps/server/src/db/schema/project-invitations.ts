import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp, unique, index, uniqueIndex } from 'drizzle-orm/pg-core'
import { users } from './users'
import { friendships } from './friendships'

export const projectInvitations = pgTable(
  'project_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectKey: text('project_key').notNull(),
    projectGeneration: text('project_generation').notNull(),
    spaceId: text('space_id'),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    guestId: uuid('guest_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    friendshipId: uuid('friendship_id').references(() => friendships.id, { onDelete: 'set null' }),
    requestId: uuid('request_id').notNull(),
    status: text('status')
      .$type<'pending' | 'accepted' | 'revoked' | 'declined' | 'expired'>()
      .notNull()
      .default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp('expires_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()+interval '7 days'`),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by'),
  },
  (t) => ({
    requests: unique().on(t.ownerId, t.requestId),
    current: uniqueIndex('project_invitation_current')
      .on(t.projectKey, t.projectGeneration, t.ownerId, t.guestId, sql`coalesce(${t.spaceId},'')`)
      .where(sql`${t.status} in ('accepted','pending')`),
    received: index('project_invitation_inbox').on(t.guestId, t.createdAt.desc(), t.id),
    sent: index('project_invitation_sent').on(t.ownerId, t.createdAt.desc(), t.id),
  }),
)
