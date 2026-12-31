import { getRedisClient, presenceKeys } from './redis'
import { logger } from './logger'

export async function currentActivities(ids: string[]) {
  const activity = new Map<string, string>()
  if (!ids.length) return activity
  try {
    const redis = await getRedisClient()
    if (!redis) return activity
    const values = await redis.mGet(ids.map((id) => presenceKeys.userActivity(id)))
    for (const [index, value] of values.entries()) {
      if (!value) continue
      try {
        const parsed = JSON.parse(value)
        if (typeof parsed?.activity === 'string') activity.set(ids[index]!, parsed.activity)
      } catch {
        // An expired or malformed presence must not hide the rest of the list.
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Could not read Bot activity')
  }
  return activity
}
