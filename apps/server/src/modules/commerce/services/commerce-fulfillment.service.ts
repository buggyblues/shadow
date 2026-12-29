import type { DeliveryPolicyService } from './delivery-policy.service'
import { and, asc, eq, inArray, sql, isNull, or, lte, lt } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { Server as SocketIOServer } from 'socket.io'
import type { WorkspaceNodeDao } from '../../storage/data/workspace-node.dao'
import type { Database, DatabaseTransaction as Tx } from '../../../db'
import {
  commerceDeliverables,
  commerceFulfillmentJobs,
  commerceFulfillmentRecords,
} from '../../../db/schema'
import type { CommunityAssetService } from '../../community/services/community-asset.service'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { MessageService } from '../../messaging/message-service'

type FulfillmentJob = typeof commerceFulfillmentJobs.$inferSelect
type CommerceDeliverable = typeof commerceDeliverables.$inferSelect
type FulfillmentResult = {
  resultType: string
  resultId: string | null
  resultMessageId: string | null
}

const maxAttempts = 5
function due(now: Date) {
  const q = commerceFulfillmentJobs
  // Do not replay legacy jobs with unknown side effects.
  return and(
    sql`${q.metadata}->>'deliveryVersion'='1'`,
    inArray(q.status, ['pending', 'failed']),
    lt(q.attempts, maxAttempts),
    or(isNull(q.nextRunAt), lte(q.nextRunAt, now)),
  )
}

function errorCode(err: unknown) {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code
  }
  return 'COMMERCE_FULFILLMENT_FAILED'
}

