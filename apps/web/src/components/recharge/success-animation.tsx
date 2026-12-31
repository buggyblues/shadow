import { Button } from '@shadowob/ui'
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useRechargeStore } from '../../stores/recharge.store'

export function SuccessAnimation() {
  const { t } = useTranslation()
  const { shrimpCoins, closeModal } = useRechargeStore()
  return (
    <div className="py-4">
      <div className="flex items-start gap-4">
        <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-emerald-500/12 text-emerald-500">
          <Check size={24} />
        </span>
        <div className="min-w-0">
          <h3 className="text-lg font-black text-text-primary">{t('recharge.success')}</h3>
          <p className="mt-1 text-sm leading-6 text-text-muted">
            {t('recharge.successDesc', { amount: shrimpCoins.toLocaleString() })}
          </p>
        </div>
      </div>

      <Button variant="primary" size="lg" className="mt-5 w-full" onClick={closeModal}>
        {t('recharge.done')}
      </Button>
    </div>
  )
}
