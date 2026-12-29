import { Button } from '@shadowob/ui'
import {
  ExpressCheckoutElement,
  PaymentElement,
  useElements,
  useStripe,
} from '@stripe/react-stripe-js'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { verifyRecharge } from '../../lib/recharge-api'
import { useRechargeStore } from '../../stores/recharge.store'

export function PaymentForm() {
  const { t } = useTranslation()
  const stripe = useStripe()
  const elements = useElements()
  const queryClient = useQueryClient()
  const { setStep, setLoading, loading, usdCents, paymentIntentId, orderNo, shrimpCoins } =
    useRechargeStore()
  const [submitted, setSubmitted] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  /** Invalidate wallet-related queries after successful payment */
  const refreshWalletData = () => {
    queryClient.invalidateQueries({ queryKey: ['wallet'] })
    queryClient.invalidateQueries({ queryKey: ['wallet-transactions'] })
    queryClient.invalidateQueries({ queryKey: ['notification-center'] })
  }

  // Once the provider accepted this intent, a retry only checks the original receipt.
  const confirm = async () => {
    if (!stripe || !elements || !paymentIntentId || !orderNo || useRechargeStore.getState().loading)
      return
    const current = () => useRechargeStore.getState().paymentIntentId === paymentIntentId
    setLoading(true)
    setErrorMessage(null)
    let accepted = submitted === paymentIntentId
    try {
      if (!accepted) {
        const result = await stripe.confirmPayment({
          elements,
          confirmParams: { return_url: window.location.origin },
          redirect: 'if_required',
        })
        if (!current()) return
        if (result.error || result.paymentIntent?.id !== paymentIntentId) {
          setErrorMessage(result.error?.message ?? t('recharge.failedDesc'))
          return
        }
        accepted = true
        setSubmitted(paymentIntentId)
      }
      const status = await verifyRecharge({ paymentIntentId, orderNo, shrimpCoins, usdCents })
      if (!current()) return
      if (status === 'credited') {
        refreshWalletData()
        setStep('success')
      } else
        setErrorMessage(t(status === 'pending' ? 'recharge.processing' : 'recharge.failedDesc'))
    } catch {
      if (current()) setErrorMessage(t(accepted ? 'recharge.processing' : 'recharge.failedDesc'))
    } finally {
      if (current()) setLoading(false)
    }
  }
  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    void confirm()
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {/* Express Checkout (Apple Pay / Google Pay) — pinned to top */}
      <div className="min-h-[44px]">
        <ExpressCheckoutElement onConfirm={confirm} onClick={({ resolve }) => resolve()} />
      </div>

      <div className="relative flex items-center gap-2 text-xs text-text-muted">
        <div className="flex-1 h-px bg-border-subtle" />
        <span>{t('recharge.or')}</span>
        <div className="flex-1 h-px bg-border-subtle" />
      </div>

      {/* Card / other payment methods */}
      <PaymentElement
        options={{
          layout: 'tabs',
        }}
      />

      {errorMessage && (
        <div className="text-sm text-danger bg-danger/10 rounded-2xl p-3 font-bold backdrop-blur-sm border border-danger/20">
          {errorMessage}
        </div>
      )}

      {/* Legal disclaimer */}
      <div className="text-xs text-text-muted text-center space-y-1">
        <p>
          {t('recharge.legal')}{' '}
          <a
            href="https://shadowob.com/zh/terms"
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            {t('recharge.tos')}
          </a>{' '}
          &amp;{' '}
          <a
            href="https://shadowob.com/zh/privacy"
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            {t('recharge.privacy')}
          </a>
        </p>
        <p>{t('recharge.noRefund')}</p>
      </div>

      <Button
        variant="primary"
        size="lg"
        className="w-full"
        type="submit"
        disabled={!stripe || !elements || loading}
        loading={loading}
      >
        {loading
          ? t('recharge.processing')
          : submitted && submitted === paymentIntentId
            ? t('common.refresh')
            : `${t('recharge.confirmPayment')} · $${(usdCents / 100).toFixed(2)}`}
      </Button>
    </form>
  )
}
