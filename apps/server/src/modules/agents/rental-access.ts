import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { agentListings, rentalContracts } from '../../db/schema'

// Current use is distinct from the unsettled lifecycle state. An expired
// rental cannot authorize new actions while the scheduler is offline.
export const effectiveContract = () =>
  and(
    eq(rentalContracts.status, 'active'),
    isNull(rentalContracts.terminatedAt),
    sql`${rentalContracts.startsAt}<=clock_timestamp()`,
    or(isNull(rentalContracts.expiresAt), sql`${rentalContracts.expiresAt}>clock_timestamp()`),
  )

/** Keep a tenant's grants stable until membership is committed. */
export async function lockActiveTenantBots(
  tx: DatabaseTransaction,
  tenantId: string,
  botIds: string[],
) {
  if (!botIds.length) return new Set<string>()
  const grants = await tx
    .select({ botId: agentListings.botId })
    .from(rentalContracts)
    .innerJoin(agentListings, eq(agentListings.id, rentalContracts.listingId))
    .where(
      and(
        eq(rentalContracts.tenantId, tenantId),
        inArray(agentListings.botId, botIds),
        effectiveContract(),
      ),
    )
    .orderBy(rentalContracts.id)
    .for('share', { of: rentalContracts })
  return new Set(grants.map((g) => g.botId))
}
