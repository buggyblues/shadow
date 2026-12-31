-- Project owners may lend a subset of tools on ONE computer. A child
-- credential can never renew, mint another credential, or change a lifecycle.
CREATE TABLE IF NOT EXISTS compute.delegations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    computer bigint NOT NULL REFERENCES compute.computers,
    revision bigint NOT NULL, name text NOT NULL, digest text UNIQUE NOT NULL,
    tools text[] NOT NULL, expires timestamptz NOT NULL, enabled boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS active_grant ON compute.delegations(computer,name) WHERE enabled;
CREATE INDEX IF NOT EXISTS expiring_grant ON compute.delegations(expires) WHERE enabled;
ALTER TABLE compute.jobs ADD COLUMN IF NOT EXISTS delegation bigint REFERENCES compute.delegations;
CREATE INDEX IF NOT EXISTS delegated_work ON compute.jobs(delegation) WHERE state IN ('queued','running');

-- Validate an active grant at dispatch, delivery and receipt. A late
-- scheduler sweep must not extend the effective lifetime of a credential.
CREATE OR REPLACE FUNCTION compute.can_execute(j jobs) RETURNS boolean LANGUAGE sql VOLATILE AS $$
 SELECT EXISTS(
    SELECT FROM projects p JOIN tenants t ON p.tenant=t.name
    WHERE p.tenant=j.tenant AND p.project=j.project AND p.enabled AND t.enabled AND p.expires>clock_timestamp()
      AND (j.endpoint_id IS NULL OR EXISTS(
       SELECT FROM endpoints e WHERE e.id=j.endpoint_id AND e.tenant=j.tenant AND e.project=j.project
        AND e.revision=p.revision AND e.enabled AND e.expires>clock_timestamp() AND e.kind='bot' AND j.tool='bot.turn'))
      AND (j.delegation IS NULL OR EXISTS(
       SELECT FROM delegations d WHERE d.id=j.delegation AND d.computer=j.computer
        AND d.revision=p.revision AND d.enabled AND d.expires>clock_timestamp() AND j.tool=ANY(d.tools))))
$$;

CREATE OR REPLACE FUNCTION compute.revoke_access(grant_id bigint, reason text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE item delegations; machine computers;
BEGIN
 UPDATE delegations SET enabled=false WHERE id=grant_id AND enabled RETURNING * INTO item;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO machine FROM computers WHERE id=item.computer;
 IF EXISTS(select from jobs where delegation=grant_id and state='running') THEN
   UPDATE computers SET state='removing',issue=reason WHERE id=item.computer AND state='ready';
 END IF;
 UPDATE jobs SET state='cancelled',issue=reason,input='{}',finished=clock_timestamp()
    WHERE delegation=grant_id AND state IN ('queued','running');
 PERFORM record_event(machine.tenant,machine.project,reason,machine.name,jsonb_build_object('access',item.name,'id',item.id));
END $$;

CREATE OR REPLACE FUNCTION compute.manage_access(q jsonb,c computers,parent projects) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 op text:=q->>'op'; label text:=q->>'access'; entry text:=q->>'digest'; selected text[];
 lifetime int:=coalesce((q->>'ttl')::int,3600); item delegations;
BEGIN
 IF op='access.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(a)-'digest' order by a.id)
     from delegations a where computer=c.id and enabled and expires>clock_timestamp()),'[]'));
 END IF;
 IF NOT ident(label) THEN RETURN problem('invalid_grant'); END IF;
 SELECT * INTO item FROM delegations WHERE computer=c.id AND name=label AND enabled;
 IF op='access.revoke' THEN
   IF item.id IS NULL THEN RETURN problem('not_found'); END IF;
   PERFORM revoke_access(item.id,'access.revoked');
   RETURN jsonb_build_object('ok',true);
 END IF;
 IF op IS DISTINCT FROM 'access.issue' THEN RETURN problem('denied'); END IF;
 IF item.id IS NOT NULL THEN RETURN problem('conflict'); END IF;
 IF coalesce(entry,'') !~ '^[a-f0-9]{64}$' OR lifetime NOT BETWEEN 60 AND 86400
   OR jsonb_typeof(q->'tools') IS DISTINCT FROM 'array' THEN RETURN problem('invalid_grant'); END IF;
 IF exists(select from cluster where admin_hash=entry) OR exists(select from nodes where digest=entry)
  OR exists(select from projects where digest=entry) OR exists(select from delegations where digest=entry)
    THEN RETURN problem('conflict'); END IF;
 IF (select count(*) from delegations where computer=c.id and enabled)>=32 THEN RETURN problem('quota'); END IF;
 selected:=ARRAY(select distinct jsonb_array_elements_text(q->'tools'));
 IF cardinality(selected)=0 OR NOT selected <@ ARRAY['file.put','file.get','file.remove','file.list','input.read','report.create',
   'text.stats','text.search','asset.digest','media.thumbnail','media.preview','project.digest','system.info','agent.verify'] THEN RETURN problem('tool_denied'); END IF;
 INSERT INTO delegations(computer,revision,name,digest,tools,expires)
 VALUES(c.id,parent.revision,label,entry,selected,least(parent.expires,clock_timestamp()+lifetime*interval '1 second'))
 RETURNING * INTO item;
 PERFORM record_event(c.tenant,c.project,op,c.name,jsonb_build_object('access',label,'id',item.id,'tools',selected));
 RETURN jsonb_build_object('ok',true,'id',item.id,'expires',item.expires,'tools',selected);
END $$;
