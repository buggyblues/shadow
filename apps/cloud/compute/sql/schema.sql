-- Apply on a dedicated compute database with no application tables.
-- The caller keeps the owner password out of all three long-running services.
CREATE SCHEMA IF NOT EXISTS compute;
REVOKE ALL ON SCHEMA compute FROM PUBLIC;
SET LOCAL search_path TO pg_catalog, compute, pg_temp;
CREATE TABLE IF NOT EXISTS compute.cluster (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    name text NOT NULL, admin_hash text NOT NULL,
    paused boolean NOT NULL DEFAULT false,
    queue_cap int NOT NULL DEFAULT 64 CHECK(queue_cap BETWEEN 1 AND 4096),
    tick timestamptz, version int NOT NULL DEFAULT 1
);
ALTER TABLE compute.cluster ADD COLUMN IF NOT EXISTS tick_term bigint;
-- One controller represents one location. This is an optional operator
-- estimate, never a debit. Restores get the new operator's rate card.
ALTER TABLE compute.cluster ADD COLUMN IF NOT EXISTS offer jsonb NOT NULL
 DEFAULT '{"version":0,"region":"local","rates":null}';
-- Keep the operator's queue limit in an offline backup without copying the
-- cluster name, administrator hash, scheduler heartbeat or paused status.
CREATE TABLE IF NOT EXISTS compute.recovery_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    queue_cap int NOT NULL CHECK(queue_cap BETWEEN 1 AND 4096)
);
CREATE TABLE IF NOT EXISTS compute.nodes (
    name text PRIMARY KEY, digest text UNIQUE NOT NULL, pool text NOT NULL,
    owner text, -- NULL for an operator-owned pool, otherwise restricted to one tenant
    runtimes text[] NOT NULL DEFAULT '{}',
    enabled boolean NOT NULL DEFAULT true, draining boolean NOT NULL DEFAULT false,
    epoch bigint NOT NULL DEFAULT 0, beat timestamptz,
    offered text[] NOT NULL DEFAULT '{}', driver text NOT NULL DEFAULT 'none',
    cpu int NOT NULL CHECK(cpu BETWEEN 100 AND 1000000),
    mem int NOT NULL CHECK(mem BETWEEN 64 AND 1000000),
    slots int NOT NULL CHECK(slots BETWEEN 1 AND 128),
    host_cpu int NOT NULL DEFAULT 0, host_mem int NOT NULL DEFAULT 0,
    host_slots int NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS compute.tenants (
    name text PRIMARY KEY, pool text NOT NULL,
    enabled boolean NOT NULL DEFAULT true, allow_runc boolean NOT NULL DEFAULT false,
    weight int NOT NULL CHECK(weight BETWEEN 1 AND 100),
    machines int NOT NULL CHECK(machines BETWEEN 1 AND 256),
    active int NOT NULL CHECK(active BETWEEN 1 AND 128),
    pending int NOT NULL CHECK(pending BETWEEN 1 AND 1024),
    cpu int NOT NULL CHECK(cpu BETWEEN 100 AND 1000000),
    mem int NOT NULL CHECK(mem BETWEEN 64 AND 1000000),
    fair numeric NOT NULL DEFAULT 0, served bigint NOT NULL DEFAULT 0,
    monthly_limit int NOT NULL DEFAULT 0 CHECK(monthly_limit>=0)
);
ALTER TABLE compute.tenants ADD COLUMN IF NOT EXISTS reserved_pending int NOT NULL
    DEFAULT 0 CHECK(reserved_pending BETWEEN 0 AND pending);
CREATE INDEX IF NOT EXISTS reserved_tenants ON compute.tenants(name) WHERE reserved_pending>0;
CREATE TABLE IF NOT EXISTS compute.projects (
    tenant text NOT NULL REFERENCES compute.tenants,
    project text NOT NULL, digest text UNIQUE NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    expires timestamptz NOT NULL, revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY(tenant,project)
);
-- Zero means inherit. Project limits can narrow, never grant more than
-- the aggregate tenant policy. Rotation changes identity only.
ALTER TABLE compute.projects ADD COLUMN IF NOT EXISTS max_active int NOT NULL DEFAULT 0 CHECK(max_active BETWEEN 0 AND 128);
ALTER TABLE compute.projects ADD COLUMN IF NOT EXISTS max_pending int NOT NULL DEFAULT 0 CHECK(max_pending BETWEEN 0 AND 1024);
ALTER TABLE compute.projects ADD COLUMN IF NOT EXISTS max_machines int NOT NULL DEFAULT 0 CHECK(max_machines BETWEEN 0 AND 256);
ALTER TABLE compute.projects ADD COLUMN IF NOT EXISTS max_cpu int NOT NULL DEFAULT 0 CHECK(max_cpu=0 OR max_cpu BETWEEN 100 AND 1000000);
ALTER TABLE compute.projects ADD COLUMN IF NOT EXISTS max_mem int NOT NULL DEFAULT 0 CHECK(max_mem=0 OR max_mem BETWEEN 64 AND 1000000);
ALTER TABLE compute.projects ADD COLUMN IF NOT EXISTS monthly_limit int NOT NULL DEFAULT 0 CHECK(monthly_limit>=0);
CREATE TABLE IF NOT EXISTS compute.computers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant text NOT NULL, project text NOT NULL, name text NOT NULL,
    runtime text NOT NULL CHECK(runtime IN ('runc','systrap')),
    cpu int NOT NULL CHECK(cpu BETWEEN 100 AND 4000),
    mem int NOT NULL CHECK(mem BETWEEN 64 AND 4096),
    desired text NOT NULL DEFAULT 'running' CHECK(desired IN ('running','stopped','sleeping','deleted')),
    state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','starting','ready','removing','stopped','sleeping','failed','deleted')),
    node text REFERENCES compute.nodes, generation bigint NOT NULL DEFAULT 0,
    cid text, verified bigint, issue text, owner_mode boolean NOT NULL DEFAULT false,
    files jsonb NOT NULL DEFAULT '{}', revision bigint NOT NULL DEFAULT 0,
    created timestamptz NOT NULL DEFAULT clock_timestamp(), touched timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(tenant,project,name), UNIQUE(tenant,project,id),
    FOREIGN KEY(tenant,project) REFERENCES compute.projects
);
-- An executable local home is identified independently of both the human
-- name and the container generation. Quota-backed slots are reserved before
-- create returns. Sleep keeps this reservation until verified removal.
ALTER TABLE compute.nodes ADD COLUMN IF NOT EXISTS disk_pool jsonb;
ALTER TABLE compute.nodes ADD COLUMN IF NOT EXISTS guest_image text;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS move_node text REFERENCES compute.nodes;
CREATE INDEX IF NOT EXISTS move_nodes ON compute.computers(move_node) WHERE move_node IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS disk_pool_single_writer ON compute.nodes((disk_pool->>'id'))
 WHERE disk_pool IS NOT NULL;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS disk_key uuid;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS home_service jsonb;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS recoveries int NOT NULL DEFAULT 0;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS disk_node text REFERENCES compute.nodes;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS disk_initialized boolean NOT NULL DEFAULT false;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS disk_slot int
  CHECK(disk_slot IS NULL OR (disk_slot BETWEEN 1 AND 128 AND disk_node IS NOT NULL AND disk_key IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS disk_slot_single_owner ON compute.computers(disk_node,disk_slot)
 WHERE disk_slot IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS home_keys ON compute.computers(disk_key) WHERE disk_key IS NOT NULL;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS config_version int NOT NULL DEFAULT 1;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS workspace_state text NOT NULL DEFAULT 'idle'
     CHECK(workspace_state IN ('idle','opening','live','saving','checkpoint'));
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS workspace_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS storage_mib int NOT NULL DEFAULT 0
 CHECK(storage_mib IN (0,8,16,32,64) AND mem>=storage_mib*4);
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS drive_bytes int NOT NULL DEFAULT 0 CHECK(drive_bytes>=0);
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS drive_version bigint NOT NULL DEFAULT 0;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS drive_hash text;
-- The next checkpoint is a controller deadline, never a browser timer.
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS autosave_seconds int NOT NULL DEFAULT 60
  CHECK (autosave_seconds IN (0,30,60,300,900));
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS autosave_due timestamptz;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS autosaving boolean NOT NULL DEFAULT false;
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS saved_at timestamptz;
CREATE INDEX IF NOT EXISTS home_deadlines ON compute.computers(node,autosave_due,id)
 WHERE owner_mode AND storage_mib>0 AND workspace_state='live' AND autosave_seconds>0;
ALTER TABLE compute.nodes ADD COLUMN IF NOT EXISTS features text[] NOT NULL DEFAULT '{}';
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS preset text NOT NULL DEFAULT 'custom';
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS requirements text[] NOT NULL DEFAULT '{}';
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS class text NOT NULL DEFAULT 'computer' CHECK(class in ('computer','bot','app'));
ALTER TABLE compute.computers ADD COLUMN IF NOT EXISTS tools text[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS placed ON compute.computers(node,state);
CREATE TABLE IF NOT EXISTS compute.snapshots (
    computer bigint NOT NULL REFERENCES compute.computers, name text NOT NULL,
    revision bigint NOT NULL, files jsonb NOT NULL, created timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(computer,name)
);
-- A deleted snapshot name can be reused. Only its immutable ID can pin a release.
ALTER TABLE compute.snapshots ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS snapshot_identity ON compute.snapshots(id);
CREATE OR REPLACE FUNCTION compute.snapshot_view(x compute.snapshots)
 RETURNS jsonb LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT jsonb_build_object('id',x.id,'name',x.name,'revision',x.revision,'created',x.created,
     'paths',coalesce((select jsonb_agg(p order by p collate "C") from jsonb_object_keys(x.files) as f(p)),'[]'))
$$;
CREATE TABLE IF NOT EXISTS compute.jobs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant text NOT NULL, project text NOT NULL, computer bigint NOT NULL,
    request_key text NOT NULL, fingerprint text NOT NULL, tool text NOT NULL, input jsonb NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','succeeded','failed','expired','cancelled','unknown')),
    created timestamptz NOT NULL DEFAULT clock_timestamp(), expires timestamptz NOT NULL,
    dispatch bigint, started timestamptz, finished timestamptz,
    result jsonb, issue text, cpu_us bigint, peak_bytes bigint,
    UNIQUE(tenant,project,request_key), FOREIGN KEY(tenant,project,computer) REFERENCES compute.computers(tenant,project,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_running ON compute.jobs(computer) WHERE state='running';
CREATE INDEX IF NOT EXISTS queued ON compute.jobs(tenant,id) WHERE state='queued';
CREATE INDEX IF NOT EXISTS open_jobs ON compute.jobs(computer,state) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS budget_scope ON compute.jobs(tenant,created,project) WHERE started is not null OR state='queued';
CREATE INDEX IF NOT EXISTS jobs_by_scope ON compute.jobs(tenant,project,id DESC);
-- Unused dedicated queue positions are never lent out. The default is
-- zero. Keep a disabled tenant's reservation until explicitly released.
CREATE OR REPLACE FUNCTION compute.queue_spare(skip_tenant text DEFAULT NULL)
 RETURNS bigint LANGUAGE sql STABLE AS $$
 SELECT coalesce(sum(greatest(0,t.reserved_pending-
    (select count(*) from jobs j where j.state='queued' and j.tenant=t.name))),0)::bigint
 FROM tenants t WHERE t.reserved_pending>0 AND t.name IS DISTINCT FROM skip_tenant
$$;
CREATE SEQUENCE IF NOT EXISTS compute.dispatch_counter AS bigint;
CREATE TABLE IF NOT EXISTS compute.intervals (
    computer bigint NOT NULL REFERENCES compute.computers, generation bigint NOT NULL,
    node text NOT NULL REFERENCES compute.nodes, started timestamptz NOT NULL DEFAULT clock_timestamp(),
    stopped timestamptz, PRIMARY KEY(computer,generation)
);
CREATE TABLE IF NOT EXISTS compute.events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(),
    tenant text, project text, kind text NOT NULL, subject text NOT NULL, detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS computer_history ON compute.events(tenant,project,subject,id DESC)
 WHERE kind LIKE 'computer.%' OR kind LIKE 'session.%';
CREATE INDEX IF NOT EXISTS events_scope ON compute.events(tenant,project,id);
CREATE OR REPLACE FUNCTION compute.ident(v text) RETURNS boolean LANGUAGE sql IMMUTABLE
 AS $$ SELECT coalesce(v ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$',false) $$;
CREATE OR REPLACE FUNCTION compute.problem(code text, retry int DEFAULT 0) RETURNS jsonb LANGUAGE sql IMMUTABLE
 AS $$ SELECT jsonb_build_object('error',code,'retryAfterMs',retry) $$;
CREATE OR REPLACE FUNCTION compute.job_view(j jobs) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT (to_jsonb(j)-'input'-'fingerprint'-'endpoint_id') || jsonb_build_object(
    'waitMs', round(1000*extract(epoch from coalesce(j.started,j.finished,clock_timestamp())-j.created)),
    'runMs', round(1000*extract(epoch from coalesce(j.finished,clock_timestamp())-j.started)))
$$;
-- A single replaceable reading per running guest. Never part of billing.
CREATE UNLOGGED TABLE IF NOT EXISTS compute.samples (
    computer bigint PRIMARY KEY REFERENCES compute.computers,
    generation bigint NOT NULL, epoch bigint NOT NULL,
    sampled timestamptz NOT NULL, cpu_milli int NOT NULL,
    memory_bytes bigint NOT NULL, processes int NOT NULL, interval_ms int NOT NULL
);
CREATE OR REPLACE FUNCTION compute.computer_view(c computers) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT (to_jsonb(c)-'files'-'cid'-'verified'-'node'-'drive_hash'-'disk_key'-'disk_node'-'disk_slot'-'move_node'-'disk_initialized'-'home_service') || jsonb_build_object(
   'homeService',CASE WHEN c.disk_key IS NOT NULL AND c.state='ready' AND EXISTS(
     SELECT FROM nodes n WHERE n.name=c.node AND n.enabled AND n.epoch=c.verified AND n.beat>clock_timestamp()-interval '3 seconds')
     THEN c.home_service-'usage' END,
   'homeUsage',CASE WHEN c.disk_key IS NOT NULL AND c.state='ready'
     AND (c.home_service#>>'{usage,sampled}')::timestamptz>clock_timestamp()-interval '12 seconds'
     AND EXISTS(SELECT FROM nodes n WHERE n.name=c.node AND n.enabled AND n.epoch=c.verified
       AND n.beat>clock_timestamp()-interval '3 seconds')
     THEN c.home_service->'usage' END,
   'home',CASE WHEN c.state='deleted' THEN 'none' WHEN c.disk_key IS NOT NULL THEN 'local'
               WHEN c.storage_mib>0 THEN 'checkpoint' ELSE 'temporary' END,
   'offer',(SELECT offer FROM cluster),'os','linux',
   'autosave_seconds',CASE WHEN c.storage_mib>0 THEN c.autosave_seconds ELSE 0 END,
   'autosave_due',CASE WHEN c.owner_mode AND c.workspace_state='live' AND c.storage_mib>0 AND c.autosave_seconds>0 THEN c.autosave_due END,
   'autosaving',c.owner_mode AND c.workspace_state='checkpoint' AND c.autosaving,
   'sessionModes',coalesce((SELECT jsonb_agg(f ORDER BY f) FROM nodes u CROSS JOIN unnest(u.features) f
       WHERE u.name=c.node AND u.enabled AND u.driver='native' AND c.verified=u.epoch AND c.state='ready'
          AND c.class='computer' AND f IN ('terminal','desktop','ssh')),'[]'::jsonb),
   'metrics',(SELECT jsonb_build_object('sampled',s.sampled,'cpuMilli',s.cpu_milli,'memoryBytes',s.memory_bytes,
             'processes',s.processes,'intervalMs',s.interval_ms) FROM samples s JOIN nodes n ON n.name=c.node
         WHERE s.computer=c.id AND s.generation=c.generation AND s.epoch=n.epoch AND n.epoch=c.verified
           AND c.state='ready' AND s.sampled>clock_timestamp()-interval '5 seconds'
           AND n.beat>clock_timestamp()-interval '3 seconds' AND n.enabled),
   'started',(SELECT started FROM intervals WHERE computer=c.id AND generation=c.generation AND stopped IS NULL),
   'workspaceBytes',octet_length(c.files::text),
   'queue',(select count(*) from jobs j where j.computer=c.id and j.state='queued'),
   'busy',exists(select 1 from jobs j where j.computer=c.id and j.state='running'),
   'online',exists(select 1 from nodes n where n.name=c.node and n.enabled and n.beat>clock_timestamp()-interval '3 seconds'
          and n.epoch=c.verified and c.state='ready'))
$$;
CREATE OR REPLACE FUNCTION compute.record_event(t text,p text,k text,s text,d jsonb DEFAULT '{}') RETURNS void
 LANGUAGE sql AS $$ INSERT INTO events(tenant,project,kind,subject,detail) VALUES(t,p,k,s,d) $$;
-- Active cancellation retains the reservation until the node proves removal.
CREATE OR REPLACE FUNCTION compute.retire(i bigint, target text, reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 UPDATE jobs SET state='cancelled',issue=reason,finished=clock_timestamp()
   WHERE computer=i AND state IN ('queued','running');
 -- A sleeping local disk still needs a verified deletion receipt.
 UPDATE computers SET desired=target,move_node=null,
   node=CASE WHEN target='deleted' THEN coalesce(node,disk_node) ELSE node END,
   state=CASE WHEN node IS NOT NULL OR (target='deleted' AND disk_node IS NOT NULL) THEN 'removing'
    WHEN target='running' THEN 'pending' ELSE target END,
   owner_mode=false, workspace_state='idle', touched=clock_timestamp(), files=CASE WHEN target='deleted' THEN '{}'::jsonb ELSE files END
 WHERE id=i AND state<>'deleted';
 IF target='deleted' THEN
   DELETE FROM snapshots WHERE computer=i;
   UPDATE jobs SET input='{}',result=CASE WHEN tool='bot.turn' THEN result ELSE NULL END WHERE computer=i;
 END IF;
END $$;
