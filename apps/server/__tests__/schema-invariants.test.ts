import { describe, expect, it, vi } from 'vitest'
import { assertDatabaseSchemaInvariants, assertRuntimeDatabase } from '../src/db/schema-invariants'

function runtimeColumns() {
  return Object.entries({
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
  }).flatMap(([table_name, names]) => names.map((column_name) => ({ table_name, column_name })))
}

describe('platform startup checks', () => {
  it('checks the current schema in one round trip without legacy template tables', async () => {
    const execute = vi.fn().mockResolvedValue(runtimeColumns())
    await expect(assertDatabaseSchemaInvariants({ execute })).resolves.toBeUndefined()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    'manifest',
    'purpose',
  ])('requires shop_files.%s before serving shop files', async (column) => {
    const execute = vi
      .fn()
      .mockResolvedValue(
        runtimeColumns().filter(
          (row) => !(row.table_name === 'shop_files' && row.column_name === column),
        ),
      )
    await expect(assertDatabaseSchemaInvariants({ execute })).rejects.toThrow(
      `shop_files.${column}`,
    )
  })

  it('requires an explicit review privacy flag before serving reviews', async () => {
    const rows = runtimeColumns().filter(
      (c) => !(c.table_name === 'reviews' && c.column_name === 'is_anonymous'),
    )
    const execute = vi.fn().mockResolvedValueOnce(rows)
    await expect(assertDatabaseSchemaInvariants({ execute })).rejects.toThrow(
      'reviews.is_anonymous',
    )
  })

  it('rejects a column-only schema with no active runtime triggers', async () => {
    const execute = vi.fn().mockResolvedValueOnce(runtimeColumns()).mockResolvedValueOnce([])
    await expect(assertRuntimeDatabase({ execute })).rejects.toMatchObject({
      code: 'DATABASE_TRIGGERS_MISSING',
      message: expect.stringContaining('wallet_transactions.queue_wallet_receipt_on_post'),
    })
  })

  it('reports missing account and workspace columns together', async () => {
    const execute = vi
      .fn()
      .mockResolvedValue(
        runtimeColumns().filter(
          ({ column_name }) => !['revoked_at', 'manifest'].includes(column_name),
        ),
      )
    await expect(assertDatabaseSchemaInvariants({ execute })).rejects.toThrow(
      'user_sessions.revoked_at, sandbox_snapshots.manifest',
    )
  })

  it('requires the per-Bot computer grant before enabling the server', async () => {
    const execute = vi
      .fn()
      .mockResolvedValue(
        runtimeColumns().filter(({ column_name }) => column_name !== 'computer_access'),
      )
    await expect(assertDatabaseSchemaInvariants({ execute })).rejects.toThrow(
      'cloud_studio_hostings.computer_access',
    )
  })
})
