import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { maxTransfer } from './workspace-limits'
import {
  objectKey,
  type WorkspaceManifest,
  WorkspaceStorageError,
  workspaceBucket,
  workspaceClient,
} from './workspace-objects'

export type Entry = WorkspaceManifest['entries'][number]
export class TooLarge extends Error {}
export async function spool<T>(
  body: ReadableStream<Uint8Array> | null,
  fn: (file: string, bytes: number, sha: string) => Promise<T>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-transfer-'))
  try {
    const file = join(dir, 'body')
    const hash = createHash('sha256')
    let bytes = 0
    async function* chunks() {
      const reader = body?.getReader()
      if (!reader) return
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) return
          bytes += value.length
          if (bytes > maxTransfer) throw new TooLarge()
          hash.update(value)
          yield value
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
    await pipeline(chunks(), createWriteStream(file, { mode: 0o600 }))
    return await fn(file, bytes, hash.digest('hex'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function* verifiedBytes(userId: string, entry: Entry) {
  const bucket = workspaceBucket()
  if (!bucket) throw new WorkspaceStorageError()
  const stream = await workspaceClient().getObject(bucket, objectKey(userId, entry.sha256))
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes > entry.bytes) throw new WorkspaceStorageError()
    hash.update(chunk)
    yield chunk as Buffer
  }
  if (bytes !== entry.bytes || hash.digest('hex') !== entry.sha256)
    throw new WorkspaceStorageError()
}

export async function storeUpload(userId: string, file: string | Buffer, entry: Entry) {
  try {
    const bucket = workspaceBucket()
    if (!bucket) throw new WorkspaceStorageError()
    const key = objectKey(userId, entry.sha256)
    const client = workspaceClient()
    try {
      await client.statObject(bucket, key)
    } catch (error) {
      if (!['NotFound', 'NoSuchKey'].includes((error as { code: string }).code)) throw error
      await client.putObject(
        bucket,
        key,
        typeof file === 'string' ? createReadStream(file) : file,
        entry.bytes,
        {
          'Content-Type': 'application/octet-stream',
        },
      )
    }
    for await (const _ of verifiedBytes(userId, entry)) {
      /* drain verified stream */
    }
  } catch {
    throw new WorkspaceStorageError()
  }
}
