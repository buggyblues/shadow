-- A conversation lives inside one project and one principal. An agent's
-- delegated credential can never affect a project owner's conversation.
CREATE TABLE IF NOT EXISTS compute.bindings (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant text NOT NULL, project text NOT NULL, actor bigint NOT NULL,
    context text NOT NULL, computer bigint NOT NULL,
    created timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant,project,computer) REFERENCES compute.computers(tenant,project,id),
    UNIQUE(tenant,project,actor,context)
);
CREATE INDEX IF NOT EXISTS scoped_bindings ON compute.bindings(tenant,project,actor,id);
ALTER TABLE compute.jobs ADD COLUMN IF NOT EXISTS selection jsonb;

-- Called only after verifying the grant, its tool subset and its parent.
-- The writer holds the same transaction lock as admission and revocation.
CREATE OR REPLACE FUNCTION compute.select_target(q jsonb,g projects,child delegations,save boolean)
 RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 ctx text:=q->>'context'; explicit_name text:=q->>'computer'; tool_name text:=q->>'tool';
 principal bigint:=coalesce(child.id,0); b bindings; c computers;
 selected_by text; asset_required boolean;
BEGIN
 IF q->>'op'='computer.bindings' THEN
    RETURN jsonb_build_object('items',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM (
       SELECT v.id,v.context,m.name AS computer,m.preset,m.state,m.owner_mode,v.created
       FROM bindings v JOIN computers m ON m.id=v.computer
       WHERE v.tenant=g.tenant AND v.project=g.project AND v.actor=principal
         AND (child.id IS NULL OR m.id=child.computer) AND v.id>coalesce((q->>'after')::bigint,0)
       ORDER BY v.id LIMIT 100)x),'[]'::jsonb));
 END IF;
 IF NOT ident(ctx) THEN RETURN problem('invalid_context'); END IF;
 SELECT * INTO b FROM bindings WHERE tenant=g.tenant AND project=g.project AND actor=principal AND context=ctx;
 IF q->>'op'='computer.unbind' THEN
    IF b.id IS NULL THEN RETURN problem('not_found'); END IF;
    IF b.id IS DISTINCT FROM (q->>'id')::bigint THEN RETURN problem('stale_target'); END IF;
    IF EXISTS(SELECT FROM jobs z WHERE z.computer=b.computer AND z.selection->>'binding'=b.id::text
            AND z.state IN ('queued','running')) THEN RETURN problem('busy',500); END IF;
    DELETE FROM bindings WHERE id=b.id;
    PERFORM record_event(g.tenant,g.project,'computer.unbind',b.id::text);
    RETURN jsonb_build_object('ok',true);
 END IF;
 IF b.id IS NOT NULL OR explicit_name IS NOT NULL OR child.id IS NOT NULL THEN
   SELECT * INTO c FROM computers m
    WHERE m.tenant=g.tenant AND m.project=g.project AND m.class='computer'
     AND (child.id IS NULL OR m.id=child.computer)
     AND CASE WHEN b.id IS NOT NULL THEN m.id=b.computer
              WHEN explicit_name IS NOT NULL THEN m.name=explicit_name
              ELSE m.id=child.computer END;
   IF NOT FOUND THEN RETURN problem('not_found'); END IF;
   IF explicit_name<>c.name THEN RETURN problem('binding_conflict'); END IF;
   IF q->>'preset'<>c.preset THEN RETURN problem('preset_mismatch'); END IF;
   IF c.desired='deleted' THEN RETURN problem('deleted'); END IF;
   IF c.owner_mode THEN RETURN problem('human_control'); END IF;
   IF c.state<>'ready' OR c.desired<>'running' OR NOT EXISTS(
       SELECT FROM nodes h WHERE h.name=c.node AND h.enabled AND NOT h.draining AND h.epoch=c.verified
           AND h.beat>clock_timestamp()-interval '3 seconds') THEN RETURN problem('offline',1000); END IF;
   IF NOT tool_name=ANY(c.tools) THEN RETURN problem('tool_unavailable'); END IF;
   selected_by:=CASE WHEN b.id IS NOT NULL THEN 'bound' WHEN explicit_name IS NOT NULL THEN 'manual' ELSE 'grant' END;
 ELSE
   -- Route only to a running, granted environment. Never create, wake, charge,
   -- or use local files as a side effect of a recommendation.
   asset_required:=tool_name IN ('asset.digest','media.preview') OR (tool_name='media.thumbnail' AND q->'input'?'asset');
   SELECT m.* INTO c FROM computers m JOIN nodes h ON h.name=m.node
    WHERE m.tenant=g.tenant AND m.project=g.project AND m.class='computer' AND m.state='ready'
      AND m.desired='running' AND NOT m.owner_mode AND m.verified=h.epoch AND h.enabled AND NOT h.draining
      AND h.beat>clock_timestamp()-interval '3 seconds' AND tool_name=ANY(m.tools)
      AND (NOT q?'preset' OR q->>'preset'=m.preset)
      AND (NOT coalesce(asset_required,false) OR EXISTS(
         SELECT FROM assets a WHERE a.computer=m.id AND a.complete
              AND a.name=q#>>'{input,asset}' AND a.sha256=q#>>'{input,sha256}'))
      AND (tool_name NOT IN ('file.get','input.read','file.remove','text.stats','text.search') OR NOT (q->'input'?'name')
           OR m.files?(q#>>'{input,name}'))
    ORDER BY (SELECT count(*) FROM jobs z WHERE z.computer=m.id AND z.state IN ('queued','running')),
      CASE WHEN tool_name LIKE 'media.%' AND m.preset='media' THEN 0 ELSE 1 END,m.id
    LIMIT 1;
   IF NOT FOUND THEN RETURN problem('no_eligible_computer'); END IF;
   selected_by:='automatic';
 END IF;
 IF save AND b.id IS NULL THEN
    IF (SELECT count(*) FROM bindings WHERE tenant=g.tenant AND project=g.project AND actor=principal)>=256
       THEN RETURN problem('binding_quota'); END IF;
    INSERT INTO bindings(tenant,project,actor,context,computer) VALUES(g.tenant,g.project,principal,ctx,c.id)
        RETURNING * INTO b;
    PERFORM record_event(g.tenant,g.project,'computer.bind',b.id::text,jsonb_build_object('computer',c.name,'reason',selected_by));
 END IF;
 RETURN jsonb_build_object('context',ctx,'binding',b.id,'computer',c.name,'preset',c.preset,
                          'generation',c.generation,'reason',selected_by);
END $$;
REVOKE ALL ON FUNCTION compute.select_target(jsonb,projects,delegations,boolean) FROM PUBLIC;

-- Bounded, read-only view for a conversation. All rows and the choice see
-- one statement snapshot. Never load the workspace or enumerate other contexts.
CREATE OR REPLACE FUNCTION compute.picker(q jsonb,g projects,child delegations)
 RETURNS jsonb LANGUAGE sql STABLE AS $$
 WITH pinned AS (
   SELECT b.id,m.name,b.computer
     FROM bindings b JOIN computers m ON m.id=b.computer
    WHERE b.tenant=g.tenant AND b.project=g.project AND b.actor=coalesce(child.id,0)
      AND b.context=q->>'context' AND (child.id IS NULL OR b.computer=child.computer)
 ), visible AS (
   SELECT c.id,c.name,c.runtime,c.owner_mode AS held,
      coalesce(c.desired='running' AND c.state='ready' AND NOT c.owner_mode AND
        (q->>'tool')=ANY(c.tools) AND n.enabled AND NOT n.draining AND n.epoch=c.verified AND
        n.beat>statement_timestamp()-interval '3 seconds',false) AS ready,
      (SELECT count(*) FROM jobs j WHERE j.computer=c.id AND j.state='queued') AS queue,
      (SELECT count(*) FROM jobs j WHERE j.computer=c.id AND j.state IN ('queued','running')) AS load
   FROM computers c LEFT JOIN nodes n ON n.name=c.node
   WHERE c.tenant=g.tenant AND c.project=g.project AND c.class='computer' AND c.state<>'deleted'
     AND (child.id IS NULL OR child.computer=c.id)
     AND ((q->>'tool')=ANY(c.tools) OR EXISTS (SELECT FROM pinned p WHERE p.computer=c.id))
   ORDER BY c.id LIMIT 256
 )
 SELECT jsonb_build_object('tenant',g.tenant,'project',g.project,'access',child.name,
   'context',q->>'context','tool',q->>'tool','targets',coalesce((
     SELECT jsonb_agg(to_jsonb(v)-'id'-'load' ORDER BY v.id) FROM visible v),'[]'),
   'binding',(SELECT jsonb_build_object('id',p.id,'computer',p.name) FROM pinned p),
   'recommended',(SELECT v.name FROM visible v WHERE v.ready AND NOT EXISTS(SELECT FROM pinned)
     ORDER BY v.load,v.id LIMIT 1))
$$;
REVOKE ALL ON FUNCTION compute.picker(jsonb,projects,delegations) FROM PUBLIC;
