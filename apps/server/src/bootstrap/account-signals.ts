import type { Server } from 'socket.io'
import type { Database } from '../db'
import { setupAccountConversations } from '../modules/messaging/realtime/account-conversations'
import { setupNotificationCenter } from '../modules/notifications/realtime/notification-center'

export async function startAccountSignals(io: Server, db: Database) {
  const stopInbox = await setupNotificationCenter(io, db)
  try {
    const stopConversations = await setupAccountConversations(io, db)
    return async () => {
      await Promise.all([stopConversations(), stopInbox()])
    }
  } catch (error) {
    await stopInbox()
    throw error
  }
}
