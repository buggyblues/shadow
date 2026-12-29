import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { registerMessageHistory } from '../messages/history'
import { registerMessageSend } from '../messages/send'
import { registerMessagePolls } from '../messages/polls'
import { registerMessageInteractions } from '../messages/interactions'
import { registerMessageModeration } from '../messages/moderation'
import { registerMessageThreads } from '../messages/threads'
import { registerMessagePins } from '../messages/pins'
import { registerMessageReactions } from '../messages/reactions'
export function createMessageHandler(container: AppContainer) {
  const messageHandler = new Hono()

  messageHandler.use('*', authMiddleware)
  registerMessageHistory(messageHandler, container)
  registerMessageSend(messageHandler, container)
  registerMessagePolls(messageHandler, container)
  registerMessageInteractions(messageHandler, container)
  registerMessageModeration(messageHandler, container)
  registerMessageThreads(messageHandler, container)
  registerMessagePins(messageHandler, container)
  registerMessageReactions(messageHandler, container)
  return messageHandler
}
