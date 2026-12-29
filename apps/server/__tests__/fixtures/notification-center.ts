import { readFile } from 'node:fs/promises'
import type { Sql } from 'postgres'

// Exercise production delivery functions with the fixture's private search_path.
export async function installNotificationCenter(client: Sql) {
  const migration = await readFile(
    new URL('../../src/db/migrations/0147_notification_center.sql', import.meta.url),
    'utf8',
  )
  await client.begin(async (tx) => {
    const [schema] = await tx`SELECT current_schema() AS name,
      current_schemas(false)=array[current_schema()] as isolated,
      to_regclass('notification_entries') IS NOT NULL AS installed`
    if (!schema?.isolated || !schema.name || schema.name === 'public')
      throw Error('Expected a private notification fixture')
    if (schema.installed) return
    for (const statement of migration.split('--> statement-breakpoint')) await tx.unsafe(statement)
  })
}
