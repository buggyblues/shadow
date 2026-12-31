import type { Cradle } from '../../../bootstrap/services'
import type { Database } from '../../../db'
import { apiError } from '../../../lib/api-error'
import { WorkspaceWriteAccess } from '../access/workspace-access'
import { WorkspaceDao } from '../data/workspace.dao'
import { WorkspaceNodeDao } from '../data/workspace-node.dao'
import type {
  CreateFileInput,
  CreateFolderInput,
  PasteNodesInput,
  UpdateFileInput,
  UpdateFolderInput,
  WorkspaceCommand,
} from '../validation/workspace.schema'

interface TreeNode {
  id: string
  workspaceId: string
  parentId: string | null
  kind: 'dir' | 'file'
  name: string
  path: string
  pos: number
  ext: string | null
  mime: string | null
  sizeBytes: number | null
  contentRef: string | null
  previewUrl: string | null
  flags: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
  children?: TreeNode[]
}

export class WorkspaceService {
  constructor(
    private deps: {
      workspaceDao: WorkspaceDao
      workspaceNodeDao: WorkspaceNodeDao
      db?: Database
      mediaService?: Cradle['mediaService']
      channelAccessService?: Cradle['channelAccessService']
    },
    private readonly access?: WorkspaceWriteAccess,
  ) {}

  async write<T>(
    userId: string,
    ids: string[],
    run: (workspace: WorkspaceService) => Promise<T>,
  ): Promise<T> {
    const { db, mediaService, channelAccessService } = this.deps
    if (!db || !mediaService || !channelAccessService) throw apiError('WORKSPACE_UNAVAILABLE', 503)
    return db.transaction(async (tx) => {
      const access = new WorkspaceWriteAccess(tx, userId, channelAccessService, mediaService)
      await access.lock(ids)
      const service = new WorkspaceService(
        {
          workspaceDao: new WorkspaceDao({ db: tx }),
          workspaceNodeDao: new WorkspaceNodeDao({ db: tx }),
        },
        access,
      )
      return run(service)
    })
  }

  // ─── Workspace CRUD ───

  async getOrCreateForServer(serverId: string) {
    let workspace = await this.deps.workspaceDao.findByServerId(serverId)
    if (!workspace) {
      workspace = (await this.deps.workspaceDao.create({
        serverId,
        name: '工作区',
      }))!
    }
    return workspace!
  }

  async getByServerId(serverId: string) {
    return this.deps.workspaceDao.findByServerId(serverId)
  }

  async getById(id: string) {
    const ws = await this.deps.workspaceDao.findById(id)
    if (!ws) throw Object.assign(new Error('Workspace not found'), { status: 404 })
    return ws
  }

  async update(id: string, data: { name?: string; description?: string | null }) {
    const ws = await this.deps.workspaceDao.findById(id)
    if (!ws) throw Object.assign(new Error('Workspace not found'), { status: 404 })
    return this.deps.workspaceDao.update(id, data)
  }

  // ─── Tree ───

  async getTree(workspaceId: string) {
    const nodes = await this.deps.workspaceNodeDao.getTree(workspaceId)
    return this.buildTreeFromFlatNodes(nodes)
  }

  async getChildren(workspaceId: string, parentId: string | null) {
    return this.deps.workspaceNodeDao.listChildren(workspaceId, parentId)
  }

  async getChildrenBatch(workspaceId: string, parentIds: (string | null)[]) {
    const result: Record<string, TreeNode[]> = {}
    for (const parentId of parentIds) {
      const key = parentId ?? '__ROOT__'
      result[key] = await this.deps.workspaceNodeDao.listChildren(workspaceId, parentId)
    }
    return result
  }

  // ─── Folder CRUD ───

  async createFolder(workspaceId: string, input: CreateFolderInput) {
    const parentPath = input.parentId
      ? (await this.directory(workspaceId, input.parentId)).path
      : ''
    const uniqueName = await this.resolveUniqueName(workspaceId, input.parentId ?? null, input.name)
    const path = `${parentPath}/${uniqueName}`
    return this.deps.workspaceNodeDao.createFolder({
      workspaceId,
      parentId: input.parentId ?? null,
      name: uniqueName,
      path,
    })
  }

