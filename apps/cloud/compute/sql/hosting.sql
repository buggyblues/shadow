-- Execution units are metered and placed together, even when a tenant owns
-- no interactive computer. A release can never be opened as a computer.
CREATE TABLE IF NOT EXISTS compute.releases (
    unit bigint PRIMARY KEY, tenant text NOT NULL,project text NOT NULL,
    kind text NOT NULL CHECK(kind IN ('app','bot')), name text NOT NULL,
    version bigint NOT NULL CHECK(version>0), request_key text NOT NULL, fingerprint text NOT NULL,
    state text NOT NULL CHECK(state IN ('candidate','active','draining','replaced','failed','stopped')),
    manifest jsonb, sha256 text NOT NULL, created timestamptz NOT NULL DEFAULT clock_timestamp(),
    switched timestamptz, retired timestamptz, healthy timestamptz, issue text, logs text NOT NULL DEFAULT '',
    restarts integer NOT NULL DEFAULT 0, rollback_from bigint,
    FOREIGN KEY(tenant,project,unit) REFERENCES compute.computers(tenant,project,id),
    UNIQUE(tenant,project,kind,name,version), UNIQUE(tenant,project,kind,name,request_key)
);
ALTER TABLE compute.releases ADD COLUMN IF NOT EXISTS origin jsonb;
ALTER TABLE compute.releases ADD COLUMN IF NOT EXISTS sealed_environment text;
ALTER TABLE compute.releases ADD COLUMN IF NOT EXISTS erased timestamptz;
-- An unused historical program must not retain yesterday's credentials.
CREATE OR REPLACE FUNCTION compute.scrub_release_environment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state IN ('stopped','replaced','failed') OR NEW.manifest IS NULL THEN NEW.sealed_environment:=NULL; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER scrub_release_environment BEFORE UPDATE OF state,manifest ON compute.releases
 FOR EACH ROW EXECUTE FUNCTION compute.scrub_release_environment();
REVOKE ALL ON FUNCTION compute.scrub_release_environment() FROM PUBLIC;
CREATE UNIQUE INDEX IF NOT EXISTS one_active_release ON compute.releases(tenant,project,kind,name) WHERE state='active';
CREATE UNIQUE INDEX IF NOT EXISTS one_new_release ON compute.releases(tenant,project,kind,name) WHERE state='candidate';
CREATE INDEX IF NOT EXISTS serving_releases ON compute.releases(state,unit) WHERE state IN ('active','candidate','draining');
CREATE TABLE IF NOT EXISTS compute.bot_memory (
    tenant text NOT NULL, project text NOT NULL, bot text NOT NULL, session text NOT NULL, last_job bigint NOT NULL,
    memory jsonb NOT NULL, PRIMARY KEY(tenant,project,bot,session),
    FOREIGN KEY(tenant,project) REFERENCES compute.projects
);

-- No credential hashes or input bytes in the scheduler view.
CREATE OR REPLACE VIEW compute.release_health AS
 SELECT r.tenant,r.project,r.name,r.version,r.kind,r.unit,r.state AS phase,r.restarts,
    c.desired,c.state,c.runtime,c.cpu,c.mem,c.generation,
    coalesce(n.enabled AND n.beat>clock_timestamp()-interval '3 seconds' AND c.verified=n.epoch
       AND c.state='ready' AND r.healthy>clock_timestamp()-interval '8 seconds',false) AS healthy,
    a.enabled AND p.enabled AND p.expires>clock_timestamp() AS granted,
    r.created<clock_timestamp()-interval '40 seconds' AS expired,
    r.retired<clock_timestamp()-interval '12 seconds' AS drained,
    EXISTS(select from jobs j where j.computer=c.id and j.state in ('queued','running')) AS busy
 FROM compute.releases r JOIN compute.computers c ON c.id=r.unit
 JOIN compute.tenants a ON r.tenant=a.name JOIN compute.projects p ON p.tenant=r.tenant AND p.project=r.project
 LEFT JOIN compute.nodes n ON c.node=n.name;
GRANT SELECT ON compute.release_health TO nc_controller,nc_scheduler;
GRANT SELECT,INSERT,UPDATE ON compute.releases TO nc_controller;
GRANT UPDATE(state,switched,retired,issue,restarts,healthy,manifest) ON compute.releases TO nc_scheduler;
GRANT SELECT(unit,tenant,project,kind,name,version,state,restarts,switched,retired) ON compute.releases TO nc_scheduler;

CREATE OR REPLACE FUNCTION compute.project_scope(secret text) RETURNS TABLE(tenant text,project text,revision bigint)
 LANGUAGE SQL SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT compute.require_service('nc_controller');
 SELECT p.tenant,p.project,p.revision FROM projects p JOIN tenants a ON p.tenant=a.name
 WHERE a.enabled AND p.enabled AND p.digest=secret AND p.expires>clock_timestamp()
$$;
-- Resolve the allowed paths within the deployment transaction. Do not give
-- nc_controller table-wide SELECT on computers/snapshots for this operation.
CREATE OR REPLACE FUNCTION compute.snapshot_source(secret text, machine text, ref text, paths text[])
 RETURNS TABLE(snapshot text,revision bigint,files jsonb)
 LANGUAGE SQL SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT s.name,s.revision,coalesce((select jsonb_object_agg(f.key,f.value)
    from jsonb_each(s.files) f where f.key=ANY(paths)),'{}'::jsonb)
 FROM project_scope(secret) p JOIN computers c USING(tenant,project)
 JOIN snapshots s ON s.computer=c.id
 WHERE c.class='computer' AND c.name=machine AND c.desired<>'deleted'
   AND s.id::text=ref AND cardinality(paths) BETWEEN 1 AND 96
