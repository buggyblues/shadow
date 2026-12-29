import { zValidator } from '@hono/zod-validator'
import archiver from 'archiver'
import { WorkspaceVisibility, nodeVersionContentRefs } from '../access/workspace-access'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { buildContentDispositionHeader } from '../services/media.service'
import {
  batchChildrenSchema,
  createFileSchema,
  createFolderSchema,
  executeCommandsSchema,
  pasteNodesSchema,
  searchChildrenSchema,
  searchFilesSchema,
  searchFoldersSchema,
  updateFileSchema,
  updateFolderSchema,
  updateWorkspaceSchema,
} from '../validation/workspace.schema'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type WorkspaceNode = {
  id: string
  workspaceId: string
  parentId: string | null
  kind: 'dir' | 'file'
  name: string
  path: string
  flags: Record<string, unknown> | null
  contentRef?: string | null
  mime?: string | null
  children?: WorkspaceNode[]
}

function hiddenNotFound(): never {
  throw Object.assign(new Error('Node not found'), { status: 404 })
}

function invalidNodeId(): never {
  throw Object.assign(new Error('Invalid workspace node id'), { status: 400 })
}

function normalizeOptionalNodeId(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed || trimmed === 'null') return null
  if (!UUID_RE.test(trimmed)) invalidNodeId()
  return trimmed
}

