import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { closeDatabaseConnections, db } from '../src/db'
import { applicationZone, appPeers } from '../src/lib/application-contract'
import { refreshDomains } from '../src/modules/applications/services/application-domain.service'
import { applicationHost } from '../src/modules/applications/services/application-host.service'

const env = process.env
const slots = z.coerce
  .number()
  .int()
  .min(0)
  .max(128)
  .parse(env.SHADOW_APP_SLOTS ?? 1)
if (
  !env.DATABASE_URL ||
  (slots > 0 && (!env.SHADOW_APP_USERS || !env.SHADOW_APP_IMAGE)) ||
  (slots === 0 && !env.SHADOW_APP_PEERS)
)
  throw Error('Configure app hosting')
const host = applicationHost(
  db,
  applicationZone(),
  env.SHADOW_APP_IMAGE ?? '',
  new Set((env.SHADOW_APP_USERS ?? '').split(',').map((s) => s.trim())),
  slots,
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .parse(env.SHADOW_APP_NODE ?? 'local'),
  appPeers(env.SHADOW_APP_PEERS),
)
host.server.listen(
  z.coerce
    .number()
    .int()
    .min(1024)
    .max(65535)
    .parse(env.SHADOW_APP_PORT ?? 3720),
  '127.0.0.1',
)
let stop = false
let nextDns = 0
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    stop = true
    host.server.close()
  })
while (!stop) {
  if (slots > 0 && Date.now() >= nextDns) {
    nextDns = Date.now() + 300000
    void refreshDomains(db, applicationZone()).catch(() =>
      console.error('Application DNS refresh failed'),
    )
  }
  await host.reconcile().catch(() => console.error('Application reconciliation failed'))
  await sleep(5000)
}
await closeDatabaseConnections()
