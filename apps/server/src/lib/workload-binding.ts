import { execFile } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../db'
import { cloudComputers, harnessLeases } from '../db/schema'
import { latestCheckpoint } from '../modules/agents/services/harness-checkpoint.service'
import { ownsWorker } from '../modules/compute/services/compute-fence'
import { readSnapshot, snapshotRow } from '../modules/storage/services/sandbox-workspace.service'
import { tree } from '../modules/storage/services/shared-workspace.service'
import { lockOwner } from '../modules/storage/services/workspace-quota.service'
import {
  agentHarness,
  agentProvider,
  type HarnessRelease,
  studioProvider,
} from './harness-contract'
import { managedBindings, validAgentModel } from './project-agent'
import { maxTransfer, validTree } from './workspace-limits'
import { checkpointManifest, validCheckpointTree, workspaceBucket } from './workspace-objects'
import { verifiedBytes } from './workspace-transfer'

// Keep the existing network namespace for already provisioned workers.
export const workloadNetwork = /^shadow-(?:workload|ninoid)-[a-z0-9-]{1,48}$/
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
const secret = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[!-~]+$/)
const binding = z
  .object({
    hostingId: z.string().uuid(),
    userId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    revision: z.number().int().positive(),
    releaseId: id,
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    url: z
      .string()
      .url()
      .refine((s) => {
        const u = new URL(s)
        return u.protocol === 'https:' && u.origin === s
      }),
    studio: z.literal(true).optional(),
    computerId: z.string().uuid().optional(),
    computerAccess: z.enum(['isolated', 'workspace', 'desktop']).optional(),
    visibilityScope: z.string().min(1).max(512),
    project: id,
    agentId: id,
    provider: agentProvider,
    model: z.string(),
    modelBaseUrl: z.string().optional(),
    network: z.string().regex(workloadNetwork),
    agentToken: secret,
    apiKey: secret,
  })
  .strict()
  .refine(validAgentModel, { path: ['model'] })
export type Binding = z.infer<typeof binding>
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
export function volumeIdentity(b: Binding) {
  return digest(
    JSON.stringify([
      b.hostingId,
      b.userId,
      b.url,
      b.project,
      b.agentId,
      b.visibilityScope,
      b.workspaceId,
      b.revision,
      ...(b.studio ? ['studio-v1'] : []),
    ]),
  )
}
export const bindingDigest = (b: Binding) => digest(JSON.stringify(b))

export function bindingMatchesRelease(b: Binding, release: HarnessRelease) {
  const pin = agentHarness(release)
  return (
    !!pin &&
    pin.id === b.provider &&
    (b.studio || b.modelBaseUrl !== undefined || pin.standalone) &&
    pin.releaseId === b.releaseId &&
    release.imageId === b.imageId &&
    validAgentModel(b)
  )
}

function parseBindings(raw: string) {
  try {
    return z.array(binding).parse(JSON.parse(raw))
  } catch {
    // JSON syntax errors may contain an excerpt of the operator's credentials.
    throw Error('Invalid Ninoid bindings')
  }
}

export function selectBinding(
  raw: string,
  hostingId: string,
  userId: string,
  release: HarnessRelease,
) {
  return matchBinding(parseBindings(raw), hostingId, userId, release)
}
export function matchBinding(
  all: Binding[],
  hostingId: string,
  userId: string,
  release: HarnessRelease,
) {
  const matches = all.filter(
    (b) =>
      b.hostingId === hostingId &&
      b.userId === userId &&
      b.releaseId === release.releaseId &&
      b.imageId === release.imageId,
  )
  if (!matches[0] || matches.length !== 1 || !bindingMatchesRelease(matches[0], release))
    throw Error('Missing or ambiguous Ninoid binding')
  const selected = matches[0]
  if (
    all.some(
      (b) =>
        b.url === selected.url &&
        b.project === selected.project &&
        b.agentId === selected.agentId &&
        (b.hostingId !== hostingId || b.userId !== userId),
    )
  )
    throw Error('Conflicting Ninoid Bot owners')
  return selected
}

