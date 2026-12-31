import type { Database } from '../../../db'
import { apiError } from '../../../lib/api-error'
import {
  attachUpload,
  readMessageFile,
  type MessageUpload,
} from '../../storage/services/message-files'
import { currentAudience } from '../data/conversation-audience'
import type { MessageSubmission } from '../data/message-submissions'

export function prepareAttachment(file: MessageUpload): NonNullable<MessageSubmission['upload']> {
  return {
    filename: file.filename,
    contentType: file.contentType,
    sha256: file.entry.sha256,
    attach: (tx, author, messageId) => attachUpload(tx, author, messageId, file),
  }
}

export async function conversationFile(
  db: Database,
  session: { sessionId: string; userId: string },
  ids: { channelId: string; messageId: string; attachmentId: string },
  head: boolean,
) {
  const { channelId, messageId, attachmentId } = ids
  const { sessionId, userId } = session
  return db.transaction(async (tx) => {
    const canRead = async () =>
      (await currentAudience(tx, channelId, [sessionId])).get(sessionId) === userId
    if (!(await canRead())) throw apiError('ATTACHMENT_NOT_FOUND', 404)
    const response = await readMessageFile(
      tx,
      channelId,
      messageId,
      attachmentId,
      'conversation',
      head,
    )
    if (!response || !(await canRead())) {
      await response?.body?.cancel()
      throw apiError('ATTACHMENT_NOT_FOUND', 404)
    }
    return response
  })
}
