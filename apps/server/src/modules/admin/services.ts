import { AccountOperationsService } from './services/account-operations.service'
import { asClass } from 'awilix'
import { AdminUseCase } from './usecases/admin.usecase'

export function adminServices() {
  return {
    accountOperationsService: asClass(AccountOperationsService).singleton(),
    adminUseCase: asClass(AdminUseCase).singleton(),
  }
}
