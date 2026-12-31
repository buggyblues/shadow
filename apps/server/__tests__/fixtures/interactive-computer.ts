import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { cloudGrants } from '../../src/modules/compute/services/cloud-grants'
import type { accountFixture } from './account-site'
import type { CreativeListener } from './agent-tunnel'

const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const localImage = /^[a-z0-9][a-z0-9._:/@-]*$/i

// Check opt-in and endpoints before the site creates a schema or buckets.
// The image must already exist on the selected local Unix-socket daemon.
export function interactiveImage(env: NodeJS.ProcessEnv) {
  if (
    env.SHADOW_TEST_BOT === '1' &&
    (env.SHADOW_TEST_INTERACTIVE !== '1' || !localImage.test(env.NINOID_LOCAL_AGENT_IMAGE ?? ''))
  )
    throw Error('Bot fixture needs SHADOW_TEST_INTERACTIVE=1 and NINOID_LOCAL_AGENT_IMAGE')
  if (env.SHADOW_TEST_INTERACTIVE !== '1') return
  const database = URL.parse(env.DATABASE_URL ?? '')
  const image = env.NINOID_LOCAL_ACCESS_IMAGE
  if (
    env.SHADOW_TEST_BROWSER !== '1' ||
    env.SHADOW_TEST_RUSTFS !== '1' ||
    !database ||
    !['postgresql:', 'postgres:'].includes(database.protocol) ||
    !loopback.has(database.hostname) ||
    [...database.searchParams.keys()].some((key) => key !== 'sslmode') ||
    !loopback.has(env.MINIO_ENDPOINT ?? '') ||
    !env.DOCKER_HOST?.startsWith('unix:///') ||
    env.DOCKER_CONTEXT ||
    !image ||
    !localImage.test(image)
  )
    throw Error(
      'Interactive fixture needs loopback PostgreSQL and RustFS, a local Docker socket and NINOID_LOCAL_ACCESS_IMAGE',
    )
  return image
}

// The same grant factory backs both endpoints. Capture the configuration
// synchronously, then restore the environment before yielding to other code.
function bindGrants(
  user: string,
  daemon: string,
  port: number,
  bind: () => ReturnType<typeof cloudGrants>,
) {
  const settings = {
    SHADOW_SANDBOX_CODE_USERS: user,
    SHADOW_ACCESS_USERS: user,
    SHADOW_ACCESS_ROUTES: JSON.stringify({ [daemon]: 'ws://127.0.0.1:' + port + '/access' }),
  }
  const prior = Object.keys(settings).map((name) => [name, process.env[name]] as const)
  try {
    Object.assign(process.env, settings)
    return bind()
  } finally {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

export type InteractiveSite = Awaited<ReturnType<typeof accountFixture>>

export async function verifyInteractiveSite(
  { schema, client }: InteractiveSite,
  user: string,
  tag = interactiveImage(process.env),
) {
  if (
    !tag ||
    interactiveImage(process.env) !== tag ||
    !/^account_test_[a-f0-9]{32}$/.test(schema) ||
    !/^shadow-platform-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
      process.env.SHADOW_WORKSPACE_BUCKET ?? '',
    )
  )
    throw Error('Expected a disposable account schema and workspace bucket')
  const [scope] = await client`select current_schemas(false) = array[${schema}]::name[]
    and exists (select 1 from users where id=${user} and email='team@example.test') as isolated`
  if (!scope?.isolated)
    throw Error('Interactive fixture requires a private test account and schema')
}

export async function startInteractiveComputer(
  site: InteractiveSite,
  user: string,
  tag: string,
  bind: (operator?: string) => ReturnType<typeof cloudGrants>,
  listener: CreativeListener,
) {
  await verifyInteractiveSite(site, user, tag)
  const { db } = site
  const { docker } = await import('../../src/lib/harness-docker')
  const { accessGateway } = await import('../../src/ws/computer-access.gateway')
  const daemon = await docker('info', '--format', '{{.ID}}')
  const image = await docker('image', 'inspect', '--format', '{{.Id}}', tag)
  if (!daemon) throw Error('Missing local Docker daemon identity')
  const gateway = accessGateway(db, daemon, image, new Set([user]), 1)
  let stopBot: (() => Promise<void>) | undefined
  const shutdown = async () => {
    try {
      return await gateway.shutdown(30000)
    } finally {
      await stopBot?.()
    }
  }
  try {
    gateway.server.listen(0, '127.0.0.1')
    await once(gateway.server, 'listening')
    const address = gateway.server.address()
    if (!address || typeof address === 'string') throw Error('Missing interactive gateway address')
    if (process.env.SHADOW_TEST_BOT === '1') {
      const { startInteractiveBot } = await import('./interactive-bot')
      stopBot = await startInteractiveBot(site, user, daemon, listener, address.port)
    }
    const grants = bindGrants(user, daemon, address.port, () => bind(stopBot ? user : undefined))
    // Do not expose the test site until a real access lease is visible.
    for (let attempt = 0; attempt < 120; attempt++) {
      if ((await grants.permissions(db, user)).computerWorkerOnline) return shutdown
      await delay(150)
    }
    throw Error('Timed out waiting for local interactive worker lease')
  } catch (error) {
    await shutdown()
    throw error
  }
}
