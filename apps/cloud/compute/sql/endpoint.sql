-- A public listener gets only a short-lived capability for ONE workload.
-- DNS and certificate installation remain the operator's responsibility.
CREATE TABLE IF NOT EXISTS compute.endpoints (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant text NOT NULL, project text NOT NULL, revision bigint NOT NULL,
 host text NOT NULL, kind text NOT NULL CHECK (kind IN ('app','bot')), name text NOT NULL,
 writable boolean NOT NULL, digest text UNIQUE NOT NULL, enabled boolean NOT NULL DEFAULT true,
 expires timestamptz NOT NULL,
 FOREIGN KEY (tenant,project) REFERENCES compute.projects
);
CREATE INDEX IF NOT EXISTS enabled_endpoints ON compute.endpoints(tenant,project,kind,name) WHERE enabled;
CREATE INDEX IF NOT EXISTS expiring_endpoints ON compute.endpoints(expires) WHERE enabled;
ALTER TABLE compute.jobs ADD COLUMN IF NOT EXISTS endpoint_id bigint REFERENCES compute.endpoints;
CREATE INDEX IF NOT EXISTS endpoint_work ON compute.jobs(endpoint_id) WHERE endpoint_id IS NOT NULL AND state IN ('queued','running');

CREATE OR REPLACE FUNCTION compute.end_endpoint(ref bigint, reason text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE e endpoints;
BEGIN
 UPDATE endpoints SET enabled=false WHERE id=ref AND enabled RETURNING * INTO e;
 IF NOT FOUND THEN RETURN; END IF;
 -- A running external effect cannot be undone. Fence its result and do not replay it.
 UPDATE jobs SET state=CASE WHEN state='running' THEN 'unknown' ELSE 'cancelled' END,
    input='{}',finished=clock_timestamp(),issue=reason
    WHERE endpoint_id=e.id AND state IN ('queued','running');
 PERFORM record_event(e.tenant,e.project,reason,e.name,jsonb_build_object('id',e.id,'kind',e.kind));
END $$;

CREATE OR REPLACE FUNCTION compute.manage_endpoint(q jsonb, g projects) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE e endpoints; entry text:=q->>'digest'; lifetime int:=(q->>'ttl')::int;
BEGIN
 IF q->>'op'='endpoint.list' THEN
    RETURN jsonb_build_object('items',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',a.id,'name',a.name,'kind',a.kind,'host',a.host,'allowWrite',a.writable,'expires',a.expires) ORDER BY a.id)
      FROM endpoints a WHERE a.tenant=g.tenant AND a.project=g.project AND a.enabled
        AND a.revision=g.revision AND a.expires>clock_timestamp()),'[]'::jsonb));
 END IF;
 IF q->>'op'='endpoint.revoke' THEN
    SELECT * INTO e FROM endpoints WHERE tenant=g.tenant AND project=g.project AND id=(q->>'id')::bigint;
    IF NOT FOUND THEN RETURN problem('not_found'); END IF;
    PERFORM end_endpoint(e.id,'endpoint.revoke');
    RETURN jsonb_build_object('ok',true,'id',e.id);
 END IF;
 IF q->>'op'<>'endpoint.issue' OR coalesce(entry,'')!~'^[a-f0-9]{64}$'
    OR lifetime IS NULL OR lifetime NOT BETWEEN 60 AND 2592000 OR NOT ident(q->>'name')
    OR coalesce(q->>'kind','') NOT IN ('bot','app') OR coalesce(length(q->>'host'),0) NOT BETWEEN 3 AND 253
    OR (q->>'kind'='bot' AND (q->>'allowWrite')::boolean)
    THEN RETURN problem('invalid_request'); END IF;
 IF EXISTS(SELECT FROM cluster WHERE admin_hash=entry) OR EXISTS(SELECT FROM nodes WHERE digest=entry)
    OR EXISTS(SELECT FROM projects WHERE digest=entry) OR EXISTS(SELECT FROM delegations WHERE digest=entry)
    OR EXISTS(SELECT FROM endpoints WHERE digest=entry) THEN RETURN problem('conflict'); END IF;
 IF NOT EXISTS(SELECT FROM releases WHERE tenant=g.tenant AND project=g.project AND kind=q->>'kind'
    AND name=q->>'name' AND state='active') THEN RETURN problem('not_found'); END IF;
 IF (SELECT count(*) FROM endpoints WHERE tenant=g.tenant AND project=g.project AND enabled
     AND revision=g.revision AND expires>clock_timestamp())>=64 THEN RETURN problem('quota'); END IF;
 INSERT INTO endpoints(tenant,project,revision,host,kind,name,writable,digest,expires)
  VALUES(g.tenant,g.project,g.revision,q->>'host',q->>'kind',q->>'name',coalesce((q->>'allowWrite')::boolean,false),
    entry,least(g.expires,clock_timestamp()+lifetime*interval '1 second')) RETURNING * INTO e;
 PERFORM record_event(e.tenant,e.project,'endpoint.issue',e.name,jsonb_build_object(
   'id',e.id,'kind',e.kind,'host',e.host,'allowWrite',e.writable,'expires',e.expires));
 RETURN jsonb_build_object('id',e.id,'ok',true,'expires',e.expires);
END $$;

-- Called before every request and again before releasing a response. No role
-- outside the defining functions can read credential hashes.
CREATE OR REPLACE FUNCTION compute.live_endpoint(secret text,scope text,keyname text,domain_name text)
 RETURNS SETOF compute.endpoints LANGUAGE sql AS $$
 SELECT e.* FROM endpoints e JOIN projects g USING(tenant,project) JOIN tenants t ON t.name=e.tenant
 WHERE e.digest=secret AND e.kind=scope AND e.name=keyname AND e.host=domain_name
   AND e.enabled AND g.enabled AND t.enabled AND e.revision=g.revision
   AND g.expires>clock_timestamp() AND e.expires>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION compute.end_endpoint(bigint,text), compute.manage_endpoint(jsonb,projects),
 compute.live_endpoint(text,text,text,text) FROM PUBLIC;
