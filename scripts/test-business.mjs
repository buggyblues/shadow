// The coverage marker is emitted only after status and recursive schema checks.
// A successful run must exercise each declared operation, not just mount it.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { operations } = JSON.parse(
  readFileSync(join(root, 'packages/contracts/account-business.v1.json'), 'utf8'),
)
if (!process.env.DATABASE_URL || process.env.SHADOW_TEST_OBJECT_STORE !== '1') {
  throw Error(
    'Use a migrated test DATABASE_URL and an isolated S3 bucket with SHADOW_TEST_OBJECT_STORE=1. See docs/api/business-verification.md.',
  )
}
const suites = [
  '__tests__/account-operations.integration.test.ts',
  '__tests__/account-access.integration.test.ts',
  '__tests__/external-identities.integration.test.ts',
  '__tests__/device-credentials.integration.test.ts',
  '__tests__/unified-account.integration.test.ts',
  '__tests__/agent-credentials-upgrade.integration.test.ts',
  '__tests__/platform-federation.integration.test.ts',
  '__tests__/platform-federation.test.ts',
  '__tests__/billing.integration.test.ts',
  '__tests__/business.integration.test.ts',
  '__tests__/business-http.integration.test.ts',
  '__tests__/business-boundary.integration.test.ts',
  '__tests__/cloud-assembly.test.ts',
  '__tests__/catalog-publication.integration.test.ts',
  '__tests__/commerce-account.integration.test.ts',
  '__tests__/commerce-delivery.integration.test.ts',
  '__tests__/mailbox.integration.test.ts',
  '__tests__/membership-periods.integration.test.ts',
  '__tests__/signup-rewards.integration.test.ts',
  '__tests__/identity-avatar.integration.test.ts',
  '__tests__/oauth-grants.integration.test.ts',
  '__tests__/content-feed.integration.test.ts',
  '__tests__/project-invitations.integration.test.ts',
  '__tests__/merchant.integration.test.ts',
  '__tests__/personal-tokens.integration.test.ts',
  '__tests__/project-services.integration.test.ts',
  '__tests__/resource-directory.integration.test.ts',
  '__tests__/social-transfers.integration.test.ts',
  '__tests__/rental-upgrade.integration.test.ts',
  '__tests__/rental-e2e.test.ts',
  '__tests__/rental-messages.integration.test.ts',
  '__tests__/rental-sdk.integration.test.ts',
  '__tests__/agent-visibility.integration.test.ts',
  '__tests__/bot-policies.integration.test.ts',
  '__tests__/community-business.integration.test.ts',
  '__tests__/space-membership.integration.test.ts',
  '__tests__/space-app-access.integration.test.ts',
  '__tests__/shop-support.integration.test.ts',
  '__tests__/space-upgrade.integration.test.ts',
  '__tests__/workspace-authority.integration.test.ts',
  '__tests__/conversation-events.integration.test.ts',
  '__tests__/conversation-search.integration.test.ts',
  '__tests__/conversation-reads.integration.test.ts',
  '__tests__/message-submissions.integration.test.ts',
  '__tests__/conversation-files.integration.test.ts',
  '__tests__/contact-controls.integration.test.ts',
  '__tests__/redis-availability.test.ts',
  '__tests__/voice-channel.service.test.ts',
]
const child = spawn(
  process.execPath,
  [
    join(root, 'node_modules/vitest/vitest.mjs'),
    'run',
    ...suites,
    '--maxWorkers=1',
    '--testTimeout=30000',
    '--reporter=verbose',
    '--silent=false',
  ],
  {
    cwd: join(root, 'apps/server'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      SHADOW_TEST_BUSINESS_COVERAGE: '1',
      SHADOW_TEST_PYTHON: '1',
      SMTP_HOST: '',
      RESEND_API_KEY: '',
      EMAIL_OTP_WEBHOOK_URL: '',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
      STRIPE_OPERATOR_REFUNDS: '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  },
)
const done = new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('close', (code) => resolve(code))
})
const covered = new Set()
for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
  const marker = line.match(/^BUSINESS_OK (\w+)$/)
  if (marker) covered.add(marker[1])
  else console.log(line)
}
const code = await done
const missing = operations.filter((op) => !covered.has(op.name))
console.log(
  `Verified successful replies for ${operations.length - missing.length}/${operations.length} business operations.`,
)
for (const op of missing) console.error('Missing success case', op.name, op.method, op.path)
if (code !== 0 || missing.length) process.exitCode = 1
