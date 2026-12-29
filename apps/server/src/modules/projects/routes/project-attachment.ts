import { z } from 'zod'
import { receiveMessageFile, type MessageUpload } from '../../storage/services/message-files'
import { channelMessageInput } from '../services/project-messages'
const fileMessage = channelMessageInput.extend({
  content: z
    .string()
    .trim()
    .max(8000)
    .refine((value) => !value.includes('\0'))
    .default(''),
})

export function receiveProjectAttachment<T>(
  request: Request,
  send: (message: z.infer<typeof fileMessage>, upload: MessageUpload) => Promise<T>,
) {
  return receiveMessageFile(request, fileMessage, send)
}
