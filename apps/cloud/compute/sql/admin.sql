-- Administrative commands run with a separate principal. Only hashes of new
-- grants and node credentials enter the database or the protocol.
CREATE OR REPLACE FUNCTION compute.manage(q jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 op text:=q->>'op'; t text:=q->>'tenant'; p text:=q->>'project'; n text:=q->>'node';
 pool_name text:=coalesce(q->>'pool','default'); entry text:=q->>'digest';
 data jsonb; r record; scopes text[]; floor_n int; pc computers; dest nodes;
BEGIN
 IF op IN ('fleet.list','usage') AND q->>'kind' IS NOT NULL AND q->>'kind' NOT IN ('computer','bot','app') THEN
    RETURN problem('invalid_kind');
 END IF;
 IF op='cluster.status' THEN
   SELECT (to_jsonb(k)-'admin_hash'-'tick_term') || jsonb_build_object(
   'controllerTerm',(select term from service_terms where role_name='nc_controller'),
   'schedulerTerm',(select term from service_terms where role_name='nc_scheduler'),
   'schedulerOnline',coalesce(k.tick>clock_timestamp()-interval '3 seconds' AND
          exists(select from service_terms s join pg_stat_activity a
            on a.pid=s.owner_pid and a.backend_start=s.owner_start
            where s.role_name='nc_scheduler' and s.term=k.tick_term
              and s.expires>clock_timestamp()),false),
   'tenants',(select count(*) from tenants where enabled),
   'computers',(select count(*) from computers where state<>'deleted'),
   'ready',(select count(*) from computers c join nodes h on h.name=c.node where c.state='ready' and c.verified=h.epoch and h.enabled and h.beat>clock_timestamp()-interval '3 seconds'),
   'placed',(select count(*) from computers where node is not null),
   'pending',(select count(*) from computers where state='pending'),
   'running',(select count(*) from jobs where state='running'),
   'queued',(select count(*) from jobs where state='queued'),
   'oldestQueuedMs',(select greatest(0,round(extract(epoch from clock_timestamp()-min(created))*1000))::bigint from jobs where state='queued'),
   'reservedQueue',(select coalesce(sum(reserved_pending),0) from tenants),
   'unusedReservedQueue',queue_spare(),
   'pendingRemoval',(select count(*) from computers where state='removing'),
   'nodes',(select count(*) from nodes where enabled and beat>clock_timestamp()-interval '3 seconds'))
   INTO data FROM cluster k;
   RETURN data;
 ELSIF op IN ('budget.get','budget.set','budget.clear') THEN
   RETURN manage_budget(q);
 ELSIF op='cluster.offer' THEN
   IF EXISTS(SELECT FROM budget_caps WHERE cap IS NOT NULL AND currency IS DISTINCT FROM q#>>'{rates,currency}')
     THEN RETURN problem('budget_currency'); END IF;
   -- Values are decoded as a closed RateCard by the Rust controller.
   UPDATE cluster SET offer=jsonb_build_object('version',(offer->>'version')::int+1,
             'region',q->>'region','rates',q->'rates')
     WHERE (offer->>'version')::int=(q->>'version')::int RETURNING offer INTO data;
   IF NOT FOUND THEN RETURN problem('stale_offer'); END IF;
   PERFORM record_event(NULL,NULL,op,'cluster',data);
   RETURN data;
 ELSIF op='fleet.list' THEN
   -- Operators can drain a host without obtaining a project's grant.
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(v) order by v.id) from (
     select c.id,c.class as kind,c.tenant,c.project,c.node,c.move_node as "movingTo",c.disk_key IS NOT NULL as "diskPinned",c.generation,c.runtime,c.cpu,c.mem,c.state,c.desired,
       c.owner_mode,c.touched,coalesce(h.draining,false) as draining,
       coalesce(h.enabled and h.beat>clock_timestamp()-interval '3 seconds' and c.verified=h.epoch and c.state='ready',false) as online,
       (select count(*) from jobs j where j.computer=c.id and j.state='queued') as queued,
       exists(select from jobs j where j.computer=c.id and j.state='running') as busy
     from computers c left join nodes h on c.node=h.name
     where c.state<>'deleted' and c.id>coalesce((q->>'after')::bigint,0)
       and (t is null or c.tenant=t) and (n is null or c.node=n) and (p is null or c.project=p) and (q->>'kind' is null or c.class=q->>'kind')
     order by c.id limit 100)v),'[]'));
 ELSIF op IN ('fleet.move','fleet.replan') THEN
   -- Admit a cold handoff. A heartbeat timeout never proves a workload is
   -- gone. Keep its original node and CID until that node proves removal.
   SELECT * INTO pc FROM computers WHERE id=(q->>'id')::bigint;
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
   IF q->>'confirm' IS DISTINCT FROM pc.id::text THEN RETURN problem('confirmation_required'); END IF;
   IF n IS NULL OR pc.generation IS DISTINCT FROM (q->>'generation')::bigint THEN RETURN problem('stale_target'); END IF;
   IF pc.disk_key IS NOT NULL THEN RETURN problem('disk_pinned'); END IF;
   IF pc.owner_mode OR pc.workspace_state<>'idle' THEN RETURN problem('human_control'); END IF;
   IF (select paused from cluster) THEN RETURN problem('busy',500); END IF;
   IF op='fleet.replan' THEN
     -- Never retarget a live or unacknowledged source. Match the named
     -- reservation too, so a stale command cannot undo a later operator.
     IF pc.node IS NOT NULL OR pc.cid IS NOT NULL OR pc.move_node IS DISTINCT FROM n
          OR pc.state<>'pending' OR pc.desired<>'running' THEN RETURN problem('stale_target'); END IF;
   ELSE
     IF pc.state='removing' AND pc.move_node IS NOT NULL AND pc.node=n AND pc.move_node=q->>'destination'
         THEN RETURN jsonb_build_object('ok',true,'id',pc.id,'state',pc.state,'replayed',true); END IF;
     IF pc.node IS DISTINCT FROM n OR pc.move_node IS NOT NULL THEN RETURN problem('stale_target'); END IF;
     IF NOT EXISTS(SELECT FROM nodes WHERE name=n AND draining) THEN RETURN problem('drain_first'); END IF;
     IF pc.state<>'ready' OR pc.desired<>'running' OR pc.cid IS NULL OR
          NOT EXISTS(SELECT FROM nodes WHERE name=n AND enabled AND driver='native' AND guest_image IS NOT NULL
              AND beat>clock_timestamp()-interval '3 seconds' AND epoch=pc.verified)
        OR EXISTS(SELECT FROM jobs WHERE computer=pc.id AND state IN ('queued','running'))
        OR (pc.class<>'computer' AND NOT EXISTS(SELECT FROM releases WHERE unit=pc.id AND state='active'))
        THEN RETURN problem('busy',500); END IF;
   END IF;
   SELECT * INTO dest FROM nodes WHERE name=q->>'destination' AND name<>n AND enabled AND NOT draining
      AND driver='native' AND beat>clock_timestamp()-interval '3 seconds'
      AND guest_image=(select guest_image from nodes where name=n)
      AND pc.runtime=ANY(runtimes) AND pc.runtime=ANY(offered) AND pc.requirements <@ features
      AND (owner=pc.tenant OR (owner IS NULL AND pc.runtime='systrap'));
   IF NOT FOUND OR NOT EXISTS(SELECT FROM tenants a JOIN projects g ON g.tenant=a.name
        WHERE a.name=pc.tenant AND a.pool=dest.pool AND a.enabled AND (pc.runtime<>'runc' OR a.allow_runc)
          AND g.project=pc.project AND g.enabled AND g.expires>clock_timestamp()) THEN RETURN problem('no_eligible_node',1000); END IF;
   IF EXISTS(SELECT FROM computers WHERE node=dest.name OR move_node=dest.name
        HAVING coalesce(sum(cpu),0)+pc.cpu>least(dest.cpu,dest.host_cpu) OR
               coalesce(sum(mem),0)+pc.mem>least(dest.mem,dest.host_mem)) THEN RETURN problem('move_capacity',500); END IF;
   -- Advance the fence on retarget, including A -> B -> A before placement.
   UPDATE computers SET move_node=dest.name, verified=NULL,
      state=CASE WHEN op='fleet.move' THEN 'removing' ELSE 'pending' END,
      generation=generation+CASE WHEN op='fleet.replan' THEN 1 ELSE 0 END,
      issue='operator_move',touched=clock_timestamp() WHERE id=pc.id RETURNING * INTO pc;
   PERFORM record_event(pc.tenant,pc.project,op,pc.id::text,
       jsonb_build_object('source',n,'destination',dest.name,'generation',pc.generation));
   RETURN jsonb_build_object('ok',true,'id',pc.id,'state',pc.state,'generation',pc.generation);
 ELSIF op='fleet.sleep' THEN
   SELECT * INTO pc FROM computers WHERE id=(q->>'id')::bigint;
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
   IF q->>'confirm' IS DISTINCT FROM pc.id::text THEN RETURN problem('confirmation_required'); END IF;
   IF n IS NULL OR pc.node IS DISTINCT FROM n OR pc.generation IS DISTINCT FROM (q->>'generation')::bigint
      THEN RETURN problem('stale_target'); END IF;
   IF NOT EXISTS(select from nodes where name=n and draining) THEN RETURN problem('drain_first'); END IF;
   IF pc.class<>'computer' THEN RETURN problem('managed_workload'); END IF;
   IF pc.owner_mode THEN RETURN problem('human_control'); END IF;
   IF pc.state<>'ready' OR pc.desired<>'running'
      OR NOT EXISTS(select from nodes where name=n and enabled and beat>clock_timestamp()-interval '3 seconds' and epoch=pc.verified)
      OR exists(select from jobs where computer=pc.id and state in ('queued','running'))
      THEN RETURN problem('busy',500); END IF;
   PERFORM retire(pc.id,'sleeping','operator_drain');
   PERFORM record_event(pc.tenant,pc.project,op,pc.id::text,jsonb_build_object('node',n,'generation',pc.generation));
   RETURN jsonb_build_object('ok',true,'id',pc.id,'state','removing','generation',pc.generation);
 ELSIF op='node.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg((to_jsonb(h)-'digest'-'disk_pool'-'guest_image') || jsonb_build_object(
     'diskCapacity',CASE WHEN h.disk_pool IS NOT NULL THEN (h.disk_pool-'id')||jsonb_build_object(
         'reserved',(SELECT count(*) FROM computers m WHERE m.disk_node=h.name AND m.disk_slot IS NOT NULL)) END,
     'online',h.enabled and coalesce(h.beat>clock_timestamp()-interval '3 seconds',false),
     'incoming',(SELECT count(*) FROM computers WHERE move_node=h.name),
     'reservedCpu',(select coalesce(sum(cpu),0) from computers where node=h.name or move_node=h.name),
     'reservedMem',(select coalesce(sum(mem),0) from computers where node=h.name or move_node=h.name),
     'running',(select count(*) from jobs j join computers c on c.id=j.computer where j.state='running' and c.node=h.name))
     order by h.name) from nodes h),'[]'));
 ELSIF op='tenant.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg((to_jsonb(h)-'fair') || jsonb_build_object(
     'queued',(select count(*) from jobs where tenant=h.name and state='queued'),
     'running',(select count(*) from jobs where tenant=h.name and state='running'),
     'reservedCpu',(select coalesce(sum(cpu),0) from computers where tenant=h.name and (node is not null or move_node is not null)),
     'reservedMem',(select coalesce(sum(mem),0) from computers where tenant=h.name and (node is not null or move_node is not null)))
     order by h.name) from tenants h),'[]'));
 ELSIF op='project.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(g)-'digest' order by g.tenant,g.project)
      from projects g where t IS NULL OR g.tenant=t),'[]'));
 ELSIF op='usage' THEN
   IF q->>'hourlyPrice' IS NOT NULL AND (q->>'hourlyPrice') !~ '^[0-9]{1,8}(\.[0-9]{1,6})?$'
    THEN RETURN problem('invalid_price'); END IF;
   RETURN product_usage(t,p,(q->>'hourlyPrice')::numeric,q->>'kind');
 ELSIF op='audit' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(e) order by e.id)
     from (select * from events where id>coalesce((q->>'after')::bigint,0) and (t IS NULL OR tenant=t) order by id limit 100)e),'[]'));
 ELSIF op='cluster.configure' THEN
   IF q ? 'limit' AND EXISTS(select from tenants where reserved_pending>0)
     AND (q->>'limit')::int < (select count(*) from jobs where state='queued')+queue_spare()
      THEN RETURN problem('reservation_conflict'); END IF;
   UPDATE cluster SET paused=coalesce((q->>'paused')::boolean,paused), queue_cap=coalesce((q->>'limit')::int,queue_cap);
 ELSIF op='node.put' THEN
   IF NOT ident(n) OR length(n)>24 OR NOT ident(pool_name) OR (t is not null and not exists(select from tenants where name=t))
     OR coalesce(entry,'') !~ '^[a-f0-9]{64}$' THEN RETURN problem('invalid_node'); END IF;
   IF q ? 'sharedPreview' AND jsonb_typeof(q->'sharedPreview')<>'boolean' THEN RETURN problem('invalid_node'); END IF;
   IF EXISTS(select from nodes where name=n) AND NOT coalesce((q->>'rotate')::boolean,false)
      THEN RETURN problem('rotation_required'); END IF;
   IF (t IS NULL) IS DISTINCT FROM coalesce((q->>'sharedPreview')::boolean,false) THEN RETURN problem('explicit_owner_required'); END IF;
   IF EXISTS(select from computers where node=n OR move_node=n) THEN RETURN problem('drain_first'); END IF;
   IF EXISTS(SELECT FROM computers m JOIN nodes h ON h.name=m.disk_node WHERE m.disk_node=n AND m.state<>'deleted'
        AND (m.tenant IS DISTINCT FROM t OR h.pool<>pool_name OR NOT coalesce(q->'runtimes' @> '["runc"]'::jsonb,false)))
      THEN RETURN problem('disk_in_use'); END IF;
   scopes:=ARRAY(select jsonb_array_elements_text(q->'runtimes'));
   IF cardinality(scopes)=0 OR NOT scopes <@ ARRAY['runc','systrap'] THEN RETURN problem('invalid_runtime'); END IF;
   IF EXISTS(select from projects where digest=entry) OR EXISTS(select from cluster where admin_hash=entry) OR EXISTS(select from delegations where digest=entry)
      OR EXISTS(select from nodes where name<>n and digest=entry) THEN RETURN problem('conflict'); END IF;
   INSERT INTO nodes(name,digest,pool,owner,runtimes,cpu,mem,slots) VALUES(n,entry,pool_name,t,scopes,
    coalesce((q->>'cpu')::int,2000),coalesce((q->>'mem')::int,576),coalesce((q->>'slots')::int,2))
    ON CONFLICT(name) DO UPDATE SET digest=excluded.digest,pool=excluded.pool,owner=excluded.owner,
    runtimes=excluded.runtimes,cpu=excluded.cpu,mem=excluded.mem,slots=excluded.slots,enabled=true,beat=null,epoch=nodes.epoch+1;
 ELSIF op IN ('node.drain','node.resume','node.disable','node.slots') THEN
   IF op IN ('node.drain','node.disable') AND EXISTS(SELECT FROM computers WHERE move_node=n) THEN RETURN problem('move_in_progress'); END IF;
   IF op='node.disable' AND EXISTS(select from computers where node=n) THEN RETURN problem('drain_first'); END IF;
   UPDATE nodes SET draining=CASE WHEN op='node.slots' THEN draining ELSE op<>'node.resume' END,
    enabled=enabled AND op<>'node.disable',slots=case when op='node.slots' then (q->>'slots')::int else slots end
   WHERE name=n;
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
 ELSIF op='tenant.put' THEN
   IF NOT ident(t) OR NOT ident(pool_name) THEN RETURN problem('invalid_tenant'); END IF;
   IF EXISTS(select from computers c join tenants a on a.name=c.tenant where c.tenant=t and c.state<>'deleted'
      and (a.pool<>pool_name or (c.runtime='runc' and not coalesce((q->>'allowRunc')::bool,false))))
      THEN RETURN problem('incompatible_computers'); END IF;
   floor_n:=coalesce((q->>'reservedPending')::int,0);
   IF floor_n NOT BETWEEN 0 AND coalesce((q->>'pending')::int,16) THEN RETURN problem('invalid_reservation'); END IF;
   IF floor_n>0 AND (select count(*) from jobs where state='queued')
       + queue_spare(t) + greatest(0,floor_n-(select count(*) from jobs where state='queued' and tenant=t))
       > (select queue_cap from cluster)
      THEN RETURN problem('reservation_conflict'); END IF;
   INSERT INTO tenants(name,pool,reserved_pending,weight,machines,active,pending,cpu,mem,allow_runc,monthly_limit)
   VALUES(t,pool_name,floor_n,coalesce((q->>'weight')::int,1),coalesce((q->>'machines')::int,2),
    coalesce((q->>'active')::int,2),coalesce((q->>'pending')::int,16),coalesce((q->>'cpu')::int,1000),
    coalesce((q->>'mem')::int,288),coalesce((q->>'allowRunc')::boolean,false),coalesce((q->>'monthlyLimit')::int,0))
   ON CONFLICT(name) DO UPDATE SET pool=excluded.pool,weight=excluded.weight,machines=excluded.machines,
   active=excluded.active,pending=excluded.pending,reserved_pending=excluded.reserved_pending,cpu=excluded.cpu,mem=excluded.mem,allow_runc=excluded.allow_runc,
   monthly_limit=excluded.monthly_limit;
 ELSIF op IN ('tenant.disable','tenant.enable') THEN
   UPDATE tenants SET enabled=op='tenant.enable' WHERE name=t;
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
   IF op='tenant.disable' THEN
     FOR r IN SELECT id FROM computers WHERE tenant=t AND desired='running' LOOP
       PERFORM retire(r.id,'stopped','tenant_disabled');
     END LOOP;
   END IF;
 ELSIF op='project.configure' THEN
   UPDATE projects SET max_active=coalesce((q->>'active')::int,0),max_pending=coalesce((q->>'pending')::int,0),
       max_machines=coalesce((q->>'machines')::int,0),max_cpu=coalesce((q->>'cpu')::int,0),
       max_mem=coalesce((q->>'mem')::int,0),monthly_limit=coalesce((q->>'monthlyLimit')::int,0)
     WHERE tenant=t AND project=p;
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
 ELSIF op IN ('project.issue','project.revoke') THEN
   IF NOT ident(p) OR NOT EXISTS(select from tenants where name=t) THEN RETURN problem('invalid_project'); END IF;
   IF op='project.issue' THEN
     IF coalesce(entry,'') !~ '^[a-f0-9]{64}$' OR coalesce((q->>'ttl')::int,86400) NOT BETWEEN 60 AND 2592000
     THEN RETURN problem('invalid_grant'); END IF;
     IF EXISTS(select from projects where tenant=t and project=p and enabled) AND NOT coalesce((q->>'rotate')::boolean,false)
       THEN RETURN problem('rotation_required'); END IF;
     IF EXISTS(select from projects where (tenant,project)<>(t,p) and digest=entry)
       OR EXISTS(select from nodes where digest=entry) OR EXISTS(select from cluster where admin_hash=entry) OR EXISTS(select from delegations where digest=entry)
       THEN RETURN problem('conflict'); END IF;
     INSERT INTO projects(tenant,project,digest,expires) VALUES(t,p,entry,clock_timestamp()+coalesce((q->>'ttl')::int,86400)*interval '1 second')
     ON CONFLICT(tenant,project) DO UPDATE SET enabled=true,digest=excluded.digest,revision=projects.revision+1,expires=excluded.expires;
   ELSE
     UPDATE projects SET enabled=false,revision=revision+1 WHERE tenant=t AND project=p;
     IF NOT FOUND THEN RETURN problem('not_found'); END IF;
   END IF;
   DELETE FROM assets WHERE NOT complete AND computer IN (select id from computers where tenant=t and project=p);
   UPDATE delegations SET enabled=false WHERE computer IN (select id from computers where tenant=t and project=p);
   FOR r IN SELECT id FROM computers WHERE tenant=t AND project=p AND desired='running' LOOP
      PERFORM retire(r.id,'stopped','grant_changed');
   END LOOP;
 ELSE RETURN problem('denied');
 END IF;
 PERFORM record_event(t,p,op,coalesce(n,p,t,'cluster'));
 RETURN jsonb_build_object('ok',true);
END $$;