export async function loadBinding(
  hostingId: string,
  userId: string,
  release: HarnessRelease,
  db?: Pick<Database, 'execute'>,
) {
  const all = db ? await nodeBindings(db, hostingId) : await readBindings()
  const result = matchBinding(all, hostingId, userId, release)
  if (result.agentToken === 'awaiting-placement') throw Error('Missing lease')
  return result
}
function bindingFile() {
  return process.env.SHADOW_WORKLOAD_BINDINGS_FILE ?? process.env.SHADOW_NINOID_BINDINGS_FILE
}
export async function nodeBindings(db: Pick<Database, 'execute'>, onlyHosting?: string) {
  const external = bindingFile() ? await readBindings() : []
  const managed = z.array(binding).parse(await managedBindings(db, onlyHosting))
  if (!external.length) return managed
  const claimed = await db.execute<{ id: string }>(
    sql`select hosting_id as id from cloud_computers where agent_enabled and hosting_id is not null union select hosting_id from cloud_studio_hostings`,
  )
  const reserved = new Set(claimed.map((r) => r.id))
  return [...external.filter((b) => !b.studio && !reserved.has(b.hostingId)), ...managed]
}
export async function readBindings() {
  const path = bindingFile()
  if (!path || !isAbsolute(path)) throw Error('Missing Ninoid configuration')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.size > 4194304 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    )
      throw Error('Unsafe Ninoid configuration')
    return parseBindings(await file.readFile('utf8'))
  } finally {
    await file.close()
  }
}

export async function sessionKey(identity: string, path = process.env.SHADOW_SESSION_KEY_FILE) {
  if (!path) return undefined
  if (!isAbsolute(path) || !/^[a-f0-9]{64}$/.test(identity))
    throw Error('Invalid session configuration')
  const root = await controlKeyFile(path)
  try {
    return createHmac('sha256', root).update(`workload-session-v1:${identity}`).digest('hex')
  } finally {
    root.fill(0)
  }
}

/** Binary control-plane key. Callers must wipe the returned buffer. */
export async function controlKeyFile(path: string) {
  if (!isAbsolute(path)) throw Error('Invalid key path')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.size !== 32 ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0
    )
      throw Error('Unsafe session key')
    const root = await file.readFile()
    if (root.length !== 32) {
      root.fill(0)
      throw Error('Invalid control key size')
    }
    return root
  } finally {
    await file.close()
  }
}

