import type { Socket } from 'socket.io'
import { z } from 'zod'
import {
  voiceJoinSchema,
  voiceParticipantSelectorSchema,
  voiceStatePatchSchema,
} from '../validation/voice.schema'

const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase())
const channel = z.object({ channelId: uuid })
const thread = z.object({ threadId: uuid })
const participant = voiceParticipantSelectorSchema.extend({ channelId: uuid })
const commands = new Map<string, z.ZodTypeAny>([
  ['channel:join', channel],
  ['channel:leave', channel],
  ['thread:join', thread],
  ['thread:leave', thread],
  ['message:send', channel.passthrough()],
  ['message:typing', channel.extend({ typing: z.boolean().optional() })],
  ['presence:update', z.object({ status: z.enum(['online', 'idle', 'dnd', 'offline']) })],
  ['presence:activity', channel.extend({ activity: z.string().max(256).nullable() })],
  ['voice:join', voiceJoinSchema.extend({ channelId: uuid })],
  ['voice:leave', participant],
  ['voice:state:update', voiceStatePatchSchema.extend({ channelId: uuid })],
  ['voice:heartbeat', participant],
  ['voice:token:renew', participant],
])

// Socket.IO dispatches listener arguments directly. Validate before object
// destructuring, including the optional acknowledgement position.
export function validateRoomCommands(socket: Socket) {
  socket.use((packet, next) => {
    const schema = commands.get(packet[0])
    if (!schema) return next()
    const result = schema.safeParse(packet[1])
    const ack = packet.at(-1)
    if (
      !result.success ||
      packet.length > 3 ||
      (packet.length === 3 && typeof ack !== 'function')
    ) {
      if (typeof ack === 'function')
        ack({ ok: false, error: 'Invalid event', code: 'INVALID_EVENT' })
      else if (packet[0] === 'message:send') socket.emit('error', { message: 'Invalid message' })
      return
    }
    packet[1] = result.data
    next()
  })
}
