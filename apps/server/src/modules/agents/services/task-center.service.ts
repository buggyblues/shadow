import type { TaskCenterDao } from '../data/task-center.dao'
import type { WalletDao } from '../../billing/data/wallet.dao'
import type { Database, DatabaseTransaction } from '../../../db'
import type { LedgerService } from '../../billing/services/ledger.service'

export type TaskType = 'one_time' | 'repeatable'

export type TaskDefinition = {
  key: string
  title: string
  description: string
  reward: number
  type: TaskType
}

const TASKS: TaskDefinition[] = [
  {
    key: 'create_server',
    title: '创建第一个服务器',
    description: '创建任意服务器后可领取 200 虾币',
    reward: 200,
    type: 'one_time',
  },
  {
    key: 'create_channel',
    title: '创建第一个频道',
    description: '在你拥有的服务器中新增频道后可领取 120 虾币',
    reward: 120,
    type: 'one_time',
  },
  {
    key: 'first_message',
    title: '首次发言',
    description: '发送第一条消息后可领取 80 虾币',
    reward: 80,
    type: 'one_time',
  },
  {
    key: 'create_bot',
    title: '创建 Bot',
    description: '创建你的第一个 Bot 可领取 150 虾币',
    reward: 150,
    type: 'one_time',
  },
  {
    key: 'list_bot',
    title: '挂单 Bot',
    description: '发布第一个 Bot 挂单可领取 200 虾币',
    reward: 200,
    type: 'one_time',
  },
  {
    key: 'rent_bot',
    title: '租赁 Bot',
    description: '完成首次 Bot 租赁可领取 180 虾币',
    reward: 180,
    type: 'one_time',
  },
  {
    key: 'list_product',
    title: '上架第一个商品',
    description: '创建并上架第一个商品可领取 220 虾币',
    reward: 220,
    type: 'one_time',
  },
  {
    key: 'invite_signup',
    title: '邀请好友注册',
    description: '每邀请 1 位好友完成注册，你和好友各得 500 虾币',
    reward: 500,
    type: 'repeatable',
  },
]

// The welcome and referral campaign is opt-in on every deployment. Wallet
// credits are spendable, so adding a login channel must not activate a campaign.
const signupRewards = () => process.env.SHADOW_SIGNUP_REWARDS === '1'

export class TaskCenterService {
  constructor(
    private deps: {
      db: Database
      taskCenterDao: TaskCenterDao
      walletDao: WalletDao
      ledgerService: LedgerService
    },
  ) {}

  private async grantReward(
    data: Parameters<TaskCenterDao['createRewardLog']>[0] & { note: string },
    tx: DatabaseTransaction,
  ) {
    const rewardLog = await this.deps.taskCenterDao.createRewardLog(data, tx)
    if (!rewardLog) return false
    await this.deps.ledgerService.credit(
      {
        userId: data.userId,
        amount: data.amount,
        type: 'reward',
        referenceId: rewardLog.id,
        referenceType: 'task_reward',
        note: data.note,
      },
      tx,
    )

    return true
  }

  async grantWelcomeReward(userId: string, tx: DatabaseTransaction) {
    if (!signupRewards()) return false
    return this.grantReward(
      {
        userId,
        rewardKey: 'welcome_signup',
        referenceId: null,
        amount: 1000,
        note: '注册赠送 1000 虾币',
      },
      tx,
    )
  }

  async grantInviteRewards(
    inviterId: string,
    inviteeId: string,
    inviteCodeId: string,
    tx: DatabaseTransaction,
  ) {
    if (!signupRewards()) return

    if (inviterId === inviteeId)
      throw Object.assign(new Error('Cannot refer yourself'), { status: 400 })
    await this.grantReward(
      {
        userId: inviterId,
        rewardKey: 'invite_signup',
        referenceId: inviteCodeId,
        amount: 500,
        note: '邀请好友注册奖励 500 虾币',
        metadata: { inviteeId },
        isRepeatable: true,
      },
      tx,
    )

    await this.grantReward(
      {
        userId: inviteeId,
        rewardKey: 'invited_signup',
        referenceId: inviteCodeId,
        amount: 500,
        note: '通过邀请注册奖励 500 虾币',
        metadata: { inviterId },
      },
      tx,
    )
  }

