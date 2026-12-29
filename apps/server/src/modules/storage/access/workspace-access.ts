import { requireUnencumberedFiles } from '../../commerce/grant-policy'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import type { Cradle } from '../../../bootstrap/services'
import type { DatabaseTransaction } from '../../../db'
import { members, users, workspaces, workspaceNodes } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { MediaService } from '../services/media.service'

type ChannelReader = Pick<Cradle['channelAccessService'], 'lookup'>
type FileInfo = { contentRef?: string | null; flags: Record<string, unknown> | null }
type Node = typeof workspaceNodes.$inferSelect
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function nodeVersionContentRefs(node: FileInfo): Set<string> {
  const refs = new Set<string>()
  if (node.contentRef) refs.add(node.contentRef)
  if (Array.isArray(node.flags?.versions))
    for (const version of node.flags.versions) {
      if (isRecord(version) && typeof version.contentRef === 'string' && version.contentRef.trim())
        refs.add(version.contentRef)
    }
  return refs
}

// Channel attachments stay tied to their source even if it was public when
// the file was created. Do not publish them as a wallpaper or in another Space.
export function isSpaceFile(node: FileInfo, serverId: string) {
  const flags = node.flags
  const scope = flags?.access
  return (
    (!scope || (isRecord(scope) && scope.scope === 'server' && scope.serverId === serverId)) &&
    flags?.source !== 'channel_message_attachment' &&
    !flags?.channelId &&
    flags?.paywall !== true &&
    flags?.paidFile !== true
  )
}
export class WorkspaceVisibility {
  private readonly checks = new Map<string, ReturnType<ChannelReader['lookup']>>()
  constructor(
    readonly serverId: string,
    readonly userId: string,
    private readonly reader: ChannelReader,
    private readonly tx?: DatabaseTransaction,
  ) {}
  async canRead(node: FileInfo) {
    const flags = node.flags
    const scope = flags?.access
    if (
      scope &&
      (!isRecord(scope) ||
        (scope.serverId && scope.serverId !== this.serverId) ||
        !['channel', 'server'].includes(String(scope.scope)))
    )
      return false
    const explicit = isRecord(scope) && scope.scope === 'channel'
    const source = flags?.source === 'channel_message_attachment' || !!flags?.channelId
    if (!source && !explicit) return true
    const channelId = explicit ? scope.channelId : flags?.channelId
    if (
      typeof channelId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(channelId) ||
      (source && flags?.channelId !== channelId)
    )
      return false
    let check = this.checks.get(channelId)
    if (!check) {
      check = this.reader.lookup(channelId, this.userId, this.tx)
      this.checks.set(channelId, check)
    }
    const result = await check
    return (
      result.ok &&
      result.kind === 'server' &&
      result.channel?.serverId === this.serverId &&
      (!explicit || !!result.channelMember || result.canManage)
    )
  }
}

export class WorkspaceWriteAccess {
  private readonly visibility = new Map<string, WorkspaceVisibility>()
  constructor(
    private readonly tx: DatabaseTransaction,
    private readonly userId: string,
    private readonly reader: ChannelReader,
    private readonly media: Pick<MediaService, 'requireOwnedUploads'>,
  ) {}
  async lock(ids: string[]) {
    const distinct = [...new Set(ids)]
    const rows = await this.tx
      .select({ id: workspaces.id, serverId: workspaces.serverId })
      .from(workspaces)
      .where(inArray(workspaces.id, distinct))
      .orderBy(asc(workspaces.id))
      .for('update')
    if (rows.length !== distinct.length) throw apiError('WORKSPACE_NOT_FOUND', 404)
    for (const row of rows) {
      const [member] = await this.tx
        .select({ id: members.userId })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(
          and(
            eq(members.userId, this.userId),
            eq(members.serverId, row.serverId),
            isNull(users.suspendedAt),
          ),
        )
        .for('share')
      if (!member) throw apiError('WORKSPACE_ACCESS_DENIED', 403)
      this.visibility.set(
        row.id,
        new WorkspaceVisibility(row.serverId, this.userId, this.reader, this.tx),
      )
    }
  }
  async allowReplacement(ids: string[]) {
    return requireUnencumberedFiles(this.tx, ids)
  }
  private scope(id: string) {
    const scope = this.visibility.get(id)
    if (!scope) throw apiError('WORKSPACE_NOT_FOUND', 404)
    return scope
  }
  async check(node: Node, workspaceId: string, targetId = workspaceId) {
    const scope = this.scope(workspaceId)
    if (node.workspaceId !== workspaceId || !(await scope.canRead(node)))
      throw apiError('WORKSPACE_NODE_NOT_FOUND', 404)
    if (targetId !== workspaceId && !isSpaceFile(node, scope.serverId))
      throw apiError('WORKSPACE_FILE_NOT_SHAREABLE', 403)
  }
  copyFlags(node: Node, targetId: string) {
    if (node.workspaceId === targetId) return node.flags
    return { ...node.flags, access: { scope: 'server', serverId: this.scope(targetId).serverId } }
  }
  async bind(
    workspaceId: string,
    input: { contentRef?: string | null; metadata?: Record<string, unknown> | null },
    existing?: Node,
  ) {
    const flags = { ...input.metadata }
    const current = existing?.flags
    for (const key of ['source', 'messageId', 'channelId', 'access'] as const) {
      if (current && Object.hasOwn(current, key)) flags[key] = current[key]
      else delete flags[key]
    }
    flags.access ??= { scope: 'server', serverId: this.scope(workspaceId).serverId }
    const previous = existing ? nodeVersionContentRefs(existing) : new Set<string>()
    const refs = nodeVersionContentRefs({ contentRef: input.contentRef, flags })
    await this.media.requireOwnedUploads(
      this.userId,
      [...refs].filter((ref) => !previous.has(ref)),
      this.tx,
    )
    return flags
  }
}
