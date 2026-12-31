import { revokeExcludedMemberships } from '../data/space-membership'
import { ownedAvatar, InvalidAvatar } from '../../identity/profile-media'
import { apiError } from '../../../lib/api-error'
import type { Database, DatabaseTransaction } from '../../../db'
import type { ServerDao } from '../data/server.dao'
import type { UserDao } from '../../identity/data/user.dao'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { actorUserId, type ActorInput } from '../../../security/actor'
import type {
  CreateServerInput,
  ServerDesktopLayoutInput,
  UpdateMemberInput,
  UpdateServerInput,
} from '../validation/server.schema'
import { canBotJoinServer } from '../../agents/services/bot-access'
import type { MediaService } from '../../storage/services/media.service'
import type { MembershipSnapshot } from '../../membership/services/membership.service'
import type { PolicyService } from '../../identity/services/policy.service'

type ServerUpdateData = Omit<UpdateServerInput, 'wallpaperUrl'> & {
  wallpaperUrl?: string | null
}

/** Convert a name to a URL-safe slug (lowercase, spaces → hyphens, strip non-alphanumeric). */
function toSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'server'
  )
}

export class ServerService {
  constructor(
    private deps: {
      serverDao: ServerDao
      userDao: UserDao
      membershipService: {
        getMembership: (userId: string) => Promise<MembershipSnapshot>
      }
      policyService: PolicyService
      db?: Database
      mediaService?: Pick<
        MediaService,
        'resolveMediaUrl' | 'normalizeMediaUrl' | 'requireOwnedUploads'
      >
    },
  ) {}

  private resolveUserAvatar(avatarUrl: string | null | undefined) {
    return resolveAvatarUrl(this.deps.mediaService, avatarUrl)
  }

