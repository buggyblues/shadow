CREATE TABLE grants (digest text PRIMARY KEY, tenant int NOT NULL, project int NOT NULL,
 enabled boolean NOT NULL DEFAULT true, UNIQUE(tenant,project));
CREATE TABLE machine (id int PRIMARY KEY, secret text NOT NULL, epoch bigint NOT NULL DEFAULT 0,
 beat timestamptz, cpu int DEFAULT 0, mem int DEFAULT 0, draining boolean NOT NULL DEFAULT false);
CREATE TABLE work (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant int NOT NULL, project int NOT NULL, key int NOT NULL, cpu int NOT NULL, mem int NOT NULL,
 verified bigint, state text NOT NULL DEFAULT 'reserved', cid text, admitted timestamptz DEFAULT clock_timestamp(),
 UNIQUE(tenant,project,key), FOREIGN KEY(tenant,project) REFERENCES grants(tenant,project));
CREATE TABLE meter (id bigint PRIMARY KEY REFERENCES work, started timestamptz DEFAULT clock_timestamp(), stopped timestamptz);

-- Serialize this small pool only. Node capacity is clamped by controller policy.
CREATE FUNCTION decide(d text,t int,p int,k int,action text,c int,m int)
 RETURNS text LANGUAGE plpgsql AS $$
DECLARE n machine; w work; tc int; tm int; ac int; am int;
BEGIN
 IF NOT EXISTS (SELECT FROM grants WHERE digest=d AND tenant=t AND project=p AND enabled FOR SHARE)
 THEN RETURN 'denied'; END IF;
 IF k<0 OR c NOT BETWEEN 100 AND 200 OR m NOT BETWEEN 48 AND 96 THEN RETURN 'invalid'; END IF;
 SELECT * INTO STRICT n FROM machine WHERE id=1 FOR UPDATE;
 SELECT * INTO w FROM work WHERE tenant=t AND project=p AND key=k;
 IF FOUND THEN
   IF action='drop' AND w.state NOT IN ('deleted','deleting') THEN
     UPDATE work SET state='deleting' WHERE id=w.id; RETURN 'deleting';
   END IF;
   IF action='create' AND (w.cpu<>c OR w.mem<>m) THEN RETURN 'conflict'; END IF;
   RETURN w.state;
 END IF;
 IF action<>'create' THEN RETURN 'missing'; END IF;
 IF n.draining OR n.beat IS NULL OR n.beat < clock_timestamp()-interval '1500 milliseconds'
 THEN RETURN 'offline'; END IF;
 SELECT coalesce(sum(cpu) FILTER (WHERE tenant=t),0),coalesce(sum(mem) FILTER (WHERE tenant=t),0),
 coalesce(sum(cpu),0),coalesce(sum(mem),0) INTO tc,tm,ac,am FROM work WHERE state<>'deleted';
 IF tc+c>200 OR tm+m>96 THEN RETURN 'quota'; END IF;
 IF ac+c>n.cpu OR am+m>n.mem THEN RETURN 'full'; END IF;
 INSERT INTO work(tenant,project,key,cpu,mem) VALUES(t,p,k,c,m);
 RETURN 'accepted';
END $$;
CREATE FUNCTION report(e bigint,i bigint,s text,container text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM machine WHERE id=1 AND epoch=e FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF s='ready' THEN
   UPDATE work SET state='ready',cid=container,verified=e WHERE id=i AND state IN ('ready','reserved') AND (cid IS NULL OR cid=container);
   IF FOUND THEN INSERT INTO meter(id) VALUES(i) ON CONFLICT DO NOTHING; END IF;
 ELSIF s='deleted' THEN
   UPDATE work SET state='deleted' WHERE id=i AND state='deleting';
   IF FOUND THEN UPDATE meter SET stopped=clock_timestamp() WHERE id=i; END IF;
 END IF;
 RETURN true;
END $$;
CREATE ROLE lab_schedule LOGIN;
CREATE ROLE lab_control LOGIN;
ALTER FUNCTION decide(text,int,int,int,text,int,int) SECURITY DEFINER;
ALTER FUNCTION decide(text,int,int,int,text,int,int) SET search_path=pg_catalog,public,pg_temp;
ALTER FUNCTION report(bigint,bigint,text,text) SECURITY DEFINER;
ALTER FUNCTION report(bigint,bigint,text,text) SET search_path=pg_catalog,public,pg_temp;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT EXECUTE ON FUNCTION decide(text,int,int,int,text,int,int) TO lab_schedule;
GRANT EXECUTE ON FUNCTION report(bigint,bigint,text,text) TO lab_control;
GRANT SELECT,UPDATE ON machine TO lab_control;
GRANT SELECT ON work TO lab_control;
