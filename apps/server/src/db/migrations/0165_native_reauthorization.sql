-- Resolve one worker first. This function caches a query plan, never an
-- authorization decision. The status view revalidates the owner, registration,
-- current grant, node offer, budget and lease at the time of use.
CREATE FUNCTION workload_runtime_v1(resource text, credential text)
RETURNS TABLE (subject_id text, actor_id text, model text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE bound record;
BEGIN
  IF credential IS NULL OR credential !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  SELECT s.bot_id,s.user_id INTO bound
  FROM cloud_harness_leases l JOIN cloud_studio_hostings s USING(hosting_id)
  WHERE l.studio_credential_hash=credential AND l.expires_at>clock_timestamp()
    AND s.project_id=resource AND s.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    SELECT w.subject_id,w.actor_id,w.model FROM workload_status_v1 w
      WHERE w.resource_id=resource AND w.subject_id=bound.bot_id AND w.actor_id=bound.user_id::text
        AND w.credential_hash=credential;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_runtime_v1(text,text) FROM PUBLIC;
--> statement-breakpoint
-- Called inside the Studio project transaction after workload_lock_v1 and
-- before rebinding. Advancing the hosting generation invalidates all older
-- stop/start intentions. Do not start workers or widen tool access here.
CREATE FUNCTION workload_reauthorize_v1(machine uuid,actor text,resource text,subject text,
 expected integer,model_id text,driver text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE workload uuid;
BEGIN
  SELECT h.id INTO workload FROM cloud_studio_hostings s
    JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=s.user_id
    JOIN cloud_hosting_revisions r ON r.hosting_id=h.id AND r.revision=h.revision
    JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
    WHERE c.id=machine AND c.user_id::text=actor AND c.destroyed_at IS NULL AND NOT c.agent_enabled
      AND s.project_id=resource AND s.bot_id=subject AND s.revoked_at IS NULL AND s.model=model_id
      AND r.release->>'harnessId'=driver AND driver IN ('ninoid-codex','ninoid-opencode')
      AND h.generation=expected AND h.generation<2147483646 AND NOT h.sleeping
      AND h.desired='stopped' AND h.phase='stopped' AND h.daemon IS NULL
      AND NOT EXISTS(SELECT FROM cloud_harness_leases l WHERE l.hosting_id=h.id)
    FOR UPDATE OF h,s;
  IF NOT FOUND OR native_authorized_v1(workload) OR
    NOT EXISTS(SELECT FROM application_subjects_v1 a
      WHERE a.resource_id=resource AND a.subject_id=subject AND a.actor_id=actor) OR
    NOT EXISTS(SELECT FROM studio_service_access_v1 p
      WHERE p.project_key=resource AND p.actor_id=actor AND p.role IN ('owner','editor')) OR
    EXISTS(SELECT FROM application_native_queue_v1 q
      WHERE q.resource_id=resource AND q.subject_id=subject)
  THEN RETURN false; END IF;
  UPDATE cloud_hostings SET generation=generation+1 WHERE id=workload;
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_reauthorize_v1(uuid,text,text,text,integer,text,text) FROM PUBLIC;
