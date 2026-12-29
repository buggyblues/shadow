// Child of local-recovery.mjs. Each logical node has a separate event loop,
// gateway and lease, even though the isolated test guests use one Docker engine.
import assert from 'node:assert/strict'
import { once } from 'node:events'

const env = process.env
assert.ok(process.send && env.DOCKER_HOST?.startsWith('unix:///') && !env.DOCKER_CONTEXT)
assert.match(env.NINOID_RECOVERY_NODE ?? '', /^shadow-recovery-[a-f0-9]{16}-[ab]$/)
assert.equal(new URL(env.DATABASE_URL).hostname, '127.0.0.1')
assert.equal(env.MINIO_ENDPOINT, '127.0.0.1')
assert.match(env.SHADOW_WORKSPACE_BUCKET ?? '', /^shadow-recovery-[a-f0-9]{16}$/)

const { db, closeDatabaseConnections } = await import('../../../apps/server/src/db/index.ts')
const { accessGateway } = await import('../../../apps/server/src/ws/computer-access.gateway.ts')
const gateway = accessGateway(
  db,
  env.NINOID_RECOVERY_NODE,
  env.SHADOW_ACCESS_IMAGE,
  new Set([env.SHADOW_ACCESS_USERS]),
  1,
)
gateway.server.listen(0, '127.0.0.1')
await once(gateway.server, 'listening')
process.send(gateway.server.address().port)

let closing = false
async function close() {
  if (closing) return
  closing = true
  gateway.close()
  await closeDatabaseConnections()
  if (process.connected) process.disconnect()
}
for (const signal of ['SIGTERM', 'SIGINT', 'disconnect']) process.once(signal, close)
