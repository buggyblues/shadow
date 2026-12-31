-- Versioned, invoker-only workload ports. The existing rows remain the single
-- source of truth for historical intents, grants and running leases.
CREATE FUNCTION workload_targets_v1(text)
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
         n.studio->'release' AS release,n.studio->>'model' AS model,
         (SELECT COUNT(*)::integer FROM cloud_studio_hostings s
          WHERE s.computer_id=c.id AND s.user_id=c.user_id AND s.revoked_at IS NULL) AS "activeBots",
         EXISTS (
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
    SELECT studio FROM cloud_harness_nodes
    WHERE expires_at>clock_timestamp() AND slots>0 AND cpu>=1 AND memory_mib>=1536 AND disk_mib>=512
      AND studio->'users' ? $1::text
      AND studio #>> '{release,harnessId}'='ninoid-opencode'
    ORDER BY studio #>> '{release,releaseId}', daemon LIMIT 1
  ) n
  WHERE c.user_id::text=$1 AND c.destroyed_at IS NULL
    AND c.hosting_id IS NULL AND NOT c.agent_enabled
$$;
--> statement-breakpoint
CREATE VIEW workload_receipts_v1 WITH (security_invoker=true) AS
 SELECT s.project_id AS resource_id,s.bot_id AS subject_id,s.user_id::text AS actor_id,
        s.intent,s.request_digest,s.computer_access,s.revoked_at
 FROM cloud_studio_hostings s
 JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id AND c.destroyed_at IS NULL;
--> statement-breakpoint
CREATE VIEW workload_status_v1 WITH (security_invoker=true) AS
 SELECT s.project_id AS resource_id,s.bot_id AS subject_id,s.user_id::text AS actor_id,
        s.model,h.name,r.release->>'harnessVersion' AS version,h.revision,
        CASE WHEN h.desired IN ('running','draining') AND lease.live
             THEN l.studio_credential_hash END AS credential_hash,
        CASE WHEN h.desired='running' AND h.phase='ready' AND h.observed_generation=h.generation
                  AND h.observed_revision=h.revision AND h.heartbeat_at>clock_timestamp()-interval '30 seconds'
                  AND lease.live THEN 'ready'
             WHEN h.desired='running' AND h.phase='starting' THEN 'loading'
             ELSE 'offline' END AS status
 FROM cloud_studio_hostings s
 JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
 JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=c.user_id
 JOIN cloud_hosting_revisions r ON r.hosting_id=h.id AND r.revision=h.revision
 LEFT JOIN cloud_harness_leases l ON l.hosting_id=h.id AND l.daemon=h.daemon
 LEFT JOIN cloud_harness_nodes n ON n.daemon=l.daemon
 CROSS JOIN LATERAL (SELECT l.studio_credential_hash IS NOT NULL AND l.expires_at>clock_timestamp()
      AND n.expires_at>clock_timestamp() AND n.slots>0
      AND n.cpu>=h.cpu AND n.memory_mib>=h.memory_mib AND n.disk_mib>=h.disk_mib
      AND n.studio->'users' ? s.user_id::text
      AND n.studio->>'model'=s.model AND n.studio->'release'=r.release
      AND n.offers->>(h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId'))=l.identity AS live) lease
 WHERE s.revoked_at IS NULL AND c.destroyed_at IS NULL AND NOT c.agent_enabled;
--> statement-breakpoint
-- Preserve lock order with the workspace writer. This runs inside the caller's
-- project transaction so a rejected placement also rolls back registration.
CREATE FUNCTION workload_lock_v1(actor text, machine uuid, access_mode text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF access_mode IS NULL OR access_mode NOT IN ('isolated','workspace','desktop') THEN
    RETURN 'denied';
  END IF;
  PERFORM id FROM cloud_computers
    WHERE id=machine AND user_id::text=actor AND destroyed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  IF access_mode <> 'isolated' THEN
    PERFORM computer_id FROM cloud_workstations WHERE computer_id=machine FOR UPDATE;
    IF NOT FOUND THEN RETURN 'denied'; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('sandbox-files:' || lower(actor),0));
  RETURN 'locked';
END $$;
--> statement-breakpoint
CREATE FUNCTION workload_create_v1(machine uuid, actor text, resource text, subject text,
  request_id uuid, snapshot integer, profile text, pin jsonb, digest text, access_mode text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  target record;
  workload uuid := gen_random_uuid();
BEGIN
  IF workload_lock_v1(actor,machine,access_mode) <> 'locked' THEN RETURN false; END IF;
  SELECT * INTO target FROM workload_targets_v1(actor)
    WHERE "computerId"=machine AND revision=snapshot AND model=profile AND release=pin;
  IF NOT FOUND THEN RETURN false; END IF;
  IF access_mode <> 'isolated' THEN
    IF target."computerAccess" IS NOT TRUE THEN RETURN false; END IF;
    UPDATE cloud_workstations SET generation=generation+1,desired='running',
      phase='starting',issue=NULL,next_check=clock_timestamp()
      WHERE computer_id=machine AND desired IN ('stopped','sleeping') AND phase='stopped' AND token IS NULL;
  END IF;
  INSERT INTO cloud_hostings(id,user_id,name,cpu,memory_mib,disk_mib,idle_minutes,desired,phase)
    VALUES(workload,actor::uuid,target.label,1,1536,512,0,'running','starting');
  INSERT INTO cloud_hosting_revisions(hosting_id,revision,release) VALUES(workload,1,target.release);
  INSERT INTO cloud_studio_hostings
    (computer_id,hosting_id,user_id,project_id,bot_id,intent,revision,model,request_digest,computer_access)
    VALUES(machine,workload,actor::uuid,resource,subject,request_id,snapshot,profile,digest,access_mode);
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_targets_v1(text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_lock_v1(text,uuid,text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_create_v1(uuid,text,text,text,uuid,integer,text,jsonb,text,text) FROM PUBLIC;
