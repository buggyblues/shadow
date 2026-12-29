import { z } from 'zod'
import { closeDatabaseConnections, db } from '../src/db'
import { docker } from '../src/lib/harness-docker'
import { accessGateway } from '../src/ws/computer-access.gateway'

const env = process.env
if (!env.DATABASE_URL || !env.SHADOW_ACCESS_IMAGE || !env.SHADOW_ACCESS_USERS)
  throw Error('Missing access gateway configuration')
const daemon = await docker('info', '--format', '{{.ID}}')
if (!daemon) throw Error('Missing Docker daemon')
const users = new Set(
  env.SHADOW_ACCESS_USERS.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
)
const gateway = accessGateway(
  db,
  daemon,
  env.SHADOW_ACCESS_IMAGE,
  users,
  z.coerce
    .number()
    .int()
    .min(1)
    .max(64)
    .parse(env.SHADOW_ACCESS_SLOTS ?? 1),
)
gateway.server.listen(
  z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .parse(env.SHADOW_ACCESS_PORT ?? 3710),
  '127.0.0.1',
)
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  // Bound even a stuck driver or Docker process during forced cleanup.
  setTimeout(() => process.exit(1), 30000).unref()
  try {
    if (!(await gateway.shutdown())) {
      console.error('Access gateway stopped before every workspace was saved and released')
      process.exitCode = 1
    }
  } finally {
    await closeDatabaseConnections()
  }
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    void stop().catch(() => {
      console.error('Access gateway shutdown failed')
      process.exitCode = 1
    })
  })