$$;
GRANT EXECUTE ON FUNCTION compute.snapshot_source(text,text,text,text[]) TO nc_controller;
DROP FUNCTION IF EXISTS compute.allocate_service(text,text,text,int,int);
CREATE OR REPLACE FUNCTION compute.allocate_service(secret text,k text,rt text,cpu_m int,mem_m int,needs text[])
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE result jsonb; machine bigint;
BEGIN
 PERFORM pg_advisory_xact_lock(20261226,2);
 IF needs IS NULL OR cardinality(needs) NOT BETWEEN 1 AND 2 OR
    NOT (needs <@ ARRAY['static','javascript','python','app-env']) THEN RETURN problem('invalid_release'); END IF;
 IF k NOT IN ('app','bot') OR NOT EXISTS(SELECT FROM project_scope(secret)) THEN RETURN problem('denied'); END IF;
 -- One shared reservation policy for all three classes. The intermediate
 -- handle is random, never returned to a client and invisible before commit.
 result:=route_request(secret,jsonb_build_object('op','computer.create','computer','unit-'||gen_random_uuid(),
   'cpu',cpu_m,'mem',mem_m,'runtime',rt,'_requires',needs),false);
 IF result ? 'error' THEN RETURN result; END IF;
 machine:=(result->>'id')::bigint;
 UPDATE computers SET class=k,name='@'||machine WHERE id=machine AND state='pending' AND class='computer';
 IF NOT FOUND THEN RAISE EXCEPTION 'unexpected allocation'; END IF;
 RETURN jsonb_build_object('id',machine);
END $$;
CREATE OR REPLACE FUNCTION compute.end_release(i bigint,reason text,restart boolean)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE r releases;
BEGIN
 PERFORM pg_advisory_xact_lock(20261226,2);
 SELECT * INTO STRICT r FROM releases WHERE unit=i;
 IF restart AND r.state='active' THEN
   -- A running message may have executed. Never assume it is safe to reissue.
   UPDATE jobs SET state='unknown',issue=reason,finished=clock_timestamp() WHERE computer=i AND state='running';
   UPDATE computers SET desired='running',state=CASE WHEN node IS NULL THEN 'pending' ELSE 'removing' END,
      verified=NULL,issue=reason WHERE id=i AND desired='running' AND state='failed';
 ELSE
   PERFORM retire(i,'deleted',reason);
 END IF;
 PERFORM record_event(r.tenant,r.project,r.kind||'.'||reason,r.name,jsonb_build_object('version',r.version));
END $$;
CREATE OR REPLACE FUNCTION compute.release_event(i bigint,k text)
 RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT record_event(r.tenant,r.project,r.kind||'.'||k,r.name,jsonb_build_object('version',r.version))
 FROM releases r WHERE unit=i
$$;
CREATE OR REPLACE FUNCTION compute.route_target(secret text,scope text,keyname text)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT jsonb_build_object('node',n.name,'epoch',n.epoch,'unit',c.id,'generation',c.generation,
   'version',coalesce(r.version,0),'projectRevision',s.revision)
 FROM project_scope(secret) s JOIN computers c USING(tenant,project)
 JOIN nodes n ON n.name=c.node LEFT JOIN releases r ON r.unit=c.id
 WHERE c.state='ready' AND c.desired='running' AND n.enabled
    AND n.epoch=c.verified AND n.beat>clock_timestamp()-interval '3 seconds'
    AND ((scope='app' AND c.class='app' AND r.kind='app' AND r.name=keyname
           AND r.state='active' AND r.healthy>clock_timestamp()-interval '8 seconds')
      OR (scope='computer' AND c.class='computer' AND c.name=keyname AND c.owner_mode AND c.workspace_state IN ('live','checkpoint')))
$$;
GRANT EXECUTE ON FUNCTION compute.route_target(text,text,text) TO nc_controller;
CREATE OR REPLACE FUNCTION compute.bot_receipt(secret text,bot text,receipt text)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT jsonb_build_object('id',j.id,'key',receipt,'state',j.state,'reply',j.result->'reply',
   'version',r.version,'issue',j.issue,'created',j.created,'finished',j.finished,
   'waitMs',round(1000*extract(epoch from coalesce(j.started,j.finished,clock_timestamp())-j.created)),
   'runMs',round(1000*extract(epoch from coalesce(j.finished,clock_timestamp())-j.started)))
 FROM project_scope(secret) g JOIN jobs j USING(tenant,project)
 JOIN releases r ON j.computer=r.unit
 WHERE r.kind='bot' AND r.name=bot AND j.request_key='@'||encode(sha256(convert_to(jsonb_build_array(bot,receipt)::text,'UTF8')),'hex') AND j.tool='bot.turn'
$$;
GRANT EXECUTE ON FUNCTION compute.project_scope(text),compute.allocate_service(text,text,text,int,int,text[]),
 compute.bot_receipt(text,text,text) TO nc_controller;
GRANT EXECUTE ON FUNCTION compute.end_release(bigint,text,boolean),compute.release_event(bigint,text)
 TO nc_controller,nc_scheduler;
