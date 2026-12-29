-- Private controller state. Staging is never returned to a caller. Publishing
-- the drive manifest and the small project tree uses one workspace commit.
CREATE TABLE IF NOT EXISTS compute.drive_blocks(
 computer bigint NOT NULL REFERENCES compute.computers(id),
 seq bigint NOT NULL, pos int NOT NULL CHECK(pos>=0 AND pos%65536=0),
 content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 65536),
 PRIMARY KEY(computer,seq,pos)
);
CREATE OR REPLACE FUNCTION compute.drive_block(n nodes,q jsonb)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE
 c computers; off_bytes int:=(q->>'offset')::int; block bytea;
BEGIN
 SELECT * INTO c FROM computers WHERE id=(q->>'computer')::bigint AND node=n.name
    AND generation=(q->>'gen')::bigint AND verified=n.epoch AND cid=q->>'cid'
    AND state='ready' AND class='computer' AND owner_mode
    AND workspace_seq=(q->>'seq')::bigint AND storage_mib>0;
 IF NOT FOUND OR off_bytes IS NULL OR off_bytes<0 OR off_bytes%65536<>0 OR
    off_bytes>=c.storage_mib*1048576 THEN RETURN NULL; END IF;
 IF q->>'drive'='read' AND c.workspace_state='opening' AND off_bytes<c.drive_bytes THEN
   SELECT content INTO block FROM drive_blocks
     WHERE computer=c.id AND seq=c.drive_version AND pos=off_bytes;
   IF NOT FOUND THEN RETURN NULL; END IF;
   RETURN jsonb_build_object('offset',off_bytes,'data',replace(encode(block,'base64'),E'\n',''),
        'sha256',encode(sha256(block),'hex'));
 END IF;
 IF q->>'drive'='write' AND c.workspace_state IN ('saving','checkpoint')
    AND length(q#>>'{chunk,data}') BETWEEN 1 AND 87384 THEN
   block:=decode(q#>>'{chunk,data}','base64');
   IF octet_length(block) NOT BETWEEN 1 AND 65536 OR
       q#>>'{chunk,sha256}' IS DISTINCT FROM encode(sha256(block),'hex')
       OR off_bytes+octet_length(block)>c.storage_mib*1048576 THEN RETURN NULL; END IF;
   INSERT INTO drive_blocks(computer,seq,pos,content) VALUES(c.id,c.workspace_seq,off_bytes,block)
     ON CONFLICT(computer,seq,pos) DO NOTHING;
   IF NOT FOUND AND NOT EXISTS(SELECT FROM drive_blocks
      WHERE computer=c.id AND seq=c.workspace_seq AND pos=off_bytes AND content=block) THEN
     RETURN NULL;
   END IF;
   RETURN jsonb_build_object('received',off_bytes+octet_length(block));
 END IF;
 RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION compute.commit_drive(c computers, manifest jsonb)
 RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE
 bytes int:=(manifest->>'bytes')::int; hash text:=manifest->>'sha256';
BEGIN
 IF c.storage_mib=0 THEN RETURN true; END IF;
 IF bytes IS NULL OR bytes NOT BETWEEN 0 AND c.storage_mib*1048576 OR
    hash IS NULL OR hash !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
 -- Aligned unique offsets, exact length of the tail and part count exclude
 -- holes, extra blocks and truncation. The node checks the full digest on
 -- write and the guest checks it again before unpacking on a fresh mount.
 IF (SELECT count(*)<>(bytes+65535)/65536 OR coalesce(sum(octet_length(content)),0)<>bytes
     OR coalesce(bool_or(octet_length(content)<>least(65536,bytes-pos)),false)
     FROM drive_blocks WHERE computer=c.id AND seq=c.workspace_seq) THEN RETURN false; END IF;
 UPDATE computers SET drive_version=c.workspace_seq,drive_bytes=bytes,drive_hash=hash WHERE id=c.id;
 DELETE FROM drive_blocks WHERE computer=c.id AND seq<>c.workspace_seq;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION compute.drive_block(nodes,jsonb),compute.commit_drive(computers,jsonb) FROM PUBLIC;
