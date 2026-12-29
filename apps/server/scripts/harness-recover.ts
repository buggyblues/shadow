import { parseArgs } from 'node:util'
import { z } from 'zod'
import { closeDatabaseConnections, db } from '../src/db'
import { harnessCatalog } from '../src/lib/harness-contract'
import { harnessDocker } from '../src/lib/harness-docker'
import { recoverHosting } from '../src/modules/agents/services/harness-recovery.service'

try {
  const { values } = parseArgs({
    options: {
      hostingId: { type: 'string' },
      generation: { type: 'string' },
      source: { type: 'string' },
      ticket: { type: 'string' },
      fenced: { type: 'boolean', default: false },
    },
  })
  const input = z
    .object({
      hostingId: z.string().uuid(),
      generation: z.coerce.number().int().positive().max(2147483645),
      source: z.string().min(1),
      ticket: z.string().uuid(),
      fenced: z.boolean(),
    })
    .parse(values)
  if (!process.env.DATABASE_URL || !process.env.SHADOW_HARNESS_USERS)
    throw Error('Missing supervisor configuration')
  const users = new Set(process.env.SHADOW_HARNESS_USERS.split(',').map((s) => s.trim()))
  console.log(await recoverHosting(db, await harnessDocker(db), harnessCatalog(), users, input))
} finally {
  await closeDatabaseConnections()
}