  private async spaceImage(
    userId: string,
    value: string,
    kind: 'icon' | 'banner',
    previous?: string | null,
  ) {
    const { db, mediaService: media } = this.deps
    if (!db || !media) throw apiError('MEDIA_ORIGIN_UNAVAILABLE', 503)
    const ref = media.normalizeMediaUrl(value)
    if (!ref) throw new InvalidAvatar()
    if (ref === previous || /^https?:\/\//i.test(ref)) return ref
    if (kind === 'banner' && !ref.startsWith('/api/avatars/')) {
      await media.requireOwnedUploads(userId, [ref])
      return ref
    }
    return db.transaction((tx) => ownedAvatar(tx, userId, ref))
  }

  /** Generate a unique slug from a name, appending a random suffix if needed. */
  private async generateUniqueSlug(name: string, excludeId?: string): Promise<string> {
    const base = toSlug(name)
    let slug = base
    for (let attempt = 0; attempt < 10; attempt++) {
      const existing = await this.deps.serverDao.findBySlug(slug)
      if (!existing || (excludeId && existing.id === excludeId)) {
        return slug
      }
      // Append random suffix
      const suffix = Math.random().toString(36).slice(2, 6)
      slug = `${base}-${suffix}`
    }
    // Fallback: use full random
    return `${base}-${Math.random().toString(36).slice(2, 8)}`
  }

  async create(input: CreateServerInput, userId: string) {
    // Only set slug if explicitly provided (slug is optional, URL uses UUID otherwise)
    const slug = input.slug?.trim() ? await this.generateUniqueSlug(input.slug) : null

    return this.deps.serverDao.createWithOwner({
      name: input.name,
      ownerId: userId,
      iconUrl: input.iconUrl ? await this.spaceImage(userId, input.iconUrl, 'icon') : undefined,
      bannerUrl: input.bannerUrl
        ? await this.spaceImage(userId, input.bannerUrl, 'banner')
        : undefined,
      description: input.description,
      slug,
      isPublic: input.isPublic,
    })
  }

  async getById(id: string) {
    const server = await this.deps.serverDao.findById(id)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    return server
  }

  async getBySlug(slug: string) {
    const server = await this.deps.serverDao.findBySlug(slug)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    return server
  }

  async getByInviteCode(code: string) {
    const server = await this.deps.serverDao.findByInviteCode(code)
    if (!server) {
      throw Object.assign(new Error('Invalid invite code'), { status: 404 })
    }
    return server
  }

  async ensurePersonalServerForUser(
    user: {
      id: string
      username: string
      displayName: string | null
      avatarUrl: string | null
    },
    tx?: DatabaseTransaction,
  ) {
    const displayName = user.displayName?.trim() || user.username.trim() || 'Personal Space'
    return this.deps.serverDao.createWithOwner(
      {
        name: displayName,
        iconUrl: user.avatarUrl ?? undefined,
        ownerId: user.id,
        isPublic: false,
      },
      true,
      tx,
    )
  }

  async getUserServers(userId: string) {
    return this.deps.serverDao.findByUserId(userId)
  }

  async update(id: string, input: ServerUpdateData, actor: ActorInput) {
    const server = await this.deps.serverDao.findById(id)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    await this.deps.policyService.requireServerRole(actor, id, 'admin')

    // Handle slug changes: null/empty clears it; non-empty validates uniqueness
    const updateData: Parameters<ServerDao['update']>[1] = { ...input }
    if (input.iconUrl)
      updateData.iconUrl = await this.spaceImage(
        actorUserId(actor),
        input.iconUrl,
        'icon',
        server.iconUrl,
      )
    if (input.bannerUrl)
      updateData.bannerUrl = await this.spaceImage(
        actorUserId(actor),
        input.bannerUrl,
        'banner',
        server.bannerUrl,
      )
    if (input.slug !== undefined) {
      if (input.slug === null || input.slug.trim() === '') {
        updateData.slug = null
      } else if (input.slug !== server.slug) {
        updateData.slug = await this.generateUniqueSlug(input.slug, id)
      }
    }

    if (
      input.wallpaperType !== undefined ||
      input.wallpaperUrl !== undefined ||
      input.wallpaperWorkspaceFileId !== undefined ||
      input.wallpaperInteractive !== undefined
    ) {
      updateData.wallpaperUpdatedAt =
        input.wallpaperType === null ||
        input.wallpaperUrl === null ||
        input.wallpaperWorkspaceFileId === null
          ? null
          : new Date()
    }

    return this.deps.serverDao.update(id, updateData)
  }

  async updateDesktopLayout(
    id: string,
    desktopLayout: ServerDesktopLayoutInput,
    actor: ActorInput,
  ) {
    const server = await this.deps.serverDao.findById(id)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    await this.deps.policyService.requireServerRole(actor, id, 'admin')
    return this.deps.serverDao.update(id, { desktopLayout })
  }

  async delete(id: string, actor: ActorInput) {
    const server = await this.deps.serverDao.findById(id)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    await this.deps.policyService.requireServerOwner(actor, id)

    await this.deps.serverDao.delete(id)
  }

  async join(inviteCode: string, userId: string, serverId: string) {
    // Validate both values on the row locked by the membership transaction.
    return this.deps.serverDao.join(serverId, userId, { kind: 'invite', code: inviteCode })
  }

  async joinPublic(serverId: string, userId: string) {
    return this.deps.serverDao.join(serverId, userId, { kind: 'public' })
  }

  async leave(serverId: string, userId: string) {
    const server = await this.deps.serverDao.findById(serverId)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    if (server.ownerId === userId) {
      throw Object.assign(new Error('Owner cannot leave the server'), { status: 400 })
    }

    await this.deps.serverDao.removeMember(serverId, userId)
  }

  async getMembers(serverId: string) {
    const members = await this.deps.serverDao.getMembers(serverId)
    if (members.length === 0) return []

    const userIds = Array.from(
      new Set(
        members
          .map((member) => member.user?.id)
          .filter((userId): userId is string => Boolean(userId)),
      ),
    )
    const creatorIds = Array.from(
      new Set(
        members
          .map((member) => (member.user?.isBot ? member.bot?.ownerId : null))
          .filter((ownerId): ownerId is string => Boolean(ownerId)),
      ),
    )
    const [membershipByUserId, creatorByUserId] = await Promise.all([
      this.getMembershipByUserIds(userIds),
      this.getUsersByIds(creatorIds),
    ])

    return members.map((member) => {
      const user = member.user
      const status = user?.status ?? 'offline'
      const membership = user?.id ? membershipByUserId.get(user.id) : null
      const creator = (() => {
        if (!user?.isBot || !member.bot?.ownerId) return null
        const owner = creatorByUserId.get(member.bot.ownerId)
        if (!owner) return null
        return {
          uid: owner.id,
          nickname: owner.displayName || owner.username || owner.id,
          username: owner.username,
          avatarUrl: this.resolveUserAvatar(owner.avatarUrl),
        }
      })()
      const botTag =
        user?.isBot && member.bot?.config ? this.extractBotTag(member.bot.config['botTag']) : null
      const totalOnlineSeconds = user?.isBot ? (member.bot?.totalOnlineSeconds ?? 0) : 0

      return {
        ...member,
        uid: user?.id ?? member.userId,
        nickname:
          member.nickname || user?.displayName || user?.username || user?.id || member.userId,
        avatar: this.resolveUserAvatar(user?.avatarUrl),
        status,
        membershipTier: membership?.tier.id ?? 'visitor',
        membershipLevel: membership?.level ?? 0,
        isMember: membership?.isMember ?? false,
        totalOnlineSeconds,
        botTag: botTag,
        creator,
        isBot: user?.isBot ?? false,
        user: user
          ? {
              ...user,
              avatarUrl: this.resolveUserAvatar(user.avatarUrl),
              membership: membership
                ? {
                    status: membership.status,
                    tier: membership.tier,
                    level: membership.level,
                    isMember: membership.isMember,
                    memberSince: membership.memberSince,
                  }
                : undefined,
            }
          : null,
      }
    })
  }

  private async getMembershipByUserIds(userIds: string[]) {
    if (userIds.length === 0) return new Map<string, MembershipSnapshot>()
    const rows = await Promise.all(
      userIds.map(async (userId) => {
        try {
          const membership = await this.deps.membershipService.getMembership(userId)
          return { userId, membership }
        } catch {
          return null
        }
      }),
    )
    const byUserId = new Map<string, MembershipSnapshot>()
    for (const row of rows) {
      if (row) byUserId.set(row.userId, row.membership)
    }
    return byUserId
  }

  private async getUsersByIds(userIds: string[]) {
    if (userIds.length === 0)
      return new Map<
        string,
        { id: string; username: string; displayName: string | null; avatarUrl: string | null }
      >()
    const rows = await Promise.all(
      userIds.map(async (userId) => {
        try {
          const user = await this.deps.userDao.findById(userId)
          if (!user) return null
          return {
            id: user.id,
            username: user.username,
            displayName: user.displayName ?? null,
            avatarUrl: user.avatarUrl ?? null,
          }
        } catch {
          return null
        }
      }),
    )
    const map = new Map<
      string,
      { id: string; username: string; displayName: string | null; avatarUrl: string | null }
    >()
    for (const row of rows) {
      if (row) map.set(row.id, row)
    }
    return map
  }

  private extractBotTag(value: unknown) {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed || null
  }

  async kickMember(serverId: string, targetUserId: string, actor: ActorInput) {
    const server = await this.deps.serverDao.findById(serverId)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }

    await this.deps.policyService.requireServerRole(actor, serverId, 'admin')

    // Cannot kick the owner
    const target = await this.deps.serverDao.getMember(serverId, targetUserId)
    if (!target) {
      throw Object.assign(new Error('Member not found'), { status: 404 })
    }
    if (target.role === 'owner' || server.ownerId === targetUserId) {
      throw Object.assign(new Error('Cannot kick the server owner'), { status: 400 })
    }

    await this.deps.serverDao.removeMember(serverId, targetUserId)
  }

