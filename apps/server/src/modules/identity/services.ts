import { PasswordRecovery } from './services/password-recovery'
import { MailboxService } from './services/mailbox.service'
import { AccountCredentials } from './services/account-credentials'
import { asClass } from 'awilix'
import { AccessService } from '../../security/access.service'
import { AuditLogService } from './services/audit-log.service'
import { CommandGateway } from '../../infrastructure/command.gateway'
import { AuthUseCase } from './usecases/auth.usecase'
import { UserDao } from './data/user.dao'
import { UserSessionDao } from './data/user-session.dao'
import { PasswordChangeLogDao } from './data/password-change-log.dao'
import { AuthService } from './services/auth.service'
import { PermissionService } from './services/permission.service'
import { PolicyService } from './services/policy.service'

export function identityServices() {
  return {
    accountCredentials: asClass(AccountCredentials).singleton(),
    accessService: asClass(AccessService).singleton(),
    auditLogService: asClass(AuditLogService).singleton(),
    commandGateway: asClass(CommandGateway).singleton(),
    authUseCase: asClass(AuthUseCase).singleton(),
    userDao: asClass(UserDao).singleton(),
    userSessionDao: asClass(UserSessionDao).singleton(),
    passwordChangeLogDao: asClass(PasswordChangeLogDao).singleton(),
    passwordRecovery: asClass(PasswordRecovery).singleton(),
    mailboxService: asClass(MailboxService).singleton(),
    authService: asClass(AuthService).singleton(),
    permissionService: asClass(PermissionService).singleton(),
    policyService: asClass(PolicyService).singleton(),
  }
}
