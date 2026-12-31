import { PaymentOperationsService } from './services/payment-operations.service'
import { WalletOperationsService } from './services/wallet-operations.service'
import { ReceiptsService } from './services/receipts.service'
import { PointsService } from './services/points.service'
import { asClass } from 'awilix'
import { WalletDao } from './data/wallet.dao'
import { RechargeDao } from './data/recharge.dao'
import { EconomyAuditService } from './services/economy-audit.service'
import { EconomyIdempotencyService } from './services/economy-idempotency.service'
import { EconomyPolicyService } from './services/economy-policy.service'
import { GiftService } from './services/gift.service'
import { SettlementService } from './services/settlement.service'
import { TipService } from './services/tip.service'
import { LedgerService } from './services/ledger.service'
import { WalletService } from './services/wallet.service'
import { RechargeService } from './services/recharge.service'

export function billingServices() {
  return {
    paymentOperationsService: asClass(PaymentOperationsService).singleton(),
    walletOperationsService: asClass(WalletOperationsService).singleton(),
    receiptsService: asClass(ReceiptsService).singleton(),
    pointsService: asClass(PointsService).singleton(),
    walletDao: asClass(WalletDao).singleton(),
    rechargeDao: asClass(RechargeDao).singleton(),
    economyAuditService: asClass(EconomyAuditService).singleton(),
    economyIdempotencyService: asClass(EconomyIdempotencyService).singleton(),
    economyPolicyService: asClass(EconomyPolicyService).singleton(),
    giftService: asClass(GiftService).singleton(),
    settlementService: asClass(SettlementService).singleton(),
    tipService: asClass(TipService).singleton(),
    ledgerService: asClass(LedgerService).singleton(),
    walletService: asClass(WalletService).singleton(),
    rechargeService: asClass(RechargeService).singleton(),
  }
}
