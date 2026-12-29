import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { and, desc, eq, gt, lt } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { sandboxSnapshots as snapshots } from '../../../db/schema'
import { resourcePage } from '../../../lib/cloud-pagination'
import { workspaceUsers } from '../../../lib/cloud-users'
import { files, revision } from '../../../lib/sandbox-contract'
import { maxTransfer, validTree, workspacePath } from '../../../lib/workspace-limits'
import {
  encodeSnapshot,
  WorkspaceStorageError,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { carryFileTree, PathConflict, pathRequest } from '../../../lib/workspace-paths'
import { spool, storeUpload, TooLarge, verifiedBytes } from '../../../lib/workspace-transfer'
import { authMiddleware } from '../../../middleware/auth.middleware'
import {
  prepareSnapshot,
  publishSnapshot,
  readSnapshot,
  snapshotRow,
} from '../services/sandbox-workspace.service'
import { changePaths } from '../services/workspace-paths.service'
import { admits, lockOwner, preflight, usage } from '../services/workspace-quota.service'

const create = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((s) => !s.includes('\0') && Buffer.from(s).toString() === s),
    files: files.default([]),
  })
  .strict()
const update = z.object({ revision, files }).strict()
const fields = {
  workspaceId: snapshots.workspaceId,
  name: snapshots.name,
  revision: snapshots.revision,
  createdAt: snapshots.createdAt,
}

export { workspaceUsers }

