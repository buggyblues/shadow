-- Revalidate both human accounts at reservation, dispatch and settlement.
-- Keep the supervisor lease, workspace and native grant. A lost authorization
-- after dispatch follows the existing uncertain-usage reconciliation path.
CREATE OR REPLACE FUNCTION native_claim_v1(credential text, model_id text, operation text, claim text, epoch integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE bound record;
BEGIN
  SELECT s.project_id,s.bot_id,s.user_id,s.hosting_id INTO bound
    FROM cloud_harness_leases l JOIN cloud_studio_hostings s USING(hosting_id)
    WHERE l.studio_credential_hash=credential AND l.expires_at>clock_timestamp()
    AND s.revoked_at IS NULL AND s.model=model_id;
  IF NOT FOUND OR operation IS NULL OR claim IS NULL
    OR operation !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    OR claim !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN NULL; END IF;
  -- The first lookup supplies only a hint. Re-check all identities, the
  -- live lease and the grant together. The view includes the Bot owner,
  -- registration, model binding, approved release, node and resource limits.
  IF EXISTS (
    SELECT FROM workload_status_v1 w
    JOIN application_model_claims_v1 t ON t.resource_id=w.resource_id AND t.subject_id=w.subject_id
    JOIN studio_service_access_v1 sender ON sender.project_key=w.resource_id AND sender.actor_id=t.actor_id
    JOIN users owner_account ON owner_account.id=bound.user_id
      AND NOT owner_account.is_bot AND owner_account.suspended_at IS NULL
    JOIN users sender_account ON sender_account.id=CASE
      WHEN t.actor_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN t.actor_id::uuid END
      AND NOT sender_account.is_bot AND sender_account.suspended_at IS NULL
    JOIN cloud_harness_leases l ON l.studio_credential_hash=w.credential_hash
    WHERE w.resource_id=bound.project_id AND w.subject_id=bound.bot_id AND w.actor_id=bound.user_id::text
      AND w.credential_hash=credential AND w.model=model_id AND l.hosting_id=bound.hosting_id
      AND sender.role IN ('owner','editor') AND t.operation_id=operation::uuid
      AND t.claim_id=claim::uuid AND t.generation=epoch
  ) THEN RETURN bound.hosting_id; END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION native_claim_v1(text,text,text,text,integer) SET search_path=pg_catalog,%I,pg_temp',current_schema());
END $$;