  async updateFolder(workspaceId: string, folderId: string, input: UpdateFolderInput) {
    const node = await this.getNodeOrThrow(folderId, workspaceId)
    if (node.kind !== 'dir') throw Object.assign(new Error('Node is not a folder'), { status: 400 })

    const parentId = input.parentId === undefined ? node.parentId : input.parentId
    const move =
      parentId !== node.parentId || (input.name !== undefined && input.name !== node.name)
    const data: Partial<Pick<typeof node, 'pos' | 'name' | 'parentId' | 'path'>> = {}
    if (input.pos !== undefined) data.pos = input.pos
    if (move) {
      const parent = parentId ? await this.directory(workspaceId, parentId) : null
      if (parent && (parent.id === node.id || parent.path.startsWith(node.path + '/')))
        throw apiError('WORKSPACE_PARENT_CYCLE', 400)
      await this.checkDescendants(workspaceId, node.path)
      const name = await this.resolveUniqueName(workspaceId, parentId, input.name ?? node.name, [
        node.id,
      ])
      const path = (parent?.path ?? '') + '/' + name
      Object.assign(data, { parentId, name, path })
      await this.deps.workspaceNodeDao.rewriteDescendantPaths(workspaceId, node.path, path)
    }
    if (!Object.keys(data).length) return node
    return this.deps.workspaceNodeDao.updateNode(folderId, data)
  }

  async deleteFolder(workspaceId: string, folderId: string) {
    const node = await this.getNodeOrThrow(folderId, workspaceId)
    if (node.kind !== 'dir') throw Object.assign(new Error('Node is not a folder'), { status: 400 })
    await this.checkDescendants(workspaceId, node.path, true)
    // Delete all descendants first
    await this.deps.workspaceNodeDao.deleteDescendants(workspaceId, node.path)
    await this.deps.workspaceNodeDao.deleteNode(folderId)
  }

  // ─── File CRUD ───

  async createFile(workspaceId: string, input: CreateFileInput) {
    const parentPath = input.parentId
      ? (await this.directory(workspaceId, input.parentId)).path
      : ''
    const uniqueName = await this.resolveUniqueName(workspaceId, input.parentId ?? null, input.name)
    const path = `${parentPath}/${uniqueName}`
    return this.deps.workspaceNodeDao.createFile({
      workspaceId,
      parentId: input.parentId ?? null,
      name: uniqueName,
      path,
      ext: input.ext ?? this.extractExt(input.name),
      mime: input.mime ?? null,
      sizeBytes: input.sizeBytes ?? null,
      contentRef: input.contentRef ?? null,
      previewUrl: input.previewUrl ?? null,
      flags: this.access ? await this.access.bind(workspaceId, input) : (input.metadata ?? null),
    })
  }

  async getFile(id: string) {
    return this.getNodeOrThrow(id)
  }

  async updateFile(workspaceId: string, fileId: string, input: UpdateFileInput) {
    const node = await this.getNodeOrThrow(fileId, workspaceId)
    if (node.kind !== 'file') throw Object.assign(new Error('Node is not a file'), { status: 400 })

    const updateData: Record<string, unknown> = {}

    if (input.pos !== undefined) updateData.pos = input.pos
    if (input.ext !== undefined) updateData.ext = input.ext
    if (input.mime !== undefined) updateData.mime = input.mime
    if (input.sizeBytes !== undefined) updateData.sizeBytes = input.sizeBytes
    if (input.contentRef !== undefined) updateData.contentRef = input.contentRef
    if (input.previewUrl !== undefined) updateData.previewUrl = input.previewUrl
    if (input.metadata !== undefined || input.contentRef !== undefined) {
      const flags = this.access ? await this.access.bind(workspaceId, input, node) : input.metadata
      if (input.metadata !== undefined) updateData.flags = flags
    }
    const parentId = input.parentId === undefined ? node.parentId : input.parentId
    if (parentId !== node.parentId || (input.name && input.name !== node.name)) {
      const parent = parentId ? await this.directory(workspaceId, parentId) : null
      const name = await this.resolveUniqueName(workspaceId, parentId, input.name ?? node.name, [
        node.id,
      ])
      Object.assign(updateData, { parentId, name, path: (parent?.path ?? '') + '/' + name })
      if (input.name && input.ext === undefined) updateData.ext = this.extractExt(name)
    }

    if (Object.keys(updateData).length === 0) return node
    if (
      (['contentRef', 'mime', 'name', 'sizeBytes', 'ext'] as const).some(
        (key) => Object.hasOwn(updateData, key) && updateData[key] !== node[key],
      )
    )
      await this.access?.allowReplacement([node.id])
    return this.deps.workspaceNodeDao.updateNode(fileId, updateData)
  }

