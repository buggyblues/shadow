import { createHash } from 'node:crypto'
import type { Database } from '../../../db'
import {
  HostedAppError,
  type HostedAppInput,
  invalidFile,
  selectStaticEntry,
} from '../../../lib/hosted-app-contract'
import { unpackHostedZip } from '../../../lib/hosted-archive'
import { hostedDocument } from '../../../lib/hosted-player'
import {
  manifestSchema,
  type WorkspaceManifest,
  WorkspaceStorageError,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { type Entry, storeUpload, verifiedBytes } from '../../../lib/workspace-transfer'
import { snapshotRow } from '../../storage/services/sandbox-workspace.service'
import {
  admits,
  lockOwner,
  preflight,
  type WorkspaceTransaction,
} from '../../storage/services/workspace-quota.service'

function privateBucket() {
  const bucket = workspaceBucket()
  if (!bucket || bucket === process.env.SHADOW_CREATIVE_BUCKET) throw new WorkspaceStorageError()
  return bucket
}
function checkedManifest(value: unknown) {
  const manifest = manifestSchema.safeParse(value)
  if (!manifest.success || manifest.data.bucket !== privateBucket())
    throw new WorkspaceStorageError()
  return manifest.data
}
function checkHtml(body: Buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
    if (!text.trim() || text.includes('\0')) invalidFile()
  } catch {
    invalidFile()
  }
}
async function load(user: string, entry: Entry) {
  const chunks: Buffer[] = []
  try {
    for await (const bytes of verifiedBytes(user, entry)) chunks.push(bytes)
    return Buffer.concat(chunks)
  } catch {
    throw new WorkspaceStorageError()
  }
}
async function batch(entries: Entry[], fn: (entry: Entry) => Promise<void>) {
  for (let i = 0; i < entries.length; i += 4) {
    const jobs = await Promise.allSettled(entries.slice(i, i + 4).map(fn))
    for (const job of jobs) if (job.status === 'rejected') throw job.reason
  }
}
export type HostedAssets = {
  manifest: WorkspaceManifest
  entry: string
  store?: { sha256: string; store: () => Promise<void> }
}

export async function prepareAssets(
  db: Database,
  user: string,
  source: HostedAppInput['source'],
): Promise<HostedAssets> {
  const bucket = privateBucket()
  if (source.type === 'workspace') {
    const snapshot = await snapshotRow(db, user, source.workspaceId, source.revision)
    if (!snapshot) throw new HostedAppError(404, 'WORKSPACE_REVISION_UNAVAILABLE')
    const base = checkedManifest(snapshot.manifest)
    // Select a complete path segment, never a lexical prefix or the workspace root.
    const file = base.entries.find((item) => item.name === source.path)
    const prefix = source.path + '/'
    const entries = file
      ? [{ ...file, name: file.name.split('/').at(-1)! }]
      : base.entries
          .filter((item) => item.name.startsWith(prefix))
          .map((item) => ({ ...item, name: item.name.slice(prefix.length) }))
    const entry = selectStaticEntry(entries, source.entry)
    checkHtml(await load(user, entries.find((e) => e.name === entry)!))
    return { manifest: { version: 1, bucket, entries }, entry }
  }
  const files =
    source.type === 'zip'
      ? await unpackHostedZip(source.base64)
      : new Map([['index.html', Buffer.from(source.html)]])
  const entries = Array.from(files, ([name, body]) => ({
    name,
    bytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    binary: true as const,
  }))
  const entry = selectStaticEntry(entries, source.type === 'zip' ? source.entry : undefined)
  checkHtml(files.get(entry)!)
  const unique = Array.from(new Map(entries.map((item) => [item.sha256, item])).values())
  return {
    entry,
    manifest: { version: 1, bucket, entries },
    store: {
      sha256: unique[0]!.sha256,
      store: () => batch(unique, (item) => storeUpload(user, files.get(item.name)!, item)),
    },
  }
}

export async function retainAssets(tx: WorkspaceTransaction, user: string, assets: HostedAssets) {
  const row = { files: null, manifest: assets.manifest }
  const checked = await preflight(tx, user, row, 'sandbox', assets.store)
  if (!checked) throw new HostedAppError(413, 'STORAGE_QUOTA_EXCEEDED')
  await lockOwner(tx, user)
  if (!(await admits(tx, user, row, 'sandbox', checked)))
    throw new HostedAppError(413, 'STORAGE_QUOTA_EXCEEDED')
}

export async function renderAssets(owner: string, entry: string, manifest: unknown) {
  const { entries } = checkedManifest(manifest)
  selectStaticEntry(entries, entry)
  const files = new Map<string, Buffer>()
  await batch(entries, async (item) => {
    files.set(item.name, await load(owner, item))
  })
  return hostedDocument(entry, files)
}
