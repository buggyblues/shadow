import type { BusinessPayment, BusinessPaymentIntent } from '@shadowob/sdk/platform'
import { useAuthStore } from '../stores/auth.store'
import { commerceCommand } from './commerce-command'
import { fetchApi } from './api'

export const createRechargeIntent = (tier: string, customAmount: number) =>
  commerceCommand<BusinessPaymentIntent>(
    '/api/v1/recharge/create-intent',
    tier === 'custom' ? { tier, customAmount } : { tier },
  )
export type RechargeReceipt = {
  paymentIntentId: string
  orderNo: string
  shrimpCoins: number
  usdCents: number
}
export async function verifyRecharge(input: RechargeReceipt) {
  const accountId = useAuthStore.getState().user?.id
  if (!accountId) throw Error('USER_SESSION_REQUIRED')
  const order = await fetchApi<BusinessPayment>('/api/v1/recharge/confirm', {
    method: 'POST',
    body: JSON.stringify({ paymentIntentId: input.paymentIntentId }),
  })
  if (
    !order ||
    order.userId !== accountId ||
    useAuthStore.getState().user?.id !== accountId ||
    order.orderNo !== input.orderNo ||
    order.shrimpCoinAmount !== input.shrimpCoins ||
    order.usdAmount !== input.usdCents
  )
    throw Error('RECHARGE_PAYMENT_MISMATCH')
  if (order.status === 'processing' || order.status === 'pending') return 'pending'
  return order.status === 'succeeded' &&
    order.paidAt &&
    order.refundedAmount === 0 &&
    order.chargebackAmount === 0 &&
    order.heldCoins === 0
    ? 'credited'
    : 'unsettled'
}
