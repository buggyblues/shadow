-- Controller binds identity and epoch to the WSS session; the node can never
-- select a different tenant, computer generation or action through a receipt.
CREATE OR REPLACE FUNCTION compute.exchange(secret text,q jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
DECLARE
 n nodes; c computers; j jobs; disk_spec jsonb; ack jsonb; output jsonb; item jsonb; items jsonb:='[]';
 reuse_home boolean; changed boolean; due timestamptz; schedule_status jsonb; usage_status jsonb;
 receipts bigint[]:='{}';
 blocks jsonb:='[]'; fetch_req jsonb; payload jsonb;
 typ text; mutation jsonb; e bigint; requested text[]; file_key text;
BEGIN
 PERFORM require_service('nc_controller');
 PERFORM pg_advisory_xact_lock(20261226,2);
 SELECT * INTO n FROM nodes WHERE digest=secret AND enabled;
 IF NOT FOUND OR q->>'version' IS DISTINCT FROM '1' THEN RETURN problem('node_denied'); END IF;
 IF q->>'op'='register' THEN
    requested:=ARRAY(select jsonb_array_elements_text(q->'runtimes'));
    IF cardinality(requested)=0 OR NOT requested <@ n.runtimes OR q->>'node' IS DISTINCT FROM n.name
      OR q->>'driver' NOT IN ('native','p7-lab') THEN RETURN problem('capability_denied'); END IF;
    IF n.owner IS NULL AND 'runc'=ANY(requested) AND q->>'driver'<>'p7-lab'
        THEN RETURN problem('dedicated_node_required'); END IF;
    IF NOT ARRAY(select jsonb_array_elements_text(q->'features')) <@
       ARRAY['files','static','terminal','desktop','ffmpeg','python','javascript','drive','ssh','blender','local-disk','app-env']
       THEN RETURN problem('capability_denied'); END IF;
    IF q->'features' @> '["local-disk"]'::jsonb AND (n.owner IS NULL OR n.owner IS DISTINCT FROM q->>'diskTenant'
         OR requested<>ARRAY['runc'] OR q->>'driver'<>'native') THEN RETURN problem('dedicated_node_required'); END IF;
    disk_spec:=nullif(q->'diskPool','null'::jsonb);
    IF disk_spec IS NOT NULL THEN
       IF NOT coalesce(q->'features' @> '["local-disk"]'::jsonb,false) OR jsonb_typeof(disk_spec)<>'object'
         OR coalesce(disk_spec->>'id','') !~ '^[0-9a-f]{32}$'
         OR coalesce(disk_spec->>'slots','') !~ '^[1-9][0-9]{0,2}$'
         OR coalesce(disk_spec->>'mib','') !~ '^[1-9][0-9]{0,7}$'
         OR coalesce(disk_spec->>'inodes','') !~ '^[1-9][0-9]{0,8}$' THEN RETURN problem('capability_denied'); END IF;
       IF (disk_spec->>'slots')::int>128 OR (disk_spec->>'mib')::int NOT BETWEEN 32 AND 16777216
         OR (disk_spec->>'inodes')::int NOT BETWEEN 256 AND 100000000 OR disk_spec<>jsonb_build_object(
           'id',disk_spec->>'id','slots',(disk_spec->>'slots')::int,'mib',(disk_spec->>'mib')::int,
           'inodes',(disk_spec->>'inodes')::int)
         THEN RETURN problem('capability_denied'); END IF;
       IF EXISTS(SELECT FROM nodes z WHERE z.name<>n.name AND z.disk_pool->>'id'=disk_spec->>'id')
         THEN RETURN problem('disk_in_use'); END IF;
    END IF;
    IF EXISTS(SELECT FROM computers WHERE disk_node=n.name AND state<>'deleted') AND
        (NOT coalesce(q->'features' @> '["local-disk"]'::jsonb,false) OR n.disk_pool IS DISTINCT FROM disk_spec)
       THEN RETURN problem('disk_in_use'); END IF;
    IF EXISTS(SELECT FROM computers WHERE move_node=n.name)
        AND n.guest_image IS DISTINCT FROM q->>'guestImage' THEN RETURN problem('move_in_progress'); END IF;
    UPDATE nodes SET guest_image=CASE WHEN q->>'guestImage' ~ '^sha256:[a-f0-9]{64}$' THEN q->>'guestImage' END,
       disk_pool=disk_spec,epoch=epoch+1,beat=null,offered=requested,driver=q->>'driver',
       features=ARRAY(select jsonb_array_elements_text(q->'features')),
       host_cpu=least(cpu,greatest((q->>'cpu')::int,0)),host_mem=least(mem,greatest((q->>'mem')::int,0)),
       host_slots=least(128,greatest((q->>'slots')::int,0))
       WHERE name=n.name RETURNING epoch INTO e;
    PERFORM record_event(NULL,NULL,'node.register',n.name,jsonb_build_object('epoch',e,'driver',q->>'driver'));
    RETURN jsonb_build_object('epoch',e,'version',1);
 END IF;
 IF q->>'op' IS DISTINCT FROM 'beat' OR (q->>'epoch')::bigint IS DISTINCT FROM n.epoch THEN RETURN problem('stale_epoch'); END IF;
 UPDATE nodes SET beat=clock_timestamp() WHERE name=n.name;
 IF n.driver='native' AND jsonb_array_length(q->'samples')>0 THEN
   INSERT INTO samples(computer,generation,epoch,sampled,cpu_milli,memory_bytes,processes,interval_ms)
   SELECT DISTINCT ON(m.id) m.id,m.generation,n.epoch,clock_timestamp(),v."cpuMilli",v."memoryBytes",v.processes,v."intervalMs"
     FROM jsonb_to_recordset(q->'samples') AS v(computer bigint,gen bigint,cid text,"cpuMilli" int,"memoryBytes" bigint,processes int,"intervalMs" int)
     JOIN computers m ON m.id=v.computer AND m.generation=v.gen AND m.cid=v.cid
     WHERE m.state='ready' AND m.class='computer' AND m.node=n.name AND m.verified=n.epoch
       AND v."intervalMs" BETWEEN 500 AND 4000 AND v."memoryBytes" BETWEEN 0 AND 8589934592
       AND v."cpuMilli" BETWEEN 0 AND 1000000 AND v.processes BETWEEN 0 AND 100000
   ON CONFLICT(computer) DO UPDATE SET generation=excluded.generation,epoch=excluded.epoch,sampled=excluded.sampled,
     cpu_milli=excluded.cpu_milli,memory_bytes=excluded.memory_bytes,processes=excluded.processes,interval_ms=excluded.interval_ms;
 END IF;
 FOR ack IN SELECT jsonb_array_elements(q->'acks') LOOP
    SELECT * INTO c FROM computers WHERE node=n.name AND id=(ack->>'computer')::bigint AND generation=(ack->>'gen')::bigint;
    CONTINUE WHEN NOT FOUND;
    typ:=ack->>'kind';
    IF typ='removed' AND c.state='removing' THEN
      IF c.move_node IS NOT NULL AND (c.cid IS NULL OR ack->>'removedCid' IS DISTINCT FROM c.cid)
        THEN CONTINUE; END IF;
      -- A release ACK can race a subsequent delete command on the same generation.
      IF c.disk_key IS NOT NULL AND c.desired='deleted' AND ack->'diskRemoved' IS DISTINCT FROM 'true'::jsonb
         THEN CONTINUE; END IF;
      DELETE FROM samples WHERE computer=c.id;
      UPDATE intervals SET stopped=clock_timestamp() WHERE computer=c.id AND generation=c.generation AND stopped IS NULL;
      UPDATE computers SET state=CASE WHEN desired='running' THEN 'pending' ELSE desired END,
        node=null,verified=null,cid=null,tools='{}',touched=clock_timestamp(),
        disk_slot=CASE WHEN desired='deleted' THEN NULL ELSE disk_slot END,
        disk_node=CASE WHEN desired='deleted' THEN NULL ELSE disk_node END,
        disk_key=CASE WHEN desired='deleted' THEN NULL ELSE disk_key END,
        home_service=null,disk_initialized=disk_initialized AND desired<>'deleted' WHERE id=c.id;
      IF c.move_node IS NOT NULL THEN
        PERFORM record_event(c.tenant,c.project,'fleet.detached',c.id::text,
            jsonb_build_object('generation',c.generation,'destination',c.move_node));
      END IF;
      PERFORM record_event(c.tenant,c.project,'computer.removed',c.name);
    ELSIF typ='workspace' AND c.state='ready' AND c.verified=n.epoch AND c.owner_mode AND c.cid=ack->>'cid'
          AND c.workspace_seq=(ack#>>'{result,seq}')::bigint THEN
       due:=CASE WHEN c.storage_mib>0 AND c.autosave_seconds>0 THEN
                  clock_timestamp()+make_interval(secs=>c.autosave_seconds) END;
       IF c.workspace_state='opening' AND ack#>>'{result,ok}'='true' THEN
          UPDATE computers SET workspace_state='live',issue=null,autosave_due=due,autosaving=false WHERE id=c.id;
          PERFORM record_event(c.tenant,c.project,'session.ready',c.name);
       ELSIF c.workspace_state IN ('saving','checkpoint') THEN
          payload:=ack#>'{result,files}';
          IF ack#>>'{result,ok}' IS DISTINCT FROM 'true' THEN
            DELETE FROM drive_blocks WHERE computer=c.id AND seq<>c.drive_version;
            UPDATE computers SET workspace_state='live',autosaving=false,autosave_due=due,issue=coalesce(left(ack#>>'{result,error}',64),'save_failed') WHERE id=c.id;
            PERFORM record_event(c.tenant,c.project,'session.save_failed',c.name);
          ELSE
            IF jsonb_typeof(payload) IS DISTINCT FROM 'object' OR
             (select count(*)>96 OR coalesce(sum(length(value)),0)>262144 OR coalesce(bool_or(length(value)>131072
                  OR octet_length(key)>192 OR key ~ '(^/|(^|/)\.{1,2}(/|$)|//|/$|:|[[:cntrl:]])' OR position(chr(92) in key)>0
                  OR value IS NULL OR length(key)=0 OR replace(encode(decode(value,'base64'),'base64'),E'\n','')<>value),false)
                from jsonb_each_text(payload)) OR exists(select from jsonb_each(payload) where jsonb_typeof(value)<>'string')
              THEN RETURN problem('bad_workspace'); END IF;
            -- Unchanged automatic saves reference only this computer's last
            -- committed version. Missing or partial uploads cannot replace it.
            reuse_home:=c.autosaving AND c.storage_mib>0 AND c.drive_version>0
              AND c.drive_hash IS NOT NULL AND c.drive_hash IS NOT DISTINCT FROM ack#>>'{result,drive,sha256}'
              AND c.drive_bytes IS NOT DISTINCT FROM (ack#>>'{result,drive,bytes}')::int;
            IF NOT reuse_home AND NOT commit_drive(c,ack#>'{result,drive}') THEN
              DELETE FROM drive_blocks WHERE computer=c.id AND seq<>c.drive_version;
              UPDATE computers SET workspace_state='live',autosaving=false,autosave_due=due,issue='drive_incomplete' WHERE id=c.id;
              PERFORM record_event(c.tenant,c.project,'session.save_failed',c.name);
              CONTINUE;
            END IF;
            changed:=NOT reuse_home OR payload IS DISTINCT FROM c.files;
            UPDATE computers SET files=CASE WHEN changed THEN payload ELSE files END,
              revision=revision+changed::int,issue=null,touched=CASE WHEN changed THEN clock_timestamp() ELSE touched END,
              autosaving=false,saved_at=clock_timestamp(),autosave_due=CASE WHEN c.workspace_state='checkpoint' THEN due END,
              workspace_state=CASE WHEN c.workspace_state='saving' THEN 'idle' ELSE 'live' END,
              owner_mode=c.workspace_state<>'saving', state=CASE WHEN c.workspace_state='saving' THEN 'removing' ELSE state END WHERE id=c.id;
            IF changed THEN
              PERFORM record_event(c.tenant,c.project,'session.saved',c.name,
                 jsonb_build_object('revision',c.revision+1,'automatic',c.autosaving,'homeReused',reuse_home));
            END IF;
          END IF;
       END IF;
    ELSIF typ='ready' AND c.state IN ('starting','ready') THEN
      IF coalesce(ack->>'cid','') !~ '^[a-f0-9]{64}$' OR (c.cid IS NOT NULL AND ack->>'cid' IS DISTINCT FROM c.cid)
         OR c.runtime IS DISTINCT FROM ack->>'runtime' THEN RETURN problem('instance_mismatch'); END IF;
      IF NOT c.requirements <@ ARRAY(select jsonb_array_elements_text(ack->'features')) THEN
         UPDATE computers SET state='failed',verified=null,issue='image_changed' WHERE id=c.id;
         PERFORM record_event(c.tenant,c.project,'computer.failed',c.name,jsonb_build_object('issue','image_changed'));
         CONTINUE;
      END IF;
      IF c.class<>'computer' THEN
        UPDATE releases SET healthy=CASE WHEN ack#>>'{service,healthy}'='true' THEN clock_timestamp() ELSE healthy END,
          logs=CASE WHEN sealed_environment IS NOT NULL THEN '[private environment]'
          ELSE right(coalesce(ack#>>'{service,logs}',''),4096) END
         WHERE unit=c.id AND kind=c.class AND state in ('candidate','active','draining')
           AND sha256=ack#>>'{service,sha256}' AND version=(ack#>>'{service,version}')::bigint
           AND (ack#>>'{service,healthy}'='true'
             OR (ack#>>'{service,healthy}'='false' AND ack#>>'{service,alive}'='true'));
        IF NOT FOUND THEN RETURN problem('release_mismatch'); END IF;
      END IF;
      IF c.disk_key IS NOT NULL AND (coalesce(ack#>>'{homeService,state}','') NOT IN ('disabled','starting','running','backoff','invalid','failed')
          OR coalesce(ack#>>'{homeService,starts}','') !~ '^[0-9]{1,9}$'
          OR (ack#>>'{homeService,exit}' IS NOT NULL AND ack#>>'{homeService,exit}' !~ '^[0-9]{1,3}$'))
         THEN RETURN problem('invalid_service_status'); END IF;
      schedule_status:=nullif(ack#>'{homeService,schedule}','null'::jsonb);
      IF c.disk_key IS NOT NULL AND schedule_status IS NOT NULL THEN
        IF coalesce(schedule_status->>'total','') !~ '^[0-8]$'
            OR coalesce(schedule_status->>'enabled','') !~ '^[0-8]$'
            OR coalesce(schedule_status->>'failed','') !~ '^[0-8]$'
            OR jsonb_typeof(schedule_status->'running') IS DISTINCT FROM 'boolean'
            OR jsonb_typeof(schedule_status->'invalid') IS DISTINCT FROM 'boolean'
            OR coalesce(schedule_status->>'next','0') !~ '^[0-9]{1,12}$'
          THEN RETURN problem('invalid_schedule_status'); END IF;
        IF (schedule_status->>'enabled')::int>(schedule_status->>'total')::int
            OR (schedule_status->>'failed')::int>(schedule_status->>'total')::int
            OR (schedule_status->>'next')::bigint>253402300799
          THEN RETURN problem('invalid_schedule_status'); END IF;
        -- Never store script names, contents, arguments, run IDs or output.
        schedule_status:=jsonb_build_object('total',(schedule_status->>'total')::int,
           'enabled',(schedule_status->>'enabled')::int,'failed',(schedule_status->>'failed')::int,
           'running',schedule_status->'running','invalid',schedule_status->'invalid',
           'next',(schedule_status->>'next')::bigint);
      END IF;
      -- Diagnostic only. When missing or stale do not reuse an old reading.
      usage_status:=ack->'homeUsage';
      IF c.disk_key IS NOT NULL AND jsonb_typeof(usage_status->'partial')='boolean'
          AND usage_status->>'allocatedBytes' ~ '^[0-9]{1,16}$'
          AND usage_status->>'logicalBytes' ~ '^[0-9]{1,16}$'
          AND usage_status->>'files' ~ '^[0-9]{1,5}$'
          AND usage_status->>'ageMs' ~ '^[0-9]{1,5}$' THEN
        IF (usage_status->>'allocatedBytes')::bigint<=9007199254740991
           AND (usage_status->>'logicalBytes')::bigint<=9007199254740991
           AND (usage_status->>'files')::int<=32768 AND (usage_status->>'ageMs')::int<=12000 THEN
          usage_status:=jsonb_build_object('allocatedBytes',(usage_status->>'allocatedBytes')::bigint,
            'logicalBytes',(usage_status->>'logicalBytes')::bigint,'files',(usage_status->>'files')::int,
            'partial',usage_status->'partial','limitBytes',(n.disk_pool->>'mib')::bigint*1048576,
            'sampled',clock_timestamp()-(usage_status->>'ageMs')::int*interval '1 millisecond');
        ELSE usage_status:=NULL; END IF;
      ELSE usage_status:=NULL; END IF;
      IF c.disk_slot IS NOT NULL AND n.disk_pool IS NOT NULL
         AND coalesce(ack#>>'{diskMeter,bytes}','') ~ '^[0-9]{1,15}$'
         AND coalesce(ack#>>'{diskMeter,inodes}','') ~ '^[0-9]{1,9}$' THEN
         IF (ack#>>'{diskMeter,bytes}')::bigint<=(n.disk_pool->>'mib')::bigint*1048576
            AND (ack#>>'{diskMeter,inodes}')::int<=(n.disk_pool->>'inodes')::int THEN
            usage_status:=coalesce(usage_status,jsonb_build_object('files',0,'logicalBytes',0,'allocatedBytes',0,
                 'partial',true,'limitBytes',(n.disk_pool->>'mib')::bigint*1048576,'sampled',clock_timestamp()))
               ||jsonb_build_object('usedBytes',(ack#>>'{diskMeter,bytes}')::bigint,
                 'usedInodes',(ack#>>'{diskMeter,inodes}')::int,'limitInodes',(n.disk_pool->>'inodes')::int);
         END IF;
      END IF;
      UPDATE computers SET disk_initialized=disk_key IS NOT NULL,home_service=CASE WHEN disk_key IS NOT NULL THEN
          jsonb_build_object('state',ack#>>'{homeService,state}','starts',(ack#>>'{homeService,starts}')::int,
                             'exit',(ack#>>'{homeService,exit}')::int,'schedule',schedule_status,'usage',usage_status) END,state='ready',verified=n.epoch,tools=ARRAY(select jsonb_array_elements_text(ack->'tools')),cid=ack->>'cid',issue=CASE WHEN c.workspace_state='live' AND c.owner_mode THEN c.issue ELSE NULL END,touched=clock_timestamp() WHERE id=c.id;
      INSERT INTO intervals(computer,generation,node) VALUES(c.id,c.generation,n.name) ON CONFLICT DO NOTHING;
      IF c.state='starting' THEN PERFORM record_event(c.tenant,c.project,'computer.ready',c.name); END IF;
      IF c.state='ready' AND c.verified IS DISTINCT FROM n.epoch AND ack->'resumedIdle'='true'::jsonb THEN
        PERFORM record_event(c.tenant,c.project,'computer.lease_resumed',c.name,jsonb_build_object('generation',c.generation));
      END IF;
    ELSIF typ='failure' AND c.state IN ('starting','ready') THEN
      UPDATE jobs SET state=CASE WHEN state='running' THEN 'unknown' ELSE 'cancelled' END,
        issue='instance_failed',finished=clock_timestamp() WHERE computer=c.id AND (state='running' OR (state='queued' AND c.class<>'bot'));
      -- A positively identified lost container and an intact pinned disk
      -- permit a fenced replacement. Never replay an in-flight operation.
      IF c.disk_initialized AND c.disk_node=n.name AND c.state='ready' AND c.desired='running'
         AND ack->>'error'='guest_lost' AND c.runtime='runc' AND n.owner=c.tenant AND NOT n.draining
         AND (SELECT count(*) FROM events WHERE tenant=c.tenant AND project=c.project AND subject=c.name
              AND kind='computer.recovering' AND at>clock_timestamp()-interval '5 minutes')<3 THEN
         UPDATE computers SET state='removing',verified=null,owner_mode=false,home_service=null,
           workspace_state='idle',workspace_seq=workspace_seq+1,autosaving=false,autosave_due=null,
           issue='guest_lost',recoveries=recoveries+1,touched=clock_timestamp() WHERE id=c.id;
         PERFORM record_event(c.tenant,c.project,'computer.recovering',c.name,
           jsonb_build_object('generation',c.generation,'projectInterrupted',c.workspace_state<>'idle'));
         CONTINUE;
      END IF;
      UPDATE computers SET state='failed',verified=null,home_service=null,issue=left(ack->>'error',64) WHERE id=c.id;
      PERFORM record_event(c.tenant,c.project,'computer.failed',c.name,
        CASE WHEN ack->>'error'='guest_oom' THEN jsonb_build_object('issue','guest_oom','mem',c.mem)
             ELSE '{}'::jsonb END);
    ELSIF typ='result' AND c.state='ready' AND c.verified=n.epoch AND c.cid=ack->>'cid' THEN
      output:=ack->'reply';
      SELECT * INTO j FROM jobs WHERE id=(output->>'id')::bigint AND computer=c.id AND state='running';
      CONTINUE WHEN NOT FOUND OR NOT can_execute(j);
      IF j.tool='bot.turn' THEN
        IF c.class<>'bot' OR output->>'ok' IS DISTINCT FROM 'true' OR
          jsonb_typeof(output#>'{output,reply}') IS DISTINCT FROM 'string' OR
          jsonb_typeof(output#>'{output,state}') IS DISTINCT FROM 'object' OR
          octet_length((output#>'{output,state}')::text)>16384 OR octet_length(output#>>'{output,reply}')>8192 OR
          output#>>'{output,session}' IS DISTINCT FROM j.input->>'session' OR
          output#>>'{output,key}' IS DISTINCT FROM j.input->>'key' OR
          NOT EXISTS(select from releases r where r.unit=c.id and r.kind='bot' and r.state='active'
             and r.name=j.input->>'bot' and r.version=(output#>>'{output,version}')::bigint)
          THEN RETURN problem('bad_receipt'); END IF;
        INSERT INTO bot_memory(tenant,project,bot,session,last_job,memory)
          VALUES(j.tenant,j.project,j.input->>'bot',j.input->>'session',j.id,output#>'{output,state}')
          ON CONFLICT(tenant,project,bot,session) DO UPDATE SET last_job=excluded.last_job,memory=excluded.memory
             WHERE bot_memory.last_job<excluded.last_job;
        IF NOT FOUND THEN RETURN problem('stale_receipt'); END IF;
        output:=output#-'{output,state}';
      END IF;
      IF j.tool='media.preview' AND output->>'ok'='true' THEN
        payload:=capture_preview(c,j,ack);
        output:=CASE WHEN payload IS NOT NULL THEN jsonb_build_object('ok',true,'output',payload)
                     ELSE jsonb_build_object('ok',false,'error','bad_artifact') END;
      END IF;
      IF j.tool='input.read' AND output->>'ok'='true' THEN
        IF output#>>'{output,name}' IS DISTINCT FROM j.input->>'name'
           OR coalesce(j.input->>'name','') !~ '^inputs/[A-Za-z0-9][A-Za-z0-9_-]{0,47}[.](md|csv|txt|json)$'
           OR jsonb_typeof(output#>'{output,text}') IS DISTINCT FROM 'string'
           OR octet_length(output#>>'{output,text}')>8192
           OR replace(encode(convert_to(output#>>'{output,text}','UTF8'),'base64'),E'\n','')
                IS DISTINCT FROM c.files->>(j.input->>'name')
           OR output#>>'{output,sha256}' IS DISTINCT FROM encode(sha256(convert_to(output#>>'{output,text}','UTF8')),'hex')
          THEN RETURN problem('bad_receipt'); END IF;
      END IF;
      IF j.tool='report.create' AND output->>'ok'='true' THEN
        IF coalesce(j.input->>'name','') !~ '^reports/[A-Za-z0-9][A-Za-z0-9_-]{0,47}[.]md$'
           OR jsonb_typeof(j.input->'text') IS DISTINCT FROM 'string'
           OR octet_length(j.input->>'text') NOT BETWEEN 1 AND 8192
           OR output#>>'{output,name}' IS DISTINCT FROM j.input->>'name'
           OR output#>>'{output,size}' IS DISTINCT FROM octet_length(j.input->>'text')::text
          THEN RETURN problem('bad_receipt'); END IF;
        -- The durable version is authoritative even if the guest was stale.
        IF c.files?(j.input->>'name') THEN
           output:=jsonb_build_object('ok',false,'error','already_exists');
        END IF;
      END IF;
      mutation:=output->'change';
      IF output->>'ok'='true' AND j.tool IN ('file.put','report.create','file.remove')
        AND jsonb_typeof(mutation) IS DISTINCT FROM 'object' THEN RETURN problem('bad_receipt'); END IF;
      IF output->>'ok'='true' AND jsonb_typeof(mutation)='object' THEN
        file_key:=mutation->>'name';
        IF j.tool NOT IN ('file.put','report.create','file.remove') OR file_key IS DISTINCT FROM j.input->>'name'
           OR file_key IS NULL OR length(file_key)>192 THEN RETURN problem('bad_receipt'); END IF;
        IF j.tool IN ('file.put','report.create') THEN
          IF jsonb_typeof(mutation->'data') IS DISTINCT FROM 'string' OR length(mutation->>'data')>131072 THEN RETURN problem('bad_receipt'); END IF;
          IF (j.input ? 'data') = (j.input ? 'text') OR
             (mutation->>'data') IS DISTINCT FROM coalesce(j.input->>'data',replace(encode(convert_to(j.input->>'text','UTF8'),'base64'),E'\n',''))
             OR output#>>'{output,sha256}' IS DISTINCT FROM encode(sha256(decode(mutation->>'data','base64')),'hex')
             OR (select count(*)>=96 OR coalesce(sum(length(value)),0)+length(mutation->>'data')>262144
                   from jsonb_each_text(c.files) where key<>file_key)
            THEN RETURN problem('bad_receipt'); END IF;
          UPDATE computers SET files=jsonb_set(files,array[file_key],mutation->'data'),revision=revision+1 WHERE id=c.id;
        ELSE
          UPDATE computers SET files=files-file_key,revision=revision+1 WHERE id=c.id;
        END IF;
      END IF;
      UPDATE jobs SET state=CASE WHEN output->>'ok'='true' THEN 'succeeded' ELSE 'failed' END,
        result=output->'output',issue=left(output->>'error',64),finished=clock_timestamp(),
        cpu_us=(ack->>'cpuUs')::bigint,peak_bytes=(ack->>'peakBytes')::bigint,input='{}'
        WHERE id=j.id;
      UPDATE computers SET touched=clock_timestamp() WHERE id=c.id;
      receipts:=array_append(receipts,j.id);
      PERFORM record_event(c.tenant,c.project,'task.finished',j.id::text,jsonb_build_object('ok',output->'ok'));
    END IF;
 END LOOP;
 -- Chunks travel over the same node WSS. Recheck the active job, node
 -- lease and exact computer on every chunk. A missing lease yields null.
 FOR fetch_req IN SELECT value FROM jsonb_array_elements(q->'reads') LIMIT 4 LOOP
    IF fetch_req ? 'drive' THEN
      blocks:=blocks||jsonb_build_array(drive_block(n,fetch_req));
      CONTINUE;
    END IF;
    SELECT compute.chunk(a.id,(fetch_req->>'offset')::int) INTO payload
      FROM jobs z JOIN computers m ON m.id=z.computer
      JOIN assets a ON a.id=z.asset_id AND a.computer=m.id AND a.complete
      WHERE z.id=(fetch_req->>'job')::bigint AND z.state='running' AND m.state='ready'
       AND can_execute(z)
       AND m.node=n.name AND m.verified=n.epoch AND m.cid=fetch_req->>'cid'
       AND m.id=(fetch_req->>'computer')::bigint AND m.generation=(fetch_req->>'gen')::bigint;
    blocks:=blocks||jsonb_build_array(payload);
 END LOOP;
 -- Do not queue a whole node of automatic transfers behind one slow disk.
 -- All deadlines, sequence changes and receipts use the same lease lock.
 IF n.driver='native' AND NOT EXISTS (SELECT FROM computers WHERE node=n.name AND state='ready'
        AND workspace_state='checkpoint' AND autosaving AND owner_mode) THEN
    UPDATE computers SET workspace_state='checkpoint',workspace_seq=workspace_seq+1,
        autosaving=true,autosave_due=null WHERE id=(
      SELECT m.id FROM computers m WHERE m.node=n.name AND m.verified=n.epoch
        AND m.state='ready' AND m.desired='running' AND m.class='computer' AND m.owner_mode
        AND m.workspace_state='live' AND m.storage_mib>0 AND m.autosave_seconds>0
        AND m.autosave_due<=clock_timestamp() ORDER BY m.autosave_due,m.id LIMIT 1);
 END IF;
 FOR c IN SELECT * FROM computers WHERE node=n.name AND state IN ('removing','starting','ready') ORDER BY (state='removing') DESC,id LOOP
   item:=jsonb_build_object('id',c.id,'gen',c.generation,'runtime',c.runtime,'cpu',c.cpu,'mem',c.mem,'storage_mib',c.storage_mib,
       'interactive',c.owner_mode AND c.workspace_state IN ('live','checkpoint'),'state',CASE WHEN c.state='ready' AND c.verified IS DISTINCT FROM n.epoch THEN 'starting' ELSE c.state END,'cid',c.cid);
   -- A fresh epoch can authorize restarting an explicitly fenced,
   -- idle guest. A running or uncertain write must never be submitted again.
   IF c.state='ready' AND c.verified IS DISTINCT FROM n.epoch AND c.desired='running'
     AND c.class='computer' AND c.cid IS NOT NULL AND NOT c.owner_mode AND c.workspace_state='idle'
     AND n.driver='native' AND NOT n.draining AND c.runtime=ANY(n.offered)
     AND NOT EXISTS(SELECT FROM jobs WHERE computer=c.id AND state='running')
     AND EXISTS(SELECT FROM projects p JOIN tenants t ON t.name=p.tenant
       WHERE p.tenant=c.tenant AND p.project=c.project AND p.enabled AND p.expires>clock_timestamp()
         AND t.enabled AND t.pool=n.pool AND (n.owner IS NULL OR n.owner=c.tenant)
         AND (c.runtime<>'runc' OR (n.owner=c.tenant AND t.allow_runc))) THEN
      item:=item||jsonb_build_object('resumeIdle',true);
   END IF;
   IF c.disk_key IS NOT NULL THEN
      IF n.owner IS DISTINCT FROM c.tenant OR n.name IS DISTINCT FROM c.disk_node OR n.driver<>'native'
         OR (n.disk_pool IS NULL)<>(c.disk_slot IS NULL) OR NOT 'local-disk'=ANY(n.features) THEN RETURN problem('disk_owner_mismatch'); END IF;
      IF c.state='ready' AND c.desired='running' AND c.verified=n.epoch
         AND c.disk_initialized AND NOT n.draining AND c.runtime='runc'
         AND EXISTS(SELECT FROM projects p JOIN tenants t ON t.name=p.tenant WHERE p.tenant=c.tenant
             AND p.project=c.project AND p.enabled AND p.expires>clock_timestamp()
             AND t.enabled AND t.allow_runc AND t.pool=n.pool) THEN
         item:=item||jsonb_build_object('sourceProject',c.project);
      END IF;
      item:=item||jsonb_build_object('disk',jsonb_build_object('tenant',c.tenant,'key',replace(c.disk_key::text,'-',''),
             'initialized',c.disk_initialized,'slot',c.disk_slot,'pool',n.disk_pool->>'id','delete',c.desired='deleted'));
   END IF;
   IF c.owner_mode AND c.state='ready' AND c.verified=n.epoch AND c.workspace_state IN ('opening','saving','checkpoint') THEN
     item:=item||jsonb_build_object('workspace',jsonb_build_object('seq',c.workspace_seq,
       'automatic',c.autosaving,'storageMiB',c.storage_mib,'driveBytes',c.drive_bytes,'driveHash',c.drive_hash,
       'action',CASE WHEN c.workspace_state='opening' THEN 'open' ELSE 'save' END,
       'files',CASE WHEN c.workspace_state='opening' THEN c.files END));
   END IF;
   IF c.class<>'computer' AND c.state<>'removing' THEN
      SELECT jsonb_build_object('version',r.version,'sha256',r.sha256,'kind',r.kind,
        'manifest',CASE WHEN c.state='starting' OR c.verified IS DISTINCT FROM n.epoch THEN r.manifest END,
        'sealed',CASE WHEN r.sealed_environment IS NOT NULL AND (c.state='starting' OR c.verified IS DISTINCT FROM n.epoch)
          THEN jsonb_build_object('identity',jsonb_build_array(r.tenant,r.project,r.name,r.version),'data',r.sealed_environment) END)
        INTO payload FROM releases r WHERE r.unit=c.id AND r.state IN ('candidate','active','draining');
      IF payload IS NULL THEN CONTINUE; END IF;
      IF octet_length(items::text)+octet_length(payload::text)>1350000 AND c.state='starting' THEN CONTINUE; END IF;
      item:=item||jsonb_build_object('service',payload);
   END IF;
   IF c.state='ready' AND c.verified=n.epoch THEN
      SELECT * INTO j FROM jobs WHERE computer=c.id AND state='running';
      IF FOUND AND can_execute(j) AND NOT (coalesce(q->'active','[]') @> jsonb_build_array(j.id)) THEN
        item:=item||jsonb_build_object('job',jsonb_build_object('op','run','id',j.id,'tool',j.tool,'input',
          CASE WHEN j.tool='bot.turn' THEN j.input||jsonb_build_object('state',coalesce(
             (select b.memory from bot_memory b where b.tenant=c.tenant and b.project=c.project and
               b.bot=j.input->>'bot' and b.session=j.input->>'session'),'{}')) ELSE j.input END,
          'asset',(select jsonb_build_object('bytes',a.bytes,'sha256',a.sha256) from assets a where a.id=j.asset_id),
          'files',CASE WHEN j.asset_id IS NOT NULL OR j.tool IN ('system.info','agent.verify') THEN '{}'::jsonb ELSE c.files END));
      END IF;
   END IF;
   -- Rotate the payload separately from inventory when large workspaces are active.
   IF octet_length(items::text)+octet_length(item::text)>1500000 THEN item:=item-'job'; END IF;
   items:=items||jsonb_build_array(item);
 END LOOP;
 RETURN jsonb_build_object('epoch',n.epoch,'items',items,'blocks',blocks,'committedJobs',receipts);
END $$;
-- Until controller HA exists, the running process exclusively owns all
-- node channels. A new process has none, even if old heartbeats are fresh.
CREATE OR REPLACE FUNCTION compute.invalidate_channels()
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,compute,pg_temp AS $$
BEGIN
 PERFORM require_service('nc_controller');
 PERFORM pg_advisory_xact_lock(20261226,2);
 UPDATE nodes SET beat=NULL,offered='{}',features='{}' WHERE beat IS NOT NULL OR cardinality(offered)>0;
END $$;
-- The service logins do not need access to pg_stat_replication or owner data.
CREATE OR REPLACE FUNCTION compute.database_ready(expected_id text, peer text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
   AND current_setting('fsync')='on' AND current_setting('synchronous_commit')='remote_apply'
   AND current_setting('synchronous_standby_names')=peer
   AND EXISTS(SELECT FROM compute.cluster WHERE cluster_id::text=expected_id)
   AND 1=(SELECT count(*) FROM pg_stat_replication WHERE application_name=peer
      AND state='streaming' AND sync_state='sync' AND replay_lsn IS NOT NULL)
$$;
GRANT EXECUTE ON FUNCTION compute.database_ready(text,text) TO nc_controller,nc_scheduler;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA compute FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compute.invalidate_channels() TO nc_controller;
REVOKE ALL ON ALL TABLES IN SCHEMA compute FROM PUBLIC;
GRANT USAGE ON SCHEMA compute TO nc_controller,nc_scheduler;
GRANT EXECUTE ON FUNCTION compute.request(text,jsonb),compute.commit_task(text,jsonb),compute.exchange(text,jsonb) TO nc_controller;
GRANT EXECUTE ON FUNCTION compute.scheduling_snapshot(),compute.apply_plan(jsonb) TO nc_scheduler;
