-- Immutable, bounded project assets. Storage is deliberately separate from
-- the small workspace JSON. Only one chunk crosses a request boundary.
CREATE TABLE IF NOT EXISTS compute.assets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  computer bigint NOT NULL REFERENCES compute.computers,
  name text NOT NULL, bytes int NOT NULL CHECK(bytes BETWEEN 1 AND 8388608),
  sha256 text NOT NULL, received int NOT NULL DEFAULT 0 CHECK(received>=0 AND received<=bytes),
  complete boolean NOT NULL DEFAULT false,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(computer,name)
);
CREATE TABLE IF NOT EXISTS compute.asset_chunks (
  asset bigint NOT NULL REFERENCES compute.assets ON DELETE CASCADE,
  pos int NOT NULL CHECK(pos>=0 AND pos%65536=0),
  content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 65536),
  PRIMARY KEY(asset,pos)
);
ALTER TABLE compute.jobs ADD COLUMN IF NOT EXISTS asset_id bigint;
CREATE INDEX IF NOT EXISTS live_asset_jobs ON compute.jobs(asset_id) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS partial_assets ON compute.assets(created) WHERE NOT complete;
CREATE OR REPLACE FUNCTION compute.chunk(asset_id bigint, at_pos int) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('offset',pos,'data',replace(encode(content,'base64'),E'\n',''),
      'sha256',encode(sha256(content),'hex')) FROM asset_chunks WHERE asset=asset_id AND pos=at_pos
$$;

CREATE OR REPLACE FUNCTION compute.assets_request(q jsonb, c computers) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
 op text:=q->>'op'; label text:=q->>'asset'; amt int:=(q->>'bytes')::int;
 at_pos int:=(q->>'offset')::int; expected text:=q->>'sha256'; block bytea;
 a assets; total text;
BEGIN
 IF op='asset.list' THEN
   RETURN jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(x) order by x.id) from assets x where computer=c.id),'[]'));
 END IF;
 IF NOT ident(label) THEN RETURN problem('invalid_asset'); END IF;
 SELECT * INTO a FROM assets WHERE computer=c.id AND name=label;
 IF op='asset.begin' THEN
   IF coalesce(amt,0) NOT BETWEEN 1 AND 8388608 OR coalesce(expected,'') !~ '^[a-f0-9]{64}$'
     THEN RETURN problem('invalid_asset'); END IF;
   IF a.id IS NOT NULL THEN
     IF a.sha256<>expected OR a.bytes<>amt THEN RETURN problem('conflict'); END IF;
     RETURN to_jsonb(a);
   END IF;
   IF (select count(*)>=32 OR coalesce(sum(bytes),0)+amt>16777216 from assets where computer=c.id)
      THEN RETURN problem('quota'); END IF;
   INSERT INTO assets(computer,name,bytes,sha256) VALUES(c.id,label,amt,expected) RETURNING * INTO a;
   PERFORM record_event(c.tenant,c.project,op,c.name,jsonb_build_object('id',a.id,'bytes',amt));
   RETURN to_jsonb(a);
 END IF;
 IF a.id IS NULL THEN RETURN problem('not_found'); END IF;
 IF op='asset.status' THEN RETURN to_jsonb(a); END IF;
 IF a.id IS DISTINCT FROM (q->>'upload')::bigint THEN RETURN problem('conflict'); END IF;
 IF op='asset.part' THEN
   IF at_pos IS NULL OR at_pos<0 OR at_pos>=a.bytes OR at_pos%65536<>0 OR at_pos>a.received
      THEN RETURN problem('offset_mismatch')||jsonb_build_object('received',a.received); END IF;
   IF jsonb_typeof(q->'data') IS DISTINCT FROM 'string' OR length(q->>'data')>87384
      THEN RETURN problem('invalid_chunk'); END IF;
   block:=decode(q->>'data','base64');
   IF octet_length(block)<>least(a.bytes-at_pos,65536) OR expected IS DISTINCT FROM encode(sha256(block),'hex')
     THEN RETURN problem('checksum_mismatch'); END IF;
   IF at_pos<a.received THEN
      IF NOT EXISTS(select from asset_chunks where asset=a.id and pos=at_pos and content=block)
         THEN RETURN problem('conflict'); END IF;
      RETURN to_jsonb(a)||jsonb_build_object('replayed',true);
   END IF;
   INSERT INTO asset_chunks VALUES(a.id,at_pos,block);
   UPDATE assets SET received=received+octet_length(block) WHERE id=a.id RETURNING * INTO a;
   RETURN to_jsonb(a);
 ELSIF op='asset.finish' THEN
   IF a.complete THEN RETURN to_jsonb(a); END IF;
   IF a.received<>a.bytes THEN RETURN problem('incomplete'); END IF;
   SELECT encode(sha256(string_agg(content,''::bytea order by pos)),'hex') INTO total FROM asset_chunks WHERE asset=a.id;
   IF a.sha256 IS DISTINCT FROM total THEN RETURN problem('checksum_mismatch'); END IF;
   UPDATE assets SET complete=true WHERE id=a.id RETURNING * INTO a;
   PERFORM record_event(c.tenant,c.project,op,c.name,jsonb_build_object('id',a.id));
   RETURN to_jsonb(a);
 ELSIF op='asset.read' THEN
   IF NOT a.complete THEN RETURN problem('incomplete'); END IF;
   RETURN coalesce(chunk(a.id,at_pos),problem('offset_mismatch'));
 ELSIF op='asset.delete' THEN
   IF q->>'confirm' IS DISTINCT FROM label THEN RETURN problem('confirmation_required'); END IF;
   IF EXISTS(select from jobs where asset_id=a.id and state IN ('queued','running')) THEN RETURN problem('busy',500); END IF;
   DELETE FROM assets WHERE id=a.id;
   PERFORM record_event(c.tenant,c.project,op,c.name,jsonb_build_object('id',a.id));
   RETURN jsonb_build_object('ok',true);
 END IF;
 RETURN problem('denied');
END $$;
