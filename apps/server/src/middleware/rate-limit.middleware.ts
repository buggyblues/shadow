import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Next } from 'hono'
import { getRedisClient } from '../infrastructure/redis'

type RateLimitBucket = {
  count: number
  resetAt: number
}

type RateLimitOptions = {
  namespace: string
  windowMs: number
  limit: number
  keyGenerator?: (c: Context) => string
}

const fallbackBuckets = new Map<string, RateLimitBucket>()
let nextCleanup = 0
// Set the TTL in the same command. A process stopping between INCR and EXPIRE
// used to leave a permanent lockout. Repair unbounded legacy counters too.
const incrementWindow = `local count=redis.call('INCR',KEYS[1])
local ttl=redis.call('PTTL',KEYS[1])
if ttl<0 then
  ttl=tonumber(ARGV[1])
  redis.call('PEXPIRE',KEYS[1],ttl)
end
return {count,ttl}`
let cachedDisableRateLimits: boolean | null = null
let disableRateLimitsReadPromise: Promise<boolean> | null = null

function envFlagEnabled(value: string | undefined) {
  if (!value) return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

async function readEnvFileFlag(filePath: string, key: string) {
  let content: string
  try {
    content = await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
  const lines = content.split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const index = line.indexOf('=')
    if (index < 0 || line.slice(0, index).trim() !== key) continue
    return line
      .slice(index + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '')
  }
  return undefined
}

async function readDisableRateLimitsFromEnvFiles() {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../.env'),
    path.resolve(process.cwd(), '../../.env'),
    path.resolve(moduleDir, '../../.env'),
    path.resolve(moduleDir, '../../../../.env'),
  ]
  for (const filePath of [...new Set(candidates)]) {
    const value = await readEnvFileFlag(filePath, 'SHADOWOB_DISABLE_RATE_LIMITS')
    if (value !== undefined) return envFlagEnabled(value)
  }
  return false
}

export async function areRateLimitsDisabled() {
  if (process.env.SHADOWOB_DISABLE_RATE_LIMITS !== undefined) {
    return envFlagEnabled(process.env.SHADOWOB_DISABLE_RATE_LIMITS)
  }
  if (cachedDisableRateLimits !== null) return cachedDisableRateLimits
  disableRateLimitsReadPromise ??= readDisableRateLimitsFromEnvFiles().then((value) => {
    cachedDisableRateLimits = value
    return value
  })
  cachedDisableRateLimits = await disableRateLimitsReadPromise
  return cachedDisableRateLimits
}

function getClientIp(c: Context) {
  return (
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    c.req.header('cf-connecting-ip') ||
    'unknown'
  )
}

function fallbackIncrement(key: string, windowMs: number) {
  const now = Date.now()
  if (now >= nextCleanup) {
    for (const [id, value] of fallbackBuckets) if (value.resetAt <= now) fallbackBuckets.delete(id)
    nextCleanup = now + 60000
  }
  const bucket = fallbackBuckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    const next = { count: 1, resetAt: now + windowMs }
    fallbackBuckets.set(key, next)
    return next
  }
  bucket.count += 1
  return bucket
}

async function incrementRateLimit(key: string, windowMs: number) {
  if (process.env.REDIS_URL) {
    const redis = await getRedisClient()
    if (redis) {
      const result = await redis.eval(incrementWindow, {
        keys: [key],
        arguments: [String(windowMs)],
      })
      if (!Array.isArray(result) || typeof result[0] !== 'number' || typeof result[1] !== 'number')
        throw Error('Invalid rate limit state')
      return { count: result[0], resetAt: Date.now() + result[1] }
    }
  }

  return fallbackIncrement(key, windowMs)
}

export function createRateLimitMiddleware(options: RateLimitOptions) {
  return async (c: Context, next: Next): Promise<Response | undefined> => {
    if (await areRateLimitsDisabled()) {
      await next()
      return
    }

    const identity = options.keyGenerator?.(c) ?? getClientIp(c)
    const key = `rate:${options.namespace}:${identity}`
    const bucket = await incrementRateLimit(key, options.windowMs).catch(() => null)
    if (!bucket) {
      c.header('Retry-After', '3')
      return c.json({ ok: false, code: 'RATE_LIMIT_UNAVAILABLE' }, 503)
    }
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000))

    c.header('X-RateLimit-Limit', String(options.limit))
    c.header('X-RateLimit-Remaining', String(Math.max(options.limit - bucket.count, 0)))
    c.header('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)))

    if (bucket.count > options.limit) {
      c.header('Retry-After', String(retryAfterSeconds))
      return c.json(
        {
          ok: false,
          error: 'Too many requests',
          code: 'RATE_LIMITED',
          retryAfter: retryAfterSeconds,
        },
        429,
      )
    }

    await next()
  }
}
