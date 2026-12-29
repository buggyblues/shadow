import { SubscriptionService } from './services/subscription.service'
import { PlanService } from './services/plan.service'
import { asClass } from 'awilix'
import { MembershipService } from './services/membership.service'

export function membershipServices() {
  return {
    subscriptionService: asClass(SubscriptionService).singleton(),
    planService: asClass(PlanService).singleton(),
    membershipService: asClass(MembershipService).singleton(),
  }
}
