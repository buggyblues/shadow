-- One project per expiring credential. Project identity is derived server side.
CREATE OR REPLACE FUNCTION compute.route_request(secret text, q jsonb, committing boolean)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE
 op text:=q->>'op'; cname text:=q->>'computer'; tool_name text:=q->>'tool';
 targeting boolean:=q->>'op'='task.dispatch'; selection jsonb;
 needs_asset boolean; requested_features text[]; reserved_node text; reserved_slot int;
 k text:=q->>'key'; snap text:=q->>'snapshot'; rt text:=coalesce(q->>'runtime','systrap');
 card jsonb; rejection jsonb;
 edge endpoints; child delegations; scope_computer bigint; source_id bigint;
 params jsonb:=coalesce(q->'input','{}'); signature text; grant_row projects; a tenants;
 c computers; j jobs; h nodes; t text; p text; target text; files_copy jsonb;
 cpu_m int:=coalesce((q->>'cpu')::int,500); mem_m int:=coalesce((q->>'mem')::int,144);
 wait_ms int:=coalesce((q->>'waitMs')::int,120000); cursor_id bigint:=coalesce((q->>'after')::bigint,0);
BEGIN
 PERFORM require_service('nc_controller');
 IF targeting THEN op:='task.submit'; END IF;
 IF committing AND op IS DISTINCT FROM 'task.submit' THEN RETURN problem('denied'); END IF;
 IF op='task.submit' THEN PERFORM set_config('idle_in_transaction_session_timeout','2s',true); END IF;
 -- All writers serialize on one short cluster lock. Never hold it during I/O.
 IF op NOT IN ('whoami','computer.options','computer.quote','computer.select','computer.picker','computer.bindings','computer.list','computer.get','task.get','task.list','snapshot.list','events','audit','cluster.status','fleet.list','node.list','usage','tenant.list','project.list','access.list','endpoint.list','artifact.list','artifact.get','artifact.read','asset.list','asset.read','asset.status') THEN
   PERFORM pg_advisory_xact_lock(20261226,2);
 END IF;
 IF EXISTS(select from cluster where admin_hash=secret) THEN
    IF op='whoami' THEN RETURN jsonb_build_object('role','admin','cluster',(select name from cluster)); END IF;
    IF op IN ('policy.export','policy.plan','policy.apply') THEN RETURN policy_request(q); END IF;
    RETURN manage(q);
 END IF;
 IF q?'endpointHost' THEN
    IF q->>'op' IS DISTINCT FROM 'task.submit' OR tool_name IS DISTINCT FROM 'bot.turn'
       OR params->>'bot' IS DISTINCT FROM cname THEN RETURN problem('denied'); END IF;
    SELECT * INTO edge FROM live_endpoint(secret,'bot',cname,q->>'endpointHost');
    IF NOT FOUND THEN RETURN problem('denied'); END IF;
    SELECT * INTO STRICT grant_row FROM projects WHERE tenant=edge.tenant AND project=edge.project;
 ELSE
    SELECT * INTO grant_row FROM projects WHERE digest=secret AND enabled AND expires>clock_timestamp();
 END IF;
 IF grant_row.tenant IS NULL THEN
    SELECT * INTO child FROM delegations WHERE digest=secret AND enabled AND expires>clock_timestamp();
    IF NOT FOUND OR op NOT IN ('whoami','computer.list','computer.get','task.submit','task.get','task.list','task.cancel','computer.picker','computer.select','computer.bind','computer.unbind','computer.bindings')
      THEN RETURN problem('denied'); END IF;
    scope_computer:=child.computer;
    SELECT g.* INTO grant_row FROM projects g JOIN computers m USING(tenant,project)
     WHERE m.id=scope_computer AND m.desired<>'deleted' AND g.enabled AND g.revision=child.revision AND g.expires>clock_timestamp();
    IF NOT FOUND THEN RETURN problem('denied'); END IF;
    IF op IN ('task.submit','computer.picker','computer.select','computer.bind') AND NOT (tool_name=ANY(child.tools)) THEN RETURN problem('tool_denied'); END IF;
 END IF;
 t:=grant_row.tenant; p:=grant_row.project;
 IF coalesce(q->>'tenant',t)<>t OR coalesce(q->>'project',p)<>p THEN RETURN problem('denied'); END IF;
 SELECT * INTO a FROM tenants WHERE name=t AND enabled;
 IF NOT FOUND THEN RETURN problem('denied'); END IF;
 IF op='whoami' THEN RETURN jsonb_build_object('role','project','tenant',t,'project',p,
   'expires',least(grant_row.expires,child.expires),'access',child.name,'tools',child.tools,'pool',a.pool,'allowRunc',a.allow_runc,'maxQueued',least(a.pending,nullif(grant_row.max_pending,0)),
   'maxActive',least(a.active,nullif(grant_row.max_active,0)),'reservedPending',a.reserved_pending,
   'maxMachines',least(a.machines,nullif(grant_row.max_machines,0)),'maxCpu',least(a.cpu,nullif(grant_row.max_cpu,0)),
   'maxMem',least(a.mem,nullif(grant_row.max_mem,0)),'monthlyLimit',coalesce(least(nullif(a.monthly_limit,0),nullif(grant_row.monthly_limit,0)),0)); END IF;
 IF op='budget.get' THEN
   IF child.id IS NOT NULL OR q ?| ARRAY['tenant','project'] THEN RETURN problem('denied'); END IF;
   RETURN budget_view(t,p);
 END IF;
 IF op IN ('budget.set','budget.clear') THEN RETURN problem('denied'); END IF;
 IF op IN ('artifact.list','artifact.get','artifact.read','artifact.approve','artifact.reject','artifact.remove') THEN
   IF op='artifact.list' AND q->>'status' NOT IN ('pending','approved','rejected','removed') THEN RETURN problem('invalid_request'); END IF;
   RETURN artifact_request(q,grant_row);
 END IF;
 IF op IN ('endpoint.issue','endpoint.revoke','endpoint.list') THEN
    IF child.id IS NOT NULL OR edge.id IS NOT NULL THEN RETURN problem('denied'); END IF;
    RETURN manage_endpoint(q,grant_row);
 END IF;
 IF op='computer.picker' THEN RETURN picker(q,grant_row,child); END IF;
 IF op IN ('computer.plan','computer.approve') THEN
    IF child.id IS NOT NULL THEN RETURN problem('denied'); END IF;
    RETURN provision(q,grant_row);
 END IF;
 IF op IN ('computer.select','computer.bind','computer.unbind','computer.bindings') THEN
    RETURN select_target(q,grant_row,child,op='computer.bind');
 END IF;
 IF targeting THEN
    -- Include the original selector rather than a mutable placement. Even a
    -- retry after unbinding must not move or execute a committed task again.
    signature:=encode(sha256(convert_to(jsonb_build_array('dispatch',child.id,q->>'context',cname,
                      q->>'preset',tool_name,params,wait_ms)::text,'UTF8')),'hex');
    SELECT * INTO j FROM jobs WHERE tenant=t AND project=p AND request_key=k;
    IF FOUND THEN
      IF j.delegation IS DISTINCT FROM child.id OR j.fingerprint<>signature THEN RETURN problem('conflict'); END IF;
      RETURN job_view(j)||jsonb_build_object('replayed',true);
    END IF;
    selection:=select_target(q,grant_row,child,false);
    IF selection?'error' THEN RETURN selection; END IF;
    cname:=selection->>'computer';
 END IF;
 IF op IN ('computer.options','computer.quote') THEN
   -- Return facts only to the controller. It groups compatible machines by
   -- runtime, hides occupancy and supplies the same presets used by create.
   RETURN (WITH own AS (
     SELECT count(*) AS total,count(*) FILTER(WHERE project=p) AS scoped,
       coalesce(sum(cpu) FILTER(WHERE (node IS NOT NULL OR move_node IS NOT NULL)),0) AS cpu,
       coalesce(sum(mem) FILTER(WHERE (node IS NOT NULL OR move_node IS NOT NULL)),0) AS mem,
       coalesce(sum(cpu) FILTER(WHERE (node IS NOT NULL OR move_node IS NOT NULL) AND project=p),0) AS project_cpu,
       coalesce(sum(mem) FILTER(WHERE (node IS NOT NULL OR move_node IS NOT NULL) AND project=p),0) AS project_mem
     FROM computers WHERE tenant=t AND state<>'deleted'
   ), hosts AS (
     SELECT n.name,cap.rt AS runtime,
       CASE WHEN (n.disk_pool IS NOT NULL AND (n.disk_pool->>'slots')::int <=
             (SELECT count(*) FROM computers d WHERE d.disk_node=n.name AND d.disk_slot IS NOT NULL))
          OR (n.disk_pool IS NULL AND EXISTS(SELECT FROM nodes z WHERE z.owner=t AND z.pool=a.pool AND z.disk_pool IS NOT NULL))
         THEN array_remove(n.features,'local-disk') ELSE n.features END AS features,
       least(n.cpu,n.host_cpu,a.cpu,nullif(grant_row.max_cpu,0)) AS cpu,
       least(n.mem,n.host_mem,a.mem,nullif(grant_row.max_mem,0)) AS mem,
       greatest(0,least(least(n.cpu,n.host_cpu)-coalesce(sum(m.cpu),0),a.cpu-o.cpu,
                     nullif(grant_row.max_cpu,0)-o.project_cpu)) AS free_cpu,
       greatest(0,least(least(n.mem,n.host_mem)-coalesce(sum(m.mem),0),a.mem-o.mem,
                     nullif(grant_row.max_mem,0)-o.project_mem)) AS free_mem
     FROM nodes n CROSS JOIN own o CROSS JOIN LATERAL unnest(n.offered) AS cap(rt)
       LEFT JOIN computers m ON m.node=n.name OR m.move_node=n.name
     WHERE n.enabled AND NOT n.draining AND n.pool=a.pool AND (n.owner IS NULL OR n.owner=t)
       AND n.driver='native' AND n.beat>clock_timestamp()-interval '3 seconds'
       AND cap.rt=ANY(n.runtimes) AND (cap.rt='systrap' OR (cap.rt='runc' AND n.owner=t AND a.allow_runc))
       AND least(n.cpu,n.host_cpu)>=100 AND least(n.mem,n.host_mem)>=64
     GROUP BY n.name,cap.rt,o.cpu,o.mem,o.project_cpu,o.project_mem
   ) SELECT jsonb_build_object(
     'remaining',greatest(0,least(a.machines-o.total,nullif(grant_row.max_machines,0)-o.scoped)),
     'paused',(select paused from cluster),'offer',(select offer from cluster),
     'offers',coalesce((select jsonb_agg(to_jsonb(s)-'name') from hosts s),'[]'::jsonb)) FROM own o);
 END IF;
 IF op='computer.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(computer_view(x) order by x.id) from
    (select * from computers where tenant=t and project=p and class='computer' and state<>'deleted' and (scope_computer IS NULL OR id=scope_computer) and id>cursor_id order by id limit 100)x),'[]'));
 ELSIF op='task.get' OR op='task.cancel' THEN
   SELECT * INTO j FROM jobs WHERE tenant=t AND project=p AND id=(q->>'id')::bigint AND tool<>'bot.turn' AND (child.id IS NULL OR delegation=child.id);
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
   IF op='task.cancel' AND j.state IN ('queued','running') THEN
     IF j.state='running' THEN
       -- Stop the worker before releasing this active slot. Other queued jobs
       -- survive, but cannot start until the new instance has been verified.
       UPDATE computers SET state='removing',issue='cancelled' WHERE id=j.computer;
     END IF;
     UPDATE jobs SET state='cancelled',issue='user_cancelled',finished=clock_timestamp() WHERE id=j.id RETURNING * INTO j;
     PERFORM record_event(t,p,op,j.id::text);
   END IF;
   RETURN job_view(j);
 ELSIF op='task.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(job_view(x)-'result' order by x.id) from
    (select z.* from jobs z join computers m on m.id=z.computer where z.tenant=t and z.project=p
    and z.tool<>'bot.turn' and (child.id IS NULL OR z.delegation=child.id) and z.id>cursor_id and (cname IS NULL OR m.name=cname) order by z.id limit 100)x),'[]'));
 ELSIF op='events' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(e) order by e.id) from
    (select * from events where tenant=t and project=p and id>cursor_id order by id limit 100)e),'[]'));
 END IF;
 IF op NOT IN ('computer.get','computer.create','computer.start','computer.restart','computer.resize','computer.sleep','computer.stop','computer.delete',
     'asset.begin','asset.status','asset.part','asset.finish','asset.read','asset.list','asset.delete',
     'computer.hold','computer.release','computer.autosave','session.open','session.save','session.discard','access.issue','access.list','access.revoke','task.submit','snapshot.list','snapshot.create','snapshot.restore','snapshot.delete')
   THEN RETURN problem('denied'); END IF;
 IF op='task.submit' AND tool_name='bot.turn' AND child.id IS NULL THEN
    -- Internal lookup by authenticated project and Bot name. Public task
    -- submission never admits this tool, even with a crafted computer name.
    IF NOT ident(cname) OR NOT ident(params->>'session') OR NOT ident(params->>'key')
        OR jsonb_typeof(params->'text') IS DISTINCT FROM 'string' THEN RETURN problem('invalid_event'); END IF;
    IF edge.id IS NOT NULL THEN
      -- Stable across grant rotation and deployments. Isolate channel
      -- sessions from private Bot turns and from every other hostname.
      k:='@'||encode(sha256(convert_to(jsonb_build_array(cname,params->>'key',edge.host)::text,'UTF8')),'hex');
      params:=params||jsonb_build_object('session','@'||encode(sha256(convert_to(
        jsonb_build_array(edge.host,params->>'session')::text,'UTF8')),'hex'));
    ELSE
      k:='@'||encode(sha256(convert_to(jsonb_build_array(cname,params->>'key')::text,'UTF8')),'hex');
    END IF;
    signature:=encode(sha256(convert_to(jsonb_build_array(cname,params)::text,'UTF8')),'hex');
    SELECT * INTO j FROM jobs WHERE tenant=t AND project=p AND request_key=k;
    IF FOUND THEN
      IF j.fingerprint<>signature THEN RETURN problem('conflict'); END IF;
      RETURN job_view(j)||jsonb_build_object('replayed',true);
    END IF;
    IF EXISTS(select from releases where tenant=t and project=p and kind='bot' and name=cname and state='candidate')
       THEN RETURN problem('deploying',500); END IF;
    SELECT '@'||unit INTO cname FROM releases WHERE tenant=t AND project=p AND kind='bot'
        AND name=params->>'bot' AND state='active';
    IF NOT FOUND THEN RETURN problem('not_found'); END IF;
 ELSIF NOT ident(cname) THEN RETURN problem('invalid_computer'); END IF;
 SELECT * INTO c FROM computers WHERE tenant=t AND project=p AND name=cname AND (scope_computer IS NULL OR id=scope_computer);
 IF op='computer.create' THEN
   IF c.id IS NOT NULL THEN
     IF c.runtime<>rt OR c.cpu<>cpu_m OR c.mem<>mem_m OR c.storage_mib<>coalesce((q->>'storageMiB')::int,0) OR c.preset<>coalesce(q->>'preset','custom') OR c.desired='deleted' THEN RETURN problem('conflict'); END IF;
     RETURN computer_view(c);
   END IF;
   IF EXISTS(SELECT FROM cluster WHERE offer->>'region'<>q->>'region'
          OR offer->>'version'<>q->>'offerVersion') THEN RETURN problem('stale_offer'); END IF;
   IF rt NOT IN ('runc','systrap') OR (rt='runc' AND NOT a.allow_runc) THEN RETURN problem('runtime_denied'); END IF;
   IF q->>'preset'='development' AND (rt<>'runc' OR coalesce((q->>'storageMiB')::int,0)<>0
      OR NOT coalesce(q->'_requires' @> '["local-disk"]'::jsonb,false)) THEN RETURN problem('invalid_configuration'); END IF;
   IF cpu_m NOT BETWEEN 100 AND 4000 OR mem_m NOT BETWEEN 64 AND 4096 THEN RETURN problem('invalid_resources'); END IF;
   IF (grant_row.max_cpu>0 AND cpu_m>grant_row.max_cpu) OR (grant_row.max_mem>0 AND mem_m>grant_row.max_mem)
      OR (grant_row.max_machines>0 AND (select count(*) from computers where tenant=t and project=p and state<>'deleted')>=grant_row.max_machines)
      THEN RETURN problem('project_quota'); END IF;
   IF cpu_m>a.cpu OR mem_m>a.mem OR (select count(*) from computers where tenant=t and state<>'deleted')>=a.machines
      THEN RETURN problem('quota'); END IF;
   IF NOT EXISTS(select from nodes where enabled and pool=a.pool and (owner IS NULL OR owner=t)
       and rt=ANY(runtimes) and cpu>=cpu_m and mem>=mem_m)
      THEN RETURN problem('runtime_unavailable'); END IF;
   IF NOT EXISTS(select from nodes where enabled and pool=a.pool and (owner IS NULL OR owner=t)
      and (rt<>'runc' OR owner=t OR driver='p7-lab')
      and (q->>'preset' IS DISTINCT FROM 'development' OR (driver='native' AND owner=t))
      and ARRAY(select jsonb_array_elements_text(q->'_requires')) <@ features
      and rt=ANY(runtimes) and rt=ANY(offered) and not draining and beat>clock_timestamp()-interval '3 seconds'
      and least(cpu,host_cpu)>=cpu_m and least(mem,host_mem)>=mem_m)
      THEN RETURN problem('no_eligible_node',1000); END IF;
   -- Once an operator declares a quota pool, never silently place a new
   -- development home on an unlimited node, even if all quota nodes are down.
   IF q->>'preset'='development' AND EXISTS(SELECT FROM nodes z
        WHERE z.pool=a.pool AND z.owner=t AND z.disk_pool IS NOT NULL) THEN
     SELECT z.name,slot.i INTO reserved_node,reserved_slot FROM nodes z
        CROSS JOIN LATERAL generate_series(1,(z.disk_pool->>'slots')::int) AS slot(i)
       WHERE z.enabled AND z.pool=a.pool AND z.owner=t AND z.driver='native' AND z.disk_pool IS NOT NULL
         AND ARRAY(SELECT jsonb_array_elements_text(q->'_requires')) <@ z.features
         AND rt=ANY(z.runtimes) AND rt=ANY(z.offered) AND NOT z.draining AND z.beat>clock_timestamp()-interval '3 seconds'
         AND least(z.cpu,z.host_cpu)>=cpu_m AND least(z.mem,z.host_mem)>=mem_m
         AND NOT EXISTS(SELECT FROM computers used WHERE used.disk_node=z.name AND used.disk_slot=slot.i)
       ORDER BY (SELECT count(*) FROM computers taken WHERE taken.disk_node=z.name AND taken.disk_slot IS NOT NULL)
          ::numeric/(z.disk_pool->>'slots')::int,z.name,slot.i LIMIT 1;
     IF NOT FOUND THEN RETURN problem('disk_pool_full'); END IF;
   END IF;
   SELECT offer INTO STRICT card FROM cluster;
   rejection:=check_commitment(t,p,NULL,card,monthly_estimate(card,cpu_m,mem_m,coalesce((q->>'storageMiB')::int,0)));
   IF rejection IS NOT NULL THEN RETURN rejection; END IF;
   INSERT INTO computers(tenant,project,name,runtime,cpu,mem,preset,storage_mib,requirements,files,revision,disk_key,disk_node,disk_slot)
   VALUES(t,p,cname,rt,cpu_m,mem_m,coalesce(q->>'preset','custom'),coalesce((q->>'storageMiB')::int,0),ARRAY(select jsonb_array_elements_text(q->'_requires')),
     coalesce(q->'_initial','{}'),CASE WHEN coalesce(q->'_initial','{}')='{}'::jsonb THEN 0 ELSE 1 END,CASE WHEN q->>'preset'='development' THEN gen_random_uuid() END,reserved_node,reserved_slot) RETURNING * INTO c;
   PERFORM record_commitment(c,card);
   PERFORM record_event(t,p,op,cname,jsonb_build_object('runtime',rt));
   RETURN computer_view(c);
 END IF;
 IF c.id IS NULL THEN RETURN problem('not_found'); END IF;
 IF op='computer.get' THEN
   IF scope_computer IS NOT NULL THEN RETURN computer_view(c); END IF;
   RETURN computer_view(c)||jsonb_build_object('recent',coalesce((
     SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id DESC) FROM
       (SELECT id,at,kind FROM events WHERE tenant=t AND project=p AND subject=cname AND
         (kind LIKE 'computer.%' OR kind LIKE 'session.%') ORDER BY id DESC LIMIT 8) x),'[]'::jsonb));
 END IF;
 IF op='computer.delete' AND c.desired='deleted' THEN RETURN computer_view(c); END IF;
 IF c.desired='deleted' THEN RETURN problem('deleted'); END IF;
 IF op LIKE 'asset.%' THEN RETURN assets_request(q,c); END IF;
 IF op IN ('access.list','access.issue','access.revoke') THEN RETURN manage_access(q,c,grant_row); END IF;
 IF op='task.submit' THEN
   IF (tool_name<>'bot.turn' AND NOT ident(k)) OR NOT ident(tool_name) OR jsonb_typeof(params)<>'object' OR octet_length(params::text)>150000
      OR wait_ms NOT BETWEEN 100 AND 3600000 THEN RETURN problem('invalid_task'); END IF;
   IF tool_name='input.read' AND (params-'name'<>'{}'::jsonb
        OR coalesce(params->>'name','') !~ '^inputs/[A-Za-z0-9][A-Za-z0-9_-]{0,47}[.](md|csv|txt|json)$')
      THEN RETURN problem('invalid_input'); END IF;
   IF tool_name='report.create' AND (params-'name'-'text'<>'{}'::jsonb
        OR coalesce(params->>'name','') !~ '^reports/[A-Za-z0-9][A-Za-z0-9_-]{0,47}[.]md$'
        OR jsonb_typeof(params->'text') IS DISTINCT FROM 'string'
        OR octet_length(params->>'text') NOT BETWEEN 1 AND 8192 OR btrim(params->>'text')='')
      THEN RETURN problem('invalid_input'); END IF;
   IF tool_name<>'bot.turn' AND NOT targeting THEN
   signature:=encode(sha256(convert_to(jsonb_build_array(c.id,tool_name,params,wait_ms)::text,'UTF8')),'hex');
   SELECT * INTO j FROM jobs WHERE tenant=t AND project=p AND request_key=k;
   IF FOUND THEN
     IF (child.id IS NOT NULL AND j.delegation IS DISTINCT FROM child.id) OR j.fingerprint<>signature THEN RETURN problem('conflict'); END IF;
     RETURN job_view(j)||jsonb_build_object('replayed',true);
   END IF;
   END IF;
   needs_asset:=tool_name IN ('asset.digest','media.preview') OR (tool_name='media.thumbnail' AND params ? 'asset');
   IF needs_asset THEN
      SELECT id INTO source_id FROM assets WHERE computer=c.id AND name=params->>'asset'
          AND sha256=params->>'sha256' AND complete;
   END IF;
   SELECT * INTO h FROM nodes WHERE name=c.node;
   IF NOT committing THEN
     -- Only trusted service code receives this view. No admission flag is
     -- read from request JSON, and replays return before quota evaluation.
     RETURN jsonb_build_object('_admission',jsonb_build_object(
        'state',c.state,'desired',c.desired,'human',c.owner_mode,
        'online',coalesce(h.enabled AND h.beat>clock_timestamp()-interval '3 seconds' AND h.epoch=c.verified,false),
        'draining',coalesce(h.draining,false),'available',tool_name=ANY(c.tools),
        'asset',NOT needs_asset OR source_id IS NOT NULL,
        'previews',jsonb_build_object('limit',128,'used',CASE WHEN tool_name='media.preview' THEN
          (select count(*) from artifacts where tenant=t and project=p and content is not null)+
          (select count(*) from jobs where tenant=t and project=p and tool='media.preview' and state in ('queued','running')) ELSE 0 END),
        'project_queue',jsonb_build_object('limit',grant_row.max_pending,'used',CASE WHEN grant_row.max_pending>0 THEN
          (select count(*) from jobs where tenant=t and project=p and state='queued') ELSE 0 END),
        'tenant_queue',jsonb_build_object('limit',a.pending,'used',(select count(*) from jobs where tenant=t and state='queued')),
        'cluster_queue',jsonb_build_object('limit',(select queue_cap from cluster),'used',(select count(*) from jobs where state='queued')),
        'reserved_others',queue_spare(t),
        'project_budget',jsonb_build_object('limit',grant_row.monthly_limit,'used',CASE WHEN grant_row.monthly_limit>0 THEN
           (select count(*) from jobs where tenant=t and project=p and created>=date_trunc('month',clock_timestamp())
              and (started is not null or state='queued')) ELSE 0 END),
        'tenant_budget',jsonb_build_object('limit',a.monthly_limit,'used',CASE WHEN a.monthly_limit>0 THEN
           (select count(*) from jobs where tenant=t and created>=date_trunc('month',clock_timestamp())
              and (started is not null or state='queued')) ELSE 0 END)));
   END IF;
   -- The checked controller calls commit_task under the same transaction
   -- lock. Recheck authorization above and the time-sensitive node lease.
   IF NOT coalesce(h.enabled AND NOT h.draining AND h.beat>clock_timestamp()-interval '3 seconds'
     AND c.verified=h.epoch AND c.state='ready' AND c.desired='running' AND NOT c.owner_mode
     AND tool_name=ANY(c.tools) AND (NOT needs_asset OR source_id IS NOT NULL),false)
     THEN RETURN problem('offline',1000); END IF;
   IF targeting THEN
     selection:=select_target(q||jsonb_build_object('computer',cname),grant_row,child,true)
         ||jsonb_build_object('reason',selection->>'reason');
     IF selection?'error' THEN RETURN selection; END IF;
   END IF;
   -- A tenant that returns after idling cannot spend accumulated idle time.
   IF NOT EXISTS(select from jobs where tenant=t and state IN ('running','queued')) THEN
      UPDATE tenants SET fair=coalesce((select min(other.fair) from tenants other where other.pool=a.pool
        and exists(select from jobs z where z.tenant=other.name and z.state in ('running','queued'))),0) WHERE name=t;
   END IF;
   INSERT INTO jobs(tenant,project,computer,request_key,fingerprint,tool,input,expires,delegation,asset_id,selection,endpoint_id)
   VALUES(t,p,c.id,k,signature,tool_name,params,clock_timestamp()+wait_ms*interval '1 millisecond',child.id,source_id,selection,edge.id) RETURNING * INTO j;
   PERFORM record_event(t,p,op,j.id::text,jsonb_strip_nulls(jsonb_build_object('computer',cname,'tool',tool_name,'endpoint',edge.id)));
   RETURN job_view(j);
 END IF;
 IF op IN ('computer.sleep','computer.stop','computer.delete','snapshot.create') AND c.workspace_state<>'idle' THEN
    RETURN problem('save_first');
 END IF;
 IF op IN ('computer.sleep','computer.stop','computer.delete') THEN
   IF op='computer.delete' AND q->>'confirm' IS DISTINCT FROM cname THEN RETURN problem('confirmation_required'); END IF;
   target:=CASE op WHEN 'computer.sleep' THEN 'sleeping' WHEN 'computer.delete' THEN 'deleted' ELSE 'stopped' END;
   IF target='deleted' THEN
      UPDATE delegations SET enabled=false WHERE computer=c.id;
      UPDATE artifacts SET status='rejected',content=null,reviewed=clock_timestamp(),reviewer_revision=grant_row.revision
        WHERE computer=c.id AND status='pending';
      DELETE FROM assets WHERE computer=c.id;
      DELETE FROM drive_blocks WHERE computer=c.id;
      UPDATE computers SET drive_hash=null,drive_version=0,drive_bytes=0,saved_at=null WHERE id=c.id;
   END IF;
   PERFORM retire(c.id,target,op);
 ELSIF op='computer.resize' THEN
   IF c.class<>'computer' THEN RETURN problem('managed_workload'); END IF;
   IF c.config_version IS DISTINCT FROM (q->>'version')::int THEN RETURN problem('stale_version'); END IF;
   IF (SELECT (offer->>'version')::int FROM cluster) IS DISTINCT FROM (q->>'offerVersion')::int
        THEN RETURN problem('stale_offer'); END IF;
   IF c.node IS NOT NULL OR c.state NOT IN ('stopped','sleeping') OR c.owner_mode OR c.workspace_state<>'idle'
        THEN RETURN problem('stop_first'); END IF;
   IF c.disk_key IS NOT NULL AND (q->>'storageMiB')::int<>0 THEN RETURN problem('invalid_configuration'); END IF;
   IF (q->>'storageMiB')::int<c.storage_mib THEN RETURN problem('storage_shrink'); END IF;
   IF cpu_m>a.cpu OR mem_m>a.mem THEN RETURN problem('quota'); END IF;
   IF (grant_row.max_cpu>0 AND cpu_m>grant_row.max_cpu) OR (grant_row.max_mem>0 AND mem_m>grant_row.max_mem)
       THEN RETURN problem('project_quota'); END IF;
   requested_features:=c.requirements;
   IF (q->>'storageMiB')::int>0 AND NOT 'drive'=ANY(requested_features)
       THEN requested_features:=array_append(requested_features,'drive'); END IF;
   IF NOT EXISTS(SELECT FROM nodes u WHERE u.enabled AND NOT u.draining AND u.driver='native'
           AND (u.owner IS NULL OR u.owner=t) AND u.pool=a.pool AND u.beat>clock_timestamp()-interval '3 seconds'
           AND (c.runtime<>'runc' OR (u.owner=t AND a.allow_runc))
           AND (c.disk_node IS NULL OR u.name=c.disk_node)
           AND c.runtime=ANY(u.runtimes) AND c.runtime=ANY(u.offered) AND requested_features <@ u.features
           AND least(u.cpu,u.host_cpu)>=cpu_m AND least(u.mem,u.host_mem)>=mem_m)
       THEN RETURN problem('no_eligible_node',1000); END IF;
   SELECT offer INTO STRICT card FROM cluster;
   rejection:=check_commitment(t,p,c.id,card,monthly_estimate(card,cpu_m,mem_m,(q->>'storageMiB')::int));
   IF rejection IS NOT NULL THEN RETURN rejection; END IF;
   UPDATE computers SET cpu=cpu_m,mem=mem_m,storage_mib=(q->>'storageMiB')::int,requirements=requested_features,
        config_version=config_version+1,touched=clock_timestamp() WHERE id=c.id RETURNING * INTO c;
   PERFORM record_commitment(c,card);
 ELSIF op='computer.restart' THEN
   IF c.class<>'computer' THEN RETURN problem('managed_workload'); END IF;
   IF c.generation IS DISTINCT FROM (q->>'generation')::bigint THEN RETURN problem('stale_target'); END IF;
   IF c.owner_mode OR c.workspace_state<>'idle' THEN RETURN problem('save_first'); END IF;
   IF c.state<>'ready' OR c.desired<>'running' OR NOT EXISTS(
     SELECT FROM nodes u WHERE u.name=c.node AND u.enabled AND u.epoch=c.verified AND NOT u.draining
          AND u.beat>clock_timestamp()-interval '3 seconds') THEN RETURN problem('not_ready'); END IF;
   IF EXISTS(SELECT FROM jobs z WHERE z.computer=c.id AND z.state IN ('queued','running'))
       THEN RETURN problem('busy',500); END IF;
   UPDATE computers SET state='removing',issue=NULL,touched=clock_timestamp() WHERE id=c.id;
 ELSIF op='computer.start' THEN
   IF c.state='removing' THEN RETURN problem('busy',500); END IF;
   IF c.state='failed' AND c.node IS NOT NULL THEN RETURN problem('reconcile_first'); END IF;
   IF c.state IN ('stopped','sleeping','failed') THEN
      IF c.cpu>a.cpu OR c.mem>a.mem THEN RETURN problem('quota'); END IF;
      IF (grant_row.max_cpu>0 AND c.cpu>grant_row.max_cpu) OR (grant_row.max_mem>0 AND c.mem>grant_row.max_mem)
         THEN RETURN problem('project_quota'); END IF;
      IF cardinality(c.requirements)>0 AND NOT EXISTS(
          select from nodes u where u.enabled and u.pool=a.pool and (u.owner is null or u.owner=t)
            and (c.disk_node IS NULL OR u.name=c.disk_node)
            and c.runtime=ANY(u.runtimes) and c.runtime=ANY(u.offered) and c.requirements <@ u.features
            and (c.runtime<>'runc' or (u.owner=t and a.allow_runc))
            and not u.draining and u.beat>clock_timestamp()-interval '3 seconds'
            and least(u.cpu,u.host_cpu)>=c.cpu and least(u.mem,u.host_mem)>=c.mem)
        THEN RETURN problem('no_eligible_node',1000); END IF;
      UPDATE computers SET desired='running',state='pending' ,issue=NULL,touched=clock_timestamp() WHERE id=c.id;
   END IF;
 ELSIF op='computer.autosave' THEN
   IF c.config_version IS DISTINCT FROM (q->>'version')::int THEN RETURN problem('stale_version'); END IF;
   IF c.storage_mib=0 OR coalesce((q->>'everySeconds')::int,-1) NOT IN (0,30,60,300,900)
     THEN RETURN problem('invalid_configuration'); END IF;
   IF c.workspace_state NOT IN ('idle','live') THEN RETURN problem('busy',500); END IF;
   UPDATE computers SET autosave_seconds=(q->>'everySeconds')::int,config_version=config_version+1,
     autosave_due=CASE WHEN c.workspace_state='live' AND (q->>'everySeconds')::int>0
       THEN clock_timestamp()+make_interval(secs=>(q->>'everySeconds')::int) END
     WHERE id=c.id;
 ELSIF op IN ('computer.hold','computer.release') THEN
   IF c.state<>'ready' THEN RETURN problem('not_ready'); END IF;
   IF EXISTS(select from jobs where computer=c.id and state='running') THEN RETURN problem('busy',500); END IF;
   IF op='computer.release' AND c.workspace_state<>'idle' THEN
      IF c.workspace_state<>'live' THEN RETURN problem('busy',500); END IF;
      UPDATE computers SET workspace_state='saving',workspace_seq=workspace_seq+1,issue=null,autosaving=false,autosave_due=null WHERE id=c.id;
   ELSE
      UPDATE computers SET owner_mode=(op='computer.hold') WHERE id=c.id;
   END IF;
 ELSIF op IN ('session.open','session.save','session.discard') THEN
    IF NOT c.owner_mode THEN RETURN problem('hold_required'); END IF;
    IF op='session.discard' THEN
      IF q->>'confirm' IS DISTINCT FROM c.name THEN RETURN problem('confirmation_required'); END IF;
      IF q ? 'ifMatch' AND q->'ifMatch' IS DISTINCT FROM
         jsonb_build_object('id',c.id,'generation',c.generation,'workspace_seq',c.workspace_seq)
         THEN RETURN problem('stale_target'); END IF;
      DELETE FROM drive_blocks WHERE computer=c.id AND seq<>c.drive_version;
      UPDATE computers SET owner_mode=false,state='removing',workspace_state='idle',workspace_seq=workspace_seq+1,autosaving=false,autosave_due=null WHERE id=c.id;
    ELSE
      IF c.state<>'ready' OR NOT EXISTS(select from nodes where name=c.node and epoch=c.verified and driver='native'
          and enabled and beat>clock_timestamp()-interval '3 seconds') THEN RETURN problem('offline'); END IF;
      IF op='session.open' THEN
        IF NOT EXISTS(SELECT FROM nodes n WHERE n.name=c.node AND q->>'mode'=ANY(n.features))
          THEN RETURN problem('tool_unavailable'); END IF;
        IF c.workspace_state='idle' THEN
          IF EXISTS(select from jsonb_object_keys(c.files) as path(k) where exists(
             select from jsonb_object_keys(c.files) as subkey(z) where starts_with(subkey.z,path.k||'/'))) THEN RETURN problem('path_conflict'); END IF;
          UPDATE computers SET workspace_state='opening',workspace_seq=workspace_seq+1,issue=null,autosaving=false,autosave_due=null WHERE id=c.id;
        ELSIF c.workspace_state NOT IN ('opening','live') THEN RETURN problem('busy',500); END IF;
      ELSE
        IF c.workspace_state<>'live' THEN RETURN problem('busy',500); END IF;
        DELETE FROM drive_blocks WHERE computer=c.id AND seq<>c.drive_version;
        UPDATE computers SET workspace_state='checkpoint',workspace_seq=workspace_seq+1,issue=null,autosaving=false,autosave_due=null WHERE id=c.id;
      END IF;
    END IF;
 ELSIF op='snapshot.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(snapshot_view(x) order by created) from snapshots x where computer=c.id),'[]'));
 ELSIF op IN ('snapshot.create','snapshot.restore','snapshot.delete') THEN
   IF NOT ident(snap) THEN RETURN problem('invalid_snapshot'); END IF;
   IF op IN ('snapshot.restore','snapshot.delete') AND q?'snapshotId' AND NOT EXISTS(
       select from snapshots x where x.computer=c.id and x.name=snap and x.id::text=q->>'snapshotId') THEN
     RETURN problem('not_found');
   END IF;
   IF op='snapshot.create' THEN
     IF EXISTS(select from snapshots where computer=c.id and name=snap) THEN RETURN problem('conflict'); END IF;
     IF (select count(*) from snapshots where computer=c.id)>=8 THEN RETURN problem('quota'); END IF;
     INSERT INTO snapshots(computer,name,revision,files) VALUES(c.id,snap,c.revision,c.files);
   ELSIF op='snapshot.restore' THEN
     IF c.state NOT IN ('sleeping','stopped') THEN RETURN problem('stop_first'); END IF;
     IF q->>'confirm' IS DISTINCT FROM snap THEN RETURN problem('confirmation_required'); END IF;
     SELECT files INTO files_copy FROM snapshots WHERE computer=c.id AND name=snap;
     IF NOT FOUND THEN RETURN problem('not_found'); END IF;
     UPDATE computers SET files=files_copy,revision=revision+1 WHERE id=c.id;
   ELSE
     IF q->>'confirm' IS DISTINCT FROM snap THEN RETURN problem('confirmation_required'); END IF;
     DELETE FROM snapshots WHERE computer=c.id AND name=snap;
   END IF;
 ELSE RETURN problem('denied');
 END IF;
 PERFORM record_event(t,p,op,cname);
 IF op='snapshot.create' THEN
    RETURN computer_view(c)||jsonb_build_object('snapshot',
      (select snapshot_view(x) from snapshots x where x.computer=c.id and x.name=snap));
 END IF;
 RETURN (select computer_view(x) from computers x where x.id=c.id);
EXCEPTION WHEN data_exception OR check_violation OR not_null_violation THEN
 RETURN problem('invalid_request');
END $$;

CREATE OR REPLACE FUNCTION compute.request(secret text,q jsonb) RETURNS jsonb
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT compute.route_request(secret,q,false)
$$;
CREATE OR REPLACE FUNCTION compute.commit_task(secret text,q jsonb) RETURNS jsonb
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT compute.route_request(secret,q,true)
$$;
