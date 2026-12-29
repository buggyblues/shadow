import { hash } from 'bcryptjs'
import { and, eq, gt, isNull, lt, ne } from 'drizzle-orm'
import type { Server } from 'socket.io'
import type { Database } from '../../../db'
import { accountRecovery, users, userSessions, passwordChangeLogs } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { disconnectDevice } from '../sessions'
import { hashToken } from './account-credentials'

type Meta = { ipAddress?: string; userAgent?: string }
type Proof =
  | { kind: 'change'; owner: Owner; sessionId: string }
  | { kind: 'reset'; tokenHash: string }
type Owner = Pick<typeof users.$inferSelect, 'id' | 'email' | 'passwordHash'>

const tag = (owner: Owner) => hashToken(JSON.stringify([owner.id, owner.email, owner.passwordHash]))
const invalid = () =>
  Object.assign(new Error('Password reset link is invalid or expired'), {
    status: 400,
    code: 'PASSWORD_RESET_TOKEN_INVALID',
  })

export class PasswordRecovery {
  constructor(private deps: { db: Database; io: Server }) {}

  async issue(owner: Owner, tokenHash: string, expiresAt: Date) {
    const data = { tokenHash, credentialTag: tag(owner), expiresAt, issuedAt: new Date() }
    await this.deps.db.transaction(async (tx) => {
      const [active] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.id, owner.id),
            eq(users.passwordHash, owner.passwordHash),
            eq(users.email, owner.email),
            isNull(users.suspendedAt),
            eq(users.isBot, false),
          ),
        )
        .for('share')
      if (!active) throw invalid()
      await tx
        .insert(accountRecovery)
        .values({ ...data, userId: owner.id })
        .onConflictDoUpdate({ target: accountRecovery.userId, set: data })
    })
  }

  async discard(tokenHash: string) {
    await this.deps.db.delete(accountRecovery).where(eq(accountRecovery.tokenHash, tokenHash))
  }

  async purge() {
    await this.deps.db.delete(accountRecovery).where(lt(accountRecovery.expiresAt, new Date()))
  }

  async reset(
    tokenHash: string,
    password: string,
    meta?: { ipAddress?: string; userAgent?: string },
  ) {
    if (Buffer.byteLength(password) > 72) throw apiError('PASSWORD_TOO_LONG', 400)
    const [pending] = await this.deps.db
      .select({ userId: accountRecovery.userId })
      .from(accountRecovery)
      .where(
        and(eq(accountRecovery.tokenHash, tokenHash), gt(accountRecovery.expiresAt, new Date())),
      )
    if (!pending) throw invalid()
    return this.rotate(pending.userId, password, { kind: 'reset', tokenHash }, meta)
  }

  change(owner: Owner, password: string, meta: Meta & { sessionId: string }) {
    return this.rotate(
      owner.id,
      password,
      { kind: 'change', owner, sessionId: meta.sessionId },
      meta,
    )
  }

  private async rotate(userId: string, password: string, proof: Proof, meta?: Meta) {
    if (Buffer.byteLength(password) > 72) throw apiError('PASSWORD_TOO_LONG', 400)
    const passwordHash = await hash(password, 12)
    const sessions = await this.deps.db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ id: users.id, passwordHash: users.passwordHash, email: users.email })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.isBot, false), isNull(users.suspendedAt)))
        .for('no key update')
      if (!owner) throw invalid()
      const now = new Date()
      if (proof.kind === 'change') {
        if (owner.passwordHash !== proof.owner.passwordHash) throw apiError('PASSWORD_CHANGED', 409)
        const [current] = await tx
          .select({ id: userSessions.id })
          .from(userSessions)
          .where(
            and(
              eq(userSessions.id, proof.sessionId),
              eq(userSessions.userId, userId),
              isNull(userSessions.revokedAt),
            ),
          )
          .for('update')
        if (!current) throw apiError('SESSION_REVOKED', 401)
        await tx.delete(accountRecovery).where(eq(accountRecovery.userId, userId))
      } else {
        const [consumed] = await tx
          .delete(accountRecovery)
          .where(
            and(
              eq(accountRecovery.userId, owner.id),
              eq(accountRecovery.tokenHash, proof.tokenHash),
              eq(accountRecovery.credentialTag, tag(owner)),
              gt(accountRecovery.expiresAt, now),
            ),
          )
          .returning({ id: accountRecovery.userId })
        if (!consumed) throw invalid()
      }
      await tx.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, owner.id))
      const revoked = await tx
        .update(userSessions)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(userSessions.userId, owner.id),
            isNull(userSessions.revokedAt),
            proof.kind === 'change' ? ne(userSessions.id, proof.sessionId) : undefined,
          ),
        )
        .returning({ id: userSessions.id })
      await tx.insert(passwordChangeLogs).values({
        userId: owner.id,
        success: true,
        ipAddress: meta?.ipAddress?.slice(0, 45),
        userAgent: meta?.userAgent?.slice(0, 512),
      })
      return revoked
    })
    for (const session of sessions) disconnectDevice(this.deps.io, session.id)
    return { success: true }
  }
}
