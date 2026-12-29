ALTER TABLE cloud_native_prices
  DROP CONSTRAINT cloud_native_prices_model_check,
  ADD CONSTRAINT cloud_native_prices_model_check
  CHECK (model ~ '^[a-z][a-z0-9_-]{0,31}/[A-Za-z0-9][A-Za-z0-9_.-]{0,112}$');
--> statement-breakpoint
ALTER TABLE cloud_studio_hostings
  DROP CONSTRAINT cloud_studio_hostings_model_check,
  ADD CONSTRAINT cloud_studio_hostings_model_check
  CHECK (model ~ '^[a-z][a-z0-9_-]{0,31}/[A-Za-z0-9][A-Za-z0-9_.-]{0,112}$');
--> statement-breakpoint
-- Wire protocols are properties of the approved Ninoid connection. A grant
-- for one provider never authorizes an arbitrary compatible endpoint.
CREATE FUNCTION workload_model_origin_v2(pid text, protocol_id text, root text)
RETURNS TABLE(vendor text, family text) LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE ROWS 2
SET search_path=pg_catalog AS $$
  SELECT v.id,unnest(v.families) FROM (VALUES
    ('deepseek','openai-compatible','https://api.deepseek.com/v1',ARRAY['openai','anthropic']),
    ('openai','openai','https://api.openai.com/v1',ARRAY['openai']),
    ('anthropic','anthropic','https://api.anthropic.com/v1',ARRAY['anthropic']),
    ('google','openai-compatible','https://generativelanguage.googleapis.com/v1beta/openai',ARRAY['gemini'])
  ) v(id,protocol,origin,families)
  WHERE pid='ninoid.model-providers:'||v.id AND v.protocol=protocol_id AND v.origin=root
  UNION ALL SELECT 'chatgpt','openai'
  WHERE pid='ninoid.model-providers:chatgpt-plan' AND protocol_id='chatgpt-plan'
    AND root='https://api.openai.com/v1';
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_model_origin_v2(text,text,text) FROM PUBLIC;
--> statement-breakpoint
-- A node publishes vetted images and capacity. Model admission comes from
-- active tariffs and the project's live Ninoid authorization.
CREATE OR REPLACE FUNCTION workload_targets_v2(text)
RETURNS TABLE ("computerId" uuid, label text, revision integer, release jsonb,
 model text, "activeBots" integer, "computerAccess" boolean)
