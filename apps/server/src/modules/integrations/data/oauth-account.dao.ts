import { and, eq } from 'drizzle-orm'
import type { Database } from '../../../db'
import { oauthAccounts } from '../../../db/schema'

export class OAuthAccountDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async findByUserId(userId: string) {
    return this.db.select().from(oauthAccounts).where(eq(oauthAccounts.userId, userId))
  }

  async unlink(userId: string, id: string) {
    const [deleted] = await this.db
      .delete(oauthAccounts)
      .where(and(eq(oauthAccounts.id, id), eq(oauthAccounts.userId, userId)))
      .returning({ id: oauthAccounts.id })
    return deleted
  }
}
