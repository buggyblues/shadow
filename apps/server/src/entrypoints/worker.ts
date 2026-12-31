import { setTimeout as sleep } from 'node:timers/promises'
import { closeDatabaseConnections, db } from '../db'
import { dockerSandboxRunner } from '../lib/docker-sandbox-runner'
import { processJob } from '../modules/compute/services/sandbox-job.service'

import { collectWorkspaceStorage } from '../modules/storage/services/workspace-gc.service'

let stopping = false
let sweep: Promise<void> | undefined
let nextSweep = 0
process.on('SIGINT', () => {
  stopping = true
})
process.on('SIGTERM', () => {
  stopping = true
})
try {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL')
  const runner = await dockerSandboxRunner(process.env.SHADOW_SANDBOX_IMAGE ?? '')
  while (!stopping) {
    if (process.env.SHADOW_WORKSPACE_GC === 'true' && !sweep && Date.now() >= nextSweep) {
      nextSweep = Date.now() + 3600000
      sweep = collectWorkspaceStorage(db)
        .then((report) => {
          console.log('Workspace GC', report)
        })
        .catch(() => {
          console.error('Workspace GC failed')
        })
        .finally(() => {
          sweep = undefined
        })
    }
    try {
      if (!(await processJob(db, runner))) await sleep(1000)
    } catch {
      console.error('Sandbox worker failed to process queue or clean up container')
      await sleep(5000)
    }
  }
} finally {
  await sweep
  await closeDatabaseConnections()
}
