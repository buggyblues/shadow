-- Transactional storage for the Rust planner. No workspace, credential, input
-- or result crosses this boundary. Expiration remains an atomic DB fence.
DROP FUNCTION IF EXISTS compute.tick();
CREATE OR REPLACE FUNCTION compute.scheduling_snapshot() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE
 victim record; halted boolean;
BEGIN
 PERFORM require_service('nc_scheduler');
 PERFORM set_config('idle_in_transaction_session_timeout','2s',true);
 PERFORM pg_advisory_xact_lock(20261226,2);
 -- A recently replicated tick from a previous schedule owner cannot
 -- establish readiness on a different database or after a takeover.
 UPDATE cluster SET tick=clock_timestamp(),tick_term=current_setting('ninoid.service_term')::bigint
  WHERE tick IS NULL OR tick_term IS DISTINCT FROM current_setting('ninoid.service_term')::bigint
     OR tick<clock_timestamp()-interval '500 milliseconds';
 SELECT paused INTO halted FROM cluster;
 DELETE FROM assets WHERE NOT complete AND created<clock_timestamp()-interval '24 hours';
 FOR victim IN SELECT e.id FROM endpoints e JOIN projects p USING(tenant,project)
    JOIN tenants t ON t.name=e.tenant WHERE e.enabled AND
     (e.expires<=clock_timestamp() OR e.revision<>p.revision OR NOT p.enabled OR NOT t.enabled)
    LIMIT 64 LOOP
    PERFORM end_endpoint(victim.id,'endpoint.expired');
 END LOOP;
 FOR victim IN SELECT id FROM delegations WHERE enabled AND expires<=clock_timestamp() LOOP
    PERFORM revoke_access(victim.id,'access.expired');
 END LOOP;
 FOR victim IN
    UPDATE jobs SET state='expired',finished=clock_timestamp(),issue='queue_timeout'
      WHERE state='queued' AND expires<=clock_timestamp() RETURNING tenant,project,id
 LOOP PERFORM record_event(victim.tenant,victim.project,'task.expired',victim.id::text); END LOOP;
 FOR victim IN SELECT c.id FROM computers c JOIN projects p USING(tenant,project)
     WHERE c.desired='running' AND (NOT p.enabled OR p.expires<=clock_timestamp()) LOOP
      PERFORM retire(victim.id,'stopped','grant_expired');
 END LOOP;
 -- When a node disappears never infer success or allocate a second writer.
 FOR victim IN SELECT j.id,j.computer FROM jobs j WHERE j.state='running'
     AND j.started<clock_timestamp()-interval '60 seconds' LOOP
   UPDATE jobs SET state='unknown',finished=clock_timestamp(),issue='execution_timeout' WHERE id=victim.id;
   PERFORM retire(victim.computer,'stopped','execution_timeout');
 END LOOP;
 IF halted OR (NOT EXISTS(SELECT FROM computers WHERE state='pending')
      AND NOT EXISTS(SELECT FROM jobs WHERE state='queued')) THEN RETURN NULL; END IF;
 RETURN jsonb_build_object(
    'nodes',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'name',n.name,'pool',n.pool,'owner',n.owner,'runtimes',n.runtimes,'offered',n.offered,'features',n.features,
      'online',n.enabled AND coalesce(n.beat>clock_timestamp()-interval '3 seconds',false),
      'draining',n.draining,'epoch',n.epoch,'driver',n.driver,
      'active',least(n.slots,n.host_slots),'cpu',least(n.cpu,n.host_cpu),'mem',least(n.mem,n.host_mem)))
      FROM nodes n),'[]'),
    'tenants',coalesce((SELECT jsonb_agg(jsonb_build_object('name',a.name,'pool',a.pool,'enabled',a.enabled,
      'allow_runc',a.allow_runc,'weight',a.weight,'fair',round(a.fair*1000)::bigint,'served',a.served,
      'active',a.active,'cpu',a.cpu,'mem',a.mem)) FROM tenants a),'[]'),
    'projects',coalesce((SELECT jsonb_agg(jsonb_build_object('tenant',p.tenant,'project',p.project,
      'enabled',p.enabled AND p.expires>clock_timestamp(),'active',coalesce(nullif(p.max_active,0),a.active),
      'cpu',coalesce(nullif(p.max_cpu,0),a.cpu),'mem',coalesce(nullif(p.max_mem,0),a.mem)))
      FROM projects p JOIN tenants a ON a.name=p.tenant),'[]'),
    'computers',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',c.id,'tenant',c.tenant,'project',c.project,'state',c.state,'desired',c.desired,
      'node',c.node,'disk_node',c.disk_node,'move_node',c.move_node,'runtime',c.runtime,'generation',c.generation,'verified',c.verified,
      'owner_mode',c.owner_mode,'requirements',c.requirements,'cpu',c.cpu,'mem',c.mem,
      'running',EXISTS(SELECT FROM jobs j WHERE j.computer=c.id AND j.state='running'),
      'head',(SELECT j.id FROM jobs j WHERE j.computer=c.id AND j.state='queued'
        AND j.expires>clock_timestamp() AND can_execute(j) ORDER BY j.id LIMIT 1)))
      FROM computers c WHERE c.node IS NOT NULL OR c.state='pending'),'[]'));
