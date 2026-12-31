import { sql } from 'drizzle-orm'
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { userSessions } from './user-sessions'
import { users } from './users'

const time = (name: string) => timestamp(name, { withTimezone: true })

export const accountBrowserSessions = pgTable(
  'account_browser_sessions',
  {
    sessionId: uuid('session_id')
      .primaryKey()
      .references(() => userSessions.id, { onDelete: 'cascade' }),
    digest: text('digest').notNull().unique(),
    expiresAt: time('expires_at').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [index('account_browser_expiry').on(t.expiresAt)],
)
export const accountProfiles = pgTable('account_profiles', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  actorId: text('actor_id').generatedAlwaysAs(sql`user_id::text`).unique(),
  role: text('role', { enum: ['member', 'curator', 'admin'] })
    .notNull()
    .default('member'),
  handle: text('handle').notNull().unique(),
  bio: text('bio').notNull().default(''),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  links: jsonb('links').$type<{ url: string; label: string }[]>().notNull().default([]),
  updatedAt: time('updated_at').notNull().defaultNow(),
})

export const accountSignInChallenges = pgTable(
  'account_signin_challenges',
  {
    digest: text('digest').primaryKey(),
    purpose: text('purpose').notNull(),
    sealed: text('sealed').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [
    index('account_signin_expiry').on(t.expiresAt),
    index('account_signin_purpose').on(t.purpose, t.expiresAt),
  ],
)

export const accountAvatars = pgTable(
  'account_avatars',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    contentRef: text('content_ref').notNull(),
    legacySubject: uuid('legacy_subject'),
    legacySource: text('legacy_source', { enum: ['user', 'space'] }),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('account_avatar_owner').on(t.userId),
    index('account_avatar_ref').using('hash', t.contentRef),
    check(
      'account_avatars_origin',
      sql`(${t.legacySubject} is null) = (${t.legacySource} is null)`,
    ),
    check('account_avatars_legacy_source_check', sql`${t.legacySource} in ('user','space')`),
  ],
)