  async deleteFile(fileId: string, workspaceId?: string) {
    const node = await this.getNodeOrThrow(fileId, workspaceId)
    if (node.kind !== 'file') throw Object.assign(new Error('Node is not a file'), { status: 400 })
    await this.access?.allowReplacement([fileId])
    await this.deps.workspaceNodeDao.deleteNode(fileId)
  }

  async cloneFile(workspaceId: string, fileId: string) {
    const node = await this.getNodeOrThrow(fileId, workspaceId)
    if (node.kind !== 'file') throw Object.assign(new Error('Node is not a file'), { status: 400 })

    const parentPath = node.parentId ? (await this.directory(workspaceId, node.parentId)).path : ''
    const cloneName = await this.resolveUniqueName(workspaceId, node.parentId, node.name)
    const path = `${parentPath}/${cloneName}`

    return this.deps.workspaceNodeDao.createFile({
      workspaceId,
      parentId: node.parentId,
      name: cloneName,
      path,
      ext: node.ext,
      mime: node.mime,
      sizeBytes: node.sizeBytes,
      contentRef: node.contentRef,
      previewUrl: node.previewUrl,
      flags: node.flags,
    })
  }

  // ─── Search ───

  async searchFiles(
    workspaceId: string,
    input?: {
      parentId?: string | null
      searchText?: string
      ext?: string
      limit?: number
      offset?: number
    },
  ) {
    return this.deps.workspaceNodeDao.searchFiles(workspaceId, input)
  }

  async searchFolders(workspaceId: string, input?: { searchText?: string; limit?: number }) {
    return this.deps.workspaceNodeDao.searchFolders(workspaceId, input)
  }

  // ─── Stats ───

  async getStats(workspaceId: string) {
    return this.deps.workspaceNodeDao.getStats(workspaceId)
  }

  // ─── Paste ───

