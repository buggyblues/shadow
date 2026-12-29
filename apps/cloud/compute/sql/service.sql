-- One live term per role on the single authoritative PostgreSQL writer.
-- A read or write transaction takes KEY SHARE on the term it observed.
-- Renewal does not change a key. Handoff takes UPDATE and therefore waits
-- for old transactions to finish before the new service can operate.
CREATE TABLE IF NOT EXISTS compute.service_terms (
    role_name text PRIMARY KEY CHECK(role_name IN ('nc_controller','nc_scheduler')),
    term bigint NOT NULL DEFAULT 0 CHECK (term>=0),
    owner_pid integer,
    owner_start timestamptz,
    expires timestamptz NOT NULL DEFAULT '-infinity'
);
INSERT INTO compute.service_terms(role_name) VALUES ('nc_controller'),('nc_scheduler')
 ON CONFLICT DO NOTHING;

-- A managed writer must remain synchronous, including on connections
-- opened before a reload. Without the pin, local standalone mode applies.
CREATE OR REPLACE FUNCTION compute.check_writer() RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE expected text:=current_setting('ninoid.expected_cluster',true);
 expected_peer text:=current_setting('ninoid.expected_peer',true);
BEGIN
 IF (expected IS NOT NULL OR expected_peer IS NOT NULL)
    AND compute.database_ready(expected,expected_peer) IS NOT TRUE THEN
   RAISE EXCEPTION 'inactive compute writer' USING ERRCODE='55000';
 END IF;
END $$;

CREATE OR REPLACE FUNCTION compute.claim_service() RETURNS bigint
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE slot service_terms; current_start timestamptz;
BEGIN
 PERFORM check_writer();
 SELECT * INTO STRICT slot FROM service_terms WHERE role_name=session_user::text;
 -- Do not lock out ordinary traffic when a second candidate is waiting.
 IF slot.expires>clock_timestamp() AND EXISTS(SELECT FROM pg_stat_activity
          WHERE pid=slot.owner_pid AND backend_start=slot.owner_start) THEN
   RETURN NULL;
 END IF;
 SELECT * INTO STRICT slot FROM service_terms WHERE role_name=session_user::text FOR UPDATE;
 -- Do not use a statistics snapshot from before a concurrent handoff.
 PERFORM pg_stat_clear_snapshot();
 IF slot.expires>clock_timestamp() AND EXISTS(SELECT FROM pg_stat_activity
          WHERE pid=slot.owner_pid AND backend_start=slot.owner_start) THEN
   RETURN NULL;
 END IF;
 SELECT backend_start INTO STRICT current_start FROM pg_stat_activity WHERE pid=pg_backend_pid();
 UPDATE service_terms SET term=term+1,owner_pid=pg_backend_pid(),owner_start=current_start,
         expires=clock_timestamp()+interval '4 seconds'
   WHERE role_name=session_user::text RETURNING term INTO slot.term;
 RETURN slot.term;
END $$;

CREATE OR REPLACE FUNCTION compute.renew_service(expected bigint) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
BEGIN
 PERFORM check_writer();
 UPDATE service_terms SET expires=clock_timestamp()+interval '4 seconds'
   WHERE role_name=session_user::text AND term=expected AND owner_pid=pg_backend_pid()
     AND expires>clock_timestamp();
 RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION compute.require_service(expected text) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE slot service_terms;
BEGIN
 PERFORM check_writer();
 SELECT * INTO STRICT slot FROM service_terms WHERE role_name=expected FOR KEY SHARE;
 IF expected IS DISTINCT FROM session_user::text OR slot.term<=0
    OR slot.term::text IS DISTINCT FROM current_setting('ninoid.service_term',true)
    OR slot.expires<=clock_timestamp() THEN
   RAISE EXCEPTION 'inactive compute service' USING ERRCODE='55000';
 END IF;
END $$;
GRANT EXECUTE ON FUNCTION compute.claim_service(),compute.renew_service(bigint),
 compute.require_service(text) TO nc_controller,nc_scheduler;
