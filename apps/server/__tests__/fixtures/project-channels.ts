import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Sql } from 'postgres'
import { installWorkspaceAccounting } from './workspace-accounting'

export const projectStorageTables = [
  'attachments',
  'sandbox_snapshots',
  'cloud_harness_checkpoints',
  'cloud_hostings',
  'cloud_sandbox_jobs',
]

export async function installProjectMessageFeatures(client: Sql) {
  const [existing] = await client`SELECT to_regclass('workspace_usage') IS NOT NULL AS accounting`
  if (!existing?.accounting) await installWorkspaceAccounting(client)
  const source = await readFile(
    new URL('../../src/db/migrations/0149_project_message_features.sql', import.meta.url),
    'utf8',
  )
  await client.begin(async (tx) => {
    const [scope] = await tx`SELECT current_schema() AS name,
      current_schemas(false)=array[current_schema()] AS isolated,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='messages' AND column_name='project_thread_root_id') AS migrated`
    if (!scope?.isolated || !scope.name || scope.name === 'public')
      throw Error('Expected isolated project test schema')
    const migration = scope.migrated
      ? source.slice(source.indexOf('CREATE TABLE project_attachment_objects'))
      : source
    for (const statement of migration.split('--> statement-breakpoint')) await tx.unsafe(statement)
    const im = await readFile(
      new URL('../../src/db/migrations/0156_project_im.sql', import.meta.url),
      'utf8',
    )
    for (const statement of im.split('--> statement-breakpoint')) await tx.unsafe(statement)
    for (const table of [
      'polls',
      'poll_options',
      'poll_votes',
      'message_interactive_submissions',
      'voice_transcripts',
    ])
      await tx.unsafe(
        'CREATE TABLE IF NOT EXISTS ' + table + ' (LIKE public.' + table + ' INCLUDING ALL)',
      )
  })
}

const digest = (input: string) => createHash('sha256').update(input).digest('hex')
export const projectHint = (recipient: string) => 'project:' + digest(recipient)
export async function observeProjectHints(client: Sql) {
  const [scope] = await client`SELECT current_schema() AS name`
  if (!scope?.name || scope.name === 'public') throw Error('Expected isolated project test schema')
  const signals: string[] = []
  const subscription = await client.listen(
    'notification_' + digest(scope.name).slice(0, 40),
    (value) => {
      if (value.startsWith('project:')) signals.push(value)
    },
  )
  return { signals, stop: () => subscription.unlisten() }
}

// Only private fixtures. Public may already have been initialized from the
// current migrations, or may be the previous release's unmodified test DB.
export async function installProjectChannels(client: Sql) {
  const migration = await readFile(
    new URL('../../src/db/migrations/0146_project_channels.sql', import.meta.url),
    'utf8',
  )
  await client.begin(async (tx) => {
    const [scope] = await tx`SELECT current_schema() AS name,
      current_schemas(false)=array[current_schema()] AS isolated,
      to_regclass('project_channel_reads') IS NOT NULL AS ready,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='channels' AND column_name='project_channel_key') AS migrated`
    if (!scope?.isolated || !scope.name || scope.name === 'public')
      throw Error('Expected isolated project test schema')
    if (scope.ready) return
    const statements = migration.split('--> statement-breakpoint')
    for (const statement of scope.migrated ? statements.slice(-1) : statements)
      await tx.unsafe(statement)
  })
}
