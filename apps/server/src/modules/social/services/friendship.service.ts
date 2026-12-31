import { apiError } from '../../../lib/api-error'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import type { AgentDao } from '../../agents/data/agent.dao'
import type { AgentListingDao } from '../../agents/data/agent-listing.dao'
import type { RentalContractDao } from '../../agents/data/rental-contract.dao'
import type { UserDao } from '../../identity/data/user.dao'
import type { MediaService } from '../../storage/services/media.service'
import type { FriendshipDao } from '../data/friendship.dao'

// A single ideograph is a common complete name. Latin handles need two
// characters. Do not accept arbitrary punctuation as a directory wildcard.
export function contactQuery(input: string) {
  const handle = input.trim().startsWith('@')
  const q = input.trim().replace(/^@/, '').trim().normalize('NFC')
  if (!/[\p{L}\p{N}]/u.test(q) || q.includes('@') || q.length > 64 || /[\p{Cc}\p{Cf}]/u.test(q))
    return
  if (
    [...q].length === 1 &&
    !/[\p{Script=Han}\p{Script=Hangul}\p{Script=Kana}\p{Script=Hiragana}]/u.test(q)
  )
    return
  return { q, handle }
}

export class FriendshipService {
  constructor(
    private deps: {
      friendshipDao: FriendshipDao
      userDao: UserDao
      agentDao: AgentDao
      agentListingDao: AgentListingDao
      rentalContractDao: RentalContractDao
      mediaService?: Pick<MediaService, 'resolveMediaUrl'>
    },
  ) {}

  private async contacts(userId: string, ids: string[]) {
    const [rows, blocked] = await Promise.all([
      this.deps.userDao.contactProfiles(ids),
      this.deps.friendshipDao.blockedPeerIds(userId),
    ])
    return new Map(
      rows
        .filter((row) => !blocked.has(row.id))
        .map(
          (row) =>
            [
              row.id,
              {
                ...row,
                avatarUrl: resolveAvatarUrl(this.deps.mediaService, row.avatarUrl),
              },
            ] as const,
        ),
    )
  }

  async suggestions(viewer: string, text: string) {
    const query = contactQuery(text)
    if (!query) return []
    const matches = await this.deps.friendshipDao.suggestions(viewer, query.q, query.handle)
    return matches.map((m) => ({
      ...m,
      avatarUrl: resolveAvatarUrl(this.deps.mediaService, m.avatarUrl),
    }))
  }

  async sendRequest(requesterId: string, userId: string) {
    userId = userId.toLowerCase()
    if (userId === requesterId) throw apiError('CONTACT_SELF', 400)
    return this.deps.friendshipDao.request(requesterId, userId)
  }

  async setBlock(userId: string, peerId: string, active: boolean) {
    if (userId === peerId) throw apiError('CONTACT_SELF', 400)
    if (active && !(await this.deps.userDao.findById(peerId)))
      throw apiError('CONTACT_NOT_FOUND', 404)
    await this.deps.friendshipDao.setBlock(userId, peerId, active)
  }

