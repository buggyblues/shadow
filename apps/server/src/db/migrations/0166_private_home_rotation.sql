-- Cloud workstations lock this single row for share during private restore/save.
-- The maintenance role needs EXECUTE on the two functions only.
CREATE TABLE cloud_private_home_policy(
  singleton boolean PRIMARY KEY CHECK (singleton),
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
REVOKE ALL ON cloud_private_home_policy FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION private_home_headers_v1(old_id text)
RETURNS TABLE(machine text,owner_id text,workspace text,checkpoint text,wrapped bytea,cipher_digest text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM 1 FROM cloud_private_home_policy WHERE singleton AND fingerprint=old_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'inactive home key'; END IF;
  -- Block concurrent consent/deletion for these rows. A newly enabled desktop
  -- must take the policy lock before it can load credentials.
  PERFORM 1 FROM cloud_workstations w JOIN cloud_computers c ON c.id=w.computer_id
    WHERE c.destroyed_at IS NULL AND (w.retain_home IS TRUE OR w.home_checkpoint IS NOT NULL)
    ORDER BY w.computer_id FOR UPDATE OF c,w NOWAIT;
  IF EXISTS(SELECT FROM cloud_workstations w JOIN cloud_computers c ON c.id=w.computer_id
      WHERE c.destroyed_at IS NULL AND w.retain_home IS TRUE
        AND (w.desired='running' OR w.token IS NOT NULL OR w.phase NOT IN ('stopped','failed')))
    THEN RAISE EXCEPTION 'private desktop still active'; END IF;
  IF EXISTS(SELECT FROM cloud_workstations w JOIN cloud_computers c ON c.id=w.computer_id
      LEFT JOIN cloud_computer_private_homes h ON h.computer_id=w.computer_id
      WHERE c.destroyed_at IS NULL AND (
        (w.home_checkpoint IS NULL) <> (h.sealed IS NULL)
        OR (h.sealed IS NOT NULL AND (w.retain_home IS NOT TRUE OR octet_length(h.sealed)<=92
          OR substring(h.sealed FROM 1 FOR 4)<>decode('4e504833','hex')))))
    THEN RAISE EXCEPTION 'inconsistent or legacy checkpoint'; END IF;
  RETURN QUERY
    SELECT c.id::text,c.user_id::text,c.workspace_id::text,w.home_checkpoint::text,
           substring(h.sealed FROM 5 FOR 60),encode(sha256(substring(h.sealed FROM 65)),'hex')
    FROM cloud_computer_private_homes h JOIN cloud_workstations w USING(computer_id)
      JOIN cloud_computers c ON c.id=w.computer_id
    WHERE c.destroyed_at IS NULL ORDER BY c.id FOR UPDATE OF h NOWAIT;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION private_home_headers_v1(text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION private_home_rewrap_v1(old_id text,new_id text,changes jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE expected integer; updated integer;
BEGIN
  IF new_id IS NULL OR new_id=old_id OR new_id !~ '^[0-9a-f]{64}$'
    OR jsonb_typeof(changes) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid rotation'; END IF;
  SELECT count(*) INTO expected FROM private_home_headers_v1(old_id);
  IF jsonb_array_length(changes)<>expected THEN RAISE EXCEPTION 'incomplete rotation'; END IF;
  UPDATE cloud_computer_private_homes h
    SET sealed=overlay(h.sealed PLACING decode(r.wrapper,'hex') FROM 5 FOR 60)
    FROM jsonb_to_recordset(changes) r(id uuid,anchor uuid,wrapper text),cloud_workstations w
    WHERE h.computer_id=r.id AND w.computer_id=r.id AND w.home_checkpoint=r.anchor
      AND r.wrapper ~ '^[0-9a-f]{120}$'
      AND decode(r.wrapper,'hex')<>substring(h.sealed FROM 5 FOR 60);
  GET DIAGNOSTICS updated=ROW_COUNT;
  IF updated<>expected THEN RAISE EXCEPTION 'stale private checkpoint'; END IF;
  UPDATE cloud_private_home_policy SET fingerprint=new_id WHERE singleton AND fingerprint=old_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'inactive home key'; END IF;
  RETURN updated;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION private_home_rewrap_v1(text,text,jsonb) FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION private_home_headers_v1(text) SET search_path=pg_catalog,%I,pg_temp',current_schema());
  EXECUTE format('ALTER FUNCTION private_home_rewrap_v1(text,text,jsonb) SET search_path=pg_catalog,%I,pg_temp',current_schema());
END $$;
