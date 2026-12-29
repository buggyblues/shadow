import { readFile } from 'node:fs/promises'
import type { Sql } from 'postgres'
import { installWorkspaceAccounting } from './workspace-accounting'

// Account fixtures share a private test schema with the community service.
// Install real quota triggers, never a copy of a production accounting table.
export async function installHostedApps(client: Sql) {
  const [scope] = await client`SELECT current_schema() AS name,
    current_schemas(false)=array[current_schema()] AS isolated,
    to_regclass('workspace_usage') IS NOT NULL AS accounting,
    to_regclass('hosted_apps') IS NOT NULL AS installed`
  if (!scope?.isolated || !scope.name || scope.name === 'public')
    throw Error('Expected a private hosted app fixture')
  if (scope.installed) return
  if (!scope.accounting) {
    for (const table of [
      'sandbox_snapshots',
      'cloud_harness_checkpoints',
      'cloud_hostings',
      'cloud_sandbox_jobs',
    ])
      await client.unsafe(
        'CREATE TABLE IF NOT EXISTS ' + table + ' (LIKE public.' + table + ' INCLUDING ALL)',
      )
    await installWorkspaceAccounting(client)
  }
  const migration = await readFile(
    new URL('../../src/db/migrations/0150_hosted_apps.sql', import.meta.url),
    'utf8',
  )
  await client.begin(async (tx) => {
    for (const statement of migration.split('--> statement-breakpoint')) await tx.unsafe(statement)
  })
}
