import { parseArgs } from 'node:util'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import {
  computerStatus,
  formatComputerStatus,
} from '../src/modules/compute/services/computer-status'

async function inspect(url: string) {
  // Do not open the normal application pools or let driver notices bypass redaction.
  const client = postgres(url, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: {
      application_name: 'computer-status',
      default_transaction_read_only: true,
      statement_timeout: 5000,
      lock_timeout: 1000,
      TimeZone: 'UTC',
    },
  })
  try {
    return await drizzle(client).transaction((tx) => computerStatus(tx), {
      accessMode: 'read only',
    })
  } finally {
    await client.end({ timeout: 2 })
  }
}

let failure = 'invalid_arguments'
try {
  const { values } = parseArgs({
    options: {
      json: { type: 'boolean' },
      check: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      'computer-status [--json] [--check]   0 report / 1 unhealthy (--check) / 2 unavailable',
    )
  } else {
    failure = 'missing_database'
    if (!process.env.DATABASE_URL) throw Error()
    failure = 'configuration_or_database_error'
    const status = await inspect(process.env.DATABASE_URL)
    console.log(values.json ? JSON.stringify(status) : formatComputerStatus(status))
    if (values.check && !status.ok) process.exitCode = 1
  }
} catch {
  // A database or parser error may include the DSN, parameter values or a path.
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, issues: [failure] }))
  else console.error('computer-status ' + failure)
  process.exitCode = 2
}
