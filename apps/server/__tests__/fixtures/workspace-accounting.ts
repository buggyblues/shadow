import { readFile } from 'node:fs/promises'
import type { Sql } from 'postgres'

// CREATE TABLE LIKE does not copy triggers. Exercise the actual migration in
// each isolated test schema, never install it in a developer's public schema.
export async function installWorkspaceAccounting(client: Sql) {
  const migration = await readFile(
    new URL('../../src/db/migrations/0145_workspace_accounting.sql', import.meta.url),
    'utf8',
  )
  await client.begin(async (tx) => {
    const [scope] = await tx`select current_schema() as name,
      current_schemas(false) = array[current_schema()] as isolated`
    if (!scope?.isolated || !scope.name || scope.name === 'public')
      throw Error('Expected isolated test schema')
    for (const statement of migration.split('--> statement-breakpoint')) {
      await tx.unsafe(statement)
    }
  })
}
