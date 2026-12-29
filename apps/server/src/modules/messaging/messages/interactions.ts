import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { interactiveActionSchema } from '../validation/message.schema'
import {
  type InteractiveBlockLite,
  asInteractiveBlock,
  emitNewMessageEvent,
  emitThreadEventById,
  getMessageAccess,
} from './shared'
import type { Hono } from 'hono'

function formatInteractiveEcho(
  block: InteractiveBlockLite,
  input: { actionId: string; value?: string; label?: string; values?: Record<string, string> },
) {
  const label = input.label ?? input.actionId
  const value = input.value ?? input.actionId
  const entries = input.values ? Object.entries(input.values) : []

  if (entries.length > 0) {
    const lines = entries.map(([fieldId, rawValue]) => {
      const field = block.fields?.find((candidate) => candidate.id === fieldId)
      const fieldLabel = field?.label ?? fieldId
      const option = field?.options?.find((candidate) => {
        return candidate.value === rawValue || candidate.id === rawValue
      })
      return `- ${fieldLabel}: ${option?.label ?? rawValue}`
    })
    return `${block.responsePrompt ?? label}\n${lines.join('\n')}`
  }

  if (value && value !== label) {
    return `${label} (${value})`
  }

  return label
}
export function registerMessageInteractions(messageHandler: Hono, container: AppContainer) {
  // POST /api/messages/:id/interactive — handle a click on an interactive block.
  // Posts a follow-up message into the same channel whose
  // `metadata.interactiveResponse` carries the action so the bot agent
  // receives it through normal chat flow.
  messageHandler.post(
    '/messages/:id/interactive',
    zValidator('json', interactiveActionSchema),
    async (c) => {
      const messageService = container.resolve('messageService')
      const sourceId = c.req.param('id')
      const input = c.req.valid('json')
      const user = c.get('user')

      const sourceResult = await getMessageAccess(
        container,
        sourceId,
        user.userId,
        'Source message not found',
      )
      if (!sourceResult.ok) {
        return c.json({ ok: false, error: sourceResult.error }, sourceResult.status)
      }
      const source = sourceResult.message
      const block = asInteractiveBlock(source.metadata?.interactive)
      if (!block) {
        return c.json({ ok: false, error: 'Source message has no interactive block' }, 400)
      }
      if (block.id !== input.blockId) {
        return c.json({ ok: false, error: 'blockId mismatch' }, 400)
      }

      const value = input.value ?? input.actionId
      const echoContent = formatInteractiveEcho(block, input)

      let submission: Awaited<ReturnType<typeof messageService.createInteractiveSubmission>> = null
      if (block.oneShot !== false) {
        const existing = await messageService.getInteractiveSubmission(
          sourceId,
          block.id,
          user.userId,
        )
        if (existing) {
          if (existing.responseMessageId) {
            const existingMessage = await messageService.getById(
              existing.responseMessageId,
              user.userId,
            )
            if (existingMessage) return c.json(existingMessage)
          }
          return c.json({
            ok: true,
            pending: true,
            interactiveState: {
              sourceMessageId: existing.sourceMessageId,
              blockId: existing.blockId,
              submitted: true,
              response: {
                blockId: existing.blockId,
                sourceMessageId: existing.sourceMessageId,
                actionId: existing.actionId,
                value: existing.value,
                ...(existing.values ? { values: existing.values } : {}),
                submissionId: existing.id,
                responseMessageId: existing.responseMessageId,
                submittedAt: existing.createdAt.toISOString(),
              },
            },
          })
        }

        submission = await messageService.createInteractiveSubmission(
          sourceId,
          block.id,
          user.userId,
          {
            actionId: input.actionId,
            value,
            values: input.values,
          },
        )
        if (!submission) {
          const duplicate = await messageService.getInteractiveSubmission(
            sourceId,
            block.id,
            user.userId,
          )
          if (duplicate?.responseMessageId) {
            const duplicateMessage = await messageService.getById(
              duplicate.responseMessageId,
              user.userId,
            )
            if (duplicateMessage) return c.json(duplicateMessage)
          }
          return c.json({ ok: true, pending: true })
        }
      }

      const message = await messageService.send(source.channelId, user.userId, {
        content: echoContent,
        threadId: source.threadId ?? undefined,
        replyToId: sourceId,
        metadata: {
          interactiveResponse: {
            blockId: block.id,
            sourceMessageId: sourceId,
            actionId: input.actionId,
            value,
            ...(input.values ? { values: input.values } : {}),
          },
        },
      })

      if (submission) {
        await messageService.updateInteractiveSubmissionResponse(submission.id, message.id)
      }

      emitNewMessageEvent(container, message)
      if (message.threadId) {
        await emitThreadEventById(container, 'thread:updated', message.threadId)
      }

      return c.json(message, 201)
    },
  )
}
