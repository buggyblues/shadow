-- Only the active, registered subject may hold a lease. A missing model
-- projection or a rotated credential fences renewal, tools and inference.
CREATE OR REPLACE FUNCTION native_authorized_v1(workload uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF to_regclass(format('%I.application_subjects_v1',current_schema())) IS NULL OR
     to_regclass(format('%I.studio_service_access_v1',current_schema())) IS NULL OR
     to_regclass(format('%I.application_native_access_v1',current_schema())) IS NULL
     THEN RETURN false; END IF;
  RETURN EXISTS(
    SELECT FROM cloud_studio_hostings s
    JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
    JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=s.user_id
    JOIN studio_service_access_v1 p ON p.project_key=s.project_id AND p.actor_id=s.user_id::text
    JOIN application_subjects_v1 a ON a.resource_id=s.project_id AND a.subject_id=s.bot_id AND a.actor_id=p.actor_id
    JOIN application_native_access_v1 m ON m.resource_id=s.project_id AND m.subject_id=s.bot_id
      AND m.actor_id=p.actor_id AND m.model=s.model
    WHERE s.hosting_id=workload AND s.revoked_at IS NULL AND p.role IN ('owner','editor')
      AND c.destroyed_at IS NULL AND NOT c.agent_enabled
  );
END $$;
--> statement-breakpoint
ALTER TABLE cloud_native_requests ADD COLUMN dispatched_at timestamptz;
--> statement-breakpoint
-- No user-supplied account, provider or key identifier. A reservation can
-- dispatch at most once, only to the current project's approved connection.
CREATE FUNCTION native_connection_v1(credential text, model_id text, operation text, claim text,
    epoch integer, request_key text)
RETURNS TABLE (vendor text, credential_id text, principal text, provider_id text, protocol text, endpoint text, sealed text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE host uuid;
BEGIN
  host:=native_claim_v1(credential,model_id,operation,claim,epoch);
  IF host IS NULL THEN RETURN; END IF;
  UPDATE cloud_native_requests r SET dispatched_at=clock_timestamp()
    WHERE r.request_id=request_key::uuid AND r.hosting_id=host AND r.outcome='pending'
      AND r.generation=epoch AND r.operation_id=operation AND r.dispatched_at IS NULL
      AND r.started>clock_timestamp()-interval '30 seconds'
      AND EXISTS(SELECT FROM cloud_native_prices p WHERE p.id=r.price_id AND p.model=model_id AND p.active);
  IF NOT FOUND OR native_claim_v1(credential,model_id,operation,claim,epoch) IS DISTINCT FROM host THEN RETURN; END IF;
  RETURN QUERY
    SELECT a.vendor,a.credential_id,a.principal,a.provider_id,a.protocol,a.endpoint,a.sealed
    FROM cloud_studio_hostings s
    JOIN application_native_material_v1 a ON a.resource_id=s.project_id AND a.subject_id=s.bot_id
       AND a.actor_id=s.user_id::text AND a.model=s.model
    WHERE s.hosting_id=host AND s.model=model_id AND s.revoked_at IS NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION native_connection_v1(text,text,text,text,integer,text) FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION native_connection_v1(text,text,text,text,integer,text) SET search_path=pg_catalog,%I,pg_temp',current_schema());
  EXECUTE format('ALTER FUNCTION native_authorized_v1(uuid) SET search_path=%I,pg_temp',current_schema());
END $$;
--> statement-breakpoint
CREATE FUNCTION native_unbind_v1() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path FROM CURRENT AS $$
BEGIN
  IF to_regprocedure(format('%I.application_native_unbind_v1(text,text,text)',current_schema())) IS NOT NULL THEN
    PERFORM application_native_unbind_v1(OLD.project_id,OLD.bot_id,OLD.user_id::text);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER native_unbind AFTER UPDATE OF revoked_at ON cloud_studio_hostings
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION native_unbind_v1();
--> statement-breakpoint
CREATE TRIGGER native_remove AFTER DELETE ON cloud_studio_hostings
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL) EXECUTE FUNCTION native_unbind_v1();
