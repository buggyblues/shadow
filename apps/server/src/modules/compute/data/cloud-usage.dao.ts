import { lte } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../../db'
import { cloudBotUsageSnapshots } from '../../../db/schema'

type Snapshot = Omit<
  typeof cloudBotUsageSnapshots.$inferInsert,
  'id' | 'createdAt' | 'updatedAt'
> & { generatedAt: Date }

// A delayed retry cannot overwrite a newer observation. Never read the
// provider payload or the internal row back into an HTTP response.
export async function upsertBotSnapshot(tx: DatabaseTransaction, { botId, ...values }: Snapshot) {
  await tx
    .insert(cloudBotUsageSnapshots)
    .values({ botId, ...values })
    .onConflictDoUpdate({
      target: cloudBotUsageSnapshots.botId,
      set: { ...values, updatedAt: new Date() },
      setWhere: lte(cloudBotUsageSnapshots.generatedAt, values.generatedAt),
    })
}
