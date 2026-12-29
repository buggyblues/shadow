import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { closeDatabaseConnections, db } from '../src/db'
import { harnessCatalog } from '../src/lib/harness-contract'
import { harnessDocker } from '../src/lib/harness-docker'
import { reconcileHosting } from '../src/modules/agents/services/harness-hosting.service'
import {
  announce,
  placeWorker,
  pulseWorkers,
} from '../src/modules/agents/services/harness-scheduler.service'

let stopping = false
process.on('SIGINT', () => {
  stopping = true
})
process.on('SIGTERM', () => {
  stopping = true
})
try {
  if (!process.env.DATABASE_URL || process.env.SHADOW_HARNESS_RELEASES === undefined)
    throw Error('Configure DATABASE_URL and SHADOW_HARNESS_RELEASES')
  if (process.env.SHADOW_HARNESS_USERS === undefined) throw Error('Configure SHADOW_HARNESS_USERS')
  const users = new Set(process.env.SHADOW_HARNESS_USERS.split(',').map((v) => v.trim()))
  const catalog = harnessCatalog()
  const docker = await harnessDocker(db)
  const slots = z.coerce
    .number()
    .int()
    .min(1)
    .max(128)
    .parse(process.env.SHADOW_HARNESS_SLOTS ?? 4)
  async function loop(task: () => Promise<unknown>, delay: number) {
    while (!stopping) {
      try {
        const worked = await task()
        if (!worked || delay) await sleep(delay || 1000)
      } catch {
        console.error('Harness supervisor iteration failed')
        await sleep(2000)
      }
    }
  }
  await Promise.all([
    loop(() => pulseWorkers(db, docker), 3000),
    loop(() => announce(db, docker, slots, catalog, users), 10000),
    loop(() => placeWorker(db, docker), 1000),
    loop(() => reconcileHosting(db, docker, catalog, users), 0),
  ])
} finally {
  await closeDatabaseConnections()
}
