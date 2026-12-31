-- A completed render is a project candidate. Project approval publishes the
-- local version; no external object, wallet or Studio commit is implied.
CREATE TABLE IF NOT EXISTS compute.artifacts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant text NOT NULL, project text NOT NULL, computer bigint NOT NULL,
  job bigint NOT NULL UNIQUE REFERENCES compute.jobs,
  attempt bigint NOT NULL, generation bigint NOT NULL,
  runtime text NOT NULL, image text NOT NULL, tool text NOT NULL, tool_version text NOT NULL,
  source jsonb NOT NULL, sha256 text NOT NULL, bytes int NOT NULL CHECK(bytes BETWEEN 1 AND 98304),
  content_type text NOT NULL, content bytea,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','removed')),
  version bigint, created timestamptz NOT NULL DEFAULT clock_timestamp(), reviewed timestamptz,
  reviewer_revision bigint,
  UNIQUE(tenant,project,version),
  CHECK((status IN ('pending','approved'))=(content IS NOT NULL)),
  FOREIGN KEY(tenant,project,computer) REFERENCES compute.computers(tenant,project,id)
);
CREATE INDEX IF NOT EXISTS artifacts_scope ON compute.artifacts(tenant,project,id);
CREATE INDEX IF NOT EXISTS artifacts_live ON compute.artifacts(tenant,project) WHERE content IS NOT NULL;

CREATE OR REPLACE FUNCTION compute.capture_preview(c computers,j jobs,ack jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 result jsonb:=ack#>'{reply,output}'; source assets; body bytea; checksum text; serial bigint;
BEGIN
 IF j.tool IS DISTINCT FROM 'media.preview' OR j.computer<>c.id OR j.asset_id IS NULL OR
    result->>'contentType' IS DISTINCT FROM 'image/jpeg' OR
    jsonb_typeof(result->'data') IS DISTINCT FROM 'string' OR length(result->>'data')>131072 OR
    coalesce(result->>'toolVersion','') !~ '^ffmpeg [A-Za-z0-9.+:~_-]{1,96}$' OR
    coalesce(ack->>'image','') !~ '^sha256:[a-f0-9]{64}$' THEN RETURN NULL; END IF;
 SELECT * INTO source FROM assets WHERE id=j.asset_id AND computer=c.id AND complete;
 IF NOT FOUND OR source.sha256 IS DISTINCT FROM j.input->>'sha256' THEN RETURN NULL; END IF;
 body:=decode(result->>'data','base64');
 checksum:=encode(sha256(body),'hex');
 IF octet_length(body) NOT BETWEEN 4 AND 98304 OR left(encode(substring(body from 1 for 3),'hex'),6)<>'ffd8ff'
    OR result->>'sha256' IS DISTINCT FROM checksum THEN RETURN NULL; END IF;
 INSERT INTO artifacts(tenant,project,computer,job,attempt,generation,runtime,image,tool,tool_version,
                        source,sha256,bytes,content_type,content)
 VALUES(c.tenant,c.project,c.id,j.id,j.dispatch,c.generation,c.runtime,ack->>'image',j.tool,result->>'toolVersion',
   jsonb_build_object('id',source.id,'name',source.name,'bytes',source.bytes,'sha256',source.sha256),
   checksum,octet_length(body),'image/jpeg',body) RETURNING id INTO serial;
 PERFORM record_event(c.tenant,c.project,'artifact.staged',serial::text,jsonb_build_object('job',j.id,'sha256',checksum));
 RETURN jsonb_build_object('artifact',serial,'sha256',checksum,'bytes',octet_length(body),'contentType','image/jpeg');
EXCEPTION WHEN data_exception THEN RETURN NULL;
END $$;

-- Return only the manifest unless the project explicitly requests the bytes.
CREATE OR REPLACE FUNCTION compute.artifact_request(q jsonb,g projects) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 op text:=q->>'op'; item artifacts; target text; next_version bigint;
BEGIN
 IF op='artifact.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(a)-'content' order by a.id) from
      (select * from artifacts where tenant=g.tenant and project=g.project and id>coalesce((q->>'after')::bigint,0)
       and (q->>'status' is null or status=q->>'status') order by id limit 100)a),'[]'));
 END IF;
 SELECT * INTO item FROM artifacts WHERE tenant=g.tenant AND project=g.project AND id=(q->>'id')::bigint;
 IF NOT FOUND THEN RETURN problem('not_found'); END IF;
 IF op='artifact.get' THEN RETURN to_jsonb(item)-'content'; END IF;
 IF q->>'sha256' IS DISTINCT FROM item.sha256 THEN RETURN problem('checksum_mismatch'); END IF;
 IF op='artifact.read' THEN
    IF item.content IS NULL THEN RETURN problem('deleted'); END IF;
    RETURN (to_jsonb(item)-'content')||jsonb_build_object('data',replace(encode(item.content,'base64'),E'\n',''));
 END IF;
 target:=CASE op WHEN 'artifact.approve' THEN 'approved' WHEN 'artifact.reject' THEN 'rejected'
                WHEN 'artifact.remove' THEN 'removed' END;
 IF target IS NULL THEN RETURN problem('denied'); END IF;
 IF target='removed' AND q->>'confirm' IS DISTINCT FROM item.id::text THEN RETURN problem('confirmation_required'); END IF;
 IF item.status=target THEN RETURN (to_jsonb(item)-'content')||jsonb_build_object('replayed',true); END IF;
 IF item.status IS DISTINCT FROM (CASE WHEN target='removed' THEN 'approved' ELSE 'pending' END)
    THEN RETURN problem('conflict'); END IF;
 IF target='approved' THEN
    SELECT coalesce(max(version),0)+1 INTO next_version FROM artifacts WHERE tenant=g.tenant AND project=g.project;
 END IF;
 UPDATE artifacts SET status=target,content=CASE WHEN target='approved' THEN content END,
   version=coalesce(next_version,version),reviewed=CASE WHEN target='removed' THEN reviewed ELSE clock_timestamp() END,
   reviewer_revision=CASE WHEN target='removed' THEN reviewer_revision ELSE g.revision END
   WHERE id=item.id RETURNING * INTO item;
 PERFORM record_event(g.tenant,g.project,op,item.id::text,
   jsonb_build_object('version',item.version,'revision',g.revision,'sha256',item.sha256));
 RETURN to_jsonb(item)-'content';
END $$;
