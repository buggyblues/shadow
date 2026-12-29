import { sql } from 'drizzle-orm'
import type { Database } from './index'

// Both server entry points read these tables. Startup must not depend on a
// running worker or on the schema of the retired deployment processor.
const requiredColumns = {
  users: ['delegations_revoked_at', 'suspended_at', 'is_bot', 'is_admin', 'economy_status'],
  channels: ['is_shop_support', 'support_user_id'],
  buddy_identity_history: [
    'agent_id',
    'previous_user_id',
    'user_id',
    'reconciled',
    'previous_grants',
  ],
  agent_credentials: ['agent_id', 'user_id', 'owner_id', 'digest', 'issued_at', 'expires_at'],
  agent_policies: [
    'id',
    'agent_id',
    'server_id',
    'channel_id',
    'listen',
    'reply',
    'mention_only',
    'config',
    'voice',
  ],
  agents: ['id', 'owner_id', 'user_id', 'oauth_app_id', 'config'],
  oauth_apps: ['client_id', 'client_secret_hash', 'public_client', 'is_active'],
  oauth_consents: ['app_id', 'user_id', 'scope'],
  oauth_authorization_codes: ['code', 'code_challenge', 'used', 'expires_at'],
  oauth_access_tokens: ['token_hash', 'app_id', 'user_id', 'scope', 'expires_at'],
  oauth_refresh_tokens: ['token_hash', 'access_token_id', 'revoked', 'expires_at'],
  workspaces: ['server_id', 'id'],
  workspace_nodes: ['workspace_id', 'parent_id', 'path', 'content_ref', 'flags'],
  media_upload_origins: ['content_ref', 'user_id'],
  account_avatars: ['user_id', 'content_ref', 'legacy_subject', 'legacy_source'],
  account_signin_challenges: ['digest', 'purpose', 'sealed', 'expires_at'],
  project_invitations: [
    'owner_id',
    'guest_id',
    'project_key',
    'project_generation',
    'friendship_id',
    'space_id',
    'request_id',
    'status',
    'expires_at',
    'revoked_at',
  ],
  entitlement_periods: [
    'order_id',
    'entitlement_id',
    'kind',
    'paid_amount',
    'paid_at',
    'starts_at',
    'expires_at',
  ],
  membership_plans: ['price_coins', 'price_points', 'period_days'],
  membership_subscriptions: ['user_id', 'status', 'expires_at', 'auto_renew'],
  membership_periods: ['subscription_id', 'amount', 'refunded_at'],
  reward_point_accounts: ['user_id', 'balance'],
  reward_point_entries: ['user_id', 'reference_id', 'delta', 'balance_after'],
  account_email_challenges: ['subject_hash', 'challenge_id', 'attempts', 'expires_at'],
  account_mailboxes: ['verified_at', 'address', 'receipt_email', 'consent_id'],
  wallet_receipt_outbox: ['transaction_id', 'consent_id', 'state', 'lease_id'],
  account_password_recoveries: ['user_id', 'token_hash', 'credential_tag', 'expires_at'],
  reviews: ['order_id', 'product_id', 'user_id', 'is_anonymous'],
  payment_orders: [
    'id',
    'user_id',
    'stripe_payment_intent_id',
    'refunded_amount',
    'chargeback_amount',
    'reversed_coins',
    'held_coins',
    'unrecovered_coins',
  ],
  payment_reversals: [
    'payment_order_id',
    'provider_id',
    'kind',
    'state',
    'estimated',
    'amount',
    'currency',
  ],
  payment_recovery_entries: ['payment_order_id', 'delta'],
  conversation_reads: [
    'id',
    'user_id',
    'channel_id',
    'thread_id',
    'through_message_id',
    'through_created_at',
    'read_at',
  ],
  message_submissions: [
    'author_id',
    'client_id',
    'channel_id',
    'request_hash',
    'message_id',
    'created_at',
  ],
  attachments: ['id', 'message_id', 'filename', 'content_type', 'size', 'url'],
  shop_files: [
    'id',
    'shop_id',
    'user_id',
    'manifest',
    'upload_key',
    'purpose',
    'filename',
    'size',
    'created_at',
  ],
  project_attachment_objects: ['attachment_id', 'user_id', 'manifest'],
  workspace_usage: ['user_id', 'bytes', 'objects', 'versions'],
  workspace_object_refs: ['user_id', 'sha256', 'bytes', 'refs', 'stored_refs'],
  friendships: ['id', 'requester_id', 'addressee_id', 'status', 'blocked_by_id'],
  agent_listings: [
    'id',
    'owner_id',
    'agent_id',
    'listing_status',
    'base_daily_rate',
    'message_fee',
  ],
  rental_contracts: [
    'base_daily_rate',
    'message_fee',
    'last_billed_daily_at',
    'last_billed_message_count',
  ],
  rental_message_holds: ['contract_id', 'wallet_id', 'amount', 'updated_at'],
  rental_violations: ['id', 'contract_id', 'reporter_id', 'violator_id', 'resolved_at'],
  rental_claim_reviews: ['claim_id', 'reviewer_id', 'decision', 'reason', 'paid_amount'],
  rental_usage_records: [
    'billing_status',
    'reviewed_at',
    'token_cost',
    'base_rental_cost',
    'message_cost',
    'total_cost',
  ],
  space_app_command_tokens: ['authority', 'token_hash', 'expires_at'],
  space_app_command_consents: ['authority', 'consumed_at', 'permission'],
  user_sessions: ['user_id', 'refresh_token_hash', 'credential_expires_at', 'revoked_at'],
  sandbox_snapshots: ['user_id', 'workspace_id', 'revision', 'manifest'],
  cloud_computers: ['user_id', 'workspace_id', 'hosting_id', 'destroyed_at'],
  cloud_harness_leases: [
    'hosting_id',
    'runtime_owner',
    'token',
    'expires_at',
    'studio_credential_hash',
  ],
  cloud_harness_nodes: ['studio'],
  cloud_workstations: ['private_drive_id', 'drive_logins'],
  cloud_drive_plans: ['user_id', 'capacity_mib', 'max_entries', 'max_drives'],
  cloud_access_nodes: ['drive_budget_mib', 'drive_free_mib'],
  cloud_computer_drives: [
    'pending',
    'computer_id',
    'user_id',
    'workspace_id',
    'disk_id',
    'daemon',
    'wrapped_key',
    'synced_at',
  ],
  cloud_studio_hostings: [
    'computer_id',
    'computer_access',
    'project_id',
    'bot_id',
    'hosting_id',
    'revoked_at',
  ],
} as const

