import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database } from '../../../db'
import {
  cloudComputers,
  harnessLeases as leases,
  harnessCheckpoints as points,
} from '../../../db/schema'
import type { checkpointRequest } from '../../../lib/harness-contract'
import { maxTransfer } from '../../../lib/workspace-limits'
import {
  checkpointManifest,
  type WorkspaceManifest,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { type Entry, spool, storeUpload } from '../../../lib/workspace-transfer'
import { ownsWorker } from '../../compute/services/compute-fence'
import { snapshotRow } from '../../storage/services/sandbox-workspace.service'
import { commitTree, tree } from '../../storage/services/shared-workspace.service'
import { admits, lockOwner, preflight } from '../../storage/services/workspace-quota.service'

const exec = promisify(execFile)
type Scope = { userId: string; hostingId: string; identity: string }
type Location = Scope & { daemon: string; volume: string }
type Request = z.infer<typeof checkpointRequest>
const whereScope = (s: Scope) =>
  and(
    eq(points.userId, s.userId),
    eq(points.hostingId, s.hostingId),
    eq(points.identity, s.identity),
  )
export async function latestCheckpoint(db: Pick<Database, 'select'>, scope: Scope) {
  const [head] = await db
    .select()
    .from(points)
    .where(whereScope(scope))
    .orderBy(desc(points.revision))
    .limit(1)
  return head
}

export function checkpointVolume(
  identity: string,
  daemon: string,
  head?: typeof points.$inferSelect,
) {
  // A returning machine may still have an old local copy. Never mount it
  // over a newer checkpoint published on a different daemon.
  return !head ? identity : head.daemon === daemon ? head.volume : identity + '-' + head.ticket
}

export function changedObjects(entries: Entry[], previous: Entry[]) {
  const seen = new Set(previous.map((e) => e.sha256))
  return entries.filter((e) => {
    if (seen.has(e.sha256)) return false
    seen.add(e.sha256)
    return true
  })
}

export async function uploadObject(
  userId: string,
  cid: string,
  entry: Entry,
  command = ['node', './checkpoint.mjs'],
) {
  const child = spawn('docker', ['exec', cid, ...command, entry.name], {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 120000,
    killSignal: 'SIGKILL',
  })
  const done = once(child, 'close')
  try {
    await Promise.all([
      done,
      spool(
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        async (file, size, hash) => {
          if (size !== entry.bytes || hash !== entry.sha256 || (await done)[0] !== 0)
            throw Error('Workspace changed during checkpoint')
          await storeUpload(userId, file, entry)
        },
      ),
    ])
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}

function same(a: WorkspaceManifest, b: WorkspaceManifest) {
  return (
    a.bucket === b.bucket &&
    a.entries.length === b.entries.length &&
    a.entries.every(
      (e, i) =>
        e.name === b.entries[i]?.name &&
        e.sha256 === b.entries[i]?.sha256 &&
        e.bytes === b.entries[i]?.bytes,
    )
  )
}

// Called while the hosting row is locked by reconcileHosting. Commit the
// manifest on its own connection before allowing the worker to resume.
export async function publishCheckpoint(
  db: Database,
  location: Location,
  request: Request,
  cid: string,
  leaseToken?: string,
) {
  const bucket = workspaceBucket()
  if (!bucket) throw Error('Missing checkpoint bucket')
  const head = await latestCheckpoint(db, location)
  if (
    (head?.ticket !== request.ticket && (head?.revision ?? 0) !== request.base) ||
    (head && head.manifest.bucket !== bucket)
  )
    throw Error('Stale checkpoint')
  if (!leaseToken) throw Error('Worker lease lost')
  // Retries are idempotent only for the live worker. Renewals may have
  // expired during transfer, workspace merge or the checkpoint insert.
  const confirm = async (store: Pick<Database, 'execute'>, revision: number) => {
    const [live] = await store.execute(
      sql`select 1 where ${ownsWorker({ ...location, token: leaseToken })}`,
    )
    if (!live) throw Error('Worker lease lost')
    return revision
  }
  const previous = await confirm(db, head?.revision ?? 0)
  if (head?.ticket === request.ticket) return previous
  const { stdout } = await exec('docker', ['exec', cid, 'node', './checkpoint.mjs'], {
    timeout: 120000,
    maxBuffer: 3145728,
  })
  const manifest = checkpointManifest.parse({ version: 1, bucket, entries: JSON.parse(stdout) })
  if (
    manifest.entries.some((e) => !e.binary) ||
    manifest.entries.reduce((sum, e) => sum + e.bytes, 0) > maxTransfer
  )
    throw Error('Invalid checkpoint')
  for (const entry of changedObjects(manifest.entries, head?.manifest.entries ?? []))
    await uploadObject(location.userId, cid, entry)
  return db.transaction(async (tx) => {
    const verified = await preflight(tx, location.userId, { files: null, manifest }, 'checkpoint')
    if (!verified) throw Error('Workspace quota exceeded')
    await lockOwner(tx, location.userId)
    const current = await latestCheckpoint(tx, location)
    if (current?.ticket === request.ticket) return confirm(tx, current.revision)
    if (current?.ticket !== head?.ticket) throw Error('Concurrent checkpoint')
    const [valid] = await tx
      .select()
      .from(leases)
      .where(
        and(
          eq(leases.hostingId, location.hostingId),
          eq(leases.daemon, location.daemon),
          eq(leases.token, leaseToken),
          eq(leases.identity, location.identity),
          sql`${leases.expiresAt}>clock_timestamp()`,
        ),
      )
      .for('update')
    if (!valid) throw Error('Worker lease lost')
    if (valid.studioCredentialHash) {
      if (
        !request.runtimeOwner ||
        valid.workspaceRevision != null ||
        (valid.runtimeOwner && valid.runtimeOwner !== request.runtimeOwner)
      )
        throw Error('Studio worker owner lost')
      if (!valid.runtimeOwner)
        await tx
          .update(leases)
          .set({ runtimeOwner: request.runtimeOwner })
          .where(eq(leases.token, leaseToken))
    }
    if (valid.workspaceRevision) {
      const [computer] = await tx
        .select()
        .from(cloudComputers)
        .where(
          and(
            eq(cloudComputers.hostingId, location.hostingId),
            eq(cloudComputers.userId, location.userId),
            sql`${cloudComputers.destroyedAt} is null`,
          ),
        )
      if (!computer?.workspaceId) throw Error('Missing managed workspace')
      const base = await snapshotRow(
        tx,
        location.userId,
        computer.workspaceId,
        valid.workspaceRevision,
      )
      if (!base) throw Error('Missing workspace base')
      const project = manifest.entries
        .filter((e) => e.name.startsWith('project/'))
        .map((e) => ({ ...e, name: e.name.slice(8) }))
      const merged = await commitTree(
        tx,
        location.userId,
        computer.workspaceId,
        await tree(base),
        project,
        verified,
      )
      if (computer.agentEnabled) {
        if (!valid.runtimeOwner || request.runtimeOwner !== valid.runtimeOwner)
          throw Error('Worker owner lost')
        await tx.execute(sql`update cloud_agent_turns set status='completed',checkpoint=${merged.revision},updated_at=clock_timestamp()
             where computer_id=${computer.id} and user_id=${location.userId} and lease=${leaseToken} and status='saving'`)
      }
      if (!merged.reload)
        await tx
          .update(leases)
          .set({ workspaceRevision: merged.revision })
          .where(eq(leases.token, leaseToken))
    }
    const data = { ...location, ticket: request.ticket, runtimeOwner: request.runtimeOwner ?? null }
    if (head && same(head.manifest, manifest)) {
      await tx
        .update(points)
        .set(data)
        .where(and(whereScope(location), eq(points.revision, head.revision)))
      return confirm(tx, head.revision)
    }
    if (!(await admits(tx, location.userId, { files: null, manifest }, 'checkpoint', verified)))
      throw Error('Workspace quota exceeded')
    const revision = request.base + 1
    await tx.insert(points).values({ ...data, revision, manifest })
    return confirm(tx, revision)
  })
}

export async function checkpointWorker(
  db: Database,
  location: Location,
  request: Request,
  cid: string,
  leaseToken?: string,
) {
  const revision = await publishCheckpoint(db, location, request, cid, leaseToken)
  await exec(
    'docker',
    [
      'exec',
      cid,
      'node',
      '-e',
      `const fs=require('node:fs'),p='/tmp/checkpoint-'+process.argv[1];const tmp=p+'.'+crypto.randomUUID();fs.writeFileSync(tmp,process.argv[2],{flag:'wx'});fs.renameSync(tmp,p)`,
      request.ticket,
      String(revision),
    ],
    { timeout: 8000 },
  )
}
