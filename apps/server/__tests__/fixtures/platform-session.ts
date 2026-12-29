import { once } from 'node:events'
import { closeRedisClient } from '../../src/infrastructure/redis'
import { desktopProviders } from './desktop-providers'
import { platformSite } from './platform-site'

if (!process.env.SHADOW_TEST_CREATIVE || process.env.SHADOW_TEST_BROWSER !== '1')
  throw Error('Isolated browser fixture only')
// A browser run may be cancelled while the private worker is booting.
// Keep the teardown path alive even if the parent closes its pipe early.
const closing = new AbortController()
const stop = () => closing.abort()
process.stdin.once('end', stop)
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
process.stdin.resume()
let site: Awaited<ReturnType<typeof platformSite>> | undefined
try {
  site = await platformSite(process.argv.includes('--desktop-oauth') ? desktopProviders : undefined)
  if (!closing.signal.aborted) {
    console.log('PLATFORM ' + site.origin)
    await once(closing.signal, 'abort')
  }
} finally {
  process.stdin.pause()
  try {
    await site?.close()
  } finally {
    await closeRedisClient()
  }
}
