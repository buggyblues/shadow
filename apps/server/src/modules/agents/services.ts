import { asClass } from 'awilix'
import { AgentDao } from './data/agent.dao'
import { AgentPolicyDao } from './data/agent-policy.dao'
import { TaskCenterDao } from './data/task-center.dao'
import { AgentListingDao } from './data/agent-listing.dao'
import { RentalContractDao } from './data/rental-contract.dao'
import { RentalUsageDao } from './data/rental-contract.dao'
import { RentalViolationDao } from './data/rental-contract.dao'
import { AgentDashboardDao } from './data/agent-dashboard.dao'
import { BotService } from './services/bot.service'
import { BotPolicyService } from './services/bot-policy.service'
import { RentalClaimsService } from './services/rental-claims.service'
import { RentalService } from './services/rental.service'
import { TaskCenterService } from './services/task-center.service'
import { BotDashboardService } from './services/bot-dashboard.service'

export function agentsServices() {
  return {
    agentDao: asClass(AgentDao).singleton(),
    agentPolicyDao: asClass(AgentPolicyDao).singleton(),
    taskCenterDao: asClass(TaskCenterDao).singleton(),
    agentListingDao: asClass(AgentListingDao).singleton(),
    rentalContractDao: asClass(RentalContractDao).singleton(),
    rentalUsageDao: asClass(RentalUsageDao).singleton(),
    rentalViolationDao: asClass(RentalViolationDao).singleton(),
    agentDashboardDao: asClass(AgentDashboardDao).singleton(),
    botService: asClass(BotService).singleton(),
    botPolicyService: asClass(BotPolicyService).singleton(),
    rentalClaimsService: asClass(RentalClaimsService).singleton(),
    rentalService: asClass(RentalService).singleton(),
    taskCenterService: asClass(TaskCenterService).singleton(),
    botDashboardService: asClass(BotDashboardService).singleton(),
  }
}
