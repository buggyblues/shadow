import { and, eq, isNull, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../../db'
import {
  accessTickets,
  accountRecovery,
  agentCredentials,
  agents,
  agentTriggers,
  apiTokens,
  applicationSessions,
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthConsents,
  oauthRefreshTokens,
  paidFileGrants,
  userSessions,
  users,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { revokeEmailChallenges } from './mailbox.service'

// The operator transaction holds a write lock on this human account.
// Never delete profile, commerce, job, workspace or conversation records.
export async function setAccountAccess(tx: DatabaseTransaction, userId: string, suspend: boolean) {
  const [user] = await tx
    .update(users)
    .set({
      delegationsRevokedAt: sql`clock_timestamp()`,
      suspendedAt: suspend ? sql`clock_timestamp()` : null,
      ...(suspend ? { status: 'offline' as const } : {}),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(and(eq(users.id, userId), eq(users.isBot, false), eq(users.isAdmin, false)))
    .returning({ email: users.email })
  if (!user) throw apiError('PROTECTED_ACCOUNT', 403)
  // Clear one-time proofs on both transitions. A proof requested while
  // suspended cannot be spent immediately after restoration.
  await tx.delete(accountRecovery).where(eq(accountRecovery.userId, userId))
  await revokeEmailChallenges(tx, userId, user.email)
  await tx
    .update(paidFileGrants)
    .set({ status: 'revoked', revokedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(paidFileGrants.userId, userId), eq(paidFileGrants.status, 'active')))
  if (!suspend) return { devices: [], bots: [] }
  const devices = await tx
    .update(userSessions)
    .set({ revokedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)))
    .returning({ id: userSessions.id })
  await tx.update(apiTokens).set({ revoked: true }).where(eq(apiTokens.userId, userId))
  await tx.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.userId, userId))
  await tx.delete(oauthRefreshTokens).where(eq(oauthRefreshTokens.userId, userId))
  await tx.delete(oauthAccessTokens).where(eq(oauthAccessTokens.userId, userId))
  await tx.delete(oauthConsents).where(eq(oauthConsents.userId, userId))
  await tx.delete(accessTickets).where(eq(accessTickets.userId, userId))
  await tx
    .update(applicationSessions)
    .set({ revokedAt: sql`clock_timestamp()` })
    .where(and(eq(applicationSessions.userId, userId), isNull(applicationSessions.revokedAt)))
  // Preserve user configuration. Only an explicit rotation may rearm a webhook.
  await tx
    .update(agentTriggers)
    .set({
      active: false,
      secretDigest: 'revoked',
      issue: 'rotation_required',
      version: sql`${agentTriggers.version}+1`,
    })
    .where(and(eq(agentTriggers.userId, userId), eq(agentTriggers.kind, 'webhook')))
  const bots = await tx.select({ id: agents.userId }).from(agents).where(eq(agents.ownerId, userId))
  await tx.delete(agentCredentials).where(eq(agentCredentials.ownerId, userId))
  return { devices, bots }
}
