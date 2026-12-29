import type { ServerDao } from '../data/server.dao'
import type { ServerJoinRequestDao } from '../data/server-join-request.dao'
import type { AccessService } from '../../../security/access.service'
import type { AuditLogService } from '../../identity/services/audit-log.service'
import type { ServerService } from '../services/server.service'
import type { SecureUseCaseInput } from '../../../infrastructure/_security-usecase'
import { auditUseCase } from '../../../infrastructure/_security-usecase'

function actorUserIdOrSystem(input: SecureUseCaseInput) {
  return input.ctx.actor.kind === 'system'
    ? '00000000-0000-0000-0000-000000000000'
    : input.ctx.actor.userId
}

export class ServerUseCase {
  constructor(
    private deps: {
      accessService: AccessService
      auditLogService: AuditLogService
      serverService: ServerService
      serverDao: ServerDao
      serverJoinRequestDao: ServerJoinRequestDao
    },
  ) {}

  /**
   * Handle a user requesting access to a server.
   * For public servers: adds the user as a member and joins public channels.
   * For private servers: creates/upserts a join request.
   */
  async requestServerAccess(
    input: SecureUseCaseInput & {
      serverId: string
      isPublic: boolean
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'server.requestAccess',
      scope: { kind: 'server', id: input.serverId },
      run: async () => {
        const userId = actorUserIdOrSystem(input)

        if (input.isPublic) {
          await this.deps.serverService.joinPublic(input.serverId, userId)
          return { status: 'approved' as const }
        }

        // Private server — upsert join request
        const request = await this.deps.serverJoinRequestDao.request(input.serverId, userId)
        return {
          status: 'pending' as const,
          requestId: request.id,
        }
      },
    })
  }

  /**
   * Review a server join request (approve or reject).
   * Only server admins/owners can review. On approval, the user is added as a
   * member and joined to all public channels.
   */
  async reviewServerJoinRequest(
    input: SecureUseCaseInput & {
      requestId: string
      status: 'approved' | 'rejected'
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'server.reviewJoinRequest',
      scope: { kind: 'server', id: input.requestId },
      run: async () => {
        const request = await this.deps.serverJoinRequestDao.findById(input.requestId)
        if (!request) {
          throw Object.assign(new Error('Join request not found'), {
            status: 404,
          })
        }

        const server = await this.deps.serverDao.findById(request.serverId)
        if (!server) {
          throw Object.assign(new Error('Server not found'), { status: 404 })
        }

        await this.deps.accessService.requireServerAdmin(input.ctx.actor, server.id)

        const reviewerId = actorUserIdOrSystem(input)
        const reviewed = await this.deps.serverJoinRequestDao.review(
          input.requestId,
          input.status,
          reviewerId,
        )
        if (!reviewed) {
          throw Object.assign(new Error('Join request not found'), {
            status: 404,
          })
        }

        return {
          request: reviewed,
          server,
          userId: request.userId,
          approved: input.status === 'approved',
        }
      },
    })
  }

  async addSpaceBots(input: SecureUseCaseInput & { serverId: string; botIds: string[] }) {
    return auditUseCase(this.deps, input, {
      action: 'server.addBots',
      scope: { kind: 'server', id: input.serverId },
      run: async () => {
        await this.deps.accessService.assertCanInstallBotToServer(input.ctx.actor, input.serverId)
        return this.deps.serverDao.installBots(
          input.serverId,
          actorUserIdOrSystem(input),
          input.botIds,
        )
      },
    })
  }
}