LANGUAGE sql SECURITY INVOKER SET search_path FROM CURRENT AS $$
  WITH reserved AS (
    SELECT l.daemon,false AS computer,h.cpu,h.memory_mib,h.disk_mib
    FROM cloud_harness_leases l JOIN cloud_hostings h ON h.id=l.hosting_id
    WHERE l.expires_at>statement_timestamp()
    UNION ALL
    SELECT daemon,true,cpu,memory_mib,disk_mib FROM cloud_workstations
    WHERE expires_at>statement_timestamp()
    UNION ALL
    SELECT daemon,false,cpu,memory_mib,disk_mib FROM cloud_compute_allocations
    WHERE expires_at>statement_timestamp()
  ), used AS (
    SELECT daemon,COUNT(*) FILTER (WHERE computer) AS slots,
           SUM(cpu) AS cpu,SUM(memory_mib) AS memory_mib,SUM(disk_mib) AS disk_mib
    FROM reserved GROUP BY daemon
  ), available AS (
    SELECT n.daemon,n.slots-COALESCE(u.slots,0) AS slots,n.cpu-COALESCE(u.cpu,0) AS cpu,
           n.memory_mib-COALESCE(u.memory_mib,0) AS memory_mib,
           n.disk_mib-COALESCE(u.disk_mib,0) AS disk_mib
    FROM cloud_access_nodes n LEFT JOIN used u ON u.daemon=n.daemon
    WHERE n.expires_at>clock_timestamp() AND n.slots>0 AND n.users_allowed @> jsonb_build_array($1::text)
  )
  SELECT c.id AS "computerId", w.name AS label,w.revision,
         n.release,n.model,
         (SELECT COUNT(*)::integer FROM cloud_studio_hostings s
          WHERE s.computer_id=c.id AND s.user_id=c.user_id AND s.revoked_at IS NULL) AS "activeBots",
         m.private_drive_id IS NULL AND m.retain_home IS NOT TRUE AND m.home_checkpoint IS NULL AND EXISTS (
           SELECT 1 FROM available a WHERE
             (m.token IS NULL AND (
                (m.phase='stopped' AND m.desired IN ('stopped','sleeping')) OR
                (m.desired='running' AND m.phase IN ('starting','failed'))
              ) AND a.slots>0 AND a.cpu>=m.cpu AND a.memory_mib>=m.memory_mib AND a.disk_mib>=m.disk_mib)
             OR
             (m.desired='running' AND m.phase IN ('ready','starting') AND m.daemon=a.daemon
              AND m.token IS NOT NULL AND m.epoch=m.generation AND m.expires_at>clock_timestamp()
              AND a.slots>=0 AND a.cpu>=0 AND a.memory_mib>=0 AND a.disk_mib>=0)
         ) AS "computerAccess"
  FROM cloud_computers c
  LEFT JOIN cloud_workstations m ON m.computer_id=c.id
  CROSS JOIN LATERAL (
    SELECT name,revision FROM sandbox_snapshots
    WHERE user_id=c.user_id AND workspace_id=c.workspace_id ORDER BY revision DESC LIMIT 1
  ) w
  CROSS JOIN LATERAL (
    SELECT DISTINCT candidate AS release,price.model
    FROM cloud_harness_nodes
    CROSS JOIN cloud_native_prices price
    CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(studio->'release') ||
       COALESCE(studio->'rollouts','[]'::jsonb)) candidate
    WHERE price.active AND expires_at>clock_timestamp() AND slots>0 AND cpu>=1 AND memory_mib>=1536 AND disk_mib>=512
      AND studio->'users' ? $1::text
      AND (candidate=studio->'release' OR studio->'drivers' ? (candidate->>'releaseId'))
      AND candidate->>'harnessId' IS NOT NULL
  ) n
  WHERE c.user_id::text=$1 AND c.destroyed_at IS NULL
    AND c.hosting_id IS NULL AND NOT c.agent_enabled
$$;
--> statement-breakpoint
CREATE OR REPLACE VIEW workload_status_v1 WITH (security_invoker=true) AS
 SELECT s.project_id AS resource_id,s.bot_id AS subject_id,s.user_id::text AS actor_id,
        s.model,h.name,r.release->>'harnessVersion' AS version,h.revision,
        CASE WHEN h.desired IN ('running','draining') AND lease.live
             THEN l.studio_credential_hash END AS credential_hash,
        CASE WHEN h.desired='running' AND h.phase='ready' AND h.observed_generation=h.generation
                  AND h.observed_revision=h.revision AND h.heartbeat_at>clock_timestamp()-interval '30 seconds'
                  AND lease.live THEN 'ready'
             WHEN h.desired='running' AND h.phase='starting' THEN 'loading'
             ELSE 'offline' END AS status,r.release->>'harnessId' AS harness_id
 FROM cloud_studio_hostings s
 JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
 JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=c.user_id
 JOIN cloud_hosting_revisions r ON r.hosting_id=h.id AND r.revision=h.revision
 LEFT JOIN cloud_harness_leases l ON l.hosting_id=h.id AND l.daemon=h.daemon
 LEFT JOIN cloud_harness_nodes n ON n.daemon=l.daemon
 CROSS JOIN LATERAL (SELECT l.studio_credential_hash IS NOT NULL AND l.expires_at>clock_timestamp()
      AND n.expires_at>clock_timestamp() AND n.slots>0
      AND n.cpu>=h.cpu AND n.memory_mib>=h.memory_mib AND n.disk_mib>=h.disk_mib
      AND n.studio->'users' ? s.user_id::text AND native_authorized_v1(s.hosting_id)
      AND EXISTS (SELECT FROM cloud_native_prices p WHERE p.active AND p.model=s.model) AND (n.studio->'release'=r.release OR n.studio->'rollouts' @> jsonb_build_array(r.release))
      AND n.offers->>(h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId'))=l.identity AS live) lease
 WHERE s.revoked_at IS NULL AND c.destroyed_at IS NULL AND NOT c.agent_enabled;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION workload_reauthorize_v1(machine uuid,actor text,resource text,subject text,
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
      AND r.release->>'harnessId'=driver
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
