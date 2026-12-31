import { index, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'

export const computeAllocations = pgTable(
  'cloud_compute_allocations',
  {
    token: uuid('token').notNull(),
    resourceId: uuid('resource_id').notNull(),
    generation: integer('generation').notNull(),
    daemon: text('daemon').notNull(),
    kind: text('kind').$type<'application' | 'sandbox'>().notNull(),
    cpu: integer('cpu').notNull(),
    memoryMiB: integer('memory_mib').notNull(),
    diskMiB: integer('disk_mib').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.token, t.resourceId, t.generation] }),
    index('cloud_compute_by_daemon').on(t.daemon, t.expiresAt),
    index('cloud_compute_expiry').on(t.expiresAt),
  ],
)
