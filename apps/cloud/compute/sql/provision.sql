-- Per-project, short-lived proposals. No conversation text, credentials,
-- node identity, arbitrary code or user-supplied price is accepted here.
CREATE TABLE IF NOT EXISTS compute.proposals (
    ticket text PRIMARY KEY, tenant text NOT NULL, project text NOT NULL,
    revision bigint NOT NULL, context text NOT NULL, expires timestamptz NOT NULL,
    summary jsonb NOT NULL, spec jsonb, offer jsonb, approval jsonb, receipt jsonb,
    FOREIGN KEY(tenant,project) REFERENCES compute.projects(tenant,project)
);
CREATE INDEX IF NOT EXISTS pending_proposals ON compute.proposals(tenant,project,context)
    WHERE receipt IS NULL;
CREATE INDEX IF NOT EXISTS proposal_expiry ON compute.proposals(expires);

ALTER TABLE compute.proposals ADD COLUMN IF NOT EXISTS budget_versions jsonb;
CREATE OR REPLACE FUNCTION compute.budget_versions(t text,p text) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT coalesce(jsonb_object_agg(scope,version),'{}'::jsonb) FROM budget_caps WHERE tenant=t AND scope IN ('',p)
$$;

-- Called after project authorization under the same writer lock as creation
-- and revocation. Capture a binding and a computer in the same transaction.
CREATE OR REPLACE FUNCTION compute.provision(q jsonb,g projects)
 RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 who text:=g.tenant; scope text:=g.project; ctx text:=q->>'context';
 req jsonb; target jsonb; details jsonb; ticket_id text;
 row_plan proposals; current_binding bindings; machine computers;
 spec jsonb:=q->'_create'; estimate jsonb:=q->'_quote'; result jsonb;
 deadline timestamptz; facts jsonb; terms jsonb; now_price bigint;
