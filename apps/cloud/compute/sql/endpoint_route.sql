CREATE OR REPLACE FUNCTION compute.endpoint_route(secret text,keyname text,domain_name text,mutating boolean,checking bigint)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE g projects;
BEGIN
 PERFORM require_service('nc_controller');
 SELECT p.* INTO g FROM live_endpoint(secret,'app',keyname,domain_name) e JOIN projects p USING(tenant,project)
    WHERE NOT mutating OR e.writable;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF checking IS NOT NULL THEN RETURN to_jsonb(g.revision=checking); END IF;
 RETURN route_target(g.digest,'app',keyname);
END $$;
CREATE OR REPLACE FUNCTION compute.endpoint_reply(secret text,keyname text,domain_name text,event_key text)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
 SELECT require_service('nc_controller');
 SELECT jsonb_build_object('id',j.id,'state',j.state,'reply',j.result->'reply','key',event_key)
 FROM live_endpoint(secret,'bot',keyname,domain_name) e JOIN jobs j USING(tenant,project)
 WHERE j.request_key='@'||encode(sha256(convert_to(jsonb_build_array(keyname,event_key,domain_name)::text,'UTF8')),'hex')
    AND j.endpoint_id IS NOT NULL AND j.tool='bot.turn'
$$;
CREATE OR REPLACE FUNCTION compute.close_endpoints() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE e record;
BEGIN
 FOR e IN SELECT id FROM endpoints WHERE tenant=NEW.tenant AND project=NEW.project AND kind=NEW.kind
     AND name=NEW.name AND enabled LOOP
    PERFORM end_endpoint(e.id,'endpoint.stopped');
 END LOOP;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER close_endpoints AFTER UPDATE OF state ON compute.releases FOR EACH ROW
 WHEN (NEW.state='stopped' AND OLD.state<>'stopped') EXECUTE FUNCTION compute.close_endpoints();
REVOKE ALL ON FUNCTION compute.endpoint_route(text,text,text,boolean,bigint),
 compute.endpoint_reply(text,text,text,text),compute.close_endpoints() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compute.endpoint_route(text,text,text,boolean,bigint),
 compute.endpoint_reply(text,text,text,text) TO nc_controller;
