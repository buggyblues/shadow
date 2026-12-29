-- One node can advertise several approved native executors for the same
-- model. Drivers appear in Studio. Other pinned builds are rollout-only.
CREATE OR REPLACE FUNCTION workload_targets_v2(text)
RETURNS TABLE ("computerId" uuid, label text, revision integer, release jsonb,
 model text, "activeBots" integer, "computerAccess" boolean)
LANGUAGE sql SECURITY INVOKER SET search_path FROM CURRENT AS $$
  WITH reserved AS (
    SELECT l.daemon,false AS computer,h.cpu,h.memory_mib,h.disk_mib
    FROM cloud_harness_leases l JOIN cloud_hostings h ON h.id=l.hosting_id
    WHERE l.expires_at>statement_timestamp()
    UNION ALL
    SELECT daemon,true,cpu,memory_mib,disk_mib FROM cloud_workstations
    WHERE expires_at>statement_timestamp()
    UNION ALL
    SELECT daemon,false,cpu,memory_mib,disk_mib FROM cloud_compute_allocations
    WHERE expires_at>statement_timestamp()
  ), used AS (
    SELECT daemon,COUNT(*) FILTER (WHERE computer) AS slots,
           SUM(cpu) AS cpu,SUM(memory_mib) AS memory_mib,SUM(disk_mib) AS disk_mib
    FROM reserved GROUP BY daemon
  ), available AS (
    SELECT n.daemon,n.slots-COALESCE(u.slots,0) AS slots,n.cpu-COALESCE(u.cpu,0) AS cpu,
           n.memory_mib-COALESCE(u.memory_mib,0) AS memory_mib,
           n.disk_mib-COALESCE(u.disk_mib,0) AS disk_mib
    FROM cloud_access_nodes n LEFT JOIN used u ON u.daemon=n.daemon
    WHERE n.expires_at>clock_timestamp() AND n.slots>0 AND n.users_allowed @> jsonb_build_array($1::text)
  )
  SELECT c.id AS "computerId", w.name AS label,w.revision,
         n.release,n.model,
         (SELECT COUNT(*)::integer FROM cloud_studio_hostings s
          WHERE s.computer_id=c.id AND s.user_id=c.user_id AND s.revoked_at IS NULL) AS "activeBots",
         EXISTS (
           SELECT 1 FROM available a WHERE
             (m.token IS NULL AND (
                (m.phase='stopped' AND m.desired IN ('stopped','sleeping')) OR
                (m.desired='running' AND m.phase IN ('starting','failed'))
              ) AND a.slots>0 AND a.cpu>=m.cpu AND a.memory_mib>=m.memory_mib AND a.disk_mib>=m.disk_mib)
             OR
             (m.desired='running' AND m.phase IN ('ready','starting') AND m.daemon=a.daemon
              AND m.token IS NOT NULL AND m.epoch=m.generation AND m.expires_at>clock_timestamp()
              AND a.slots>=0 AND a.cpu>=0 AND a.memory_mib>=0 AND a.disk_mib>=0)
         ) AS "computerAccess"
  FROM cloud_computers c
  LEFT JOIN cloud_workstations m ON m.computer_id=c.id
  CROSS JOIN LATERAL (
    SELECT name,revision FROM sandbox_snapshots
    WHERE user_id=c.user_id AND workspace_id=c.workspace_id ORDER BY revision DESC LIMIT 1
  ) w
  CROSS JOIN LATERAL (
    SELECT DISTINCT ON (candidate,studio->>'model') candidate AS release,studio->>'model' AS model
    FROM cloud_harness_nodes
    CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(studio->'release') ||
       COALESCE(studio->'rollouts','[]'::jsonb)) candidate
    WHERE expires_at>clock_timestamp() AND slots>0 AND cpu>=1 AND memory_mib>=1536 AND disk_mib>=512
      AND studio->'users' ? $1::text
      AND (candidate=studio->'release' OR studio->'drivers' ? (candidate->>'releaseId'))
      AND candidate->>'harnessId' IN ('ninoid-opencode','ninoid-codex','ninoid-claude')
    ORDER BY candidate,studio->>'model',daemon
  ) n
  WHERE c.user_id::text=$1 AND c.destroyed_at IS NULL
    AND c.hosting_id IS NULL AND NOT c.agent_enabled