BEGIN
 IF NOT ident(ctx) THEN RETURN problem('invalid_context'); END IF;
 IF q->>'op'='computer.plan' THEN
   req:=jsonb_build_object('op','computer.select','tool','system.info','preset',q->>'_preset','context',ctx);
   target:=select_target(req,g,NULL::delegations,false);
   IF target ? 'error' AND target->>'error'<>'no_eligible_computer' THEN RETURN target; END IF;
   ticket_id:=replace(gen_random_uuid()::text,'-','');
   deadline:=least(clock_timestamp()+interval '120 seconds',g.expires);
   details:=jsonb_build_object('proposal',ticket_id,'context',ctx,'purpose',q->>'purpose',
            'os','linux','preset',q->>'_preset','expires',deadline);
   IF target ? 'error' THEN
     IF spec IS NULL OR estimate IS NULL THEN RETURN problem('no_eligible_node',1000); END IF;
     IF (SELECT offer FROM cluster) IS DISTINCT FROM estimate->'offer' THEN RETURN problem('stale_offer'); END IF;
     IF spec->>'op' IS DISTINCT FROM 'computer.create' OR spec->>'preset' IS DISTINCT FROM q->>'_preset'
         OR spec->>'os' IS DISTINCT FROM 'linux' THEN RETURN problem('invalid_request'); END IF;
     details:=details||jsonb_build_object('action','create','computer',spec->'computer','runtime',spec->'runtime',
       'cpu',spec->'cpu','mem',spec->'mem','storageMiB',spec->'storageMiB','generation',NULL,'binding',NULL,
       'region',spec->'region','offerVersion',spec->'offerVersion','currency',estimate#>'{offer,rates,currency}',
       'monthlyMicros',estimate->'monthlyMicros');
     IF (estimate->>'monthlyMicros')::bigint IS DISTINCT FROM monthly_estimate(estimate->'offer',
          (spec->>'cpu')::int,(spec->>'mem')::int,(spec->>'storageMiB')::int)
       THEN RETURN problem('stale_offer'); END IF;
     IF estimate->>'monthlyMicros' IS NOT NULL THEN
       details:=details||jsonb_build_object('projectBudget',budget_view(who,scope));
     END IF;
   ELSE
     spec:=NULL; estimate:=NULL;
     SELECT * INTO STRICT machine FROM computers WHERE tenant=who AND project=scope AND name=target->>'computer';
     details:=details||jsonb_build_object('action','reuse','computer',machine.name,'runtime',machine.runtime,
       'cpu',machine.cpu,'mem',machine.mem,'storageMiB',machine.storage_mib,'generation',machine.generation,
       'binding',target->'binding','region',(SELECT offer->>'region' FROM cluster),'offerVersion',NULL,
       'currency',NULL,'monthlyMicros',NULL);
   END IF;
   DELETE FROM proposals WHERE ticket IN (SELECT p.ticket FROM proposals p WHERE p.expires<=clock_timestamp()
     ORDER BY p.expires LIMIT 64);
   DELETE FROM proposals WHERE tenant=who AND project=scope AND context=ctx AND receipt IS NULL;
   IF (SELECT count(*) FROM proposals WHERE tenant=who AND project=scope AND receipt IS NULL)>=32
     THEN RETURN problem('proposal_quota'); END IF;
   INSERT INTO proposals(ticket,tenant,project,revision,context,expires,summary,spec,offer,budget_versions)
     VALUES(ticket_id,who,scope,g.revision,ctx,deadline,details,spec,estimate->'offer',budget_versions(who,scope));
   RETURN details;
 END IF;
 IF q->>'op'<>'computer.approve' THEN RETURN problem('denied'); END IF;
 SELECT * INTO row_plan FROM proposals WHERE ticket=q->>'proposal' AND tenant=who
    AND project=scope AND revision=g.revision AND context=ctx;
 IF NOT FOUND THEN RETURN problem('not_found'); END IF;
 details:=row_plan.summary;
 IF row_plan.expires<=clock_timestamp() THEN RETURN problem('stale_proposal'); END IF;
 IF q->>'confirm' IS DISTINCT FROM details->>'computer' THEN RETURN problem('confirmation_required'); END IF;
 SELECT * INTO current_binding FROM bindings WHERE tenant=who AND project=scope AND actor=0 AND context=ctx;
 IF row_plan.receipt IS NOT NULL THEN
    IF q IS DISTINCT FROM row_plan.approval THEN RETURN problem('conflict'); END IF;
    IF current_binding.id IS DISTINCT FROM (row_plan.receipt->>'binding')::bigint THEN RETURN problem('stale_target'); END IF;
    RETURN row_plan.receipt||jsonb_build_object('replayed',true);
 END IF;
 IF current_binding.id IS DISTINCT FROM (details->>'binding')::bigint THEN RETURN problem('stale_target'); END IF;
 IF current_binding.id IS NULL AND (SELECT count(*) FROM bindings WHERE tenant=who AND project=scope AND actor=0)>=256
    THEN RETURN problem('binding_quota'); END IF;
 req:=jsonb_build_object('op','computer.select','tool','system.info','context',ctx,'preset',details->'preset');
 IF details->>'action'='reuse' THEN
    IF q ?| ARRAY['maxMonthlyMicros','currency','acceptUnpriced'] THEN RETURN problem('invalid_request'); END IF;
    target:=select_target(req||jsonb_build_object('computer',details->'computer'),g,NULL::delegations,false);
    IF target ? 'error' THEN RETURN target; END IF;
    IF target->'generation' IS DISTINCT FROM details->'generation'
       OR (SELECT offer->'region' FROM cluster) IS DISTINCT FROM details->'region'
      THEN RETURN problem('stale_target'); END IF;
    SELECT * INTO STRICT machine FROM computers WHERE tenant=who AND project=scope AND name=target->>'computer';
    IF machine.cpu<>(details->>'cpu')::int OR machine.mem<>(details->>'mem')::int
       OR machine.storage_mib<>(details->>'storageMiB')::int OR machine.runtime<>details->>'runtime'
      THEN RETURN problem('stale_target'); END IF;
 ELSE
    IF row_plan.budget_versions IS DISTINCT FROM budget_versions(who,scope) THEN RETURN problem('stale_proposal'); END IF;
    spec:=row_plan.spec;
    IF (SELECT offer FROM cluster) IS DISTINCT FROM row_plan.offer THEN RETURN problem('stale_offer'); END IF;
    now_price:=(details->>'monthlyMicros')::bigint;
    IF now_price IS NULL THEN
       IF q->'acceptUnpriced' IS DISTINCT FROM 'true'::jsonb OR q ?| ARRAY['currency','maxMonthlyMicros']
          THEN RETURN problem('unpriced'); END IF;
    ELSIF q->>'currency' IS DISTINCT FROM details->>'currency' OR q?'acceptUnpriced'
       OR coalesce((q->>'maxMonthlyMicros')::bigint,-1)<now_price THEN RETURN problem('price_limit'); END IF;
    -- Another user may have provisioned a suitable machine since the quote.
    -- Never switch targets or create a duplicate under an old confirmation.
    target:=select_target(req,g,NULL::delegations,false);
    IF target->>'error' IS DISTINCT FROM 'no_eligible_computer' OR EXISTS(
      SELECT FROM computers WHERE tenant=who AND project=scope AND name=details->>'computer')
       THEN RETURN problem('stale_target'); END IF;
    facts:=route_request(g.digest,'{"op":"computer.options"}'::jsonb,false);
    IF facts?'error' THEN RETURN facts; END IF;
    IF (facts->>'paused')::boolean OR (facts->>'remaining')::int<=0 OR NOT EXISTS(
        SELECT FROM jsonb_array_elements(facts->'offers') o WHERE o->>'runtime'=spec->>'runtime'
          AND (o->'features') @> (spec->'_requires')
          AND (o->>'free_cpu')::int>=(spec->>'cpu')::int AND (o->>'free_mem')::int>=(spec->>'mem')::int
        ) THEN RETURN problem('no_eligible_node',1000); END IF;
    result:=route_request(g.digest,spec,false);
    IF result ? 'error' THEN RETURN result; END IF;
    SELECT * INTO STRICT machine FROM computers WHERE id=(result->>'id')::bigint AND tenant=who AND project=scope;
 END IF;
 IF current_binding.id IS NULL THEN
    INSERT INTO bindings(tenant,project,actor,context,computer) VALUES(who,scope,0,ctx,machine.id)
      RETURNING * INTO current_binding;
    PERFORM record_event(who,scope,'computer.bind',current_binding.id::text,
        jsonb_build_object('computer',machine.name,'reason','approval'));
 END IF;
 result:=jsonb_build_object('action',details->'action','context',ctx,'computer',machine.name,
           'binding',current_binding.id,'replayed',false);
 terms:=jsonb_build_object('action',details->'action','purpose',details->'purpose','runtime',details->'runtime',
           'offerVersion',details->'offerVersion','monthlyMicros',details->'monthlyMicros','currency',details->'currency',
           'maxMonthlyMicros',q->'maxMonthlyMicros','acceptUnpriced',q->'acceptUnpriced');
 IF details ? 'projectBudget' THEN
    result:=result||jsonb_build_object('projectBudget',budget_view(who,scope));
 END IF;
 PERFORM record_event(who,scope,'computer.approve',machine.name,terms);
 UPDATE proposals SET receipt=result,approval=q,expires=clock_timestamp()+interval '24 hours',spec=NULL
    WHERE ticket=row_plan.ticket;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION compute.provision(jsonb,projects) FROM PUBLIC;
