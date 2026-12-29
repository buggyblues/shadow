import { startAccountApi } from './entrypoints/account'
import { closeDatabaseConnections } from './db'
startAccountApi().catch(async (e) => {
  console.error(
    'Platform startup failed',
    e.name,
    e.code ?? e.cause?.code ?? 'unknown',
    e.cause?.routine ?? '',
  )
  await closeDatabaseConnections()
  process.exitCode = 1
})
