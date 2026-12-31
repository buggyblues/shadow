import { createHash } from 'node:crypto'
import { Client } from 'minio'
import { z } from 'zod'
import { artifacts, type ExecutionResult, files } from './sandbox-contract'

import { maxPaths, maxTransfer, validTree } from './workspace-limits'

type Files = ExecutionResult['files']
const manifest = (validate: (entries: { name: string }[]) => boolean) =>
  z.object({
    version: z.literal(1),
    bucket: z.string(),
    entries: z
      .array(
        z.object({
          name: z.string(),
          bytes: z.number().int().min(0).max(maxTransfer),
          binary: z.literal(true).optional(),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .max(maxPaths)
      .refine(validate),
  })
export const manifestSchema = manifest(validTree)
// A recovery manifest adds a trusted scope root above user paths. Do
// not charge that prefix against the sandbox file depth or path limit.
export function validCheckpointTree(entries: { name: string }[]) {
  const roots = ['project', 'memory', 'plugins']
  return (
    entries.every(
      (e) =>
        roots.includes(e.name.split('/')[0] ?? '') &&
        e.name.includes('/') &&
        !e.name.split('/').includes('.ssh'),
    ) &&
    roots.every((root) =>
      validTree(
        entries
          .filter((e) => e.name.startsWith(root + '/'))
          .map((e) => ({ name: e.name.slice(root.length + 1) })),
      ),
    )
  )
}
export const checkpointManifest = manifest(validCheckpointTree)
export type WorkspaceManifest = z.infer<typeof manifestSchema>
export class WorkspaceStorageError extends Error {
  constructor() {
    super('Workspace storage unavailable')
  }
}

export function workspaceClient() {
  const accessKey = process.env.MINIO_ACCESS_KEY
  const secretKey = process.env.MINIO_SECRET_KEY
  if (!accessKey || !secretKey) throw new WorkspaceStorageError()
  return new Client({
    endPoint: process.env.MINIO_ENDPOINT?.trim() || 'localhost',
    port: Number(process.env.MINIO_PORT ?? 9000),
    useSSL: process.env.MINIO_USE_SSL === 'true',
    accessKey,
    secretKey,
  })
}

export function workspaceBucket() {
  const bucket = process.env.SHADOW_WORKSPACE_BUCKET?.trim()
  if (bucket === (process.env.MINIO_BUCKET ?? 'shadow')) throw new WorkspaceStorageError()
  return bucket
}

async function bounded<T>(fn: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new WorkspaceStorageError()), 10000)
      }),
    ])
  } catch {
    throw new WorkspaceStorageError()
  } finally {
    clearTimeout(timer)
  }
}

function digest(body: Buffer) {
  return createHash('sha256').update(body).digest('hex')
}
export function objectKey(userId: string, sha: string) {
  return 'v1/' + z.string().uuid().parse(userId) + '/' + sha
}

async function readBlob(client: Client, bucket: string, key: string, sha: string, bytes: number) {
  if (bytes > 4194304) throw new WorkspaceStorageError()
  const stream = await client.getObject(bucket, key)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > bytes) throw new WorkspaceStorageError()
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  if (size !== bytes || digest(body) !== sha) throw new WorkspaceStorageError()
  return body
}

export async function encodeSnapshot(userId: string, items: Files, requireObjects = false) {
  const bucket = workspaceBucket()
  if (!bucket) {
    if (requireObjects) throw new WorkspaceStorageError()
    return { files: items, manifest: null }
  }
  return bounded(async () => {
    const client = workspaceClient()
    const entries: WorkspaceManifest['entries'] = []
    const written = new Set<string>()
    for (const file of artifacts.parse(items)) {
      const { name, content } = file
      const binary = 'encoding' in file
      const body = Buffer.from(content, binary ? 'base64' : 'utf8')
      const sha256 = digest(body)
      const key = objectKey(userId, sha256)
      if (!written.has(sha256)) {
        try {
          await readBlob(client, bucket, key, sha256, body.length)
        } catch (error) {
          if (!['NoSuchKey', 'NotFound'].includes((error as { code?: string }).code ?? ''))
            throw error
          await client.putObject(bucket, key, body, body.length, {
            'Content-Type': 'application/octet-stream',
          })
          await readBlob(client, bucket, key, sha256, body.length)
        }
        written.add(sha256)
      }
      entries.push({
        name,
        bytes: body.length,
        sha256,
        ...(binary ? { binary: true as const } : {}),
      })
    }
    return { files: null, manifest: { version: 1 as const, bucket, entries } }
  })
}

export async function decodeSnapshot(userId: string, manifest: WorkspaceManifest): Promise<Files> {
  return bounded(async () => {
    const { bucket, entries } = manifestSchema.parse(manifest)
    if (!bucket || bucket !== workspaceBucket()) throw new WorkspaceStorageError()
    const client = workspaceClient()
    const items = await Promise.all(
      entries
        .filter((e) => !e.binary)
        .map(async (e) => ({
          name: e.name,
          content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            await readBlob(client, bucket, objectKey(userId, e.sha256), e.sha256, e.bytes),
          ),
        })),
    )
    return files.parse(items)
  })
}
