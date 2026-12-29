import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { DatabaseTransaction } from '../../../db'
import { MiB } from '../../../lib/workspace-limits'
import {
  manifestSchema,
  type WorkspaceManifest,
  WorkspaceStorageError,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { type Entry, spool, storeUpload, verifiedBytes } from '../../../lib/workspace-transfer'
import { admits, lockOwner, preflight } from './workspace-quota.service'

export class MessageFileError extends Error {
  constructor(
    readonly status: 400 | 413 | 415,
    readonly code: string,
  ) {
    super(code)
  }
}

export const messageFileLimit = 16 * MiB
export type MessageUpload = {
  filename: string
  contentType: string
  file: string
  entry: Entry
}

function privateBucket() {
  const bucket = workspaceBucket()
  if (!bucket || bucket === process.env.SHADOW_CREATIVE_BUCKET) throw new WorkspaceStorageError()
  return bucket
}

// Only a server-spooled body can construct a MessageUpload. A client-supplied
// object key, workspace ID, digest or existing attachment is never accepted.
export async function persistPrivateFile(
  tx: DatabaseTransaction,
  user: string,
  upload: MessageUpload,
) {
  const { entry, file } = upload
  const manifest: WorkspaceManifest = { version: 1, bucket: privateBucket(), entries: [entry] }
  const row = { files: null, manifest }
  const checked = await preflight(tx, user, row, 'sandbox', {
    sha256: entry.sha256,
    store: () => storeUpload(user, file, entry),
  })
  if (!checked) throw new MessageFileError(413, 'STORAGE_QUOTA_EXCEEDED')
  await lockOwner(tx, user)
  if (!(await admits(tx, user, row, 'sandbox', checked)))
    throw new MessageFileError(413, 'STORAGE_QUOTA_EXCEEDED')
  return manifest
}

export async function attachUpload(
  tx: DatabaseTransaction,
  user: string,
  message: string,
  upload: MessageUpload,
) {
  const { entry, filename, contentType } = upload
  const manifest = await persistPrivateFile(tx, user, upload)
  const id = randomUUID()
  // The historical project_attachment_objects table covers all private
  // messages. Its quota trigger, digest ownership and GC are shared.
  // Never give this object a legacy public URL.
  await tx.execute(sql`INSERT INTO attachments(id,message_id,filename,content_type,size,url)
    VALUES(${id}::uuid,${message}::uuid,${filename},${contentType},${entry.bytes},'')`)
  await tx.execute(sql`INSERT INTO project_attachment_objects(attachment_id,user_id,manifest)
    VALUES(${id}::uuid,${user}::uuid,${JSON.stringify(manifest)}::jsonb)`)
}

export async function readMessageFile(
  tx: DatabaseTransaction,
  room: string,
  message: string,
  attachment: string,
  scope: 'project' | 'conversation',
  head = false,
) {
  const [row] = await tx.execute<{
    filename: string
    size: number
    owner: string
    manifest: unknown
  }>(sql`
    SELECT a.filename,a.size,o.user_id AS owner,o.manifest FROM messages m
      JOIN attachments a ON a.message_id=m.id
      JOIN project_attachment_objects o ON o.attachment_id=a.id AND o.user_id=m.author_id
    WHERE m.channel_id=${room}::uuid AND m.id=${message}::uuid AND a.id=${attachment}::uuid
      AND m.project_deleted_at IS NULL
      AND ${scope === 'project' ? sql`m.project_position IS NOT NULL` : sql`m.project_position IS NULL`}`)
  if (!row) return null
  return verifiedFileResponse(row, messageFileLimit, head)
}

export async function verifiedFileResponse(
  row: { filename: string; size: number; owner: string; manifest: unknown },
  limit: number,
  head = false,
  recheck?: () => Promise<boolean>,
) {
  const parsed = manifestSchema.safeParse(row.manifest)
  if (!parsed.success || parsed.data.bucket !== privateBucket() || parsed.data.entries.length !== 1)
    throw new WorkspaceStorageError()
  const entry = parsed.data.entries[0]!
  if (entry.bytes < 1 || entry.bytes !== row.size || entry.bytes > limit)
    throw new WorkspaceStorageError()
  const filename = encodeURIComponent(row.filename).replace(
    /[!'()*]/g,
    (v) => '%' + v.charCodeAt(0).toString(16).toUpperCase(),
  )
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(entry.bytes),
    'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
  }
  if (head) return new Response(null, { headers })
  // Content-Length allows clients to accept an entire response before
  // seeing a trailing stream error. Verify the complete private object
  // before exposing headers or bytes, without holding a large JS buffer.
  const verified = Readable.from(verifiedBytes(row.owner, entry), {
    objectMode: false,
    signal: AbortSignal.timeout(30000),
  })
  try {
    return await spool(Readable.toWeb(verified) as ReadableStream<Uint8Array>, async (file) => {
      // Open the file before spool unlinks its temporary pathname. The
      // response owns the descriptor and closes it on EOF or cancellation.
      if (recheck && !(await recheck())) return null
      const data = await open(file, 'r')
      return new Response(Readable.toWeb(data.createReadStream()) as ReadableStream, { headers })
    })
  } catch {
    throw new WorkspaceStorageError()
  }
}

const bad = () => new MessageFileError(400, 'INVALID_REQUEST')
const tooLarge = () => new MessageFileError(413, 'ATTACHMENT_TOO_LARGE')
const filename = z
  .string()
  .trim()
  .min(1)
  .refine(
    (s) => s !== '.' && s !== '..' && !/[/\\\p{Cc}\p{Cf}]/u.test(s) && Buffer.byteLength(s) <= 255,
  )

// The raw stream is limited before native multipart parsing, including when
// Content-Length is absent or wrong. Do not let the generic body middleware
// pre-read chunked uploads, and never hold SQL locks waiting for the client.
export async function receiveMessageFile<S extends z.ZodTypeAny, T>(
  request: Request,
  fileMessage: S,
  send: (message: z.infer<S>, upload: MessageUpload) => Promise<T>,
  limit = messageFileLimit,
) {
  const envelopeLimit = limit + 65536
  const type = request.headers.get('content-type') ?? ''
  if (
    !/^multipart\/form-data\s*;/i.test(type) ||
    type.length > 256 ||
    request.headers.has('content-encoding')
  )
    throw new MessageFileError(415, 'INVALID_REQUEST')
  const length = request.headers.get('content-length')
  if (length !== null && !/^\d+$/.test(length)) throw bad()
  if (length !== null && Number(length) > envelopeLimit) throw tooLarge()
  if (!request.body) throw bad()
  let size = 0
  const stream = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size > envelopeLimit) throw tooLarge()
        controller.enqueue(chunk)
      },
    }),
  )
  const form = await new Response(stream, { headers: { 'content-type': type } })
    .formData()
    .catch(() => {
      throw size > envelopeLimit ? tooLarge() : bad()
    })
  const message = form.get('message')
  const file = form.get('file')
  if (
    Array.from(form.keys()).length !== 2 ||
    typeof message !== 'string' ||
    !(file instanceof File) ||
    file.size === 0 ||
    Buffer.byteLength(message) > 32768
  )
    throw bad()
  if (file.size > limit) throw tooLarge()
  const name = filename.parse(file.name)
  const contentType =
    file.type.length <= 100 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.type)
      ? file.type
      : 'application/octet-stream'
  let raw: unknown
  try {
    raw = JSON.parse(message)
  } catch {
    throw bad()
  }
  const input = fileMessage.parse(raw)
  return spool(file.stream(), async (path, bytes, sha256) =>
    send(input, {
      filename: name,
      contentType,
      file: path,
      entry: { name: 'attachment', sha256, bytes, binary: true },
    }),
  )
}
