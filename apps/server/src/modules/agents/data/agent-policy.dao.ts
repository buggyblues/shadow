import { and, eq, sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor, DatabaseTransaction } from '../../../db'
import { agentPolicies } from '../../../db/schema'
import type { PolicyPatch } from '../validation/policy'

export type PolicyRecord = typeof agentPolicies.$inferSelect

export class AgentPolicyDao {
  constructor(private deps: { db: Database }) {}

  async findByAgentId(agentId: string, serverId?: string, db: DatabaseExecutor = this.deps.db) {
    return db
      .select()
      .from(agentPolicies)
      .where(
        and(
          eq(agentPolicies.agentId, agentId),
          serverId ? eq(agentPolicies.serverId, serverId) : undefined,
        ),
      )
  }

  async findById(agentId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentPolicies)
      .where(and(eq(agentPolicies.agentId, agentId), eq(agentPolicies.id, id)))
    return row
  }

  // All writers lock the Bot first. Read the affected rows once and commit one batch,
  // preserving independent text and voice overrides and the original policy IDs.
  async patch(tx: DatabaseTransaction, agentId: string, inputs: PolicyPatch[]) {
    const existing = await this.findByAgentId(agentId, undefined, tx)
    const key = (p: { serverId: string; channelId?: string | null }) =>
      p.serverId + ':' + (p.channelId ?? '')
    const previous = new Map(existing.map((row) => [key(row), row]))
    const rows = inputs.map((p) => {
      const old = previous.get(key(p))
      return {
        id: old?.id,
        agentId,
        serverId: p.serverId,
        channelId: p.channelId ?? null,
        listen: p.listen ?? old?.listen,
        reply: p.reply ?? old?.reply,
        mentionOnly: p.mentionOnly ?? old?.mentionOnly,
        config: { ...old?.config, ...p.config },
        voice: { ...old?.voice, ...p.voice },
      }
    })
    const saved = await tx
      .insert(agentPolicies)
      .values(rows)
      .onConflictDoUpdate({
        target: agentPolicies.id,
        set: {
          listen: sql`excluded.listen`,
          reply: sql`excluded.reply`,
          mentionOnly: sql`excluded.mention_only`,
          config: sql`excluded.config`,
          voice: sql`excluded.voice`,
          updatedAt: sql`statement_timestamp()`,
        },
      })
      .returning()
    const byKey = new Map(saved.map((row) => [key(row), row]))
    return inputs.map((p) => byKey.get(key(p))!)
  }

  async remove(tx: DatabaseTransaction, agentId: string, id: string, canClearVoice: boolean) {
    const [row] = await tx
      .delete(agentPolicies)
      .where(
        and(
          eq(agentPolicies.agentId, agentId),
          eq(agentPolicies.id, id),
          canClearVoice ? undefined : sql`${agentPolicies.voice} = '{}'::jsonb`,
        ),
      )
      .returning()
    return row
  }
}
