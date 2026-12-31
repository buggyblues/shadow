CREATE TABLE pool (id int PRIMARY KEY, slots int NOT NULL, draining boolean NOT NULL DEFAULT false);
INSERT INTO pool VALUES (1,4);
CREATE TABLE quota (tenant text PRIMARY KEY, slots int NOT NULL);
INSERT INTO quota VALUES ('a',2),('b',2);
CREATE TABLE env (
 tenant text REFERENCES quota, request int, project int CHECK (project IN (1,2)),
 note text, state text NOT NULL DEFAULT 'reserved', generation int NOT NULL DEFAULT 1,
 PRIMARY KEY (tenant,request)
);
CREATE TABLE usage_event (tenant text, request int, generation int,
 PRIMARY KEY (tenant,request,generation), FOREIGN KEY (tenant,request) REFERENCES env);
CREATE FUNCTION reserve(t text,k int,p int) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n pool; old_project int;
BEGIN
 SELECT * INTO STRICT n FROM pool WHERE id=1 FOR UPDATE;
 SELECT project INTO old_project FROM env WHERE tenant=t AND request=k;
 IF FOUND THEN RETURN CASE WHEN old_project=p THEN 'repeat' ELSE 'conflict' END; END IF;
 IF n.draining THEN RETURN 'drain'; END IF;
 IF (SELECT count(*) FROM env WHERE state <> 'deleted') >= n.slots THEN RETURN 'full'; END IF;
 IF (SELECT count(*) FROM env WHERE tenant=t AND state <> 'deleted') >=
    (SELECT slots FROM quota WHERE tenant=t) THEN RETURN 'quota'; END IF;
 INSERT INTO env(tenant,request,project) VALUES(t,k,p);
 RETURN 'ok';
END $$;
REVOKE EXECUTE ON FUNCTION reserve(text,int,int) FROM PUBLIC;
ALTER TABLE env ENABLE ROW LEVEL SECURITY;
ALTER TABLE env FORCE ROW LEVEL SECURITY;
CREATE ROLE pilot_a;
CREATE ROLE pilot_b;
GRANT SELECT,UPDATE(note) ON env TO pilot_a,pilot_b;
CREATE POLICY scoped ON env USING (current_user::text='pilot_'||tenant);

-- Require both controller sessions to be alive before starting the race.
CREATE TABLE barrier (worker text PRIMARY KEY);
CREATE FUNCTION wait_peer() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 FOR i IN 1..500 LOOP
  IF (SELECT count(*) FROM barrier)=2 THEN RETURN; END IF;
  PERFORM pg_sleep(0.01);
 END LOOP;
 RAISE EXCEPTION 'controller did not join';
END $$;
