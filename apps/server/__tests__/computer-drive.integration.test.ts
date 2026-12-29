import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { driveCatalogFixture } from './fixtures/drive-catalog'

it.skipIf(process.env.SHADOW_TEST_DRIVE !== '1' || !process.env.DATABASE_URL)(
  'isolates identical Linux drive grants and fences enrollment, commits, recovery and destruction',
  async () => {
    process.env.JWT_SECRET ??= 'isolated-drive-tests-only'
    const ddl = await readFile(
      new URL('../src/db/migrations/0187_computer_drives.sql', import.meta.url),
      'utf8',
    )
    const plans = await readFile(
      new URL('../src/db/migrations/0191_drive_plans.sql', import.meta.url),
      'utf8',
    )
    expect(await driveCatalogFixture(ddl, plans)).toContain('ok:')
  },
  120000,
)