$$;
--> statement-breakpoint
-- A previously published offer can outlive a project grant. Recheck at
-- issuance and renewal while the supervisor reconciles its cached offers.
CREATE FUNCTION native_authorized_v1(workload uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF to_regclass(format('%I.application_subjects_v1',current_schema())) IS NULL OR
     to_regclass(format('%I.studio_service_access_v1',current_schema())) IS NULL
     THEN RETURN false; END IF;
  RETURN EXISTS(
    SELECT FROM cloud_studio_hostings s
    JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
    JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=s.user_id
    JOIN studio_service_access_v1 p ON p.project_key=s.project_id AND p.actor_id=s.user_id::text
    JOIN application_subjects_v1 a ON a.resource_id=s.project_id AND a.subject_id=s.bot_id
      AND a.actor_id=p.actor_id
    WHERE s.hosting_id=workload AND s.revoked_at IS NULL AND p.role IN ('owner','editor')
      AND c.destroyed_at IS NULL AND NOT c.agent_enabled
  );
END $$;
--> statement-breakpoint
CREATE FUNCTION native_lease_guard_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT native_authorized_v1(NEW.hosting_id) THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER native_lease_guard BEFORE INSERT OR UPDATE OF token,daemon,expires_at,studio_credential_hash
 ON cloud_harness_leases FOR EACH ROW WHEN(NEW.studio_credential_hash IS NOT NULL)
 EXECUTE FUNCTION native_lease_guard_v1();
--> statement-breakpoint
CREATE OR REPLACE VIEW workload_status_v1 WITH (security_invoker=true) AS
 SELECT s.project_id AS resource_id,s.bot_id AS subject_id,s.user_id::text AS actor_id,
        s.model,h.name,r.release->>'harnessVersion' AS version,h.revision,
        CASE WHEN h.desired IN ('running','draining') AND lease.live
             THEN l.studio_credential_hash END AS credential_hash,
        CASE WHEN h.desired='running' AND h.phase='ready' AND h.observed_generation=h.generation
                  AND h.observed_revision=h.revision AND h.heartbeat_at>clock_timestamp()-interval '30 seconds'
                  AND lease.live THEN 'ready'
             WHEN h.desired='running' AND h.phase='starting' THEN 'loading'
             ELSE 'offline' END AS status,r.release->>'harnessId' AS harness_id
 FROM cloud_studio_hostings s
 JOIN cloud_computers c ON c.id=s.computer_id AND c.user_id=s.user_id
 JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=c.user_id
 JOIN cloud_hosting_revisions r ON r.hosting_id=h.id AND r.revision=h.revision
 LEFT JOIN cloud_harness_leases l ON l.hosting_id=h.id AND l.daemon=h.daemon
 LEFT JOIN cloud_harness_nodes n ON n.daemon=l.daemon
 CROSS JOIN LATERAL (SELECT l.studio_credential_hash IS NOT NULL AND l.expires_at>clock_timestamp()
      AND n.expires_at>clock_timestamp() AND n.slots>0
      AND n.cpu>=h.cpu AND n.memory_mib>=h.memory_mib AND n.disk_mib>=h.disk_mib
      AND n.studio->'users' ? s.user_id::text AND native_authorized_v1(s.hosting_id)
      AND n.studio->>'model'=s.model AND (n.studio->'release'=r.release OR n.studio->'rollouts' @> jsonb_build_array(r.release))
      AND n.offers->>(h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId'))=l.identity AS live) lease
 WHERE s.revoked_at IS NULL AND c.destroyed_at IS NULL AND NOT c.agent_enabled;
--> statement-breakpoint
-- Private deployment prices. Activate a new row instead of repricing history.
-- The operator must opt in. These are internal credits, never wallet debits.
CREATE TABLE cloud_native_prices (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  model text NOT NULL CHECK (model ~ '^openai/[A-Za-z0-9][A-Za-z0-9_.-]{0,112}$'),
  active boolean NOT NULL DEFAULT true,
  -- One fixed Studio slot (one vCPU, 1536 MiB RAM, 512 MiB state).
  slot_micros_hour integer NOT NULL CHECK (slot_micros_hour BETWEEN 0 AND 1000000000),
  input_micros integer NOT NULL CHECK(input_micros BETWEEN 0 AND 1000000),
  output_micros integer NOT NULL CHECK(output_micros BETWEEN 0 AND 1000000),
  max_tokens integer NOT NULL CHECK(max_tokens BETWEEN 128 AND 1048576),
  model_budget_micros bigint NOT NULL CHECK(model_budget_micros BETWEEN 1 AND 9007199254740991)
);
--> statement-breakpoint
CREATE UNIQUE INDEX cloud_native_price_active ON cloud_native_prices(model) WHERE active;
--> statement-breakpoint
CREATE TABLE cloud_native_intervals (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  hosting_id uuid NOT NULL REFERENCES cloud_hostings(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  price_id bigint NOT NULL REFERENCES cloud_native_prices,
  slot_micros_hour integer NOT NULL,
  started timestamptz NOT NULL,
  covered_until timestamptz NOT NULL,
  closed timestamptz,
  CHECK(covered_until>=started AND (closed IS NULL OR closed BETWEEN started AND covered_until))
);
--> statement-breakpoint
CREATE UNIQUE INDEX cloud_native_active_slot ON cloud_native_intervals(hosting_id) WHERE closed IS NULL;
--> statement-breakpoint
CREATE INDEX cloud_native_history ON cloud_native_intervals(hosting_id, id);
--> statement-breakpoint
-- Renewals extend one interval. Expiry, replacement, withdrawal and deletion
-- cap it at the last covered instant. No lease token goes into the ledger.
CREATE FUNCTION native_slot_v1() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE t timestamptz:=clock_timestamp();
BEGIN
  IF TG_OP='UPDATE' AND NEW.token=OLD.token AND NEW.daemon=OLD.daemon
      AND NEW.studio_credential_hash IS NOT DISTINCT FROM OLD.studio_credential_hash
      AND OLD.expires_at>t THEN
    UPDATE cloud_native_intervals SET covered_until=GREATEST(started,NEW.expires_at)
      WHERE hosting_id=NEW.hosting_id AND closed IS NULL;
    IF FOUND THEN RETURN NULL; END IF;
  END IF;
  IF TG_OP<>'INSERT' THEN
    UPDATE cloud_native_intervals SET closed=GREATEST(started,LEAST(t,covered_until))
      WHERE hosting_id=OLD.hosting_id AND closed IS NULL;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.studio_credential_hash IS NOT NULL AND NEW.expires_at>t THEN
    INSERT INTO cloud_native_intervals(hosting_id,revision,price_id,slot_micros_hour,started,covered_until)
    SELECT h.id,h.revision,p.id,p.slot_micros_hour,t,NEW.expires_at FROM cloud_hostings h
      JOIN cloud_studio_hostings s ON s.hosting_id=h.id AND s.user_id=h.user_id
      JOIN cloud_native_prices p ON p.active AND p.model=s.model
      WHERE h.id=NEW.hosting_id AND s.revoked_at IS NULL AND h.desired='running';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER native_slot AFTER INSERT OR UPDATE OF token,daemon,expires_at,studio_credential_hash OR DELETE
 ON cloud_harness_leases FOR EACH ROW EXECUTE FUNCTION native_slot_v1();
--> statement-breakpoint
CREATE FUNCTION native_slot_close_v1() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE cloud_native_intervals SET closed=GREATEST(started,LEAST(NEW.revoked_at,covered_until))
    WHERE hosting_id=NEW.hosting_id AND closed IS NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER native_slot_close AFTER UPDATE OF revoked_at ON cloud_studio_hostings
 FOR EACH ROW WHEN(NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION native_slot_close_v1();
--> statement-breakpoint
CREATE TABLE cloud_native_requests (
  request_id uuid PRIMARY KEY,
  hosting_id uuid NOT NULL REFERENCES cloud_hostings(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  operation_id text NOT NULL,
  generation integer NOT NULL,
  price_id bigint NOT NULL REFERENCES cloud_native_prices,
  input_micros integer NOT NULL,
  output_micros integer NOT NULL,
  max_tokens integer NOT NULL,
  reserved_micros bigint NOT NULL,
  started timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome text NOT NULL DEFAULT 'pending' CHECK(outcome IN ('pending','settled','limited','unknown','rejected')),
  finished timestamptz,
  input_tokens integer,
  output_tokens integer,
  cost_micros bigint GENERATED ALWAYS AS (
    input_tokens::bigint*input_micros + output_tokens::bigint*output_micros
  ) STORED,
  CHECK ((outcome='pending')=(finished IS NULL)),
  CHECK ((outcome IN ('settled','limited'))=(input_tokens IS NOT NULL AND output_tokens IS NOT NULL)),
  CHECK ((input_tokens IS NULL)=(output_tokens IS NULL)),
  CHECK (input_tokens>=0 AND output_tokens>=0 AND input_tokens::bigint+output_tokens<=max_tokens)
);
--> statement-breakpoint
CREATE INDEX cloud_native_request_history ON cloud_native_requests(hosting_id,started);
--> statement-breakpoint
CREATE INDEX cloud_native_open_turn ON cloud_native_requests(hosting_id,operation_id)
  WHERE outcome IN ('pending','unknown');
--> statement-breakpoint
-- Studio owns membership, Bot identity, messages and live model claims.
-- Functions are resolved after Studio installs its projections. A missing
-- projection fails closed. The gateway receives EXECUTE only.
CREATE FUNCTION native_claim_v1(credential text, model_id text, operation text, claim text, epoch integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE result uuid;
BEGIN
  SELECT s.hosting_id INTO result
    FROM workload_status_v1 w
    JOIN cloud_studio_hostings s ON w.resource_id=s.project_id AND w.subject_id=s.bot_id
    JOIN studio_service_access_v1 p ON p.project_key=w.resource_id AND p.actor_id=w.actor_id
    JOIN application_subjects_v1 a ON a.resource_id=w.resource_id AND a.subject_id=w.subject_id AND a.actor_id=w.actor_id
    JOIN application_model_claims_v1 t ON t.resource_id=w.resource_id AND t.subject_id=w.subject_id
    JOIN studio_service_access_v1 sender ON sender.project_key=w.resource_id AND sender.actor_id=t.actor_id
    WHERE w.credential_hash=credential AND w.model=model_id AND p.role IN ('owner','editor')
      AND sender.role IN ('owner','editor') AND t.operation_id::text=operation
      AND t.claim_id::text=claim AND t.generation=epoch;
  RETURN result;
END $$;
--> statement-breakpoint
-- Reserve the largest possible model response for this context window.
-- Ambiguous deliveries hold their reservation. Do not reissue on timeout.
CREATE FUNCTION native_reserve_v1(credential text, model_id text, operation text, claim text,
    epoch integer, request_key text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE host uuid; price cloud_native_prices; amount bigint; spent numeric; rev integer;
BEGIN
  host:=native_claim_v1(credential,model_id,operation,claim,epoch);
  IF host IS NULL THEN RETURN -1; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('native-usage/'||host::text,0));
  IF native_claim_v1(credential,model_id,operation,claim,epoch) IS DISTINCT FROM host THEN RETURN -1; END IF;
  IF EXISTS(SELECT 1 FROM cloud_native_requests WHERE request_id=request_key::uuid) THEN RETURN -2; END IF;
  SELECT * INTO price FROM cloud_native_prices WHERE active AND model=model_id;
  IF NOT FOUND THEN RETURN -3; END IF;
  SELECT revision INTO rev FROM cloud_hostings WHERE id=host;
  amount:=GREATEST(price.input_micros,price.output_micros)::bigint*price.max_tokens;
  SELECT COALESCE(sum(CASE WHEN outcome='rejected' THEN 0 ELSE COALESCE(cost_micros,reserved_micros) END),0)
    INTO spent FROM cloud_native_requests WHERE hosting_id=host
      AND started>=date_trunc('month',clock_timestamp(),'UTC');
  IF spent+amount>price.model_budget_micros THEN RETURN -4; END IF;
  -- The native CLI may transparently retry with a fresh request UUID. Never
  -- forward a second call on a turn whose previous outcome is still unknown.
  -- Successful tool loops and unrelated turns are unaffected.
  IF EXISTS(SELECT FROM cloud_native_requests WHERE hosting_id=host AND operation_id=operation
            AND outcome IN ('pending','unknown')) THEN RETURN -2; END IF;
  INSERT INTO cloud_native_requests(request_id,hosting_id,revision,operation_id,generation,
    price_id,input_micros,output_micros,max_tokens,reserved_micros)
    VALUES(request_key::uuid,host,rev,operation,epoch,price.id,price.input_micros,price.output_micros,price.max_tokens,amount)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN -2; END IF;
  RETURN price.max_tokens;
END $$;
--> statement-breakpoint
-- Revalidate at settlement in the UPDATE itself. An expired or withdrawn
-- claim keeps its hold for reconciliation and cannot release a response.
CREATE FUNCTION native_finish_v1(request_key text, result text, n_input integer, n_output integer,
    credential text, claim text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE changed boolean;
BEGIN
  IF result IS NULL OR result NOT IN ('settled','limited','unknown','rejected') OR
    (result IN ('settled','limited') AND (n_input IS NULL OR n_output IS NULL OR n_input<0 OR n_output<0
       OR n_input::bigint+n_output=0)) OR
    (result NOT IN ('settled','limited') AND (n_input IS NOT NULL OR n_output IS NOT NULL)) THEN RETURN false; END IF;
  WITH decision AS MATERIALIZED (
    SELECT r.request_id, CASE WHEN result IN ('settled','limited') AND
      native_claim_v1(credential,p.model,r.operation_id,claim,r.generation) IS DISTINCT FROM r.hosting_id
        THEN 'unknown' ELSE result END AS status
    FROM cloud_native_requests r JOIN cloud_native_prices p ON p.id=r.price_id
    WHERE r.request_id=request_key::uuid AND r.outcome='pending'
      AND (result NOT IN ('settled','limited') OR n_input::bigint+n_output<=r.max_tokens)
    FOR UPDATE OF r
  )
  UPDATE cloud_native_requests r SET outcome=d.status,
      input_tokens=CASE WHEN d.status IN ('settled','limited') THEN n_input END,
      output_tokens=CASE WHEN d.status IN ('settled','limited') THEN n_output END,finished=clock_timestamp()
    FROM decision d WHERE d.request_id=r.request_id AND r.outcome='pending'
    RETURNING d.status=result INTO changed;
  RETURN COALESCE(changed,false);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION native_claim_v1(text,text,text,text,integer),
  native_reserve_v1(text,text,text,text,integer,text),native_finish_v1(text,text,integer,integer,text,text) FROM PUBLIC;
--> statement-breakpoint
-- Only the trusted installation schema and system objects are searchable.
-- Naming pg_temp explicitly last prevents shadowing the application relations.
DO $$
DECLARE schema_name text:=current_schema();
BEGIN
  -- Invoker functions called by the view and triggers use the installation
  -- schema as current_schema(). List pg_temp last, never before real tables.
  EXECUTE format('ALTER FUNCTION native_authorized_v1(uuid) SET search_path=%I,pg_temp',schema_name);
  EXECUTE format('ALTER FUNCTION native_lease_guard_v1() SET search_path=%I,pg_temp',schema_name);
  EXECUTE format('ALTER FUNCTION native_slot_v1() SET search_path=%I,pg_temp',schema_name);
  EXECUTE format('ALTER FUNCTION native_slot_close_v1() SET search_path=%I,pg_temp',schema_name);
  EXECUTE format('ALTER FUNCTION native_claim_v1(text,text,text,text,integer) SET search_path=pg_catalog,%I,pg_temp',schema_name);
  EXECUTE format('ALTER FUNCTION native_reserve_v1(text,text,text,text,integer,text) SET search_path=pg_catalog,%I,pg_temp',schema_name);
  EXECUTE format('ALTER FUNCTION native_finish_v1(text,text,integer,integer,text,text) SET search_path=pg_catalog,%I,pg_temp',schema_name);
END $$;
