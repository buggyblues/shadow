import type { Mocked } from 'vitest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WalletDao } from '../data/wallet.dao'
import { WalletService } from './wallet.service'

describe('WalletService', () => {
  const mockWallet = {
    id: 'wallet-1',
    userId: 'user-1',
    balance: 1000,
    frozenAmount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  const mockWalletDao: Mocked<WalletDao> = {
    getOrCreate: vi.fn().mockResolvedValue(mockWallet),
    findByUserId: vi.fn().mockResolvedValue(mockWallet),
    getTransactions: vi.fn().mockResolvedValue({ items: [], total: 0, nextOffset: null }),
    getOrderSummaries: vi.fn().mockResolvedValue([]),
  } as unknown as Mocked<WalletDao>

  let service: WalletService

  beforeEach(() => {
    vi.clearAllMocks()
    mockWalletDao.getOrCreate.mockResolvedValue(mockWallet)
    mockWalletDao.findByUserId.mockResolvedValue(mockWallet)
    service = new WalletService({
      walletDao: mockWalletDao,
    })
  })

  it('delegates wallet reads to WalletDao', async () => {
    await service.getWallet('user-1')
    await service.getTransactions('user-1', 20, 10)

    expect(mockWalletDao.getOrCreate).toHaveBeenCalledWith('user-1')
    expect(mockWalletDao.getTransactions).toHaveBeenCalledWith(mockWallet.id, 20, 10, {
      audience: 'ledger',
      direction: 'all',
    })
  })

  it('uses consumer wallet audience for filtered transaction reads and counts', async () => {
    await service.getTransactions('user-1', 20, 10, { audience: 'consumer', direction: 'income' })

    expect(mockWalletDao.getTransactions).toHaveBeenCalledWith(mockWallet.id, 20, 10, {
      audience: 'consumer',
      direction: 'income',
    })
    expect(mockWalletDao.getTransactions).toHaveBeenCalledTimes(1)
    expect(mockWalletDao.getOrderSummaries).not.toHaveBeenCalled()
  })
})
