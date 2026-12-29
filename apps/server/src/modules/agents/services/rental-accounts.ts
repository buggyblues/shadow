import type { DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'
import { lockEconomyAccount } from '../../../security/economy-account'

// Keep one lock order for signing, extra charges and settlement, including
// reciprocal rentals. Existing message reservations survive a restriction.
export async function rentalAccountsActive(
  tx: DatabaseTransaction,
  tenantId: string,
  ownerId: string,
) {
  let active = true
  for (const id of [tenantId, ownerId].sort()) {
    const account = await lockEconomyAccount(tx, id)
    if (account.suspendedAt || account.economy !== 'normal') active = false
  }
  return active
}
export async function requireRentalAccounts(
  tx: DatabaseTransaction,
  tenantId: string,
  ownerId: string,
) {
  if (!(await rentalAccountsActive(tx, tenantId, ownerId)))
    throw apiError('ECONOMY_USER_RESTRICTED', 403)
}