export function createWorkspaceHandler(container: AppContainer) {
  const handler = new Hono()
  handler.use('/servers/:serverId/workspace', authMiddleware)
  handler.use('/servers/:serverId/workspace/*', authMiddleware)

  async function resolveServerId(param: string): Promise<string> {
    if (UUID_RE.test(param)) return param
    const serverDao = container.resolve('serverDao')
    const server = await serverDao.findBySlug(param)
    if (!server) throw Object.assign(new Error('Server not found'), { status: 404 })
    return server.id
  }

  async function resolveWorkspace(serverId: string) {
    const workspaceService = container.resolve('workspaceService')
    const ws = await workspaceService.getOrCreateForServer(serverId)
    if (!ws) throw Object.assign(new Error('Failed to resolve workspace'), { status: 500 })
    return ws
  }

  async function resolveScopedWorkspace(param: string, userId: string) {
    const serverId = await resolveServerId(param)
    const permissionService = container.resolve('permissionService')
    await permissionService.requireMember(serverId, userId)
    const workspace = await resolveWorkspace(serverId)
    return {
      workspace,
      access: new WorkspaceVisibility(serverId, userId, container.resolve('channelAccessService')),
    }
  }

  async function filterNodes<T extends WorkspaceNode>(nodes: T[], access: WorkspaceVisibility) {
    const visible: T[] = []
    for (const node of nodes) {
      if (await access.canRead(node)) visible.push(node)
    }
    return visible
  }

  async function filterTree<T extends WorkspaceNode>(
    nodes: T[],
    access: WorkspaceVisibility,
  ): Promise<T[]> {
    const visible: T[] = []
    for (const node of nodes) {
      if (!(await access.canRead(node))) continue
      const children = node.children ? await filterTree(node.children, access) : undefined
      visible.push(children ? ({ ...node, children } as T) : node)
    }
    return visible
  }

  async function requireNodeAccess(
    workspaceId: string,
    nodeId: string,
    access: WorkspaceVisibility,
  ) {
    if (!UUID_RE.test(nodeId)) invalidNodeId()
    const workspaceService = container.resolve('workspaceService')
    const node = await workspaceService.getNode(nodeId)
    if (!node || node.workspaceId !== workspaceId) hiddenNotFound()
    if (!(await access.canRead(node))) hiddenNotFound()
    return node
  }

  async function requireParentAccess(
    workspaceId: string,
    parentId: string | null | undefined,
    access: WorkspaceVisibility,
  ) {
    if (!parentId) return
    const parent = await requireNodeAccess(workspaceId, parentId, access)
    if (parent.kind !== 'dir') {
      throw Object.assign(new Error('Parent is not a folder'), { status: 400 })
    }
  }

  // ─── GET /servers/:serverId/workspace ───
  handler.get('/servers/:serverId/workspace', async (c) => {
    const { workspace } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    return c.json(workspace)
  })

  // ─── PATCH /servers/:serverId/workspace ───
  handler.patch(
    '/servers/:serverId/workspace',
    zValidator('json', updateWorkspaceSchema),
    async (c) => {
      const { workspace } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const input = c.req.valid('json')
      const updated = await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
        writer.update(workspace.id, input),
      )
      return c.json(updated)
    },
  )

  // ─── GET /servers/:serverId/workspace/tree ───
  handler.get('/servers/:serverId/workspace/tree', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')
    const tree = await workspaceService.getTree(workspace.id)
    return c.json(await filterTree(tree, access))
  })

  // ─── GET /servers/:serverId/workspace/stats ───
  handler.get('/servers/:serverId/workspace/stats', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')
    const visibleNodes = await filterNodes(
      await workspaceService.getDescendants(workspace.id, '/'),
      access,
    )
    const folderCount = visibleNodes.filter((node) => node.kind === 'dir').length
    const fileCount = visibleNodes.filter((node) => node.kind === 'file').length
    const stats = { folderCount, fileCount, totalCount: folderCount + fileCount }
    return c.json(stats)
  })

  // ─── GET /servers/:serverId/workspace/children ───
  handler.get(
    '/servers/:serverId/workspace/children',
    zValidator('query', searchChildrenSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const { parentId } = c.req.valid('query')
      await requireParentAccess(workspace.id, parentId, access)
      const children = await workspaceService.getChildren(workspace.id, parentId ?? null)
      return c.json(await filterNodes(children, access))
    },
  )

  // ─── POST /servers/:serverId/workspace/children/batch ───
  handler.post(
    '/servers/:serverId/workspace/children/batch',
    zValidator('json', batchChildrenSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const { parentIds } = c.req.valid('json')
      const result = await workspaceService.getChildrenBatch(workspace.id, parentIds)
      const visible: typeof result = {}
      for (const parentId of parentIds) {
        const key = parentId ?? '__ROOT__'
        try {
          await requireParentAccess(workspace.id, parentId, access)
          visible[key] = await filterNodes(result[key] ?? [], access)
        } catch {
          visible[key] = []
        }
      }
      return c.json(visible)
    },
  )

  // ─── Folder CRUD ───

  // POST /servers/:serverId/workspace/folders
  handler.post(
    '/servers/:serverId/workspace/folders',
    zValidator('json', createFolderSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const input = c.req.valid('json')
      await requireParentAccess(workspace.id, input.parentId, access)
      const folder = await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
        writer.createFolder(workspace.id, input),
      )
      return c.json(folder, 201)
    },
  )

  // PATCH /servers/:serverId/workspace/folders/:folderId
  handler.patch(
    '/servers/:serverId/workspace/folders/:folderId',
    zValidator('json', updateFolderSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const folderId = c.req.param('folderId')
      const input = c.req.valid('json')
      await requireNodeAccess(workspace.id, folderId, access)
      await requireParentAccess(workspace.id, input.parentId, access)
      const updated = await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
        writer.updateFolder(workspace.id, folderId, input),
      )
      return c.json(updated)
    },
  )

  // DELETE /servers/:serverId/workspace/folders/:folderId
  handler.delete('/servers/:serverId/workspace/folders/:folderId', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')
    const folderId = c.req.param('folderId')
    await requireNodeAccess(workspace.id, folderId, access)
    await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
      writer.deleteFolder(workspace.id, folderId),
    )
    return c.json({ ok: true })
  })

  // GET /servers/:serverId/workspace/folders/search
  handler.get(
    '/servers/:serverId/workspace/folders/search',
    zValidator('query', searchFoldersSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const input = c.req.valid('query')
      const folders = await workspaceService.searchFolders(workspace.id, input)
      return c.json(await filterNodes(folders, access))
    },
  )

  // ─── File CRUD ───

  // POST /servers/:serverId/workspace/files
  handler.post(
    '/servers/:serverId/workspace/files',
    zValidator('json', createFileSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const input = c.req.valid('json')
      await requireParentAccess(workspace.id, input.parentId, access)
      const file = await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
        writer.createFile(workspace.id, input),
      )
      return c.json(file, 201)
    },
  )

  // GET /servers/:serverId/workspace/files/search  (must be before :fileId)
  handler.get(
    '/servers/:serverId/workspace/files/search',
    zValidator('query', searchFilesSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const input = c.req.valid('query')
      await requireParentAccess(workspace.id, input.parentId, access)
      const files = await workspaceService.searchFiles(workspace.id, input)
      return c.json(await filterNodes(files, access))
    },
  )

  // GET /servers/:serverId/workspace/files/:fileId
  handler.get('/servers/:serverId/workspace/files/:fileId', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const fileId = c.req.param('fileId')
    const file = await requireNodeAccess(workspace.id, fileId, access)
    if (file.kind !== 'file') hiddenNotFound()
    return c.json(file)
  })

  // GET /servers/:serverId/workspace/files/:fileId/media-url
  handler.get('/servers/:serverId/workspace/files/:fileId/media-url', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const fileId = c.req.param('fileId')
    const file = await requireNodeAccess(workspace.id, fileId, access)
    if (file.kind !== 'file') hiddenNotFound()

    const contentRef = c.req.query('contentRef') || file.contentRef
    if (!contentRef) {
      return c.json({ ok: false, error: 'File has no media content' }, 404)
    }
    if (!nodeVersionContentRefs(file).has(contentRef)) {
      hiddenNotFound()
    }

    const dispositionInput = z.enum(['inline', 'attachment']).safeParse(c.req.query('disposition'))
    const disposition = dispositionInput.success ? dispositionInput.data : 'inline'
    const mediaService = container.resolve('mediaService')
    const signed = mediaService.createSignedUrl({
      contentRef,
      contentType: file.mime || 'application/octet-stream',
      disposition,
      filename: file.name,
    })
    return c.json(signed)
  })

  // PATCH /servers/:serverId/workspace/files/:fileId
  handler.patch(
    '/servers/:serverId/workspace/files/:fileId',
    zValidator('json', updateFileSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const fileId = c.req.param('fileId')
      const input = c.req.valid('json')
      await requireNodeAccess(workspace.id, fileId, access)
      const updated = await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
        writer.updateFile(workspace.id, fileId, input),
      )
      return c.json(updated)
    },
  )

  // DELETE /servers/:serverId/workspace/files/:fileId
  handler.delete('/servers/:serverId/workspace/files/:fileId', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')
    const fileId = c.req.param('fileId')
    await requireNodeAccess(workspace.id, fileId, access)
    await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
      writer.deleteFile(fileId, workspace.id),
    )
    return c.json({ ok: true })
  })

  // POST /servers/:serverId/workspace/files/:fileId/clone
  handler.post('/servers/:serverId/workspace/files/:fileId/clone', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')
    const fileId = c.req.param('fileId')
    await requireNodeAccess(workspace.id, fileId, access)
    const cloned = await workspaceService.write(c.get('user').userId, [workspace.id], (writer) =>
      writer.cloneFile(workspace.id, fileId),
    )
    return c.json(cloned, 201)
  })

  // ─── Paste & Commands ───

  // POST /servers/:serverId/workspace/nodes/paste
  handler.post(
    '/servers/:serverId/workspace/nodes/paste',
    zValidator('json', pasteNodesSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const input = c.req.valid('json')
      await requireParentAccess(workspace.id, input.targetParentId, access)
      const result = await workspaceService.write(
        c.get('user').userId,
        [workspace.id, input.sourceWorkspaceId],
        (writer) => writer.pasteNodes(workspace.id, input),
      )
      return c.json(result)
    },
  )

  // POST /servers/:serverId/workspace/commands
  handler.post(
    '/servers/:serverId/workspace/commands',
    zValidator('json', executeCommandsSchema),
    async (c) => {
      const { workspace, access } = await resolveScopedWorkspace(
        c.req.param('serverId'),
        c.get('user').userId,
      )
      const workspaceService = container.resolve('workspaceService')
      const { commands } = c.req.valid('json')
      const results = await workspaceService.write(access.userId, [workspace.id], (writer) =>
        writer.executeCommands(workspace.id, commands),
      )
      return c.json(results)
    },
  )

  // ─── File upload (via media service) ───

  handler.post('/servers/:serverId/workspace/upload', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')

    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    const parentId = normalizeOptionalNodeId(formData.get('parentId') as string | null)

    if (!file) {
      return c.json({ ok: false, error: 'No file provided' }, 400)
    }
    await requireParentAccess(workspace.id, parentId, access)

    // Upload via media service
    const mediaService = container.resolve('mediaService')
    const buffer = Buffer.from(await file.arrayBuffer())
    const uploaded = await mediaService.upload(
      buffer,
      file.name,
      file.type || 'application/octet-stream',
      { standaloneOwner: access.userId },
    )

    // Create file node
    const node = await workspaceService.write(access.userId, [workspace.id], (writer) =>
      writer.createFile(workspace.id, {
        parentId,
        name: file.name,
        ext: file.name.includes('.') ? `.${file.name.split('.').pop()}` : null,
        mime: file.type || null,
        sizeBytes: file.size,
        contentRef: uploaded.url,
        previewUrl: uploaded.url,
      }),
    )

    return c.json(node, 201)
  })

  // ─── Download entire workspace as ZIP ───

  handler.get('/servers/:serverId/workspace/download', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')

    const mediaService = container.resolve('mediaService')
    const allNodes = await workspaceService.getDescendants(workspace.id, '/')
    const files = (await filterNodes(allNodes, access)).filter(
      (n) => n.kind === 'file' && n.contentRef,
    )

    const archive = archiver('zip', { zlib: { level: 6 } })
    const chunks: Buffer[] = []
    const collectPromise = new Promise<Buffer>((resolve, reject) => {
      archive.on('data', (chunk: Buffer) => chunks.push(chunk))
      archive.on('end', () => resolve(Buffer.concat(chunks)))
      archive.on('error', reject)
    })

    for (const node of files) {
      try {
        const relativePath = node.path.startsWith('/') ? node.path.slice(1) : node.path
        const buffer = await mediaService.getFileBuffer(node.contentRef!)
        if (buffer) {
          archive.append(buffer, { name: relativePath })
        }
      } catch {
        // Skip files that can't be fetched
      }
    }

    archive.finalize()
    const buffer = await collectPromise

    return new Response(new Uint8Array(buffer), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': buildContentDispositionHeader(
          'attachment',
          `${workspace.name || 'workspace'}.zip`,
        ),
      },
    })
  })

  // ─── Download folder as ZIP ───

  handler.get('/servers/:serverId/workspace/folders/:folderId/download', async (c) => {
    const { workspace, access } = await resolveScopedWorkspace(
      c.req.param('serverId'),
      c.get('user').userId,
    )
    const workspaceService = container.resolve('workspaceService')

    const folderId = c.req.param('folderId')
    const folder = await workspaceService.getNode(folderId)
    if (
      !folder ||
      folder.workspaceId !== workspace.id ||
      folder.kind !== 'dir' ||
      !(await access.canRead(folder))
    ) {
      return c.json({ ok: false, error: 'Folder not found' }, 404)
    }

    // Get all descendants
    const mediaService = container.resolve('mediaService')
    const descendants = await workspaceService.getDescendants(workspace.id, folder.path)
    const files = (await filterNodes(descendants, access)).filter(
      (n) => n.kind === 'file' && n.contentRef,
    )

    const archive = archiver('zip', { zlib: { level: 6 } })
    const chunks: Buffer[] = []
    const collectPromise = new Promise<Buffer>((resolve, reject) => {
      archive.on('data', (chunk: Buffer) => chunks.push(chunk))
      archive.on('end', () => resolve(Buffer.concat(chunks)))
      archive.on('error', reject)
    })

    // Fetch and add files to archive
    for (const node of files) {
      try {
        const relativePath = node.path.startsWith(folder.path)
          ? node.path.slice(folder.path.length + 1)
          : node.name
        const buffer = await mediaService.getFileBuffer(node.contentRef!)
        if (buffer) {
          archive.append(buffer, { name: relativePath })
        }
      } catch {
        // Skip files that can't be fetched
      }
    }

    archive.finalize()
    const buffer = await collectPromise

    return new Response(new Uint8Array(buffer), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': buildContentDispositionHeader('attachment', `${folder.name}.zip`),
      },
    })
  })

  return handler
}
