import { seedAdminAccount } from '../bootstrap/administrator'
import { syncDatabaseSchema } from '../bootstrap/database'
import { startRealtime } from '../bootstrap/realtime'
import { onShutdown } from '../bootstrap/lifecycle'
import { startAccountWorkers } from '../bootstrap/workers'
import { createAppContainer } from '../bootstrap/services'
import { createAccountApp } from '../bootstrap/platform'
import { serve } from '@hono/node-server'
import type { Hono } from 'hono'
import { Server } from 'socket.io'
import { db } from '../db'
import {
  accountSites,
  createFederationHandler,
} from '../modules/integrations/routes/platform-federation.handler'
import { workspaceBucket, workspaceClient } from '../lib/workspace-objects'
import { accountSite } from '../middleware/platform-account'
import { cloudGrants } from '../modules/compute/services/cloud-grants'
import { appEdge } from '../modules/applications/services/computer-app-access'
import { loadAppRuntime } from '../modules/applications/services/computer-app-runtime'

// This deployment mounts the account and project APIs selected by the Ninoid gateway.
// The full server also mounts standalone clients and privileged operator APIs. Account-only deployments own business scheduling unless an external scheduler is selected.
export async function startAccountApi() {
  const env = process.env
  const primary = accountSite()
  if (!primary || !env.DATABASE_URL || !env.JWT_SECRET || env.JWT_SECRET.length < 32)
    throw Error('Missing platform configuration')
  const sites = accountSites(primary)
  const buckets = [workspaceBucket(), env.SHADOW_CREATIVE_BUCKET]
  if (
    !buckets[0] ||
    !buckets[1] ||
    buckets[0] === buckets[1] ||
    buckets.includes(env.MINIO_BUCKET || 'shadow')
  )
    throw Error('Use two dedicated private buckets')
  const storage = workspaceClient()
  await syncDatabaseSchema()
  await seedAdminAccount(db)
  for (const name of buckets) {
    if (!name || (await storage.bucketExists(name))) continue
    try {
      await storage.makeBucket(name, env.MINIO_REGION || 'us-east-1')
    } catch (error) {
      // A second API may have provisioned the same bucket during bootstrap.
      if (
        (error as { code?: string }).code !== 'BucketAlreadyOwnedByYou' ||
        !(await storage.bucketExists(name))
      )
        throw error
    }
  }
  const io = new Server({ maxHttpBufferSize: 8192, serveClient: false })
  const container = createAppContainer(db, io)
  const stopNotifications = await startRealtime(io, container, sites)
  const federation = createFederationHandler(
    db,
    primary,
    container.resolve('authService').provision,
    sites,
  )
  const runtime = loadAppRuntime()
  const { canPublish } = cloudGrants()
  const apps = new Map<string, Hono>()
  for (const site of sites.values()) {
    const app = createAccountApp({ site, container, io, federation }, runtime)
    apps.set(site.host, app)
  }
  const stopWorkers = startAccountWorkers(container, runtime)
  // Ingress must route only the dedicated application zone to this listener.
  // Account cookies and Socket.IO middleware never run here.
  const edge =
    runtime &&
    serve({
      hostname: '127.0.0.1',
      port: Number(env.SHADOW_COMPUTER_APP_PORT || 3108),
      fetch: appEdge(db, runtime, canPublish),
    })
  const server = serve(
    {
      hostname: env.SHADOW_ACCOUNT_BIND === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
      port: Number(env.SHADOW_API_PORT || 3000),
      fetch(request) {
        const app = apps.get(request.headers.get('host')?.toLowerCase() || '')
        if (!app) return new Response(null, { status: 400 })
        return app.fetch(request)
      },
    },
    () => console.log('Ninoid account service ready'),
  )
  io.attach(server)

  return onShutdown(
    container,
    [
      async () => {
        if (edge) await new Promise<void>((resolve) => edge.close(() => resolve()))
      },
      stopWorkers,
      stopNotifications,
    ],
    io,
  )
}
