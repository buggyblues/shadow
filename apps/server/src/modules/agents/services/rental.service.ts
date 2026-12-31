import type { Server as SocketIOServer } from 'socket.io'
import type { Database, DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import { requireEconomyActivity } from '../../../security/economy-account'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { ServerDao } from '../../community/data/server.dao'
import type { AgentDao } from '../data/agent.dao'
import type { AgentListingDao } from '../data/agent-listing.dao'
import type {
  RentalContractDao,
  RentalUsageDao,
  RentalViolationDao,
} from '../data/rental-contract.dao'
import type { ListingCreate, ListingUpdate } from '../validation/rental.schema'
import { getBotMode } from './bot-access'
import { requireRentalAccounts } from './rental-accounts'
import { billRental, dailyChargeDue } from './rental-billing'
import { quoteRental, rentalFee } from './rental-pricing'
import { type SignRentalInput, signRental } from './rental-signing'
import {
  recordAgentReport,
  reviewAgentReport,
  type UsageDecision,
  type UsageReport,
} from './rental-usage'

/* ──────────────── Rental Contract State Machine ──────────────── */

const CONTRACT_STATE_TRANSITIONS: Record<string, string[]> = {
  pending: ['active', 'cancelled'],
  active: ['completed', 'violated', 'disputed'],
  completed: [],
  cancelled: [],
  violated: ['completed'],
  disputed: ['completed', 'violated'],
}

export type RentalDeps = {
  economyIdempotencyService: EconomyIdempotencyService
  db: Database
  agentListingDao: AgentListingDao
  rentalContractDao: RentalContractDao
  rentalUsageDao: RentalUsageDao
  rentalViolationDao: RentalViolationDao
  ledgerService: LedgerService
  agentDao: AgentDao
  serverDao: ServerDao
  io: SocketIOServer
}

/**
 * RentalService — orchestrates the P2P Bot rental lifecycle.
 * Handles listings, contract signing, usage tracking, pricing, and violations.
 */
export class RentalService {
  constructor(private deps: RentalDeps) {}

  private async validateListing(
    tx: DatabaseTransaction,
    ownerId: string,
    botId: string | null | undefined,
    publish: boolean,
  ) {
    if (botId) {
      const agent = await this.deps.agentDao.lockById(botId, tx)
      if (!agent || agent.ownerId !== ownerId)
        throw Object.assign(new Error('Bot does not belong to listing owner'), { status: 403 })
      if (getBotMode(agent.config) !== 'shareable')
        throw Object.assign(new Error('Private Bot cannot be listed or rented'), { status: 400 })
    } else if (publish) throw apiError('RENTAL_BOT_REQUIRED', 400)
    if (publish) await requireEconomyActivity(tx, ownerId)
  }

  private notifyAgentAccessChanged(botUserId: string, botId: string) {
    this.deps.io.to(`user:${botUserId}`).emit('bot:policy-changed', { botId })
  }

  private async deactivateTenantServerAccess(
    contract: Awaited<ReturnType<RentalContractDao['findById']>>,
  ) {
    if (!contract) return
    // A new listing may now reference another bot. Never revoke that
    // Bot, the owner's own access, or a different tenant's authorization.
    const snapshotId = contract.listingSnapshot?.botId
    const botId =
      typeof snapshotId === 'string'
        ? snapshotId
        : (await this.deps.agentListingDao.findById(contract.listingId))?.botId
    if (!botId) return
    const bot = await this.deps.agentDao.findById(botId)
    if (!bot || bot.ownerId !== contract.ownerId) return
    try {
      const tenantServers = await this.deps.serverDao.findByUserId(contract.tenantId)
      for (const entry of tenantServers) {
        const serverId = entry.server.id
        const removed = await this.deps.db.transaction(async (tx) => {
          // Signing takes this same lock before creating a contract.
          const current = await this.deps.agentDao.lockById(bot.id, tx)
          if (current?.ownerId !== bot.ownerId || current.userId !== bot.userId) return []
          if (!(await this.deps.serverDao.getMember(serverId, bot.userId, tx))) return []
          if (await this.deps.serverDao.getMember(serverId, bot.ownerId, tx)) return []
          const active = await this.deps.rentalContractDao.findActiveByAgentId(bot.id, tx)
          for (const { tenantId } of active) {
            if (await this.deps.serverDao.getMember(serverId, tenantId, tx)) return []
          }
          return this.deps.serverDao.removeMember(serverId, bot.userId, tx)
        })
        for (const channel of removed)
          this.deps.io
            .to(`user:${bot.userId}`)
            .emit('channel:member-removed', { channelId: channel.id, serverId })
      }
    } finally {
      this.notifyAgentAccessChanged(bot.userId, botId)
    }
  }

  async createListing(ownerId: string, data: ListingCreate) {
    const availableFrom = data.availableFrom ? new Date(data.availableFrom) : null
    const availableUntil = data.availableUntil ? new Date(data.availableUntil) : null
    if (availableFrom && availableUntil && availableFrom >= availableUntil)
      throw apiError('RENTAL_WINDOW_INVALID', 400)
    return this.deps.db.transaction(async (tx) => {
      await this.validateListing(tx, ownerId, data.botId, data.listingStatus === 'active')
      return this.deps.agentListingDao.create(
        {
          ...data,
          ownerId,
          availableFrom,
          availableUntil,
        },
        tx,
      )
    })
  }

  async updateListing(id: string, ownerId: string, data: ListingUpdate) {
    return this.deps.db.transaction(async (tx) => {
      const listing = await this.deps.agentListingDao.lockById(id, tx)
      if (!listing) throw apiError('RENTAL_LISTING_NOT_FOUND', 404)
      if (listing.ownerId !== ownerId) throw apiError('RENTAL_NOT_OWNER', 403)
      const isRented = !!(await this.deps.rentalContractDao.findActiveByListingId(id, tx))
      if (isRented && Object.keys(data).some((key) => key !== 'listingStatus'))
        throw apiError('RENTAL_LISTING_BUSY', 409)

      const publish = (data.listingStatus ?? listing.listingStatus) === 'active'
      if (listing.listingStatus === 'closed') throw apiError('RENTAL_LISTING_CLOSED', 409)
      const botId = data.botId === undefined ? listing.botId : data.botId
      if (publish || data.botId !== undefined)
        await this.validateListing(tx, ownerId, botId, publish)
      const applyDate = (value: string | null | undefined, stored: Date | null) =>
        value === undefined ? stored : value === null ? null : new Date(value)
      const availableFrom = applyDate(data.availableFrom, listing.availableFrom)
      const availableUntil = applyDate(data.availableUntil, listing.availableUntil)
      if (availableFrom && availableUntil && availableFrom >= availableUntil)
        throw apiError('RENTAL_WINDOW_INVALID', 400)
      const saved = await this.deps.agentListingDao.update(
        id,
        {
          ...data,
          availableFrom,
          availableUntil,
        },
        tx,
      )
      if (!saved) throw apiError('RENTAL_LISTING_NOT_FOUND', 404)
      return { ...saved, isRented }
    })
  }

  async getListingDetail(id: string) {
    const listing = await this.deps.agentListingDao.availableById(id)
    if (!listing) throw apiError('RENTAL_LISTING_NOT_FOUND', 404)
    return listing
  }

  async deleteListing(id: string, ownerId: string) {
    await this.deps.agentListingDao.removeOrArchive(ownerId, id)
  }

  /* ═══════════════ Contract Signing ═══════════════ */

  async quote(tenantId: string, listingId: string, durationHours: number) {
    const listing = await this.deps.agentListingDao.availableById(listingId)
    if (!listing) throw apiError('RENTAL_LISTING_NOT_FOUND', 404)
    return quoteRental(listing, tenantId, durationHours)
  }

  async signContract(tenantId: string, data: SignRentalInput) {
    const { updated, agent } = await signRental(this.deps, tenantId, data)
    if (agent) this.notifyAgentAccessChanged(agent.userId, agent.id)
    return updated
  }

  /* ═══════════════ Contract Management ═══════════════ */

  async getMyContracts(
    userId: string,
    opts?: { role?: 'tenant' | 'owner'; status?: string; limit?: number; offset?: number },
  ) {
    if (opts?.role === 'tenant') {
      return this.deps.rentalContractDao.findByTenantId(userId, opts)
    }
    if (opts?.role === 'owner') {
      return this.deps.rentalContractDao.findByOwnerId(userId, opts)
    }
    return this.deps.rentalContractDao.findByUserId(userId, opts)
  }

  async terminateContract(
    contractId: string,
    userId: string,
    reason?: string,
    idempotencyKey?: string,
  ) {
    return this.closeContract(contractId, { userId, reason, idempotencyKey })
  }

  private async closeContract(
    contractId: string,
    manual?: { userId: string; reason?: string; idempotencyKey?: string },
  ) {
    const updated = await this.deps.db.transaction(async (tx) => {
      const contract = await this.deps.rentalContractDao.lockById(contractId, tx)
      if (!contract) throw Object.assign(new Error('Contract not found'), { status: 404 })
      if (
        !manual &&
        (contract.status !== 'active' || !contract.expiresAt || contract.expiresAt > new Date())
      )
        return null
      if (manual && contract.tenantId !== manual.userId && contract.ownerId !== manual.userId) {
        throw Object.assign(new Error('Not a party to this contract'), { status: 403 })
      }
      const finish = async () => {
        const allowed = CONTRACT_STATE_TRANSITIONS[contract.status] || []
        if (!allowed.includes('completed')) {
          throw Object.assign(new Error(`Cannot terminate contract in ${contract.status} status`), {
            status: 400,
          })
        }

        return this.finishContract(
          tx,
          contract,
          manual ? manual.reason || '合同提前终止' : '合同到期自动终止',
        )
      }
      if (!manual?.idempotencyKey) return finish()
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        {
          actorUserId: manual.userId,
          action: 'rental.end',
          key: manual.idempotencyKey,
          request: { contractId, reason: manual.reason },
        },
        async () => {
          const ended = await finish()
          if (!ended) throw apiError('RENTAL_CONTRACT_NOT_FOUND', 404)
          return ended.id
        },
      )
      return this.deps.rentalContractDao.findById(id, tx)
    })
    if (updated) await this.deactivateTenantServerAccess(updated)
    return updated
  }

  // Called only in the independent claim review transaction. The parties
  // may already have ended the rental and recovered the deposit.
  async closeAfterReview(tx: DatabaseTransaction, id: string) {
    const contract = await this.deps.rentalContractDao.lockById(id, tx)
    if (!contract || !['disputed', 'violated', 'completed'].includes(contract.status))
      throw apiError('RENTAL_CLAIM_STATE_CHANGED', 409)
    if (contract.status !== 'completed') await this.finishContract(tx, contract, '租赁争议已处理')
  }

  private async finishContract(
    tx: DatabaseTransaction,
    contract: NonNullable<Awaited<ReturnType<RentalContractDao['findById']>>>,
    reason: string,
  ) {
    // Drain any metered usage under the same lock as closure. This
    // releases only the reservation for this rental.
    await billRental(this.deps, tx, contract.id, true)
    // Refund unused deposit to tenant
    if (contract.depositAmount > 0) {
      await this.deps.ledgerService.credit(
        {
          userId: contract.tenantId,
          amount: contract.depositAmount,
          type: 'refund',
          referenceId: contract.id,
          referenceType: 'rental_deposit',
          note: `退还租赁押金 - 合同 ${contract.contractNo}`,
        },
        tx,
      )
    }
    await this.deps.agentListingDao.update(contract.listingId, { listingStatus: 'paused' }, tx)
    return this.deps.rentalContractDao.update(
      contract.id,
      {
        status: 'completed',
        terminatedAt: new Date(),
        terminationReason: reason,
      },
      tx,
    )
  }

  /** The same grant decides both the chat affordance and opening a direct channel. */
  async botChatAccess(bot: { id: string; ownerId: string; config: unknown }, userId: string) {
    if (bot.ownerId === userId) return { canChat: true, role: 'owner' as const }
    if (getBotMode(bot.config) !== 'shareable') return { canChat: false, reason: 'unavailable' }
    const grant = await this.deps.rentalContractDao.findActiveByTenantAndAgentId(userId, bot.id)
    if (grant && grant.ownerId === bot.ownerId) {
      return {
        canChat: true,
        role: 'tenant' as const,
        rental: {
          contractId: grant.id,
          baseDailyRate: grant.baseDailyRate ?? 0,
          messageFee: grant.messageFee ?? 0,
          totalCost: grant.totalCost ?? 0,
          messageCount: grant.messageCount ?? 0,
        },
      }
    }
    const listings = await this.deps.agentListingDao.findByAgentIds([bot.id])
    const reason = listings.some((l) => l.isRented)
      ? 'rented_out'
      : listings.some((l) => l.listingStatus === 'active')
        ? 'listed'
        : 'expired'
    return { canChat: false, reason }
  }

  async getActiveTenantBots(tenantId: string) {
    return this.deps.rentalContractDao.findActiveTenantBots(tenantId)
  }

  /* ═══════════════ Usage & Billing ═══════════════ */

  async recordUsage(contractId: string, data: UsageReport, actor?: Actor) {
    return recordAgentReport(this.deps, contractId, data, actor)
  }

  async reviewUsage(contractId: string, usageId: string, actor: Actor, input: UsageDecision) {
    return reviewAgentReport(this.deps, contractId, usageId, actor, input)
  }

  /* ═══════════════ Violations ═══════════════ */

  async reportViolation(
    contractId: string,
    reporterId: string,
    data: {
      violationType: string
      description?: string
      idempotencyKey?: string
    },
  ) {
    const result = await this.deps.db.transaction(async (tx) => {
      const contract = await this.deps.rentalContractDao.lockById(contractId, tx)
      if (!contract) throw Object.assign(new Error('Contract not found'), { status: 404 })
      if (contract.tenantId !== reporterId && contract.ownerId !== reporterId) {
        throw Object.assign(new Error('Not a party to this contract'), { status: 403 })
      }
      const submit = async () => {
        if (contract.status !== 'active') {
          throw Object.assign(new Error('Contract is not active'), { status: 409 })
        }

        // Determine violator (the other party)
        const violatorId = reporterId === contract.tenantId ? contract.ownerId : contract.tenantId
        const existingViolations = await this.deps.rentalViolationDao.findByContractId(
          contractId,
          tx,
        )
        const alreadyReported = existingViolations.some(
          (item) => item.violationType === data.violationType && item.violatorId === violatorId,
        )
        if (alreadyReported) {
          throw Object.assign(new Error('Violation already reported for this contract'), {
            status: 409,
          })
        }

        const violation = await this.deps.rentalViolationDao.create(
          {
            contractId,
            violatorId,
            violationType: data.violationType,
            description: data.description,
            reporterId,
            penaltyAmount:
              data.violationType === 'owner_self_use' && reporterId === contract.tenantId
                ? contract.depositAmount
                : 0,
          },
          tx,
        )
        if (!violation) throw new Error('Missing rental violation')

        // Reports are allegations. Stop new usage and settle only existing
        // metered work. An independent decision is required for a penalty.
        await billRental(this.deps, tx, contract.id, true)
        await this.deps.rentalContractDao.update(contractId, { status: 'disputed' }, tx)

        return violation.id
      }
      const id = data.idempotencyKey
        ? await this.deps.economyIdempotencyService.once(
            tx,
            {
              actorUserId: reporterId,
              action: 'rental.report',
              key: data.idempotencyKey,
              request: {
                contractId,
                violationType: data.violationType,
                description: data.description,
              },
            },
            submit,
          )
        : await submit()
      const violation = (await this.deps.rentalViolationDao.findByContractId(contractId, tx)).find(
        (row) => row.id === id && row.reporterId === reporterId,
      )
      if (!violation) throw apiError('RENTAL_REPORT_NOT_FOUND', 404)
      return { contract, violation }
    })
    await this.deactivateTenantServerAccess(result.contract)
    return result.violation
  }

  /* ═══════════════ Scheduled Billing ═══════════════ */

  /**
   * Auto-terminate expired active contracts. Called periodically by scheduler.
   * Refunds deposit and marks as completed.
   */
  async terminateExpiredContracts() {
    const expired = await this.deps.rentalContractDao.findExpiredActive()
    const results: Array<{ contractId: string; success: boolean; error?: string }> = []

    for (const contract of expired) {
      try {
        await this.closeContract(contract.id)
        results.push({ contractId: contract.id, success: true })
      } catch (err) {
        results.push({
          contractId: contract.id,
          success: false,
          error: err instanceof Error ? err.message : 'Unknown error',
        })
      }
    }

    return results
  }

  /** Bill daily and message charges on active contracts. */
  async billActiveContracts() {
    const contracts = await this.deps.rentalContractDao.findAllActive()
    const results: Array<{ contractId: string; billed: number; success: boolean; error?: string }> =
      []

    for (const contract of contracts) {
      try {
        const billed = await this.deps.db.transaction((tx) =>
          billRental(this.deps, tx, contract.id),
        )
        results.push({ contractId: contract.id, billed, success: true })
      } catch (err) {
        results.push({
          contractId: contract.id,
          billed: 0,
          success: false,
          error: err instanceof Error ? err.message : 'Unknown error',
        })
      }
    }

    return results
  }

  /** The direct-message insert owns the transaction. A replay cannot
   * increase the counter, and a failed reservation cannot send a message. */
  async recordRentalMessage(senderId: string, botUserId: string, tx: DatabaseTransaction) {
    const dao = this.deps.rentalContractDao
    const peer = await dao.messagePeer(botUserId, tx)
    if (!peer) throw apiError('DIRECT_CHANNEL_UNAVAILABLE', 403)
    if (!peer.isBot || peer.ownerId === senderId) return
    if (!peer.id || !peer.ownerId) throw apiError('RENTAL_ACCESS_REQUIRED', 403)
    const contract = await dao.lockTenantContract(tx, senderId, peer.id, peer.ownerId)
    if (!contract) throw apiError('RENTAL_ACCESS_REQUIRED', 403)
    if (contract.messageFee > 0 || contract.baseDailyRate > 0)
      await requireRentalAccounts(tx, contract.tenantId, contract.ownerId)
    // An overdue daily charge must succeed before taking on new billable work.
    if (dailyChargeDue(contract, new Date())) await billRental(this.deps, tx, contract.id)
    const updated = await dao.incrementMessageCount(contract.id, tx)
    if (!updated) throw apiError('RENTAL_ACCESS_REQUIRED', 403)
    if (updated.messageFee > 0) {
      const pending = (updated.messageCount - updated.lastBilledMessageCount) * updated.messageFee
      const reserve = pending + rentalFee(pending, updated.platformFeeRate)
      if (
        !Number.isSafeInteger(reserve) ||
        reserve <= 0 ||
        reserve > 2147483647 - updated.totalCost
      )
        throw apiError('RENTAL_AMOUNT_LIMIT', 409)
      await this.deps.ledgerService.reserveRentalMessages(tx, senderId, contract.id, reserve)
    }
  }
}
