-- Applying this check in the offer also protects the locked workload_create_v1 path.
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
         m.retain_home IS NOT TRUE AND m.home_checkpoint IS NULL AND EXISTS (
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
    SELECT DISTINCT ON (candidate,studio->>'model') candidate AS release,studio->>'model' AS model
    FROM cloud_harness_nodes
    CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(studio->'release') ||
       COALESCE(studio->'rollouts','[]'::jsonb)) candidate
    WHERE expires_at>clock_timestamp() AND slots>0 AND cpu>=1 AND memory_mib>=1536 AND disk_mib>=512
      AND studio->'users' ? $1::text
      AND (candidate=studio->'release' OR studio->'drivers' ? (candidate->>'releaseId'))
      AND candidate->>'harnessId' IN ('ninoid-opencode','ninoid-codex','ninoid-claude')
    ORDER BY candidate,studio->>'model',daemon
  ) n
  WHERE c.user_id::text=$1 AND c.destroyed_at IS NULL
    AND c.hosting_id IS NULL AND NOT c.agent_enabled
$$;