END $$;

-- Guard against a stale snapshot, expired grant or misrouted placement even
-- if the service reconnects. This function never selects an alternative.
CREATE OR REPLACE FUNCTION compute.apply_plan(plan jsonb) RETURNS int
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE choice jsonb; c computers; j jobs; stamp bigint; counter int:=0;
BEGIN
 PERFORM require_service('nc_scheduler');
 PERFORM pg_advisory_xact_lock(20261226,2);
 IF (select paused from cluster) THEN RETURN 0; END IF;
 FOR choice IN SELECT value FROM jsonb_array_elements(plan->'placements') LIMIT 16 LOOP
   UPDATE computers m SET state='starting',node=n.name,generation=m.generation+1,issue=null,move_node=null,
     disk_node=CASE WHEN m.disk_key IS NOT NULL THEN n.name END,
     touched=clock_timestamp(),cid=NULL,verified=NULL
   FROM nodes n,tenants a,projects p
   WHERE m.id=(choice->>'id')::bigint AND m.generation=(choice->>'generation')::bigint
     AND m.state='pending' AND m.node IS NULL AND m.desired='running'
     AND (m.move_node IS NULL OR (m.move_node=n.name AND m.disk_key IS NULL))
     AND n.name=choice->>'node' AND n.epoch=(choice->>'epoch')::bigint
     AND a.name=m.tenant AND a.enabled AND n.enabled AND NOT n.draining AND n.pool=a.pool
     AND (n.owner IS NULL OR n.owner=m.tenant) AND n.beat>clock_timestamp()-interval '3 seconds'
     AND (m.disk_key IS NULL OR (m.runtime='runc' AND n.owner=m.tenant AND n.driver='native'
         AND 'local-disk'=ANY(n.features) AND (m.disk_slot IS NULL)=(n.disk_pool IS NULL) AND (m.disk_node IS NULL OR m.disk_node=n.name)))
     AND m.runtime=ANY(n.runtimes) AND m.runtime=ANY(n.offered) AND m.requirements <@ n.features
     AND (m.runtime<>'runc' OR (a.allow_runc AND (n.owner=m.tenant OR n.driver='p7-lab')))
     AND p.tenant=m.tenant AND p.project=m.project AND p.enabled AND p.expires>clock_timestamp()
   RETURNING m.* INTO c;
   CONTINUE WHEN NOT FOUND;
   PERFORM record_event(c.tenant,c.project,'computer.placed',c.name);
   counter:=counter+1;
 END LOOP;
 FOR choice IN SELECT value FROM jsonb_array_elements(plan->'dispatches') LIMIT 32 LOOP
   stamp:=nextval('dispatch_counter');
   UPDATE jobs z SET state='running',started=clock_timestamp(),dispatch=stamp
   FROM computers m JOIN nodes n ON m.node=n.name
   WHERE z.id=(choice->>'job')::bigint AND z.computer=m.id AND m.id=(choice->>'computer')::bigint
     AND m.generation=(choice->>'generation')::bigint AND n.epoch=(choice->>'epoch')::bigint
     AND z.state='queued' AND z.expires>clock_timestamp() AND can_execute(z)
     AND m.state='ready' AND m.desired='running' AND NOT m.owner_mode
     AND n.enabled AND m.verified=n.epoch AND n.beat>clock_timestamp()-interval '3 seconds'
     AND m.runtime=ANY(n.offered) AND z.tool=ANY(m.tools)
   RETURNING z.* INTO j;
   CONTINUE WHEN NOT FOUND;
   UPDATE tenants SET fair=fair+1000000::numeric/weight,served=stamp WHERE name=j.tenant;
   PERFORM record_event(j.tenant,j.project,'task.dispatched',j.id::text,jsonb_build_object('order',stamp));
   counter:=counter+1;
 END LOOP;
 RETURN counter;
END $$;