export async function assertDatabaseSchemaInvariants(
  database: Pick<Database, 'execute'>,
): Promise<void> {
  const tables = sql.join(
    Object.keys(requiredColumns).map((name) => sql`${name}`),
    sql`, `,
  )
  const rows = await database.execute<{ table_name: string; column_name: string }>(sql`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name IN (${tables})
  `)
  const columns = new Set(rows.map((row) => `${row.table_name}.${row.column_name}`))
  const missing = Object.entries(requiredColumns)
    .flatMap(([table, names]) => names.map((name) => `${table}.${name}`))
    .filter((column) => !columns.has(column))
  if (missing.length > 0) {
    throw new Error(
      `Missing required database column(s): ${missing.join(', ')}. ` +
        'Run pending database migrations before starting the server.',
    )
  }
}

// A table can have every expected column while a restored database silently
// omits receipt delivery, invalidations, private storage accounting or fencing.
const runtimeTriggers = [
  'users.account_mailbox_changed',
  'wallet_transactions.queue_wallet_receipt_on_post',
  'orders.account_order_notification',
  'friendships.account_friend_notification',
  'friendships.account_direct_access',
  'friendships.account_dm_restricted',
  'notification_entries.notification_inserted',
  'notification_entries.notification_updated',
  'notification_entries.notification_removed',
  'messages.account_message_notification',
  'messages.account_message_edited',
  'messages.conversation_message_changed',
  'conversation_reads.conversation_read_changed',
  'attachments.conversation_attachment_changed',
  'threads.conversation_thread_changed',
  'reactions.conversation_reaction_changed',
  'channel_join_requests.account_channel_notification',
  'channel_members.account_channel_access',
  'channels.account_channel_archived',
  'server_join_requests.account_server_notification',
  'members.account_review_access',
  'shop_files.shop_file_accounting',
  'project_attachment_objects.project_attachment_accounting',
  'sandbox_snapshots.workspace_snapshot_accounting',
  'hosted_app_objects.hosted_app_accounting',
  'hosted_apps.hosted_app_updates',
  'users.users_provision_account',
  'cloud_computers.erase_computer_private_home',
  'cloud_workstations.drive_login_consent',
  'cloud_computer_drives.retire_computer_drive',
  'cloud_computer_drives.drive_no_reset',
  'cloud_agent_turns.project_turn_updated',
  'cloud_harness_checkpoints.workspace_checkpoint_accounting',
  'cloud_harness_leases.native_lease_guard',
  'cloud_harness_leases.native_slot',
  'cloud_studio_hostings.native_remove',
  'cloud_studio_hostings.native_slot_close',
  'cloud_studio_hostings.native_unbind',
]

