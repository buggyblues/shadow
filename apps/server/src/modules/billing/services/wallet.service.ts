import type {
  WalletDao,
  WalletTransactionAudience,
  WalletTransactionDirection,
} from '../data/wallet.dao'

function clampPageSize(value: number) {
  if (!Number.isFinite(value) || value <= 0) return 50
  return Math.min(Math.floor(value), 100)
}

function normalizeOffset(value: number) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

/** Wallet views and history. LedgerService owns changes to balances. */
export class WalletService {
  constructor(
    private deps: {
      walletDao: WalletDao
    },
  ) {}

  async getWallet(userId: string) {
    return this.deps.walletDao.getOrCreate(userId)
  }

  async getTransactions(
    userId: string,
    limit = 50,
    offset = 0,
    opts?: {
      audience?: WalletTransactionAudience
      direction?: WalletTransactionDirection
    },
  ) {
    const wallet = await this.deps.walletDao.getOrCreate(userId)
    const audience = opts?.audience ?? 'ledger'
    const direction = opts?.direction ?? 'all'
    const page = await this.deps.walletDao.getTransactions(
      wallet.id,
      clampPageSize(limit),
      normalizeOffset(offset),
      { audience, direction },
    )
    if (audience !== 'consumer' || !page.items.length) return page
    const transactions = page.items

    const orderIds = Array.from(
      new Set(
        transactions
          .filter((tx) => tx.referenceType === 'order' && tx.referenceId)
          .map((tx) => tx.referenceId as string),
      ),
    )
    const orderSummaries = await this.deps.walletDao.getOrderSummaries(orderIds)
    const orderSummaryById = new Map<string, (typeof orderSummaries)[number]>()
    for (const summary of orderSummaries) {
      if (!orderSummaryById.has(summary.id)) {
        orderSummaryById.set(summary.id, summary)
      }
    }

    const items = transactions.map((tx) => {
      const order =
        tx.referenceType === 'order' && tx.referenceId ? orderSummaryById.get(tx.referenceId) : null
      return {
        ...tx,
        display:
          order != null
            ? {
                title: order.productName ?? order.orderNo,
                subtitle: order.shopName ?? null,
              }
            : null,
        order:
          order != null
            ? {
                id: order.id,
                entitlementId: order.entitlementId,
                orderNo: order.orderNo,
                status: order.status,
                totalAmount: order.totalAmount,
                currency: order.currency,
                productName: order.productName,
                shop: order.shopId
                  ? {
                      id: order.shopId,
                      name: order.shopName,
                      scopeKind: order.shopScopeKind,
                      ownerUserId: order.shopOwnerUserId,
                      serverId: order.shopServerId,
                      serverSlug: order.shopServerSlug,
                    }
                  : null,
              }
            : null,
        counterparty:
          order != null && order.buyerId
            ? {
                userId: order.buyerId,
                username: order.buyerUsername,
                displayName: order.buyerDisplayName,
                avatarUrl: order.buyerAvatarUrl,
              }
            : null,
      }
    })
    return { ...page, items }
  }
}
