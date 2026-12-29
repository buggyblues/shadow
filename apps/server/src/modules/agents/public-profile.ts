export const BOT_MODES = ['private', 'shareable'] as const
export type BotMode = (typeof BOT_MODES)[number]
export const DEFAULT_BOT_MODE: BotMode = 'private'

export function getBotMode(config: unknown): BotMode {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return DEFAULT_BOT_MODE
  const mode = (config as Record<string, unknown>).botMode
  return mode === 'shareable' ? 'shareable' : DEFAULT_BOT_MODE
}

/** This is the only Bot config visible in member directories. Configuration
 * may also contain credentials, installation data or an owner's other Spaces. */
export function publicBotMetadata(config: Record<string, unknown> | null | undefined) {
  return {
    description: typeof config?.description === 'string' ? config.description : undefined,
    botTag: typeof config?.botTag === 'string' ? config.botTag : undefined,
    botMode: getBotMode(config),
  }
}
