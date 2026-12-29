import { currentActivities } from '../../../infrastructure/activity'
import { type BotService, effectiveAgentStatus } from '../../agents/services/bot.service'
import type { AgentDao } from '../../agents/data/agent.dao'
import type { ServerDao } from '../../community/data/server.dao'
import type { UserDao } from '../data/user.dao'
import { logger } from '../../../infrastructure/logger'
import { getRedisClient, presenceKeys } from '../../../infrastructure/redis'
import type { AccessService } from '../../../security/access.service'
import type { Actor } from '../../../security/actor'
import { actorUserId } from '../../../security/actor'
import { getBotMode } from '../../agents/services/bot-access'
import type { MediaService } from '../../storage/services/media.service'
import type { TaskCenterService } from '../../agents/services/task-center.service'
import type { WalletService } from '../../billing/services/wallet.service'

async function resolveLiveUserStatus(
  userId: string,
  fallback: 'online' | 'idle' | 'dnd' | 'offline',
): Promise<'online' | 'idle' | 'dnd' | 'offline'> {
  try {
    const redis = await getRedisClient()
    if (!redis) return fallback
    const sockets = await redis.sCard(presenceKeys.onlineSockets(userId))
    if (sockets <= 0) return fallback
    return fallback === 'idle' || fallback === 'dnd' ? fallback : 'online'
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to resolve live user presence')
    return fallback
  }
}

export class AuthUseCase {
  constructor(
    private deps: {
      accessService: AccessService
      userDao: UserDao
      agentDao: AgentDao
      botService: BotService
      serverDao: ServerDao
      mediaService: MediaService
      walletService: WalletService
      taskCenterService: TaskCenterService
    },
  ) {}

  async getUserPublicProfile(actor: Actor, targetUserId: string) {
    const { userDao, agentDao, mediaService } = this.deps
    const viewerUserId = actorUserId(actor)

    const user = await userDao.findById(targetUserId)
    if (!user) return null

    // If the user is a bot, also return agent info + owner profile
    let agent: {
      id: string
      ownerId: string | null
      status: string
      lastHeartbeat: string | null
      totalOnlineSeconds: number
      currentActivity?: string | null
      config: { description?: string }
    } | null = null
    let ownerProfile: {
      id: string
      username: string
      displayName: string
      avatarUrl: string | null
    } | null = null
    if (user.isBot) {
      const foundAgent = await agentDao.findByUserId(user.id)
      if (
        foundAgent &&
        getBotMode(foundAgent.config) === 'private' &&
        viewerUserId !== foundAgent.ownerId &&
        viewerUserId !== foundAgent.userId
      ) {
        return null
      }
      if (foundAgent?.ownerId) {
        const owner = await userDao.findById(foundAgent.ownerId)
        if (owner) {
          ownerProfile = {
            id: owner.id,
            username: owner.username,
            displayName: owner.displayName ?? owner.username,
            avatarUrl: mediaService.resolveAvatarUrl(owner.avatarUrl),
          }
        }
      }
      if (foundAgent) {
        agent = {
          id: foundAgent.id,
          ownerId: foundAgent.ownerId,
          status: effectiveAgentStatus(foundAgent),
          lastHeartbeat: foundAgent.lastHeartbeat?.toISOString() ?? null,
          totalOnlineSeconds: foundAgent.totalOnlineSeconds ?? 0,
          currentActivity: (await currentActivities([user.id])).get(user.id) ?? null,
          config: {
            description: (foundAgent.config as Record<string, unknown>)?.description as
              | string
              | undefined,
          },
        }
      }
    }

    const visible = user.isBot
      ? []
      : await this.deps.botService.visibleOnProfile(user.id, viewerUserId)
    const [activities, status] = await Promise.all([
      currentActivities(visible.map((bot) => bot.userId)),
      resolveLiveUserStatus(user.id, user.status),
    ])
    const ownedBots = visible.map((bot) => ({
      id: bot.id,
      userId: bot.userId,
      status: bot.status,
      lastHeartbeat: bot.lastHeartbeat?.toISOString() ?? null,
      totalOnlineSeconds: bot.totalOnlineSeconds ?? 0,
      currentActivity: activities.get(bot.userId) ?? null,
      botUser: bot.botUser
        ? {
            id: bot.botUser.id,
            username: bot.botUser.username,
            displayName: bot.botUser.displayName ?? bot.botUser.username,
            avatarUrl: mediaService.resolveAvatarUrl(bot.botUser.avatarUrl),
          }
        : undefined,
    }))

    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName ?? user.username,
      avatarUrl: mediaService.resolveAvatarUrl(user.avatarUrl),
      isBot: user.isBot,
      status,
      createdAt: user.createdAt,
      bot: agent ?? undefined,
      ownerProfile,
      ownedBots,
    }
  }

  async getDashboard(actor: Actor) {
    const userId = actorUserId(actor)
    const { userDao, serverDao, agentDao, walletService, taskCenterService } = this.deps

    // Parallel queries for performance
    const [userServers, agents, wallet, taskCenter, referral, userInfo] = await Promise.all([
      serverDao.findByUserId(userId),
      agentDao.findByOwnerId(userId),
      walletService.getWallet(userId),
      taskCenterService.getTaskCenter(userId).catch(() => ({
        summary: { totalTasks: 0, claimableTasks: 0, completedTasks: 0 },
      })),
      taskCenterService
        .getReferralSummary(userId)
        .catch(() => ({ successfulInvites: 0, totalInviteRewards: 0 })),
      userDao.findById(userId),
    ])

    const serversOwned = userServers.filter(
      (s: { member: { role: string } }) => s.member.role === 'owner',
    ).length
    const serversJoined = userServers.length

    // Bot total online time
    const totalBotOnlineSeconds = agents.reduce(
      (sum: number, a: { totalOnlineSeconds: number | null }) => sum + (a.totalOnlineSeconds ?? 0),
      0,
    )

    return {
      serversOwned,
      serversJoined,
      botCount: agents.length,
      botOnlineHours: Math.round(totalBotOnlineSeconds / 3600),
      walletBalance: (wallet as { balance: number }).balance ?? 0,
      tasksCompleted:
        (taskCenter as { summary: { completedTasks: number } }).summary?.completedTasks ?? 0,
      tasksTotal: (taskCenter as { summary: { totalTasks: number } }).summary?.totalTasks ?? 0,
      referralCount: (referral as { successfulInvites: number }).successfulInvites ?? 0,
      referralRewards: (referral as { totalInviteRewards: number }).totalInviteRewards ?? 0,
      memberSince: (userInfo as { createdAt: string } | null)?.createdAt ?? null,
    }
  }
}
