import { apiError } from '../../../lib/api-error'
import type { BotActor } from '../../../security/actor'
import type { AgentDao } from '../../agents/data/agent.dao'
import type { BotUsageSnapshot } from '../../agents/validation/usage-snapshot'
import { upsertBotSnapshot } from '../data/cloud-usage.dao'

export class CloudUsageService {
  constructor(private deps: { agentDao: AgentDao }) {}

  async recordBotSnapshot(actor: BotActor, input: BotUsageSnapshot) {
    if (!actor.botId) throw apiError('BOT_CREDENTIAL_REQUIRED', 403)
    const now = Date.now()
    const generatedAt = new Date(
      input.generatedAt ? Math.min(now, Date.parse(input.generatedAt)) : now,
    )
    await this.deps.agentDao.edit(actor.botId, async (tx, bot) => {
      if (bot.userId !== actor.userId || bot.ownerId !== actor.ownerId || bot.status === 'stopped')
        throw apiError('BOT_CREDENTIAL_REQUIRED', 403)
      await upsertBotSnapshot(tx, {
        botId: bot.id,
        botUserId: bot.userId,
        ownerId: bot.ownerId,
        source: input.source,
        model: input.model || null,
        totalUsd: input.totalUsd ?? null,
        inputTokens: input.inputTokens ?? null,
        outputTokens: input.outputTokens ?? null,
        cacheReadTokens: input.cacheReadTokens ?? null,
        cacheWriteTokens: input.cacheWriteTokens ?? null,
        totalTokens: input.totalTokens,
        providers: input.providers.map((p) => ({
          provider: p.provider,
          amountUsd: p.amountUsd ?? null,
          usageLabel: p.usageLabel || null,
          raw: p.raw || null,
          inputTokens: p.inputTokens ?? null,
          outputTokens: p.outputTokens ?? null,
          totalTokens: p.totalTokens ?? null,
        })),
        raw: input.raw ?? null,
        generatedAt,
      })
    })
  }
}