  async getTaskCenter(userId: string) {
    const wallet = await this.deps.walletDao.getOrCreate(userId)
    const tasks = await Promise.all(
      TASKS.filter((task) => task.key !== 'invite_signup' || signupRewards()).map(async (task) => {
        if (task.key === 'invite_signup') {
          const { count: inviteCount } = await this.deps.taskCenterDao.rewardTotals(
            userId,
            'invite_signup',
          )
          return {
            ...task,
            completed: inviteCount > 0,
            claimable: false,
            claimedCount: inviteCount,
            progress: inviteCount,
            target: 1,
            cycleKey: `invite-${inviteCount + 1}`,
          }
        }

        const claim = await this.deps.taskCenterDao.taskClaim(userId, task.key)
        const claimed = claim?.paid ?? false
        const completed = !!claim || (await this.deps.taskCenterDao.eligible(userId, task.key))
        return {
          ...task,
          reward: claim?.rewardAmount ?? task.reward,
          completed,
          claimable: completed && !claimed,
          claimedCount: claimed ? 1 : 0,
          progress: completed ? 1 : 0,
          target: 1,
          cycleKey: 'once',
        }
      }),
    )

    return {
      wallet,
      summary: {
        totalTasks: tasks.length,
        claimableTasks: tasks.filter((t) => t.claimable).length,
        completedTasks: tasks.filter((t) => t.completed).length,
      },
      tasks,
    }
  }

  async claimTask(userId: string, taskKey: string) {
    const task = TASKS.find((t) => t.key === taskKey)
    if (!task) {
      throw Object.assign(new Error('Task not found'), { status: 404 })
    }
    if (task.type !== 'one_time') {
      throw Object.assign(new Error('Repeatable task is auto rewarded by event'), { status: 400 })
    }

    return this.deps.db.transaction(async (tx) => {
      // A historical claim may have committed before its ledger write failed.
      // Retry only that recorded grant. The log's reference key prevents a second credit.
      const existing = await this.deps.taskCenterDao.taskClaim(userId, taskKey, tx)
      if (existing?.paid) throw Object.assign(new Error('Task already claimed'), { status: 409 })
      if (!existing && !(await this.deps.taskCenterDao.eligible(userId, taskKey, tx))) {
        throw Object.assign(new Error('Task not completed yet'), { status: 400 })
      }

      const claim =
        existing ??
        (await this.deps.taskCenterDao.createTaskClaim(
          {
            userId,
            taskKey,
            cycleKey: 'once',
            rewardAmount: task.reward,
            metadata: { source: 'task_center' },
          },
          tx,
        ))
      if (!claim) {
        throw Object.assign(new Error('Task already claimed'), { status: 409 })
      }

      const rewarded = await this.grantReward(
        {
          userId,
          rewardKey: `task:${taskKey}`,
          referenceId: claim.id,
          amount: claim.rewardAmount,
          note: `任务奖励：${task.title}`,
          metadata: { taskKey },
        },
        tx,
      )

      if (!rewarded) {
        throw Object.assign(new Error('Reward already granted'), { status: 409 })
      }

      return { success: true, taskKey, reward: claim.rewardAmount }
    })
  }

  async getReferralSummary(userId: string) {
    const { count: successfulInvites, amount: totalInviteRewards } =
      await this.deps.taskCenterDao.rewardTotals(userId, 'invite_signup')
    return {
      rewardPerUser: 500,
      rewardForInviter: 500,
      rewardForInvitee: 500,
      successfulInvites,
      totalInviteRewards,
      campaignText: '邀请好友完成注册，你和好友均可获得 500 虾币',
    }
  }

  async getRewardHistory(userId: string, limit = 30, offset = 0) {
    return this.deps.taskCenterDao.listRewardLogs(userId, limit, offset)
  }
}
