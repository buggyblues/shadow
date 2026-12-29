import { createDevice, type UserSessionDevice } from '../data/user-session.dao'
import { liveUserSession as live } from '../../../security/human-credential'
import { isPublicAvatar, writeProfile } from '../profile-media'
export { InvalidAvatar, isPublicAvatar } from '../profile-media'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, eq, gt, isNull, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  accountBrowserSessions as browser,
  accountProfiles as profiles,
  userSessions as s,
  users as u,
} from '../../../db/schema'
import { verifyToken } from '../../../lib/jwt'

type Store = Pick<Database, 'select' | 'insert' | 'update'>
export const accountDigest = (value: string) => createHash('sha256').update(value).digest('hex')
export const accountHandle = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{2,31}$/)
export const accountProfilePatch = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    handle: accountHandle.optional(),
    bio: z.string().trim().max(2000).optional(),
    tags: z.array(z.string().trim().min(1).max(48)).max(20).optional(),
    links: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(80),
            url: z
              .string()
              .url()
              .max(2048)
              .refine((v) => {
                try {
                  const url = new URL(v)
                  return (
                    ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
                  )
                } catch {
                  return false
                }
              }),
          })
          .strict(),
      )
      .max(12)
      .optional(),
    avatarUrl: z.string().refine(isPublicAvatar).nullable().optional(),
  })
  .strict()
  .refine((x) => Object.keys(x).length > 0)

export const accountSessionFields = {
  sessionId: s.id,
  userId: u.id,
  username: u.username,
  email: u.email,
  createdAt: s.createdAt,
  expiresAt: browser.expiresAt,
}
export type AccountSession = {
  sessionId: string
  userId: string
  username: string
  email: string
  createdAt: Date
  expiresAt: Date
}

export async function resolveAccount(db: Store, raw: string) {
  if (!/^acc_[a-zA-Z0-9_-]{43}$/.test(raw)) return
  const [row] = await db
    .select(accountSessionFields)
    .from(browser)
    .innerJoin(s, eq(s.id, browser.sessionId))
    .innerJoin(u, eq(u.id, s.userId))
    .where(
      and(
        eq(browser.digest, accountDigest(raw)),
        live,
        gt(browser.expiresAt, sql`clock_timestamp()`),
      ),
    )
  return row
}

export type BrowserLogin = {
  id: string
  passwordHash?: string
  device: UserSessionDevice
}
// Browser-only sign-in creates one opaque device with no reusable refresh or
// access token. A same-site SDK login binds the cookie to its existing device.
export async function openAccount(db: Database, input: string | BrowserLogin, persistent = true) {
  const existing = typeof input === 'string' ? verifyToken(input, 'access') : null
  const sessionId = existing ? existing.sessionId : randomUUID()
  const userId = typeof input === 'string' ? existing!.userId : input.id
  if (!sessionId || (existing && !existing.exp)) throw Error('Login did not issue a user session')
  const raw = 'acc_' + randomBytes(32).toString('base64url')
  const expiresAt = new Date(
    Math.min(
      existing ? existing.exp! * 1000 : Infinity,
      Date.now() + (persistent ? 7 : 1) * 86400000,
    ),
  )
  const digest = accountDigest(raw)
  return db.transaction(async (tx) => {
    if (typeof input === 'string') {
      const [user] = await tx
        .select({ id: u.id })
        .from(s)
        .innerJoin(u, eq(u.id, s.userId))
        .where(and(eq(s.id, sessionId), eq(s.userId, userId), live))
        .for('update', { of: s })
      if (!user) return
    } else {
      await createDevice(
        tx,
        {
          id: sessionId,
          userId,
          refreshTokenHash: accountDigest(randomBytes(32).toString('base64url')),
          credentialExpiresAt: null,
          deviceName: input.device.deviceName?.slice(0, 128),
          userAgent: input.device.userAgent?.slice(0, 512),
          ipAddress: input.device.ipAddress?.slice(0, 64),
        },
        input.passwordHash,
      )
    }
    await tx
      .insert(browser)
      .values({ sessionId, digest, expiresAt })
      .onConflictDoUpdate({ target: browser.sessionId, set: { digest, expiresAt } })
    return { sessionId, userId, expiresAt, raw }
  })
}

export async function creatorProfile(db: Store, filter: SQL) {
  const [row] = await db
    .select({
      id: u.id,
      username: u.username,
      display: u.displayName,
      avatar: u.avatarUrl,
      handle: profiles.handle,
      bio: profiles.bio,
      tags: profiles.tags,
      links: profiles.links,
      createdAt: u.createdAt,
      accountAt: u.updatedAt,
      profileAt: profiles.updatedAt,
    })
    .from(profiles)
    .innerJoin(u, eq(profiles.userId, u.id))
    .where(and(filter, eq(u.isBot, false)))
  if (!row) return
  return {
    id: row.id,
    name: row.display?.trim() || row.username,
    handle: row.handle,
    bio: row.bio,
    tags: row.tags,
    links: row.links,
    avatarUrl: isPublicAvatar(row.avatar) ? row.avatar : null,
    createdAt: row.createdAt.getTime() / 1000,
    updatedAt: Math.max(row.accountAt.getTime(), row.profileAt.getTime()) / 1000,
  }
}
export const accountProfile = (db: Store, userId: string) =>
  creatorProfile(db, eq(profiles.userId, userId))
export async function patchProfile(
  db: Database,
  userId: string,
  patch: z.infer<typeof accountProfilePatch>,
) {
  return db.transaction(async (tx) => {
    const { name, avatarUrl, ...fields } = patch
    if (name !== undefined || avatarUrl !== undefined)
      await writeProfile(tx, userId, { name, avatarUrl })
    await tx
      .update(profiles)
      .set({ ...fields, updatedAt: sql`clock_timestamp()` })
      .where(eq(profiles.userId, userId))
    return accountProfile(tx, userId)
  })
}

export async function revokeAccount(db: Database, userId: string, sessionId: string) {
  const [row] = await db
    .update(s)
    .set({ revokedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(s.id, sessionId), eq(s.userId, userId), isNull(s.revokedAt)))
    .returning({ id: s.id })
  return !!row
}