  async blocked(userId: string, limit: number, offset: number) {
    const rows = await this.deps.friendshipDao.blockedBy(userId, limit, offset)
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  cancelSent(userId: string, id: string) {
    return this.deps.friendshipDao.cancelSent(userId, id)
  }

  /** Accept a pending friend request */
  async acceptRequest(userId: string, friendshipId: string) {
    const friendship = await this.deps.friendshipDao.findById(friendshipId)
    if (!friendship) {
      throw Object.assign(new Error('Friend request not found'), { status: 404 })
    }
    if (friendship.addresseeId !== userId || friendship.status === 'blocked') {
      throw Object.assign(new Error('Not authorized'), { status: 403 })
    }
    if (friendship.status !== 'pending') {
      throw Object.assign(new Error('Request is not pending'), { status: 400 })
    }
    const accepted = await this.deps.friendshipDao.accept(
      friendshipId,
      userId,
      friendship.requesterId,
    )
    if (!accepted)
      throw Object.assign(new Error('Relationship changed'), {
        status: 409,
        code: 'RELATIONSHIP_CHANGED',
      })
    return accepted
  }

  /** Reject a pending friend request */
  async rejectRequest(userId: string, friendshipId: string) {
    const friendship = await this.deps.friendshipDao.findById(friendshipId)
    if (!friendship) {
      throw Object.assign(new Error('Friend request not found'), { status: 404 })
    }
    if (friendship.addresseeId !== userId || friendship.status === 'blocked') {
      throw Object.assign(new Error('Not authorized'), { status: 403 })
    }
    await this.deps.friendshipDao.deleteByUserIdAndId(userId, friendshipId, 'pending')
  }

  /** Remove a friend (either party can remove) */
  async removeFriend(userId: string, friendshipId: string) {
    const friendship = await this.deps.friendshipDao.findById(friendshipId)
    if (!friendship) {
      throw Object.assign(new Error('Friendship not found'), { status: 404 })
    }
    if (
      friendship.status !== 'accepted' ||
      (friendship.requesterId !== userId && friendship.addresseeId !== userId)
    ) {
      throw Object.assign(new Error('Not authorized'), { status: 403 })
    }
    await this.deps.friendshipDao.deleteByUserIdAndId(userId, friendshipId, 'accepted')
  }

  /** Get friend list with user profiles (includes virtual agent friends) */
  async getFriends(userId: string) {
    const [friendships, ownedAgents, activeRentals] = await Promise.all([
      this.deps.friendshipDao.getFriends(userId),
      this.deps.agentDao.findByOwnerId(userId),
      this.deps.rentalContractDao.findActiveTenantBots(userId),
    ])
    const [contacts, listings] = await Promise.all([
      this.contacts(userId, [
        ...friendships.map((f) => (f.requesterId === userId ? f.addresseeId : f.requesterId)),
        ...ownedAgents.map((a) => a.userId),
        ...activeRentals.map((r) => r.agent.userId),
      ]),
      this.deps.agentListingDao.findByAgentIds(ownedAgents.map((a) => a.id)),
    ])
    const rented = new Set(listings.filter((l) => l.isRented).map((l) => l.botId))
    const listed = new Set(listings.filter((l) => l.listingStatus === 'active').map((l) => l.botId))
    const results: Array<{
      friendshipId: string
      botId?: string
      source: 'friend' | 'owned_bot' | 'rented_bot'
      user: {
        id: string
        username: string
        displayName: string | null
        avatarUrl: string | null
        status: string
        isBot: boolean
      }
      botStatus?: 'available' | 'listed' | 'rented_out'
      rentalExpiresAt?: Date | null
      createdAt: Date
    }> = []

    // Prefer a persisted friendship and suppress duplicate contact rows.
    for (const f of friendships) {
      const peer = f.requesterId === userId ? f.addresseeId : f.requesterId
      const user = contacts.get(peer)
      if (!user) continue
      contacts.delete(peer)
      results.push({ friendshipId: f.id, source: 'friend', user, createdAt: f.createdAt })
    }
    for (const agent of ownedAgents) {
      const user = contacts.get(agent.userId)
      if (!user) continue
      contacts.delete(agent.userId)
      results.push({
        friendshipId: `bot:owned:${agent.id}`,
        source: 'owned_bot',
        botId: agent.id,
        user,
        botStatus: rented.has(agent.id)
          ? 'rented_out'
          : listed.has(agent.id)
            ? 'listed'
            : 'available',
        createdAt: agent.createdAt,
      })
    }
    for (const { agent, contract } of activeRentals) {
      const user = contacts.get(agent.userId)
      if (!user) continue
      contacts.delete(agent.userId)
      results.push({
        friendshipId: `bot:rented:${contract.id}`,
        source: 'rented_bot',
        botId: agent.id,
        rentalExpiresAt: contract.expiresAt,
        user,
        createdAt: contract.createdAt,
      })
    }
    return results
  }

  private async pending(
    userId: string,
    side: 'requesterId' | 'addresseeId',
    requests: Awaited<ReturnType<FriendshipDao['getPendingReceived']>>,
  ) {
    const contacts = await this.contacts(
      userId,
      requests.map((f) => f[side]),
    )
    return requests.flatMap((f) => {
      const user = contacts.get(f[side])
      return user
        ? [{ friendshipId: f.id, source: 'friend' as const, user, createdAt: f.createdAt }]
        : []
    })
  }
  async getPendingReceived(userId: string) {
    return this.pending(
      userId,
      'requesterId',
      await this.deps.friendshipDao.getPendingReceived(userId),
    )
  }
  async getPendingSent(userId: string) {
    return this.pending(userId, 'addresseeId', await this.deps.friendshipDao.getPendingSent(userId))
  }
}