export function createSandboxWorkspaceHandler(db: Database, allowed?: string) {
  const h = new Hono()
  h.onError((err, c) => {
    if (err instanceof PathConflict)
      return c.json(
        { error: err.reason },
        err.reason === 'limit' ? 413 : err.reason === 'missing' ? 404 : 409,
      )
    if (err instanceof TooLarge) return c.json({ error: 'file_too_large' }, 413)
    if (err instanceof WorkspaceStorageError) return c.json({ error: 'storage_error' }, 503)
    throw err
  })
  const users = allowed === undefined ? workspaceUsers() : workspaceUsers(allowed, '')
  h.use('*', authMiddleware)
  h.use('*', async (c, next) => {
    if (c.get('actor').kind !== 'user' || !users.has(c.get('user').userId))
      return c.json({ error: 'sandbox_disabled' }, 403)
    c.header('Cache-Control', 'no-store')
    await next()
  })
  h.post('/', bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
    const data = create.safeParse(await c.req.json().catch(() => null))
    if (!data.success) return c.json({ error: 'invalid_request' }, 400)
    const userId = c.get('user').userId
    const storage = await encodeSnapshot(userId, data.data.files)
    const row = await db.transaction(async (tx) => {
      const verified = await preflight(tx, userId, storage)
      if (!verified) return
      await lockOwner(tx, userId)
      if (!(await admits(tx, userId, storage, 'sandbox', verified))) return
      const [created] = await tx
        .insert(snapshots)
        .values({
          userId,
          workspaceId: randomUUID(),
          revision: 1,
          name: data.data.name,
          ...storage,
        })
        .returning(fields)
      return created
    })
    return row ? c.json(row, 201) : c.json({ error: 'limit' }, 413)
  })
  h.get('/', async (c) => {
    const page = resourcePage(c.req.queries(), z.string().uuid())
    if (!page) return c.json({ error: 'invalid_request' }, 400)
    const { cursor, limit } = page
    const rows = await db
      .selectDistinctOn([snapshots.workspaceId], fields)
      .from(snapshots)
      .where(
        and(
          eq(snapshots.userId, c.get('user').userId),
          cursor ? gt(snapshots.workspaceId, cursor) : undefined,
        ),
      )
      .orderBy(snapshots.workspaceId, desc(snapshots.revision))
      .limit(limit + 1)
    const items = rows.slice(0, limit)
    const next = rows.length > limit ? items[limit - 1]!.workspaceId : null
    return c.json({ items, next })
  })
  h.get('/quota/usage', async (c) => {
    return c.json({ ...(await usage(db, c.get('user').userId)), maxTransfer })
  })
  h.use('/:id/*', async (c, next) => {
    if (!z.string().uuid().safeParse(c.req.param('id')).success)
      return c.json({ error: 'not_found' }, 404)
    await next()
  })
  h.get('/:id/history', async (c) => {
    const query = z
      .object({
        before: z.coerce.number().pipe(revision).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      })
      .safeParse(c.req.query())
    if (!query.success) return c.json({ error: 'invalid_request' }, 400)
    const { before, limit } = query.data
    const rows = await db
      .select(fields)
      .from(snapshots)
      .where(
        and(
          eq(snapshots.userId, c.get('user').userId),
          eq(snapshots.workspaceId, c.req.param('id')),
          before ? lt(snapshots.revision, before) : undefined,
        ),
      )
      .orderBy(desc(snapshots.revision))
      .limit(limit + 1)
    return c.json({
      items: rows.slice(0, limit),
      next: rows.length > limit ? rows[limit - 1]!.revision : null,
    })
  })
  h.post('/:id/restore', bodyLimit({ maxSize: 1024 }), async (c) => {
    const parsed = z
      .object({ revision, from: revision })
      .strict()
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
    const workspaceId = c.req.param('id')
    const userId = c.get('user').userId
    const { from, revision: current } = parsed.data
    if (from >= current || current >= 2147483646) return c.json({ error: 'invalid_revision' }, 400)
    const source = await snapshotRow(db, userId, workspaceId, from)
    if (!source) return c.json({ error: 'not_found' }, 404)
    // Verify every referenced object before making a recovery point the new head.
    if (source.manifest) {
      if (source.manifest.bucket !== workspaceBucket()) throw new WorkspaceStorageError()
      try {
        for (const entry of source.manifest.entries)
          for await (const _ of verifiedBytes(userId, entry)) {
            /* verify through EOF */
          }
      } catch {
        throw new WorkspaceStorageError()
      }
    }
    return db.transaction(async (tx) => {
      await lockOwner(tx, userId)
      const head = await snapshotRow(tx, userId, workspaceId)
      if (head?.revision !== current) return c.json({ error: 'conflict' }, 409)
      if (!(await snapshotRow(tx, userId, workspaceId, from)))
        return c.json({ error: 'not_found' }, 404)
      const { files, manifest } = source
      if (!(await admits(tx, userId, { files, manifest }))) return c.json({ error: 'limit' }, 413)
      const [created] = await tx
        .insert(snapshots)
        .values({
          userId,
          workspaceId,
          name: head.name,
          files,
          manifest,
          fileTree: carryFileTree(
            { folders: source.fileTree?.folders ?? [], trash: head.fileTree?.trash ?? [] },
            manifest?.entries ?? files ?? [],
          ),
          revision: current + 1,
        })
        .returning(fields)
      return c.json(created, 201)
    })
  })
  h.get('/:id', async (c) => {
    const rev = z.coerce.number().pipe(revision).optional().safeParse(c.req.query('revision'))
    if (!rev.success) return c.json({ error: 'invalid_revision' }, 400)
    const row = await readSnapshot(db, c.get('user').userId, c.req.param('id'), rev.data)
    if (!row) return c.json({ error: 'not_found' }, 404)
    const { userId: _, ...result } = row
    return c.json({ ...result, fileTree: result.fileTree ?? { folders: [], trash: [] } })
  })
  h.post('/:id/paths', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
    const payload = pathRequest.safeParse(await c.req.json().catch(() => null))
    if (!payload.success) return c.json({ error: 'invalid_request' }, 400)
    const workspaceId = c.req.param('id')
    const result = await changePaths(db, c.get('user').userId, workspaceId, payload.data)
    if (result === 'missing') return c.json({ error: 'not_found' }, 404)
    if (result === 'limit') return c.json({ error: 'limit' }, 413)
    if (result === 'storage_error') return c.json({ error: result }, 503)
    if (result !== 'saved') return c.json({ error: result }, 409)
    return c.json({ workspaceId, revision: payload.data.revision + 1 })
  })
  h.put('/:id', bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
    const payload = update.safeParse(await c.req.json().catch(() => null))
    if (!payload.success) return c.json({ error: 'invalid_request' }, 400)
    const { revision, files } = payload.data
    const workspaceId = c.req.param('id')
    const prepared = await prepareSnapshot(
      db,
      c.get('user').userId,
      { workspaceId, revision },
      files,
      true,
    )
    const status = await db.transaction((tx) => publishSnapshot(tx, prepared))
    if (status === 'storage_error') return c.json({ error: status }, 503)
    if (status === 'missing') return c.json({ error: 'not_found' }, 404)
    if (status === 'limit') return c.json({ error: 'limit' }, 413)
    if (status !== 'saved') return c.json({ error: status }, 409)
    return c.json({ workspaceId, revision: revision + 1 })
  })
  h.on(['GET', 'PUT', 'DELETE'], '/:id/file', async (c) => {
    const userId = c.get('user').userId
    const workspaceId = c.req.param('id')
    const path = workspacePath.safeParse(c.req.query('path'))
    const rev = z.coerce.number().pipe(revision).safeParse(c.req.query('revision'))
    if (!path.success || !rev.success) return c.json({ error: 'invalid_request' }, 400)
    const row = await snapshotRow(db, userId, workspaceId, rev.data)
    if (!row) return c.json({ error: 'not_found' }, 404)
    const bucket = workspaceBucket()
    if (!bucket || (row.manifest && row.manifest.bucket !== bucket))
      throw new WorkspaceStorageError()
    const manifest = row.manifest ?? (await encodeSnapshot(userId, row.files ?? [], true)).manifest
    if (!manifest) throw new WorkspaceStorageError()
    const old = manifest.entries.find((e) => e.name === path.data)
    if (c.req.method === 'GET') {
      if (!old) return c.json({ error: 'not_found' }, 404)
      const iterator = verifiedBytes(userId, old)
      const first = await iterator.next().catch(() => {
        throw new WorkspaceStorageError()
      })
      async function* download() {
        try {
          if (!first.done) yield first.value
          yield* iterator
        } finally {
          await iterator.return(undefined)
        }
      }
      return new Response(Readable.toWeb(Readable.from(download())) as ReadableStream, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Content-SHA256': old.sha256,
        },
      })
    }
    const remove = c.req.method === 'DELETE'
    if (remove && !old) return c.json({ error: 'not_found' }, 404)
    const change = async (file?: string, bytes = 0, sha256 = '') => {
      const entries = manifest.entries.filter((e) => e.name !== path.data)
      const entry = { name: path.data, bytes, sha256, binary: true as const }
      if (file) entries.push(entry)
      if (!validTree(entries)) return c.json({ error: 'invalid_tree' }, 409)
      const storage = { files: null, manifest: { ...manifest, entries } }
      return db.transaction(async (tx) => {
        const verified = await preflight(
          tx,
          userId,
          storage,
          'sandbox',
          file ? { sha256, store: () => storeUpload(userId, file, entry) } : undefined,
        )
        await lockOwner(tx, userId)
        const current = await snapshotRow(tx, userId, workspaceId)
        if (current?.revision !== rev.data) return c.json({ error: 'conflict' }, 409)
        if (!verified || !(await admits(tx, userId, storage, 'sandbox', verified)))
          return c.json({ error: 'limit' }, 413)
        const revision = rev.data + 1
        await tx.insert(snapshots).values({
          workspaceId,
          userId,
          revision,
          name: row.name,
          fileTree: carryFileTree(row.fileTree, entries),
          ...storage,
        })
        return c.json({ workspaceId, revision })
      })
    }
    if (remove) return change()
    if (Number(c.req.header('Content-Length')) > maxTransfer) throw new TooLarge()
    return spool(c.req.raw.body, change)
  })
  return h
}
