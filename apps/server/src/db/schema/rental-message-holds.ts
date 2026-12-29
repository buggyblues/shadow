import { sql } from 'drizzle-orm'
import { check, index, integer, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core'
import { wallets } from './shops'
import { rentalContracts } from './rentals'

export const rentalMessageHolds = pgTable(
  'rental_message_holds',
  {
    contractId: uuid('contract_id')
      .primaryKey()
      .references(() => rentalContracts.id, { onDelete: 'restrict' }),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id, { onDelete: 'restrict' }),
    amount: integer('amount').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('rental_message_holds_wallet').on(t.walletId),
    check('rental_message_holds_amount_check', sql`${t.amount}>0`),
  ],
)
