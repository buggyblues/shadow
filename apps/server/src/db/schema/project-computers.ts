import { index, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { cloudComputers } from './cloud-resources'
import { users } from './users'

export const projectComputers = pgTable(
  'project_computers',
  {
    projectKey: text('project_key').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectKey, t.userId] }),
    index('project_computers_owner').on(t.userId, t.computerId),
  ],
)
