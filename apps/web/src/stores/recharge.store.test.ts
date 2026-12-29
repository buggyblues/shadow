import { beforeEach, describe, expect, it } from 'vitest'
import { useRechargeStore } from './recharge.store'

describe('recharge store context', () => {
  beforeEach(() => useRechargeStore.getState().reset())

  it('opens a general wallet recharge', () => {
    useRechargeStore.getState().openModal()

    expect(useRechargeStore.getState()).toMatchObject({
      isOpen: true,
      step: 'select',
      context: { source: 'wallet' },
    })
  })

  it('keeps the message context through payment steps', () => {
    useRechargeStore.getState().openModalWithContext({ source: 'chat' })
    useRechargeStore.getState().setStep('success')

    expect(useRechargeStore.getState()).toMatchObject({
      step: 'success',
      context: { source: 'chat' },
    })
  })

  it('clears the previous target when the modal closes', () => {
    useRechargeStore.getState().openModalWithContext({ source: 'shop' })
    useRechargeStore.getState().closeModal()

    expect(useRechargeStore.getState()).toMatchObject({
      isOpen: false,
      context: null,
    })
  })
})
