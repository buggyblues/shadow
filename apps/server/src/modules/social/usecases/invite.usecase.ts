import type { InviteCodeDao } from '../data/invite-code.dao'
import { sessionActor } from '../../../security/actor'
import type { AuditLogService } from '../../identity/services/audit-log.service'
import type { SecureUseCaseInput } from '../../../infrastructure/_security-usecase'
import { auditUseCase } from '../../../infrastructure/_security-usecase'

export class InviteUseCase {
  constructor(
    private deps: {
      auditLogService: AuditLogService
      inviteCodeDao: InviteCodeDao
    },
  ) {}

  async findMyCodes(input: SecureUseCaseInput & { limit?: number; offset?: number }) {
    const userId = sessionActor(input.ctx.actor).userId
    return this.deps.inviteCodeDao.findByCreator(userId, input.limit ?? 1000, input.offset ?? 0)
  }

  async createCodes(
    input: SecureUseCaseInput & {
      codes: string[]
      note?: string
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'invite.code.create',
      run: async () => {
        const createdBy = sessionActor(input.ctx.actor).userId
        return this.deps.inviteCodeDao.createMany(
          input.codes.map((code) => ({ code, createdBy, note: input.note })),
        )
      },
    })
  }

  async deactivateCode(input: SecureUseCaseInput & { id: string }) {
    return auditUseCase(this.deps, input, {
      action: 'invite.code.deactivate',
      resource: { kind: 'inviteCode', id: input.id },
      run: async () => {
        return this.deps.inviteCodeDao.deactivate(input.id, sessionActor(input.ctx.actor).userId)
      },
    })
  }

  async deleteCode(input: SecureUseCaseInput & { id: string }) {
    return auditUseCase(this.deps, input, {
      action: 'invite.code.delete',
      resource: { kind: 'inviteCode', id: input.id },
      run: async () => {
        await this.deps.inviteCodeDao.delete(input.id, sessionActor(input.ctx.actor).userId)
        return { ok: true }
      },
    })
  }
}
