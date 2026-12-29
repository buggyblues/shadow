-- The deployment identity changes after an offline restore. An approval for
-- the source cluster must not authorize changes to its restored copy.
ALTER TABLE compute.cluster ADD COLUMN IF NOT EXISTS cluster_id uuid NOT NULL DEFAULT gen_random_uuid();

CREATE OR REPLACE FUNCTION compute.policy_snapshot() RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('version',1,'cluster',k.name,'clusterId',k.cluster_id,'limit',k.queue_cap,
   'tenants',coalesce((SELECT jsonb_agg(jsonb_build_object('tenant',name,'pool',pool,'weight',weight,
       'machines',machines,'active',active,'pending',pending,'reservedPending',reserved_pending,'cpu',cpu,
       'mem',mem,'monthlyLimit',monthly_limit,'allowRunc',allow_runc) ORDER BY name) FROM tenants),'[]'),
   'projects',coalesce((SELECT jsonb_agg(jsonb_build_object('tenant',tenant,'project',project,'active',max_active,
       'pending',max_pending,'machines',max_machines,'cpu',max_cpu,'mem',max_mem,'monthlyLimit',monthly_limit)
       ORDER BY tenant,project) FROM projects),'[]'),
   'nodes',coalesce((SELECT jsonb_agg(jsonb_build_object('node',name,'slots',slots) ORDER BY name) FROM nodes),'[]'))
 FROM cluster k
$$;

-- Controller validates a strict document before calling this function. Only
-- an authenticated administrator can enter here. The writer lock is already
-- held by request(). Planning is read-only. Applying rechecks both policy
-- and live queue constraints and calls the normal audited operations.
CREATE OR REPLACE FUNCTION compute.policy_request(q jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 current_doc jsonb:=policy_snapshot(); wanted jsonb:=q->'policy'; apply_now boolean:=q->>'op'='policy.apply';
 proof text; changes jsonb; step jsonb; result jsonb; failure jsonb; capacity int;
BEGIN
 IF q->>'op'='policy.export' THEN RETURN current_doc; END IF;
 IF wanted->'clusterId' IS DISTINCT FROM current_doc->'clusterId' OR
    wanted->'cluster' IS DISTINCT FROM current_doc->'cluster' THEN RETURN problem('wrong_cluster'); END IF;
 proof:=encode(sha256(convert_to(jsonb_build_array(current_doc,wanted)::text,'UTF8')),'hex');
 IF apply_now AND q->>'confirm' IS DISTINCT FROM proof THEN RETURN problem('stale_policy'); END IF;
 capacity:=(wanted->>'limit')::int;
 IF (SELECT coalesce(sum(greatest(coalesce((x.v->>'reservedPending')::int,h.reserved_pending,0),
        (SELECT count(*) FROM jobs j WHERE j.tenant=h.name AND j.state='queued'))),0)
      FROM tenants h FULL JOIN jsonb_array_elements(wanted->'tenants') x(v) ON h.name=x.v->>'tenant')>capacity
    THEN RETURN problem('reservation_conflict'); END IF;
 IF EXISTS(SELECT FROM jsonb_array_elements(wanted->'tenants') x(v)
    JOIN tenants h ON h.name=x.v->>'tenant' JOIN computers c ON h.name=c.tenant AND c.state<>'deleted'
    WHERE h.pool<>x.v->>'pool' OR (c.runtime='runc' AND NOT (x.v->>'allowRunc')::boolean))
    THEN RETURN problem('incompatible_computers'); END IF;

 WITH candidates AS (
   SELECT 'cluster.configure'::text AS op,
     jsonb_build_object('limit',current_doc->'limit') AS oldval,
     jsonb_build_object('limit',capacity) AS newval,
     CASE WHEN capacity>(current_doc->>'limit')::int THEN 0 ELSE 4 END AS stage
   UNION ALL
   SELECT 'tenant.put',y.v,x.v,CASE WHEN (x.v->>'reservedPending')::int<coalesce((y.v->>'reservedPending')::int,0)
                     THEN 1 ELSE 2 END
     FROM jsonb_array_elements(wanted->'tenants') x(v)
     LEFT JOIN jsonb_array_elements(current_doc->'tenants') y(v) ON x.v->>'tenant'=y.v->>'tenant'
   UNION ALL
   SELECT 'project.configure',y.v,x.v,3
     FROM jsonb_array_elements(wanted->'projects') x(v)
     LEFT JOIN jsonb_array_elements(current_doc->'projects') y(v)
       ON x.v->>'tenant'=y.v->>'tenant' AND x.v->>'project'=y.v->>'project'
   UNION ALL
   SELECT 'node.slots',y.v,x.v,3
     FROM jsonb_array_elements(wanted->'nodes') x(v)
     LEFT JOIN jsonb_array_elements(current_doc->'nodes') y(v) ON x.v->>'node'=y.v->>'node'
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('op',op,'before',oldval,'after',newval)
                   ORDER BY stage,op,newval::text),'[]') INTO changes
 FROM candidates WHERE oldval IS DISTINCT FROM newval;
 IF EXISTS(SELECT FROM jsonb_array_elements(changes) d(v) WHERE d.v->>'op'<>'tenant.put' AND d.v->'before'='null')
   THEN RETURN problem('not_found'); END IF;
 IF apply_now AND jsonb_array_length(changes)>0 THEN
    BEGIN
      FOR step IN SELECT jsonb_array_elements(changes) LOOP
         result:=manage((step->'after')||jsonb_build_object('op',step->>'op'));
         IF result->'ok' IS DISTINCT FROM 'true'::jsonb THEN
           failure:=result;
           RAISE SQLSTATE 'P7100';
         END IF;
      END LOOP;
      PERFORM record_event(NULL,NULL,'policy.applied','cluster',jsonb_build_object('changes',jsonb_array_length(changes),'fingerprint',proof));
    EXCEPTION WHEN SQLSTATE 'P7100' THEN RETURN failure;
    END;
 END IF;
 RETURN jsonb_build_object('cluster',current_doc->'cluster','clusterId',current_doc->'clusterId',
                           'fingerprint',proof,'changes',changes,'applied',apply_now);
END $$;
