-- Push the single (project, bot, owner) into the Ninoid projections before
-- joining credentials and grants. No material or authorization is cached.
CREATE OR REPLACE FUNCTION native_authorized_v1(workload uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE bound record;
BEGIN
  IF to_regclass(format('%I.application_subjects_v1',current_schema())) IS NULL OR
     to_regclass(format('%I.studio_service_access_v1',current_schema())) IS NULL OR
     to_regclass(format('%I.application_native_access_v1',current_schema())) IS NULL
     THEN RETURN false; END IF;
  SELECT s.project_id,s.bot_id,s.user_id::text AS actor,s.model INTO bound
    FROM cloud_studio_hostings s
    WHERE s.hosting_id=workload AND s.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN EXISTS(
    SELECT FROM cloud_studio_hostings s
    JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
    JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=s.user_id
    WHERE s.hosting_id=workload AND s.revoked_at IS NULL AND s.model=bound.model
      AND s.project_id=bound.project_id AND s.bot_id=bound.bot_id AND s.user_id::text=bound.actor
      AND c.destroyed_at IS NULL AND NOT c.agent_enabled
  ) AND EXISTS(
    SELECT FROM studio_service_access_v1 p WHERE p.project_key=bound.project_id
      AND p.actor_id=bound.actor AND p.role IN ('owner','editor')
  ) AND EXISTS(
    SELECT FROM application_subjects_v1 a WHERE a.resource_id=bound.project_id
      AND a.subject_id=bound.bot_id AND a.actor_id=bound.actor
  ) AND EXISTS(
    SELECT FROM application_native_access_v1 m WHERE m.resource_id=bound.project_id
      AND m.subject_id=bound.bot_id AND m.actor_id=bound.actor AND m.model=bound.model
  );
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION native_connection_v1(credential text, model_id text, operation text, claim text,
    epoch integer, request_key text)
RETURNS TABLE (vendor text, credential_id text, principal text, provider_id text, protocol text, endpoint text, sealed text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE host uuid; bound record;
BEGIN
  host:=native_claim_v1(credential,model_id,operation,claim,epoch);
  IF host IS NULL THEN RETURN; END IF;
  UPDATE cloud_native_requests r SET dispatched_at=clock_timestamp()
    WHERE r.request_id=request_key::uuid AND r.hosting_id=host AND r.outcome='pending'
      AND r.generation=epoch AND r.operation_id=operation AND r.dispatched_at IS NULL
      AND r.started>clock_timestamp()-interval '30 seconds'
      AND EXISTS(SELECT FROM cloud_native_prices p WHERE p.id=r.price_id AND p.model=model_id AND p.active);
  IF NOT FOUND THEN RETURN; END IF;
  SELECT s.project_id,s.bot_id,s.user_id::text AS actor INTO bound FROM cloud_studio_hostings s
    WHERE s.hosting_id=host AND s.model=model_id AND s.revoked_at IS NULL;
  IF NOT FOUND OR native_claim_v1(credential,model_id,operation,claim,epoch) IS DISTINCT FROM host THEN RETURN; END IF;
  RETURN QUERY
    SELECT a.vendor,a.credential_id,a.principal,a.provider_id,a.protocol,a.endpoint,a.sealed
    FROM application_native_material_v1 a
    WHERE a.resource_id=bound.project_id AND a.subject_id=bound.bot_id
      AND a.actor_id=bound.actor AND a.model=model_id;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION native_connection_v1(text,text,text,text,integer,text) SET search_path=pg_catalog,%I,pg_temp',current_schema());
  EXECUTE format('ALTER FUNCTION native_authorized_v1(uuid) SET search_path=%I,pg_temp',current_schema());
END $$;
