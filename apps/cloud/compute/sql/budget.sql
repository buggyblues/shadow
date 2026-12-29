-- Monthly approval exposure, in integer millionths. This is a guard for
-- resource commitments, not usage metering. Empty scope applies to the tenant.
CREATE TABLE IF NOT EXISTS compute.budget_caps (
  tenant text NOT NULL REFERENCES compute.tenants(name),
  scope text NOT NULL, version int NOT NULL CHECK(version>0),
  currency text, cap bigint CHECK(cap BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY(tenant,scope),
  CHECK ((cap IS NULL)=(currency IS NULL) AND (currency IS NULL OR currency ~ '^[A-Z]{3}$'))
);

-- An allocation keeps its quoted price. Closing it never refunds the current
-- month's peak. The open row continues into the next period without a cron job.
CREATE TABLE IF NOT EXISTS compute.budget_lines (
  tenant text NOT NULL, project text NOT NULL, unit bigint NOT NULL REFERENCES compute.computers(id),
  revision int NOT NULL, currency text, micros bigint CHECK(micros>=0), offer_version int,
  opened timestamptz NOT NULL, closed timestamptz,
  PRIMARY KEY(unit,revision),
  CHECK ((micros IS NULL)=(currency IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS budget_one_open ON compute.budget_lines(unit) WHERE closed IS NULL;
CREATE INDEX IF NOT EXISTS budget_period ON compute.budget_lines(tenant,closed,project);
-- Pre-existing allocations have no approved price. Never reconstruct one.
INSERT INTO compute.budget_lines(tenant,project,unit,revision,opened)
  SELECT tenant,project,id,config_version,clock_timestamp() FROM compute.computers c
   WHERE state<>'deleted' AND NOT EXISTS(SELECT FROM compute.budget_lines l WHERE l.unit=c.id);

CREATE OR REPLACE FUNCTION compute.monthly_estimate(card jsonb,cpu int,mem int,disk int)
 RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
 SELECT ((card#>>'{rates,vcpu}')::bigint*cpu*1024+
          ((card#>>'{rates,memoryGib}')::bigint*mem+
           (card#>>'{rates,storageGib}')::bigint*disk)*1000+512000)/1024000
$$;

CREATE OR REPLACE FUNCTION compute.close_commitment() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,compute,pg_temp AS $$
BEGIN
 UPDATE budget_lines SET closed=clock_timestamp() WHERE unit=NEW.id AND closed IS NULL;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER close_commitment AFTER UPDATE OF state ON compute.computers
  FOR EACH ROW WHEN (NEW.state='deleted' AND OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION compute.close_commitment();

CREATE OR REPLACE FUNCTION compute.record_commitment(c computers,card jsonb)
 RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 UPDATE budget_lines SET closed=clock_timestamp() WHERE unit=c.id AND closed IS NULL;
 INSERT INTO budget_lines(tenant,project,unit,revision,currency,micros,offer_version,opened)
 VALUES(c.tenant,c.project,c.id,c.config_version,card#>>'{rates,currency}',
        monthly_estimate(card,c.cpu,c.mem,c.storage_mib),(card->>'version')::int,clock_timestamp());
END $$;

-- Only comparable amounts can be combined. Include live, stopped, pending
-- removal and this month's retired allocations. Repricing a unit counts once.
CREATE OR REPLACE FUNCTION compute.budget_totals(t text,p text,code text,stamp timestamptz,previous bigint)
 RETURNS TABLE(held bigint,active bigint,prior bigint,unpriced bigint,foreign_units bigint)
 LANGUAGE sql STABLE AS $$
 WITH lines AS (
    SELECT unit,max(micros) FILTER(WHERE currency=code) AS peak,
      max(micros) FILTER(WHERE currency=code AND closed IS NULL) AS current_price,
      bool_or(currency IS NULL AND closed IS NULL) AS missing,
      bool_or(currency IS NOT NULL AND currency IS DISTINCT FROM code) AS other
    FROM compute.budget_lines WHERE tenant=t AND (p='' OR project=p)
      AND (closed IS NULL OR closed>=(date_trunc('month',stamp AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))
    GROUP BY unit
 )
 SELECT coalesce(sum(peak),0)::bigint,coalesce(sum(current_price),0)::bigint,
     coalesce(max(peak) FILTER(WHERE unit=previous),0),
     count(*) FILTER(WHERE missing),count(*) FILTER(WHERE other)
 FROM lines
$$;

CREATE OR REPLACE FUNCTION compute.budget_view(t text,p text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE rule budget_caps; code text; summary record; stamp timestamptz:=clock_timestamp();
BEGIN
 SELECT * INTO rule FROM budget_caps WHERE tenant=t AND scope=p;
 code:=coalesce(rule.currency,(SELECT offer#>>'{rates,currency}' FROM cluster));
 SELECT * INTO summary FROM budget_totals(t,p,code,stamp,NULL);
 RETURN jsonb_build_object('tenant',t,'project',nullif(p,''),'version',coalesce(rule.version,0),
   'period',to_char(stamp AT TIME ZONE 'UTC','YYYY-MM'),'currency',code,
   'limitMicros',rule.cap,'committedMicros',CASE WHEN code IS NOT NULL THEN summary.held END,
   'activeMicros',CASE WHEN code IS NOT NULL THEN summary.active END,
   'availableMicros',rule.cap-summary.held,
   'unpricedActive',summary.unpriced,'otherCurrencyUnits',summary.foreign_units);
END $$;

-- Caller already holds the writer lock. Reads of the active budget and all
-- reservations share a transaction with placement, binding and idempotence.
CREATE OR REPLACE FUNCTION compute.check_commitment(t text,p text,previous bigint,card jsonb,amount bigint)
 RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE rule budget_caps; summary record;
BEGIN
 FOR rule IN SELECT * FROM budget_caps WHERE tenant=t AND scope IN ('',p) AND cap IS NOT NULL
     ORDER BY scope DESC LOOP
   IF amount IS NULL OR rule.currency IS DISTINCT FROM card#>>'{rates,currency}' THEN RETURN problem('budget_currency'); END IF;
   SELECT * INTO summary FROM budget_totals(t,rule.scope,rule.currency,clock_timestamp(),previous);
   IF summary.foreign_units>0 OR summary.unpriced>0 THEN RETURN problem('budget_currency'); END IF;
   IF summary.held+greatest(0,amount-summary.prior)>rule.cap THEN
     RETURN problem(CASE WHEN rule.scope='' THEN 'tenant_spend_limit' ELSE 'project_spend_limit' END);
   END IF;
 END LOOP;
 RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION compute.manage_budget(q jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 op text:=q->>'op'; t text:=q->>'tenant'; p text:=coalesce(q->>'project','');
 current_version int; code text; bound bigint; summary record;
BEGIN
 IF NOT ident(t) OR NOT EXISTS(SELECT FROM tenants WHERE name=t)
    OR (p<>'' AND NOT EXISTS(SELECT FROM projects WHERE tenant=t AND project=p)) THEN RETURN problem('not_found'); END IF;
 IF op='budget.get' THEN RETURN budget_view(t,p); END IF;
 SELECT version INTO current_version FROM budget_caps WHERE tenant=t AND scope=p;
 IF (q->>'version')::int IS DISTINCT FROM coalesce(current_version,0) THEN RETURN problem('stale_version'); END IF;
 IF op='budget.set' THEN
    code:=q->>'currency';
    IF code IS NULL OR code IS DISTINCT FROM (SELECT offer#>>'{rates,currency}' FROM cluster)
       THEN RETURN problem('budget_currency'); END IF;
    bound:=(q->>'limitMicros')::bigint;
    IF bound IS NULL OR bound NOT BETWEEN 0 AND 9007199254740991 THEN RETURN problem('invalid_request'); END IF;
    SELECT * INTO summary FROM budget_totals(t,p,code,clock_timestamp(),NULL);
    IF summary.unpriced>0 OR summary.foreign_units>0 THEN RETURN problem('budget_currency'); END IF;
    IF summary.held>bound THEN RETURN problem('budget_below_committed'); END IF;
 ELSIF op='budget.clear' THEN
    IF current_version IS NULL OR q->>'confirm' IS DISTINCT FROM coalesce(nullif(p,''),t)
       THEN RETURN problem('confirmation_required'); END IF;
 ELSE RETURN problem('denied');
 END IF;
 INSERT INTO budget_caps(tenant,scope,version,currency,cap)
 VALUES(t,p,coalesce(current_version,0)+1,code,bound)
 ON CONFLICT(tenant,scope) DO UPDATE SET version=excluded.version,currency=excluded.currency,cap=excluded.cap;
 PERFORM record_event(t,nullif(p,''),op,coalesce(nullif(p,''),t),jsonb_build_object(
   'currency',code,'limitMicros',bound,'version',coalesce(current_version,0)+1));
 RETURN budget_view(t,p);
END $$;