  async updateMember(
    serverId: string,
    targetUserId: string,
    actor: ActorInput,
    input: UpdateMemberInput,
  ) {
    const server = await this.deps.serverDao.findById(serverId)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }

    const requester = await this.deps.policyService.requireServerRole(actor, serverId, 'admin')

    if (input.role === 'owner' && targetUserId !== server.ownerId) {
      throw Object.assign(new Error('Use an ownership transfer to change the server owner'), {
        status: 403,
      })
    }
    if (
      requester.role !== 'owner' &&
      (input.role !== undefined || targetUserId === server.ownerId)
    ) {
      throw Object.assign(new Error('Only the owner can change server roles or edit the owner'), {
        status: 403,
      })
    }

    // Check target exists
    const target = await this.deps.serverDao.getMember(serverId, targetUserId)
    if (!target) {
      throw Object.assign(new Error('Member not found'), { status: 404 })
    }

    // Generic member update must not be used for owner transfer/demotion.
    // Owner changes need a dedicated flow that updates server.ownerId and membership atomically.
    if (
      (target.role === 'owner' || targetUserId === server.ownerId) &&
      input.role !== undefined &&
      input.role !== 'owner'
    ) {
      throw Object.assign(new Error('Cannot demote the server owner through member update'), {
        status: 403,
      })
    }

    return this.deps.serverDao.updateMember(serverId, targetUserId, input)
  }

  async regenerateInvite(serverId: string, actor: ActorInput) {
    const server = await this.deps.serverDao.findById(serverId)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }

    await this.deps.policyService.requireServerRole(actor, serverId, 'admin')

    return this.deps.serverDao.regenerateInviteCode(serverId)
  }

  async discoverPublic(limit = 50, offset = 0) {
    return this.deps.serverDao.findPublic(limit, offset)
  }
}

export function reconcileBotMemberships(tx: DatabaseTransaction, userId: string, config: unknown) {
  return revokeExcludedMemberships(tx, userId, (id) => canBotJoinServer(config, id))
}
