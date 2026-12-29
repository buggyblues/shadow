import 'dotenv/config'
import { startFullApi } from './entrypoints/api'
import { logger } from './infrastructure/logger'

startFullApi().catch((error) => {
  logger.fatal({ err: error }, 'Failed to start server')
  process.exit(1)
})
