import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { and, isNull, inArray, eq, lt } from 'drizzle-orm'
import type { Database, DatabaseExecutor, DatabaseTransaction } from '../../../db'
import {
  accountMailboxes as mailboxes,
  emailChallenges as challenges,
  users,
} from '../../../db/schema'
import { mailAvailable, sendMail } from '../../../infrastructure/mail'
import { apiError } from '../../../lib/api-error'

const lifetime = 600
const attempts = 5
const cooldown = 60

function proof(...values: string[]) {
  const key = process.env.SHADOW_EMAIL_SECRET || process.env.JWT_SECRET
  if (!key) throw apiError('EMAIL_DELIVERY_NOT_CONFIGURED', 503)
  return createHmac('sha256', key)
    .update(JSON.stringify(['email-proof-v1', ...values]))
    .digest('hex')
}
const subject = (purpose: string, email: string) => proof('subject', purpose, email)

export async function revokeEmailChallenges(
  tx: DatabaseTransaction,
  userId: string,
  email: string,
) {
  await tx
    .delete(challenges)
    .where(inArray(challenges.subjectHash, [subject('login', email), subject(userId, email)]))
}

export async function verifiedAddress(db: DatabaseExecutor, userId: string) {
  const [row] = await db
    .select({
      address: mailboxes.address,
      verifiedAt: mailboxes.verifiedAt,
      receiptEmail: mailboxes.receiptEmail,
      consentId: mailboxes.consentId,
    })
    .from(mailboxes)
    .innerJoin(users, eq(users.id, mailboxes.userId))
    .where(and(eq(mailboxes.userId, userId), eq(users.email, mailboxes.address)))
  return row ?? null
}

async function record(tx: DatabaseTransaction, userId: string, email: string) {
  const [owner] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, userId),
        eq(users.email, email),
        eq(users.isBot, false),
        isNull(users.suspendedAt),
      ),
    )
    .for('no key update')
  if (!owner) throw apiError('MAILBOX_CHANGED', 409)
  // A fresh proof of the same address must not re-enable receipt delivery.
  await tx
    .insert(mailboxes)
    .values({ userId, address: email, verifiedAt: new Date() })
    .onConflictDoNothing()
}

export class MailboxService {
  constructor(private deps: { db: Database }) {}

  async state(userId: string) {
    const [row] = await this.deps.db
      .select({
        email: users.email,
        verifiedAt: mailboxes.verifiedAt,
        receiptEmail: mailboxes.receiptEmail,
      })
      .from(users)
      .leftJoin(mailboxes, and(eq(users.id, mailboxes.userId), eq(users.email, mailboxes.address)))
      .where(and(eq(users.id, userId), eq(users.isBot, false), isNull(users.suspendedAt)))
    if (!row) throw apiError('ACCOUNT_NOT_FOUND', 404)
    return {
      email: row.email,
      verified: !!row.verifiedAt,
      verifiedAt: row.verifiedAt,
      receiptEmail: row.receiptEmail ?? false,
      deliveryAvailable: mailAvailable(),
    }
  }

  async issue(purpose: string, email: string, deliver: (code: string) => Promise<void>) {
    const code = String(randomInt(100000, 1000000))
    const issuedAt = new Date()
    const challengeId = randomUUID()
    const values = {
      challengeId,
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + lifetime * 1000),
      attempts: 0,
      consumedAt: null,
      digest: proof(challengeId, purpose, email, code),
    }
    const [created] = await this.deps.db
      .insert(challenges)
      .values({ subjectHash: subject(purpose, email), ...values })
      .onConflictDoUpdate({
        target: challenges.subjectHash,
        set: values,
        setWhere: lt(challenges.issuedAt, new Date(issuedAt.getTime() - cooldown * 1000)),
      })
      .returning({ id: challenges.challengeId })
    if (!created) throw apiError('VERIFICATION_RESEND_LIMIT', 429)
    try {
      await deliver(code)
    } catch (error) {
      await this.deps.db.delete(challenges).where(eq(challenges.challengeId, challengeId))
      throw error
    }
    return { ok: true, expiresIn: lifetime, retryAfter: cooldown }
  }

  async consume(purpose: string, email: string, code: string) {
    // Failed attempts must commit even though the caller receives an error.
    const failure = await this.deps.db.transaction(async (tx) => {
      const key = subject(purpose, email)
      const [row] = await tx
        .select()
        .from(challenges)
        .where(eq(challenges.subjectHash, key))
        .for('update')
      const now = new Date()
      if (!row || row.consumedAt || row.expiresAt <= now)
        return apiError('VERIFICATION_CODE_EXPIRED', 400)
      if (row.attempts >= attempts) return apiError('TOO_MANY_VERIFICATION_ATTEMPTS', 429)
      const digest = proof(row.challengeId, purpose, email, code)
      if (!timingSafeEqual(Buffer.from(digest), Buffer.from(row.digest))) {
        await tx
          .update(challenges)
          .set({ attempts: row.attempts + 1 })
          .where(eq(challenges.subjectHash, key))
        return apiError('INVALID_VERIFICATION_CODE', 400)
      }
      await tx.update(challenges).set({ consumedAt: now }).where(eq(challenges.subjectHash, key))
      if (purpose !== 'login') await record(tx, purpose, email)
      return null
    })
    if (failure) throw failure
  }

  async recordLogin(userId: string, email: string) {
    await this.deps.db.transaction((tx) => record(tx, userId, email))
  }

  async start(userId: string, locale?: string) {
    const { email, verified, deliveryAvailable } = await this.state(userId)
    if (verified) throw apiError('MAILBOX_ALREADY_VERIFIED', 409)
    if (!deliveryAvailable) throw apiError('EMAIL_DELIVERY_NOT_CONFIGURED', 503)
    const zh = locale?.startsWith('zh')
    return this.issue(userId, email, (code) =>
      sendMail(email, {
        subject: zh ? '验证 Ninoid 账号邮箱' : 'Verify your Ninoid account email',
        text: zh
          ? '验证码为 ' + code + '，10 分钟内有效。请勿转发。'
          : 'Your verification code is ' + code + '. It expires in 10 minutes. Keep it private.',
      }),
    )
  }

  async verify(userId: string, code: string) {
    const { email } = await this.state(userId)
    await this.consume(userId, email, code)
    return this.state(userId)
  }

  async preferences(userId: string, receiptEmail: boolean) {
    if (receiptEmail && !mailAvailable()) throw apiError('EMAIL_DELIVERY_NOT_CONFIGURED', 503)
    await this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.userId, userId))
        .for('update')
      if (!row || !(await verifiedAddress(tx, userId)))
        throw apiError('VERIFIED_EMAIL_REQUIRED', 409)
      if (row.receiptEmail !== receiptEmail) {
        await tx
          .update(mailboxes)
          .set({ receiptEmail, consentId: randomUUID(), updatedAt: new Date() })
          .where(eq(mailboxes.userId, userId))
      }
    })
    return this.state(userId)
  }

  async destination(userId: string, consentId: string) {
    const row = await verifiedAddress(this.deps.db, userId)
    return row?.receiptEmail && row.consentId === consentId ? row.address : null
  }
  async purge() {
    await this.deps.db
      .delete(challenges)
      .where(lt(challenges.expiresAt, new Date(Date.now() - 86400000)))
  }
}