function textFromMetadata(metadata: Record<string, unknown> | null, key: string) {
  const value = metadata?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function positiveIntegerFromMetadata(metadata: Record<string, unknown>, key: string) {
  const value = metadata[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

export class CommerceFulfillmentService {
  constructor(
    private deps: {
      db: Database
      deliveryPolicyService: DeliveryPolicyService
      messageService: MessageService
      communityAssetService: CommunityAssetService
      ledgerService: LedgerService
      workspaceNodeDao: WorkspaceNodeDao
      io?: SocketIOServer
    },
  ) {}

  private get db() {
    return this.deps.db
  }

  private emit(room: string, event: string, payload: unknown) {
    try {
      this.deps.io?.to(room).emit(event, payload)
    } catch {
      /* io is not registered in some focused service tests */
    }
  }

  private requireDestination(job: FulfillmentJob) {
    if (!job.destinationKind || !job.destinationId) {
      throw Object.assign(new Error('Destination required'), {
        code: 'COMMERCE_FULFILLMENT_DESTINATION_REQUIRED',
      })
    }
    return { kind: job.destinationKind, id: job.destinationId }
  }

  private async sendFulfillmentMessage(
    tx: Tx,
    job: FulfillmentJob,
    senderId: string,
    content: string,
    metadata?: Record<string, unknown>,
  ) {
    const destination = this.requireDestination(job)
    if (destination.kind !== 'channel') {
      throw Object.assign(new Error('Direct message fulfillment destinations must use channel'), {
        code: 'COMMERCE_DM_DESTINATION_REMOVED',
      })
    }
    const message = await this.deps.messageService.recordDelivery(tx, destination.id, senderId, {
      content,
      metadata,
    })
    return message.id
  }

  private async fulfillPaidFileMessage(
    tx: Tx,
    job: FulfillmentJob,
    deliverable: CommerceDeliverable,
    metadata: Record<string, unknown>,
    senderId: string,
    content: string,
  ): Promise<FulfillmentResult> {
    const file = await this.deps.workspaceNodeDao.findById(deliverable.resourceId, tx)
    if (!file || file.kind !== 'file') {
      throw Object.assign(new Error('Paid file unavailable'), {
        code: 'PAID_FILE_NOT_FOUND',
      })
    }

    const card = {
      id: nanoid(12),
      kind: 'paid_file' as const,
      fileId: file.id,
      entitlementId: job.entitlementId,
      deliverableId: deliverable.id,
      snapshot: {
        name: file.name,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        previewUrl: file.previewUrl,
        summary: textFromMetadata(metadata, 'summary') ?? null,
      },
      action: { mode: 'open_paid_file' as const },
    }
    const resultMessageId = await this.sendFulfillmentMessage(tx, job, senderId, content, {
      cards: [card],
      commerceFulfillment: { jobId: job.id, deliverableId: deliverable.id },
    })
    return { resultType: 'message', resultId: resultMessageId, resultMessageId }
  }

  private async fulfillTextMessage(
    tx: Tx,
    job: FulfillmentJob,
    deliverable: CommerceDeliverable,
    senderId: string,
    content: string,
  ): Promise<FulfillmentResult> {
    const resultMessageId = await this.sendFulfillmentMessage(tx, job, senderId, content, {
      commerceFulfillment: { jobId: job.id, deliverableId: deliverable.id },
    })
    return { resultType: 'message', resultId: resultMessageId, resultMessageId }
  }

  private async fulfillCommunityAsset(
    tx: Tx,
    job: FulfillmentJob,
    deliverable: CommerceDeliverable,
    idempotencyKey: string,
  ): Promise<FulfillmentResult> {
    const grant = await this.deps.communityAssetService.grantToUser(
      {
        actor: {
          kind: 'system',
          service: 'commerce-fulfillment',
          capabilities: ['economy:assets:write'],
        },
        ownerUserId: job.buyerId,
        definitionId: deliverable.resourceId,
        sourceKind: 'commerce_fulfillment',
        sourceId: job.id,
        idempotencyKey,
        metadata: { offerDeliverableId: deliverable.id, orderId: job.orderId },
      },
      tx,
    )
    return { resultType: 'community_asset_grant', resultId: grant.id, resultMessageId: null }
  }

  private async fulfillCurrencyReward(
    tx: Tx,
    job: FulfillmentJob,
    metadata: Record<string, unknown>,
  ): Promise<FulfillmentResult> {
    const amount = positiveIntegerFromMetadata(metadata, 'amount')
    if (amount <= 0) {
      throw Object.assign(new Error('Currency deliverable amount invalid'), {
        code: 'COMMERCE_CURRENCY_DELIVERABLE_INVALID',
      })
    }
    await this.deps.ledgerService.credit(
      {
        userId: job.buyerId,
        amount,
        type: 'reward',
        referenceId: job.id,
        referenceType: 'commerce_fulfillment',
        note: '商品交付奖励',
      },
      tx,
    )
    return { resultType: 'currency', resultId: job.id, resultMessageId: null }
  }

  private async fulfillDeliverable(
    tx: Tx,
    job: FulfillmentJob,
    deliverable: CommerceDeliverable,
    idempotencyKey: string,
  ): Promise<FulfillmentResult> {
    const metadata = (deliverable.metadata ?? {}) as Record<string, unknown>
    const senderId = job.senderBotUserId ?? deliverable.senderBotUserId
    if (['message', 'external', 'paid_file'].includes(deliverable.kind) && !senderId)
      throw new Error('Missing service sender')
    const content = textFromMetadata(metadata, 'message') ?? '\u200B'

    switch (deliverable.kind) {
      case 'paid_file':
        return this.fulfillPaidFileMessage(tx, job, deliverable, metadata, senderId!, content)
      case 'message':
      case 'external':
        return this.fulfillTextMessage(tx, job, deliverable, senderId!, content)
      case 'community_asset':
        return this.fulfillCommunityAsset(tx, job, deliverable, idempotencyKey)
      case 'currency':
        return this.fulfillCurrencyReward(tx, job, metadata)
      default:
        return { resultType: 'entitlement', resultId: job.entitlementId, resultMessageId: null }
    }
  }

  private async deliver(tx: Tx, job: FulfillmentJob) {
    const [delivery] = job.deliverableId
      ? await tx
          .select()
          .from(commerceDeliverables)
          .where(eq(commerceDeliverables.id, job.deliverableId))
          .limit(1)
          .for('share')
      : []
    if (!delivery || delivery.status !== 'active')
      throw Object.assign(new Error('Delivery unavailable'), {
        code: 'COMMERCE_DELIVERABLE_UNAVAILABLE',
      })
    const key = [job.id, delivery.id, job.buyerId].join(':')
    const [prior] = await tx
      .select()
      .from(commerceFulfillmentRecords)
      .where(eq(commerceFulfillmentRecords.idempotencyKey, key))
      .limit(1)
    if (prior?.status === 'succeeded')
      return { messageId: prior.resultType === 'message' ? prior.resultId : null, notify: false }
    await this.deps.deliveryPolicyService.job(tx, job, delivery)
    const result = await this.fulfillDeliverable(tx, job, delivery, key)
    await tx.insert(commerceFulfillmentRecords).values({
      jobId: job.id,
      orderId: job.orderId,
      deliverableId: delivery.id,
      recipientUserId: job.buyerId,
      idempotencyKey: key,
      resultType: result.resultType,
      resultId: result.resultId,
      status: 'succeeded',
    })
    return { messageId: result.resultMessageId, notify: true }
  }

  async processJob(jobId: string) {
    const queue = commerceFulfillmentJobs
    const result = await this.db.transaction(async (tx) => {
      // The claim, receipt, final state and delivery share one commit. A
      // terminated process therefore leaves a pending job, never a partial send.
      const [job] = await tx
        .update(queue)
        .set({ status: 'sending', attempts: sql`${queue.attempts}+1`, updatedAt: new Date() })
        .where(and(eq(queue.id, jobId), due(new Date())))
        .returning()
      if (!job) {
        const [current] = await tx.select().from(queue).where(eq(queue.id, jobId)).limit(1)
        return { row: current, notify: false }
      }
      try {
        const delivery = await tx.transaction((sp) => this.deliver(sp, job))
        const [row] = await tx
          .update(queue)
          .set({
            status: 'sent',
            resultMessageId: delivery.messageId,
            lastErrorCode: null,
            nextRunAt: null,
            updatedAt: new Date(),
          })
          .where(eq(queue.id, job.id))
          .returning()
        return { row, notify: delivery.notify }
      } catch (err) {
        const code = errorCode(err)
        const cancelled = code === 'DELIVERY_ORDER_INACTIVE' || code === 'DELIVERY_GRANT_INACTIVE'
        const retry = !cancelled && job.attempts < maxAttempts
        const [row] = await tx
          .update(queue)
          .set({
            status: cancelled ? 'cancelled' : 'failed',
            lastErrorCode: /^[A-Z][A-Z0-9_]{1,80}$/.test(code)
              ? code
              : 'COMMERCE_FULFILLMENT_FAILED',
            nextRunAt: retry ? new Date(Date.now() + 60000 * 2 ** (job.attempts - 1)) : null,
            updatedAt: new Date(),
          })
          .where(eq(queue.id, job.id))
          .returning()
        return { row, notify: false }
      }
    })
    const row = result.row
    if (result.notify && row?.destinationId && row.resultMessageId) {
      const message = await this.deps.messageService.getById(row.resultMessageId).catch(() => null)
      if (message) this.emit('channel:' + row.destinationId, 'message:new', message)
    }
    return row ?? null
  }

  async processDue(limit = 32) {
    const jobs = await this.db
      .select({ id: commerceFulfillmentJobs.id })
      .from(commerceFulfillmentJobs)
      .where(due(new Date()))
      .orderBy(asc(commerceFulfillmentJobs.createdAt), asc(commerceFulfillmentJobs.id))
      .limit(limit)
    const rows = await this.processJobs(jobs.map((job) => job.id))
    return { processed: rows.length, failed: rows.filter((row) => row?.status === 'failed').length }
  }

  async processJobs(jobIds: string[]) {
    const results = []
    for (const jobId of jobIds) {
      results.push(await this.processJob(jobId))
    }
    return results.filter(Boolean)
  }
}
