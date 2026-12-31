import { purgeSignInChallenges } from '../modules/integrations/services/signin-challenges'
import type { AppContainer } from './services'
import { logger } from '../infrastructure/logger'
import { runDueTriggers, triggerPolicy } from '../modules/agents/services/agent-trigger.service'
import { reapAbandonedJobs } from '../modules/compute/services/sandbox-job.service'
import { startWorkspaceMaintenance } from '../modules/storage/services/workspace-maintenance.service'
import { startAppDispatcher } from '../modules/applications/services/computer-app-dispatch'
import { cloudGrants } from '../modules/compute/services/cloud-grants'
import type { loadAppRuntime } from '../modules/applications/services/computer-app-runtime'

export function startAccountWorkers(
  container: AppContainer,
  runtime: ReturnType<typeof loadAppRuntime>,
) {
  const db = container.resolve('db')
  const stopMaintenance = startWorkspaceMaintenance(db)
  const stopBusiness = startAccountSchedule(container)
  const stopApps = runtime && startAppDispatcher(db, runtime, cloudGrants().canPublish)
  return async () => {
    await Promise.all([stopMaintenance(), stopApps?.(), stopBusiness()])
  }
}

export function startAccountSchedule(container: AppContainer) {
  return process.env.SHADOW_SCHEDULER === 'external'
    ? async () => {}
    : startScheduledJobs(container, 'business')
}

export function startScheduledJobs(container: AppContainer, profile: 'all' | 'business' = 'all') {
  const db = container.resolve('db')
  const entitlementRenewalService = container.resolve('entitlementRenewalService')
  const timers: ReturnType<typeof setInterval>[] = []
  const pending = new Map<string, Promise<unknown>>()
  let stopped = false
  function periodic(
    name: string,
    interval: number,
    run: () => Promise<unknown>,
    immediate = false,
  ) {
    const tick = () => {
      if (stopped || pending.has(name)) return
      const task = Promise.resolve()
        .then(run)
        .catch(() => logger.error({ name }, 'Scheduled pass failed'))
        .finally(() => pending.delete(name))
      pending.set(name, task)
    }
    timers.push(setInterval(tick, interval))
    if (immediate) tick()
  }
  periodic(
    'membership',
    60_000,
    async () => {
      const result = await container.resolve('subscriptionService').processDue()
      if (result.failed > 0) logger.warn(result, 'Membership renewal errors')
    },
    true,
  )

  periodic(
    'commerce-delivery',
    30000,
    async () => {
      const counts = await container.resolve('commerceFulfillmentService').processDue()
      if (counts.failed) logger.warn(counts, 'Commerce delivery failed')
    },
    true,
  )

  periodic(
    'transaction-mail',
    30000,
    async () => {
      const counts = await container.resolve('receiptsService').deliverDue()
      if (counts.failed) logger.warn(counts, 'Receipt delivery failed')
    },
    true,
  )
  periodic('sign-in-expiry', 60_000, () => purgeSignInChallenges(db).then(() => undefined))
  periodic('mailbox-expiry', 3600000, () =>
    Promise.all([
      container.resolve('mailboxService').purge(),
      container.resolve('passwordRecovery').purge(),
    ]),
  )
  periodic('asset-expiry', 60_000, () =>
    container.resolve('communityAssetService').expireDueGrants({
      actor: { kind: 'system', service: 'asset-expiry', capabilities: ['economy:assets:write'] },
    }),
  )
  periodic('entitlements', 5 * 60_000, async () => {
    try {
      const results = await entitlementRenewalService.processDueRenewals()
      const failed = results.filter((r) => !r.success)
      const renewed = results.filter((r) => r.success)
      if (renewed.length > 0) {
        logger.info({ count: renewed.length }, 'Auto-renewed commerce entitlements')
      }
      if (failed.length > 0) {
        logger.warn({ failed }, 'Some commerce entitlement renewals failed')
      }
    } catch (err) {
      logger.error({ err }, 'Commerce entitlement renewal pass failed')
    }
  })

  // Account-originated contracts and message holds must settle even without the full API.
  const rentalService = container.resolve('rentalService')
  // Periodically terminate expired rental contracts and bill active ones
  periodic(
    'rentals',
    5 * 60_000,
    async () => {
      try {
        const results = await rentalService.terminateExpiredContracts()
        const terminated = results.filter((r) => r.success)
        if (terminated.length > 0) {
          logger.info({ count: terminated.length }, 'Auto-terminated expired rental contracts')
        }
        const failed = results.filter((r) => !r.success)
        if (failed.length > 0) {
          logger.warn({ failed }, 'Failed to terminate some expired rental contracts')
        }
      } catch (err) {
        logger.error({ err }, 'Rental expiration check failed')
      }

      // Auto-bill active contracts based on agent online time
      try {
        const billingResults = await rentalService.billActiveContracts()
        const billed = billingResults.filter((r) => r.success && r.billed > 0)
        if (billed.length > 0) {
          logger.info(
            { count: billed.length, total: billed.reduce((s, r) => s + r.billed, 0) },
            'Auto-billed active rental contracts',
          )
        }
        const billingFailed = billingResults.filter((r) => !r.success)
        if (billingFailed.length > 0) {
          logger.warn({ billingFailed }, 'Failed to auto-bill some rental contracts')
        }
      } catch (err) {
        logger.error({ err }, 'Rental auto-billing failed')
      }
    },
    true,
  )

  if (profile === 'all') {
    periodic(
      'sandbox-expiry',
      5000,
      async () => {
        const count = await reapAbandonedJobs(db)
        if (count) logger.warn({ count }, 'Expired abandoned sandbox jobs')
      },
      true,
    )
    if (process.env.SHADOW_AGENT_RELEASE) {
      const policy = triggerPolicy()
      periodic('project-triggers', 5000, () => runDueTriggers(db, policy), true)
    }
  }
  return async () => {
    stopped = true
    for (const timer of timers) clearInterval(timer)
    await Promise.all(pending.values())
  }
}
