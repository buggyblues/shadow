import type { AppContainer } from '../../../bootstrap/services'

export type InteractiveBlockLite = {
  id: string
  kind: string
  oneShot?: boolean
  responsePrompt?: string
  fields?: Array<{
    id: string
    label?: string
    options?: Array<{ id: string; label?: string; value?: string }>
  }>
}

export function asInteractiveBlock(value: unknown): InteractiveBlockLite | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.kind !== 'string') return null
  const fields = Array.isArray(record.fields)
    ? record.fields
        .filter((field): field is Record<string, unknown> => {
          return Boolean(field) && typeof field === 'object' && !Array.isArray(field)
        })
        .flatMap((field) => {
          if (typeof field.id !== 'string') return []
          const options = Array.isArray(field.options)
            ? field.options
                .filter((option): option is Record<string, unknown> => {
                  return Boolean(option) && typeof option === 'object' && !Array.isArray(option)
                })
                .flatMap((option) => {
                  if (typeof option.id !== 'string') return []
                  return [
                    {
                      id: option.id,
                      label: typeof option.label === 'string' ? option.label : undefined,
                      value: typeof option.value === 'string' ? option.value : undefined,
                    },
                  ]
                })
            : undefined
          return [
            {
              id: field.id,
              label: typeof field.label === 'string' ? field.label : undefined,
              options,
            },
          ]
        })
    : undefined
  return {
    id: record.id,
    kind: record.kind,
    ...(typeof record.oneShot === 'boolean' ? { oneShot: record.oneShot } : {}),
    ...(typeof record.responsePrompt === 'string' && record.responsePrompt.trim()
      ? { responsePrompt: record.responsePrompt.trim() }
      : {}),
    fields,
  }
}

export function hasOAuthLinkCards(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  const cards = (metadata as { cards?: unknown }).cards
  return (
    Array.isArray(cards) &&
    cards.some(
      (card) =>
        card &&
        typeof card === 'object' &&
        !Array.isArray(card) &&
        (card as { kind?: unknown }).kind === 'oauth_link',
    )
  )
}

export type ThreadEventPayload = {
  id: string
  channelId: string
}

export type NewMessageEventPayload = {
  channelId: string
  threadId?: string | null
}

export function emitNewMessageEvent(
  container: AppContainer,
  message: NewMessageEventPayload,
  options: { directPeerId?: string | null } = {},
) {
  try {
    const io = container.resolve('io')
    let target = io.to(`channel:${message.channelId}`)
    if (message.threadId) target = target.to(`thread:${message.threadId}`)
    if (options.directPeerId) target = target.to(`user:${options.directPeerId}`)
    target.emit('message:new', message)
  } catch {
    /* io not yet registered */
  }
}

export function emitThreadEvent(
  container: AppContainer,
  event: 'thread:created' | 'thread:updated' | 'thread:deleted',
  thread: ThreadEventPayload,
) {
  try {
    const io = container.resolve('io')
    io.to(`channel:${thread.channelId}`).emit(event, thread)
  } catch {
    /* io not yet registered */
  }
}

export async function emitThreadEventById(
  container: AppContainer,
  event: 'thread:created' | 'thread:updated',
  threadId: string,
) {
  try {
    const messageService = container.resolve('messageService')
    const thread = await messageService.getThread(threadId)
    emitThreadEvent(container, event, thread)
  } catch {
    /* thread event fanout is best-effort */
  }
}

export async function getChannelAccess(container: AppContainer, channelId: string, userId: string) {
  const channelAccessService = container.resolve('channelAccessService')
  return channelAccessService.getAccess(channelId, userId)
}

export async function getMessageAccess(
  container: AppContainer,
  messageId: string,
  userId: string,
  notFoundError = 'Message not found',
) {
  const messageService = container.resolve('messageService')
  const message = await messageService.getById(messageId, userId)
  if (!message) {
    return { ok: false as const, status: 404 as const, error: notFoundError }
  }

  const access = await getChannelAccess(container, message.channelId, userId)
  if (!access.ok) {
    return {
      ok: false as const,
      status: access.status ?? 403,
      error: access.error ?? 'Channel access denied',
    }
  }
  return { ok: true as const, message }
}
