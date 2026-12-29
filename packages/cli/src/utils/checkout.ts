import { InvalidArgumentError, type Command } from 'commander'

export interface PurchaseOptions {
  skuId?: string
  expectedAmount: number
  idempotencyKey: string
  autoRenew?: boolean
}

export function checkoutOptions(command: Command) {
  return command
    .option('--sku-id <id>', 'SKU ID')
    .option('--auto-renew', 'Opt in to recurring subscription charges')
    .requiredOption(
      '--expected-amount <n>',
      'Confirmed total in whole wallet units',
      (value: string) => {
        if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647)
          throw new InvalidArgumentError('Expected a whole number between 1 and 2147483647')
        return Number(value)
      },
    )
    .requiredOption(
      '--idempotency-key <key>',
      'Reuse the same key for retries of this purchase',
      (value: string) => {
        const key = value.trim()
        if (key.length < 8 || key.length > 200)
          throw new InvalidArgumentError('Expected a key of 8 to 200 characters')
        return key
      },
    )
}

export function checkoutInput({
  skuId,
  expectedAmount,
  idempotencyKey,
  autoRenew,
}: PurchaseOptions) {
  return { skuId, expectedAmount, idempotencyKey, autoRenew }
}