  async pasteNodes(targetWorkspaceId: string, input: PasteNodesInput) {
    const sourceNodes = await this.deps.workspaceNodeDao.findByIds(input.nodeIds)
    if (
      sourceNodes.length !== new Set(input.nodeIds).size ||
      sourceNodes.length === 0 ||
      sourceNodes.some((n) => n.workspaceId !== input.sourceWorkspaceId)
    )
      throw apiError('WORKSPACE_NODE_NOT_FOUND', 404)
    const targetParent = input.targetParentId
      ? await this.directory(targetWorkspaceId, input.targetParentId)
      : null
    const targetParentPath = targetParent?.path ?? ''
    const sourceFiles: string[] = []
    for (const node of sourceNodes) {
      if (node.kind === 'file') sourceFiles.push(node.id)
      await this.access?.check(node, input.sourceWorkspaceId, targetWorkspaceId)
      if (
        node.kind === 'dir' &&
        ((targetWorkspaceId === input.sourceWorkspaceId &&
          (targetParent?.id === node.id || targetParentPath.startsWith(node.path + '/'))) ||
          sourceNodes.some((other) => other.path.startsWith(node.path + '/')))
      )
        throw apiError('WORKSPACE_PARENT_CYCLE', 400)
    }

    const createdFolderIds: string[] = []
    const createdFileIds: string[] = []
    // Map from source folder ID to new folder ID
    const folderIdMap = new Map<string, string>()

    // Sort: folders first, then files; by path depth ascending
    const sorted = [...sourceNodes].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.path.split('/').length - b.path.split('/').length
    })

    for (const node of sorted) {
      if (node.kind === 'dir') {
        // Create folder
        const uniqueName = await this.resolveUniqueName(
          targetWorkspaceId,
          input.targetParentId ?? null,
          node.name,
        )
        const newPath = `${targetParentPath}/${uniqueName}`
        const newFolder = await this.deps.workspaceNodeDao.createFolder({
          workspaceId: targetWorkspaceId,
          parentId: input.targetParentId ?? null,
          name: uniqueName,
          path: newPath,
        })
        folderIdMap.set(node.id, newFolder!.id)
        createdFolderIds.push(newFolder!.id)

        // Deep-copy all descendants from source
        const descendants = await this.deps.workspaceNodeDao.listDescendants(
          input.sourceWorkspaceId,
          node.path,
        )
        for (const desc of descendants) {
          await this.access?.check(desc, input.sourceWorkspaceId, targetWorkspaceId)
          if (desc.kind === 'file') sourceFiles.push(desc.id)
          const relativePath = desc.path.slice(node.path.length)
          const descNewPath = newPath + relativePath
          const descParent = desc.parentId ? (folderIdMap.get(desc.parentId) ?? null) : null
          const actualParent = descParent ?? newFolder!.id

          if (desc.kind === 'dir') {
            const newDesc = await this.deps.workspaceNodeDao.createFolder({
              workspaceId: targetWorkspaceId,
              parentId: actualParent,
              name: desc.name,
              path: descNewPath,
            })
            folderIdMap.set(desc.id, newDesc!.id)
            createdFolderIds.push(newDesc!.id)
          } else {
            const newFile = await this.deps.workspaceNodeDao.createFile({
              workspaceId: targetWorkspaceId,
              parentId: actualParent,
              name: desc.name,
              path: descNewPath,
              ext: desc.ext,
              mime: desc.mime,
              sizeBytes: desc.sizeBytes,
              contentRef: desc.contentRef,
              previewUrl: desc.previewUrl,
              flags: this.access ? this.access.copyFlags(desc, targetWorkspaceId) : desc.flags,
            })
            createdFileIds.push(newFile!.id)
          }
        }
      } else {
        // Copy file
        const uniqueName = await this.resolveUniqueName(
          targetWorkspaceId,
          input.targetParentId ?? null,
          node.name,
        )
        const newPath = `${targetParentPath}/${uniqueName}`
        const newFile = await this.deps.workspaceNodeDao.createFile({
          workspaceId: targetWorkspaceId,
          parentId: input.targetParentId ?? null,
          name: uniqueName,
          path: newPath,
          ext: node.ext,
          mime: node.mime,
          sizeBytes: node.sizeBytes,
          contentRef: node.contentRef,
          previewUrl: node.previewUrl,
          flags: this.access ? this.access.copyFlags(node, targetWorkspaceId) : node.flags,
        })
        createdFileIds.push(newFile!.id)
      }
    }

    if (input.mode === 'cut' || input.sourceWorkspaceId !== targetWorkspaceId)
      await this.access?.allowReplacement(sourceFiles)
    // If cut mode, delete source nodes
    if (input.mode === 'cut') {
      for (const node of sorted) {
        if (node.kind === 'dir') {
          await this.deps.workspaceNodeDao.deleteDescendants(input.sourceWorkspaceId, node.path)
        }
        await this.deps.workspaceNodeDao.deleteNode(node.id)
      }
    }

    return { createdFolderIds, createdFileIds }
  }

  // ─── Commands ───

  async executeCommands(workspaceId: string, commands: WorkspaceCommand[]) {
    const results: unknown[] = []
    for (const cmd of commands) {
      switch (cmd.action) {
        case 'create-folder':
          results.push(
            await this.createFolder(workspaceId, {
              parentId: cmd.parentId ?? null,
              name: cmd.name,
            }),
          )
          break
        case 'rename-folder':
          results.push(await this.updateFolder(workspaceId, cmd.folderId, { name: cmd.name }))
          break
        case 'move-folder':
          results.push(
            await this.updateFolder(workspaceId, cmd.folderId, { parentId: cmd.parentId }),
          )
          break
        case 'delete-folder':
          await this.deleteFolder(workspaceId, cmd.folderId)
          results.push({ deleted: cmd.folderId })
          break
        case 'create-file':
          results.push(
            await this.createFile(workspaceId, {
              parentId: cmd.parentId ?? null,
              name: cmd.name,
              ext: cmd.ext,
              mime: cmd.mime,
              contentRef: cmd.contentRef,
            }),
          )
          break
        case 'rename-file':
          results.push(await this.updateFile(workspaceId, cmd.fileId, { name: cmd.name }))
          break
        case 'move-file':
          results.push(await this.updateFile(workspaceId, cmd.fileId, { parentId: cmd.parentId }))
          break
        case 'update-file':
          results.push(
            await this.updateFile(workspaceId, cmd.fileId, {
              name: cmd.name,
              ext: cmd.ext,
              mime: cmd.mime,
              contentRef: cmd.contentRef,
            }),
          )
          break
        case 'delete-file':
          await this.deleteFile(cmd.fileId, workspaceId)
          results.push({ deleted: cmd.fileId })
          break
      }
    }
    return results
  }

  // ─── Helpers ───

  private async getNodeOrThrow(id: string, workspaceId?: string) {
    const node = await this.deps.workspaceNodeDao.findById(id)
    if (!node || (workspaceId && node.workspaceId !== workspaceId))
      throw apiError('WORKSPACE_NODE_NOT_FOUND', 404)
    await this.access?.check(node, workspaceId ?? node.workspaceId)
    return node
  }

  private async directory(workspaceId: string, id: string) {
    const node = await this.getNodeOrThrow(id, workspaceId)
    if (node.kind !== 'dir') throw apiError('WORKSPACE_PARENT_NOT_FOLDER', 400)
    return node
  }

  private async checkDescendants(workspaceId: string, path: string, remove = false) {
    if (!this.access) return
    const children = await this.deps.workspaceNodeDao.listDescendants(workspaceId, path)
    for (const child of children) await this.access.check(child, workspaceId)
    if (remove)
      await this.access.allowReplacement(
        children.filter((row) => row.kind === 'file').map((row) => row.id),
      )
  }

  async getNode(id: string) {
    return this.deps.workspaceNodeDao.findById(id)
  }

  async getDescendants(workspaceId: string, pathPrefix: string) {
    return this.deps.workspaceNodeDao.listDescendants(workspaceId, pathPrefix)
  }

  private async resolveUniqueName(
    workspaceId: string,
    parentId: string | null,
    desiredName: string,
    excludeIds: string[] = [],
  ): Promise<string> {
    const siblings = await this.deps.workspaceNodeDao.findSiblings(workspaceId, parentId)
    const occupied = new Set(
      siblings.filter((row) => !excludeIds.includes(row.id)).map((row) => row.name.toLowerCase()),
    )
    if (!occupied.has(desiredName.toLowerCase())) return desiredName

    // Split name and extension for files
    const dotIdx = desiredName.lastIndexOf('.')
    const base = dotIdx > 0 ? desiredName.slice(0, dotIdx) : desiredName
    const extPart = dotIdx > 0 ? desiredName.slice(dotIdx) : ''

    for (let i = 1; i < 1000; i++) {
      const candidate = `${base} (${i})${extPart}`
      if (!occupied.has(candidate.toLowerCase())) return candidate
    }
    return `${base}-${Date.now()}${extPart}`
  }

  private extractExt(name: string): string | null {
    const dotIdx = name.lastIndexOf('.')
    if (dotIdx <= 0) return null
    return name.slice(dotIdx).toLowerCase()
  }

  private buildTreeFromFlatNodes(nodes: TreeNode[]): TreeNode[] {
    const map = new Map<string, TreeNode>()
    const roots: TreeNode[] = []

    for (const node of nodes) {
      map.set(node.id, { ...node, children: node.kind === 'dir' ? [] : undefined })
    }

    for (const node of nodes) {
      const treeNode = map.get(node.id)!
      if (node.parentId && map.has(node.parentId)) {
        const parent = map.get(node.parentId)!
        if (!parent.children) parent.children = []
        parent.children.push(treeNode)
      } else {
        roots.push(treeNode)
      }
    }

    return roots
  }
}