export async function* deployment(
  db: Database,
  b: Binding,
  existing: boolean,
  leaseToken?: string,
) {
  const bucket = workspaceBucket()
  const identity = volumeIdentity(b)
  const lease = leaseToken
    ? ownsWorker({ hostingId: b.hostingId, userId: b.userId, token: leaseToken, identity })
    : undefined
  async function verifyLease() {
    if (!lease) return
    const [live] = await db.execute(sql`select 1 where ${lease}`)
    if (!live) throw Error('Lost lease')
  }
  await verifyLease()
  const head = await latestCheckpoint(db, { ...b, identity })
  if (head && head.manifest.bucket !== bucket) throw Error('Checkpoint bucket mismatch')
  // Managed Workers boot with the latest shared project and private checkpoint roots.
  // A Studio Bot serves multiple actors. Each visibility scope starts
  // empty and restores only its own private checkpoint. Never seed another
  // member's chat with the computer owner's desktop documents.
  if (b.studio && (!leaseToken || !studioProvider(b.provider)))
    throw Error('Expected a leased Studio worker')
  const shared = b.studio
    ? []
    : !existing && leaseToken
      ? await db.transaction(async (tx) => {
          const [computer] = await tx
            .select({ workspace: cloudComputers.workspaceId })
            .from(cloudComputers)
            .where(
              and(
                eq(cloudComputers.hostingId, b.hostingId),
                eq(cloudComputers.userId, b.userId),
                sql`${cloudComputers.destroyedAt} is null`,
              ),
            )
          if (!computer) return
          if (computer.workspace !== b.workspaceId.toLowerCase())
            throw Error('Mismatched workspace')
          await lockOwner(tx, b.userId)
          const row = await snapshotRow(tx, b.userId, b.workspaceId)
          if (!row) throw Error('Missing workspace')
          const entries = await tree(row)
          const [owned] = await tx
            .update(harnessLeases)
            .set({ workspaceRevision: row.revision })
            .where(
              and(
                eq(harnessLeases.hostingId, b.hostingId),
                eq(harnessLeases.token, leaseToken),
                lease,
              ),
            )
            .returning({ id: harnessLeases.hostingId })
          if (!owned) throw Error('Lost lease')
          return entries
        })
      : undefined
  const snapshot =
    existing || head || shared
      ? undefined
      : await readSnapshot(db, b.userId, b.workspaceId, b.revision)
  if (!existing && !head && !snapshot && !shared) throw Error('Missing Ninoid workspace')
  const files = snapshot?.files ?? []
  const previous = !existing && head ? checkpointManifest.parse(head.manifest).entries : []
  const objects = shared
    ? [
        ...previous.filter((e) => !e.name.startsWith('project/')),
        ...shared.map((e) => ({ ...e, name: 'project/' + e.name })),
      ]
    : head
      ? previous
      : (snapshot?.objects ?? [])
  const entries = [
    ...files.map(({ name, content }) => ({
      name,
      bytes: Buffer.byteLength(content),
      sha256: digest(content),
    })),
    ...objects,
  ]
  if (
    (!head && !shared && !validTree(entries)) ||
    (shared && !validCheckpointTree(entries)) ||
    entries.reduce((total, e) => total + e.bytes, 0) > maxTransfer
  )
    throw Error('Invalid workspace seed')
  const { url, project, agentId, visibilityScope, model, agentToken, apiKey } = b
  yield Buffer.from(
    JSON.stringify({
      identity,
      restore: !!head || !!shared,
      config: {
        leaseToken,
        checkpoints: !!bucket,
        base: head?.revision ?? 0,
        runtimeOwner: head?.runtimeOwner,
        url,
        project,
        agentId,
        visibilityScope,
        ...(b.studio && {
          studio: true,
          sessionKey: await sessionKey(identity),
          ...(b.computerId && { computerId: b.computerId }),
          ...(b.computerAccess && { computerAccess: b.computerAccess }),
        }),
        provider: b.provider,
        modelBaseUrl: b.modelBaseUrl,
        model,
        agentToken,
        apiKey,
      },
      entries,
    }) + '\n',
  )
  for (const file of files) yield Buffer.from(file.content)
  for (const object of objects) yield* verifiedBytes(b.userId, object)
  // The container cannot activate the seed until it receives END.
  await verifyLease()
  yield Buffer.from('END')
}

const exec = promisify(execFile)
export async function provision(db: Database, cid: string, b: Binding, leaseToken: string) {
  const { stdout } = await exec(
    'docker',
    [
      'exec',
      cid,
      'node',
      '-e',
      "console.log(require('node:fs').existsSync('/state/current/identity'))",
    ],
    { timeout: 8000 },
  )
  const task = exec('docker', ['exec', '-i', cid, 'node', './provision.mjs'], {
    timeout: 240000,
    killSignal: 'SIGKILL',
  })
  const input = task.child.stdin
  if (!input) throw Error('Missing provision pipe')
  await Promise.all([
    task.catch(() => {
      // Never propagate provisioner stdout/stderr from a process that handled the secret envelope.
      throw Error('Worker bootstrap failed')
    }),
    pipeline(deployment(db, b, stdout.trim() === 'true', leaseToken), input),
  ])
}
