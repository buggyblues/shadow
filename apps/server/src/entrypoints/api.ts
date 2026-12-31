import { seedAdminAccount } from '../bootstrap/administrator'
import { assertRuntimeDatabase } from '../db/schema-invariants'
import { syncDatabaseSchema } from '../bootstrap/database'
import { startRealtime } from '../bootstrap/realtime'
import { onShutdown } from '../bootstrap/lifecycle'
import { startScheduledJobs } from '../bootstrap/workers'
import 'dotenv/config'
import { serve } from '@hono/node-server'
import { Server as SocketIOServer } from 'socket.io'
import { createApp } from '../bootstrap/application'
import { type AppContainer, createAppContainer } from '../bootstrap/services'
import { closeDatabaseConnections, db } from '../db'
import { logger } from '../infrastructure/logger'

const PORT = Number(process.env.PORT ?? 3002)
const SOCKET_IO_PING_INTERVAL_MS = parsePositiveIntegerEnv('SOCKET_IO_PING_INTERVAL_MS', 25_000)
const SOCKET_IO_PING_TIMEOUT_MS = parsePositiveIntegerEnv('SOCKET_IO_PING_TIMEOUT_MS', 45_000)

function parsePositiveIntegerEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

async function initializeRuntimeServices(container: AppContainer) {
  const mediaService = container.resolve('mediaService')
  await mediaService.init()
}

export async function startFullApi() {
  const skipStartupBootstrap = process.env.SHADOWOB_SKIP_STARTUP_BOOTSTRAP === 'true'
  const bootstrapOnly = process.env.SHADOWOB_SERVER_BOOTSTRAP_ONLY === 'true'

  if (skipStartupBootstrap) {
    logger.info('Skipping startup bootstrap tasks')
    await assertRuntimeDatabase(db)
  } else {
    await syncDatabaseSchema()
  }

  // Create DI container
  const io = new SocketIOServer({
    cors: {
      origin: process.env.CORS_ORIGIN ?? 'http://localhost:3000',
      methods: ['GET', 'POST'],
    },
    transports: ['websocket', 'polling'],
    pingInterval: SOCKET_IO_PING_INTERVAL_MS,
    pingTimeout: SOCKET_IO_PING_TIMEOUT_MS,
  })
  const container = createAppContainer(db, io)
  await initializeRuntimeServices(container)

  if (!skipStartupBootstrap) {
    await seedAdminAccount(db)
  }

  if (bootstrapOnly) {
    logger.info('Server startup bootstrap completed')
    await closeDatabaseConnections()
    return
  }

  const stopRealtime = await startRealtime(io, container)
  // Create Hono app with DI container
  const app = createApp(container)

  // Start HTTP server with Hono
  const server = serve(
    {
      fetch: app.fetch,
      port: PORT,
      hostname: process.env.HOST === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0',
    },
    (info) => {
      logger.info(`🚀 Shadow Server running on http://localhost:${info.port}`)
    },
  )

  io.attach(server)
  const stopJobs =
    process.env.SHADOW_SCHEDULER === 'external' ? async () => {} : startScheduledJobs(container)
  return onShutdown(container, [stopJobs, stopRealtime], io)
}
