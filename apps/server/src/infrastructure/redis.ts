import { createClient, type RedisClientType } from 'redis'
import { logger } from './logger'

let client: ReturnType<typeof createClient> | undefined
let pending: Promise<RedisClientType> | undefined

// A single in-flight handshake for all request paths. Bound each wait and
// reject stale writes instead of queueing them through a network partition.
export async function getRedisClient(): Promise<RedisClientType | null> {
  const url = process.env.REDIS_URL?.trim()
  if (!url) return null
  if (client?.isReady) return client as RedisClientType
  if (pending) return pending
  if (client?.isOpen) throw Error('Redis reconnecting')
  const instance = createClient({
    url,
    disableOfflineQueue: true,
    commandOptions: { timeout: 3500 },
    socket: { connectTimeout: 2000 },
  })
  client = instance
  instance.on('error', () => logger.warn('Redis connection unavailable'))
  instance.on('ready', () => logger.info('Redis connected'))
  let timeout: ReturnType<typeof setTimeout> | undefined
  const first = Promise.race([
    instance.connect().then(() => instance as RedisClientType),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(Error('Redis connection timed out')), 2500)
      timeout.unref()
    }),
  ]).finally(() => {
    if (client === instance) pending = undefined
    clearTimeout(timeout)
  })
  pending = first
  return first
}

export async function closeRedisClient() {
  const instance = client
  client = undefined
  pending = undefined
  if (!instance?.isOpen) return
  if (instance.isReady) await instance.close()
  else instance.destroy()
  logger.info('Redis connection closed')
}

/** Redis key helpers for presence */
export const presenceKeys = {
  onlineSockets: (userId: string) => `presence:online:${userId}`,
  onlineSocket: (userId: string, socketId: string) => `presence:online:${userId}:${socketId}`,
  userActivity: (userId: string) => `presence:activity:${userId}`,
}
