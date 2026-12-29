import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { wallets, walletReceipts as queue, walletTransactions as entries } from '../../../db/schema'
import { mailAvailable, sendMail } from '../../../infrastructure/mail'
import { apiError } from '../../../lib/api-error'
import type { MailboxService } from '../../identity/services/mailbox.service'

const leaseMs = 120000
const maxAttempts = 5
const due = (at: Date) =>
  and(inArray(queue.state, ['pending', 'sending']), lte(queue.nextAttemptAt, at))

export function retryDelayMs(attempt: number) {
  return Math.min(3600, 60 * 2 ** Math.max(0, attempt - 1)) * 1000
}

export class ReceiptsService {
  constructor(private deps: { db: Database; mailboxService: MailboxService }) {}

  async receipt(userId: string, id: string) {
    const [receipt] = await this.deps.db
      .select({
        transactionId: entries.id,
        type: entries.type,
        amount: entries.amount,
        currency: entries.currency,
        referenceId: entries.referenceId,
        referenceType: entries.referenceType,
        createdAt: entries.createdAt,
        delivery: queue.state,
        sentAt: queue.sentAt,
      })
      .from(entries)
      .innerJoin(wallets, eq(entries.walletId, wallets.id))
      .leftJoin(queue, and(eq(queue.transactionId, entries.id), eq(queue.userId, wallets.userId)))
      .where(and(eq(entries.id, id), eq(wallets.userId, userId)))
    if (!receipt) throw apiError('RECEIPT_NOT_FOUND', 404)
    return { ...receipt, delivery: receipt.delivery ?? 'none' }
  }

  async summary() {
    return this.deps.db
      .select({
        state: queue.state,
        count: sql<number>`count(*)::int`,
        oldest: sql<string>`min(${queue.createdAt})::text`,
      })
      .from(queue)
      .groupBy(queue.state)
      .orderBy(queue.state)
  }

  async retry(userId: string, id: string) {
    if (!mailAvailable()) throw apiError('EMAIL_DELIVERY_NOT_CONFIGURED', 503)
    const item = await this.receipt(userId, id)
    if (item.delivery !== 'failed') throw apiError('RECEIPT_NOT_RETRYABLE', 409)
    const [row] = await this.deps.db
      .select()
      .from(queue)
      .where(and(eq(queue.userId, userId), eq(queue.transactionId, id)))
    if (!row || !(await this.deps.mailboxService.destination(userId, row.consentId)))
      throw apiError('VERIFIED_EMAIL_REQUIRED', 409)
    const [updated] = await this.deps.db
      .update(queue)
      .set({ state: 'pending', attempts: 0, nextAttemptAt: new Date(), failureCode: null })
      .where(and(eq(queue.id, row.id), eq(queue.state, 'failed')))
      .returning({ id: queue.id })
    if (!updated) throw apiError('RECEIPT_NOT_RETRYABLE', 409)
    return this.receipt(userId, id)
  }

  private async claim() {
    return this.deps.db.transaction(async (tx) => {
      const now = new Date()
      const [row] = await tx
        .select()
        .from(queue)
        .where(due(now))
        .orderBy(asc(queue.nextAttemptAt), asc(queue.id))
        .limit(1)
        .for('update', { skipLocked: true })
      if (!row) return
      const leaseId = randomUUID()
      await tx
        .update(queue)
        .set({
          state: 'sending',
          nextAttemptAt: new Date(now.getTime() + leaseMs),
          leaseId,
          attempts: row.attempts + 1,
        })
        .where(eq(queue.id, row.id))
      return { ...row, leaseId, attempts: row.attempts + 1 }
    })
  }

  async deliverDue(limit = 32) {
    const result = { sent: 0, skipped: 0, failed: 0, pending: 0 }
    if (!mailAvailable()) return result
    for (let i = 0; i < limit; i++) {
      const row = await this.claim()
      if (!row) break
      const lease = and(
        eq(queue.id, row.id),
        eq(queue.leaseId, row.leaseId),
        eq(queue.state, 'sending'),
      )
      let state: keyof typeof result = 'sent'
      try {
        const receipt = await this.receipt(row.userId, row.transactionId)
        const destination = await this.deps.mailboxService.destination(row.userId, row.consentId)
        if (!destination) state = 'skipped'
        else
          await sendMail(
            destination,
            {
              subject: 'Ninoid transaction receipt · 交易回执',
              text: [
                'Ninoid · ' + receipt.type,
                'Amount / 金额  ' + receipt.amount + ' ' + receipt.currency,
                'Reference / 流水号  ' + receipt.transactionId,
                'UTC  ' + receipt.createdAt.toISOString(),
                'You can stop receipt emails in account preferences. 可在账号偏好中关闭交易回执。',
              ].join('\n'),
            },
            'receipt-' + row.id,
          )
      } catch {
        state = row.attempts >= maxAttempts ? 'failed' : 'pending'
      }
      const error = state === 'failed' || state === 'pending'
      const [finished] = await this.deps.db
        .update(queue)
        .set({
          state,
          leaseId: null,
          sentAt: state === 'sent' ? new Date() : null,
          failureCode: error ? 'RECEIPT_DELIVERY_FAILED' : null,
          nextAttemptAt: new Date(Date.now() + retryDelayMs(row.attempts)),
        })
        .where(lease)
        .returning({ id: queue.id })
      if (finished) result[state]++
    }
    return result
  }
}
