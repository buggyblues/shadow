import { createAppContainer } from '../bootstrap/services'
import { startScheduledJobs } from '../bootstrap/workers'
import { onShutdown } from '../bootstrap/lifecycle'
import { db } from '../db'
import { assertRuntimeDatabase } from '../db/schema-invariants'

if (!process.env.DATABASE_URL) throw Error('Scheduler requires DATABASE_URL')
await assertRuntimeDatabase(db)
const container = createAppContainer(db)
onShutdown(container, [startScheduledJobs(container)])
console.log('Ninoid scheduler ready')