export async function assertRuntimeDatabase(database: Pick<Database, 'execute'>) {
  await assertDatabaseSchemaInvariants(database)
  const result = await database.execute<{ name: string }>(sql`
    SELECT c.relname || '.' || t.tgname AS name
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=current_schema() AND NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')
  `)
  const active = new Set(result.map((row) => row.name))
  const missing = runtimeTriggers.filter((name) => !active.has(name))
  if (missing.length)
    throw Object.assign(new Error('Missing or disabled database triggers: ' + missing.join(', ')), {
      code: 'DATABASE_TRIGGERS_MISSING',
    })

  const unique = await database.execute<{ name: string }>(sql`
    SELECT t.relname || '.' || string_agg(a.attname,',' ORDER BY k.position) AS name
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(number,position) ON k.position<=i.indnkeyatts
    JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.number
    WHERE n.nspname=current_schema() AND i.indisunique AND i.indisvalid AND i.indimmediate
      AND i.indpred IS NULL AND i.indexprs IS NULL AND t.relname IN (
        'agents','workspaces','members','oauth_consents','user_task_claims','user_reward_logs',
        'wallets','wallet_transactions','commerce_idempotency_keys'
      )
    GROUP BY t.relname,i.indexrelid
    UNION ALL
    SELECT 'users.login_address' AS name FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_catalog.pg_class idx ON idx.oid=i.indexrelid
    WHERE n.nspname=current_schema() AND t.relname='users' AND idx.relname='users_login_address'
      AND i.indisunique AND i.indisvalid AND i.indimmediate AND i.indexprs IS NOT NULL
    UNION ALL
    SELECT 'commerce_offers.default_product' AS name FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_catalog.pg_class idx ON idx.oid=i.indexrelid
    JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[0]
    WHERE n.nspname=current_schema() AND t.relname='commerce_offers' AND idx.relname='commerce_offers_one_default'
      AND i.indisunique AND i.indisvalid AND i.indimmediate AND i.indnkeyatts=1 AND a.attname='product_id'
      AND i.indpred IS NOT NULL AND pg_get_expr(i.indpred,i.indrelid) LIKE '%defaultOffer%'
  `)
  const indexes = new Set(unique.map((row) => row.name))
  const required = [
    'users.login_address',
    'commerce_offers.default_product',
    'agents.user_id',
    'wallets.user_id',
    'wallet_transactions.wallet_id,type,reference_type,reference_id',
    'commerce_idempotency_keys.actor_user_id,key,action',
    'workspaces.server_id',
    'members.server_id,user_id',
    'oauth_consents.user_id,app_id',
    'user_task_claims.user_id,task_key,cycle_key',
    'user_reward_logs.user_id,reward_key,reference_key',
  ]
  const absent = required.filter((name) => !indexes.has(name))
  if (absent.length)
    throw Object.assign(new Error('Missing unique keys: ' + absent.join(', ')), {
      code: 'DATABASE_UNIQUE_KEYS_MISSING',
    })
}
