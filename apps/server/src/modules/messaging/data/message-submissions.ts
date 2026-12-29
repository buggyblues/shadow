import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { Database, DatabaseTransaction, DatabaseExecutor } from '../../../db'
import { messages, messageSubmissions as submissions } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { currentAudience } from './conversation-audience'

type Message = typeof messages.$inferSelect
export type MessageSubmission = {
  upload?: {
    filename: string
    contentType: string
    sha256: string
    attach: (tx: DatabaseTransaction, author: string, messageId: string) => Promise<void>
  }
  clientId?: string
  sessionId: string
  content: string
  cards?: unknown[][]
  threadId?: string
  replyToId?: string
}

// Claim and send on the same connection. A failed write leaves no receipt.
// Hash the requested text and references, never mutable names, card prices
// or the current credential. Another authorized device can safely retry.
export async function submitForAccount(
  db: Database,
  channelId: string,
  authorId: string,
  input: MessageSubmission,
  create: (tx: DatabaseTransaction) => Promise<Message | undefined>,
) {
  const { clientId, sessionId } = input
  if (input.upload && !clientId) throw apiError('CLIENT_ID_REQUIRED', 400)
  const requestHash = createHash('sha256')
    .update(
      JSON.stringify([
        channelId.toLowerCase(),
        input.threadId?.toLowerCase() ?? null,
        input.replyToId?.toLowerCase() ?? null,
        input.content,
        ...(input.cards ? [input.cards] : []),
        ...(input.upload
          ? [input.upload.filename, input.upload.contentType, input.upload.sha256]
          : []),
      ]),
    )
    .digest('hex')
  return db.transaction(async (tx) => {
    const check = async () => {
      if ((await currentAudience(tx, channelId, [sessionId])).get(sessionId) !== authorId)
        throw apiError('CONVERSATION_NOT_FOUND', 404)
    }
    if (!clientId) {
      await check()
      const message = await create(tx)
      if (!message) throw apiError('MESSAGE_CREATE_FAILED', 500)
      await check()
      return { created: true, message }
    }
    const [claimed] = await tx
      .insert(submissions)
      .values({ authorId, clientId, requestHash, channelId })
      .onConflictDoNothing({ target: [submissions.authorId, submissions.clientId] })
      .returning({ id: submissions.clientId })
    const key = and(eq(submissions.authorId, authorId), eq(submissions.clientId, clientId))
    await check()
    if (!claimed) {
      const [receipt] = await tx.select().from(submissions).where(key)
      if (receipt?.requestHash !== requestHash) throw apiError('MESSAGE_CLIENT_ID_CONFLICT', 409)
      if (!receipt.messageId) throw apiError('MESSAGE_REMOVED', 409)
      const [message] = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.id, receipt.messageId),
            eq(messages.channelId, channelId),
            eq(messages.authorId, authorId),
          ),
        )
        .for('share')
      if (!message) throw apiError('MESSAGE_REMOVED', 409)
      await check()
      return { created: false, message }
    }
    const message = await create(tx)
    if (!message) throw apiError('MESSAGE_CREATE_FAILED', 500)
    if (input.upload) await input.upload.attach(tx, authorId, message.id)
    await tx.update(submissions).set({ messageId: message.id }).where(key)
    await check()
    return { created: true, message }
  })
}

export async function changeAsAuthor<T>(
  db: Database,
  id: string,
  sender: string,
  sessionId: string | undefined,
  apply: (tx: DatabaseExecutor) => Promise<T>,
) {
  if (!sessionId) return apply(db)
  return db.transaction(async (tx) => {
    const [source] = await tx
      .select({ room: messages.channelId, author: messages.authorId })
      .from(messages)
      .where(eq(messages.id, id))
      .for('update')
    if (!source) throw apiError('MESSAGE_NOT_FOUND', 404)
    if (source.author !== sender) throw apiError('MESSAGE_AUTHOR_REQUIRED', 403)
    const check = async () => {
      const access = await currentAudience(tx, source.room, [sessionId])
      if (access.get(sessionId) !== sender) throw apiError('CONVERSATION_NOT_FOUND', 404)
    }
    await check()
    const result = await apply(tx)
    await check()
    return result
  })
}
