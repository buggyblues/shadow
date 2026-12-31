"""Exercise synchronous failover in a brand new private fixture.

One host, three PostgreSQL 18 volumes, Unix sockets, zero network listeners.
The test operator fences a proven stopped primary before promoting the next
one. This is not a cluster election protocol. No pre-existing home is used.
"""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import time


def execute(*args, data=None, allow=False, timeout=40):
    result = subprocess.run(args, text=True, input=data, capture_output=True, timeout=timeout)
    if result.returncode and not allow:
        # Do not include connection strings, user data or database diagnostics.
        raise RuntimeError("command failed: "+str(args[:2]))
    return result


def docker(*args):
    return execute("docker", *args).stdout.strip()


def wait_for(check, seconds=25):
    deadline = time.monotonic()+seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(.1)
    raise TimeoutError("condition did not become true")


def elapsed(start):
    return round((time.monotonic()-start)*1000)


def write(path, data):
    tmp = path.with_name("new-"+secrets.token_hex(8))
    with tmp.open("x") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    tmp.replace(path)


class Replicas:
    def __init__(self, root):
        self.root = root
        self.cid = (root/"instance").read_text().strip()
        assert re.fullmatch(r"nc-[a-f0-9]{20}", self.cid)
        self.image = os.environ["NINOID_PG_IMAGE"]
        self.names = {k: self.cid+"-"+v for k,v in (("a","db"),("b","dbb"),("c","dbc"))}
        self.volumes = {k: self.cid+"-"+v for k,v in (("a","data"),("b","datab"),("c","datac"))}
        self.sockets = {"a":"pg","b":"pg_b","c":"pg_c"}
        self.label = "ninoid.compute="+self.cid
        self.controller = None
        self.log = (root/"trial.log").open("a")
        self.guard()
        assert self.info("a")["State"]["Running"]

    def guard(self):
        assert self.root.is_dir() and not self.root.is_symlink()
        for name in ("instance","test-only"):
            assert (self.root/name).read_text().strip()==self.cid

    def info(self, key):
        self.guard()
        item, = json.loads(docker("inspect","--type","container",self.names[key]))
        assert item["Config"]["Labels"]["ninoid.compute"] == self.cid
        assert item["Name"] == "/"+self.names[key] and item["Image"] == self.image
        assert item["HostConfig"]["NetworkMode"] == "none"
        assert item["HostConfig"]["RestartPolicy"]["Name"] in ("","no")
        assert [m["Name"] for m in item["Mounts"] if m["Destination"]=="/var/lib/postgresql"] == [self.volumes[key]]
        return item

    def sql(self, key, text, allow=False):
        result=execute("docker","exec","-i",self.names[key],"sh","-ec",
                       'export PGPASSWORD="$(cat /run/pgpass)"; exec psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres',
                       data=text+"\n",allow=allow,timeout=12)
        return "" if result.returncode else result.stdout.strip()

    def replicate(self):
        password=secrets.token_hex(32)
        # Only the replication role can be used by the receiver.
        self.sql("a","CREATE ROLE nc_stream REPLICATION LOGIN PASSWORD '"+password+"';")
        write(self.root/"receiver","*:*:replication:nc_stream:"+password+"\n")
        (self.root/"receiver").chmod(0o444)
        for source, target, peer in (("a","b","ncc"),("b","c","")):
            socket=self.root/self.sockets[target]
            socket.mkdir()
            vol=self.volumes[target]
            assert execute("docker","volume","inspect",vol,allow=True).returncode != 0
            assert docker("volume","create","--label",self.label,vol)==vol
            # The operator creates the socket directory. Bootstrap only the
            # private data volume and that directory, then drop root.
            script=r"""
            set -eu
            mkdir -p "$PGDATA"
            chown postgres:postgres "$PGDATA" /var/run/postgresql
            chmod 0700 "$PGDATA"
            chmod 3775 /var/run/postgresql
            exec gosu postgres sh -ec '
                umask 077
                cp /run/receiver /dev/shm/pass
                chmod 0600 /dev/shm/pass
                connection="host=/upstream user=nc_stream application_name=$1 passfile=/dev/shm/pass"
                pg_basebackup -w -D "$PGDATA" -c fast -X stream -d "$connection"
                touch "$PGDATA/standby.signal"
                exec postgres -c listen_addresses="" -c shared_buffers=16MB \
                  -c log_parameter_max_length_on_error=0 -c log_parameter_max_length=0 \
                  -c "primary_conninfo=$connection" -c hot_standby=on \
                  -c wal_receiver_status_interval=100ms -c wal_retrieve_retry_interval=200ms \
                  -c synchronous_commit=remote_apply -c "synchronous_standby_names=$2"
            ' receiver "$@"
            """
            args=["run","--name",self.names[target],"--label",self.label,"--network","none",
                  "--memory=192m","--memory-swap=192m","--cpus=.45","--pids-limit=80",
                  "--mount",f"type=volume,source={vol},target=/var/lib/postgresql"]
            for file,dest in ((self.root/"receiver","/run/receiver"),(self.root/"postgres.init","/run/pgpass"),
                              (self.root/self.sockets[source],"/upstream"),(socket,"/var/run/postgresql")):
                args+=["--mount",f"type=bind,source={file},target={dest}"+("" if file==socket else ",readonly")]
            docker(*args,"--entrypoint","sh","-d",self.image,"-ec",script,"start","nc"+target,peer)
            self.info(target)
            wait_for(lambda: self.sql(target,"select pg_is_in_recovery()",True)=="t",45)
            wait_for(lambda: self.sql(source,"select count(*) from pg_stat_replication where state='streaming' "
                                             "and application_name='nc"+target+"'",True)=="1")
        self.sql("a","alter system set synchronous_commit='remote_apply';\n"
                     "alter system set synchronous_standby_names='ncb';\nselect pg_reload_conf();")
        wait_for(lambda: self.sql("a","select count(*) from pg_stat_replication where state='streaming' "
                                     "and sync_state='sync' and application_name='ncb'")=="1")
        self.cluster=self.sql("a","select cluster_id from compute.cluster")
        assert len(self.cluster)==36
        write(self.root/"database.cluster",self.cluster)
        self.endpoint("a","ncb")
        assert self.probe()

    def endpoint(self, key, peer):
        write(self.root/"database.json",json.dumps(dict(socket=self.sockets[key],standby=peer)))

    def probe(self):
        result=execute("./cloud","--json","service","database-check",allow=True,timeout=8)
        if result.returncode:
            return False
        data=json.loads(result.stdout)
        assert data["clusterId"]==self.cluster and data["writable"] and data["synchronous"]=="remote_apply"
        return True

    def negatives(self):
        self.endpoint("a","notexpected")
        assert not self.probe()
        self.endpoint("b","ncc")
        assert not self.probe()
        self.endpoint("a","ncb")
        write(self.root/"database.cluster","00000000-0000-0000-0000-000000000000")
        assert not self.probe()
        write(self.root/"database.cluster",self.cluster)
        assert execute("bash","tools/db.sh","start",allow=True).returncode != 0
        assert execute("./cloud","service","migrate",allow=True).returncode != 0
        assert self.probe()

    def start(self):
        modes=["--standby"] if os.environ.get("NINOID_TEST_STANDBY")=="1" else []
        self.controller=subprocess.Popen([os.environ["NINOID_CLOUD_BIN"],"service","serve",*modes],
                                         stdin=subprocess.DEVNULL,stdout=self.log,stderr=self.log)
        self.online()

    def online(self):
        def poll():
            assert self.controller.poll() is None
            result=execute("./cloud","--json","-p","admin","doctor",allow=True,timeout=12)
            if not result.returncode:
                return json.loads(result.stdout)["nodes"][0]["driver"]=="native"
            return False
        return wait_for(poll,35)

    def cleanup(self):
        self.guard()
        if self.controller and self.controller.poll() is None:
            self.controller.terminate()
            self.controller.wait(12)
        self.log.close()
        # The only guests allowed here are named by this fixture's
        # generated cluster ID and pinned node name.
        def owned():
            return docker("ps","-a","--filter","label="+self.label,"--format","{{.Names}}").splitlines()
        for name in owned():
            if name in self.names.values():
                continue
            assert re.fullmatch(re.escape(self.cid)+r"-vm1-c\d+-g\d+",name)
            item,=json.loads(docker("inspect","--type","container",name))
            assert item["Config"]["Labels"]["ninoid.compute"]==self.cid
            assert item["Config"]["Labels"]["ninoid.node"]=="vm1"
            if item["State"]["Running"]:
                docker("stop","-t","3",item["Id"])
            docker("rm",item["Id"])
        for key in ("c","b","a"):
            if self.names[key] in owned():
                item=self.info(key)
                if item["State"]["Running"]:
                    docker("stop","-t","8",item["Id"])
                docker("rm",item["Id"])
        assert not owned()
        for volume in docker("volume","ls","--filter","label="+self.label,"--format","{{.Name}}").splitlines():
            assert volume in self.volumes.values()
            assert not docker("ps","-a","--filter","volume="+volume,"--format","{{.Names}}")
            docker("volume","rm",volume)
        assert not docker("volume","ls","--filter","label="+self.label,"--format","{{.Name}}")
        write(self.root/"disposed",self.cid+"\n")


def business(trial):
    from native import run, project, http, checked
    start_status=run("cluster","status")
    address=[(trial.root/f).read_bytes() for f in ("address","node.address")]
    paired=os.environ.get("NINOID_TEST_STANDBY")=="1"
    name="report"
    computer=project("computer","create",name,"--runtime","runc","--wait")
    env=f'c{computer["id"]}-g{computer["generation"]}'
    guest=trial.cid+"-vm1-"+env
    initial=checked(guest,env)
    original=initial["Id"]
    data=secrets.token_bytes(8192)
    def put():
        return project("files","put",name,"before.bin","-","--key","before",stdin=data)
    first=put()
    assert first["result"]["sha256"]==hashlib.sha256(data).hexdigest()
    epoch=run("nodes","list")["items"][0]["epoch"]
    run("project","issue","local","revoked","--save","revoked")
    assert http("revoked",{"op":"whoami"})["role"]=="project"
    run("project","revoke","local","revoked")
    run("cluster","pause")
    # Hold replay, observe that a real mutation waits in SyncRep and that
    # the new queue cap is not visible on the secondary until its replay.
    trial.sql("b","select pg_wal_replay_pause()")
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        wait_for(lambda: trial.sql("b","select pg_get_wal_replay_pause_state()")=="paused")
        try:
            start=time.monotonic()
            pending=pool.submit(run,"cluster","limit","47")
            def waiting():
                snapshot=trial.sql("a","""WITH RECURSIVE path(pid,depth) AS (
                  SELECT pid,0 FROM pg_stat_activity WHERE application_name='ninoid-controller-rpc' AND state='active'
                  UNION SELECT unnest(pg_blocking_pids(pid)),depth+1 FROM path WHERE depth<6
                ) SELECT coalesce(min(p.depth),-1) FROM path p JOIN pg_stat_activity a USING(pid) WHERE a.wait_event='SyncRep'""")
                return int(snapshot)+1
            try:
                depth=wait_for(waiting,0.87)-1
            except TimeoutError:
                summary=trial.sql("a","""SELECT usename,application_name,state,wait_event_type,wait_event
                    FROM pg_stat_activity WHERE usename in ('nc_scheduler','nc_controller') and state='active'""")
                raise RuntimeError("no wait path to replay: "+str(pending.done())+" "+summary) from None
            assert trial.sql("b","select queue_cap from compute.cluster")!="47"
            time.sleep(.39)
            assert not pending.done()
            withheld=elapsed(start)
        finally:
            trial.sql("b","select pg_wal_replay_resume()")
        pending.result()
        applied=elapsed(start)
    assert trial.sql("b","select queue_cap from compute.cluster")=="47"
    request={"op":"task.submit","computer":name,"tool":"file.put","key":"queued",
             "input":{"name":"queue.txt","text":"survived"}}
    receipt=http("demo",request)
    assert receipt["state"]=="queued"
    old=trial.info("a")
    assert old["State"]["Running"]
    # The same host controls the runtime. A timeout never authorizes
    # promotion. First stop and remove this exact test primary.
    start=time.monotonic()
    assert docker("kill","--signal=KILL",old["Id"])==old["Id"]
    fenced=trial.info("a")
    assert fenced["Id"]==old["Id"] and not fenced["State"]["Running"]
    assert docker("rm",old["Id"])==old["Id"]
    assert not docker("ps","-a","--filter","volume="+trial.volumes["a"],"--format","{{.Names}}")
    assert not trial.probe()
    fence=elapsed(start)
    delay=int(os.environ.get("NINOID_WRITER_DELAY","0"))
    assert 0<=delay<=30
    if delay:
        time.sleep(delay)
    assert trial.controller.poll() is None
    assert trial.info("b")["State"]["Running"]
    assert trial.sql("b","select pg_is_in_recovery()")=="t"
    assert trial.sql("b","select count(*) from pg_stat_replication where state='streaming' and application_name='ncc'")=="1"
    docker("exec","--user","postgres",trial.names["b"],"sh","-ec",'pg_ctl promote -D "$PGDATA" -w -t 18')
    promoted=elapsed(start)
    trial.endpoint("b","ncc")
    wait_for(trial.probe)
    synchronized=elapsed(start)
    trial.online()
    status=run("cluster","status")
    if paired:
        assert address==[(trial.root/f).read_bytes() for f in ("address","node.address")]
    for service in ("controllerTerm","schedulerTerm"):
        assert status[service]>start_status[service]
    assert trial.sql("b","select tick_term from compute.cluster")==str(status["schedulerTerm"])
    assert status["schedulerOnline"] and "tick_term" not in status
    assert status["cluster_id"]==trial.cluster and status["queue_cap"]==47 and status["paused"]
    assert http("revoked",{"op":"whoami"},403)["error"]=="denied"
    assert run("nodes","list")["items"][0]["epoch"]>epoch
    wait_for(lambda: project("computer","get",name)["online"])
    resumed=checked(guest,env)
    assert resumed["Id"]==original and resumed["State"]["Running"]
    restart=resumed["State"]["StartedAt"]!=initial["State"]["StartedAt"]
    assert trial.sql("b","select count(*) from compute.events where kind='computer.lease_resumed' and subject='report'")==("1" if restart else "0")
    if delay>=20:
        assert restart
    if not delay:
        assert not restart
    api=elapsed(start)
    replay=http("demo",request)
    assert replay["id"]==receipt["id"] and replay["replayed"]
    run("cluster","resume")
    assert project("task","wait",str(receipt["id"]))["state"]=="succeeded"
    assert http("demo",request)["id"]==receipt["id"]
    assert put()["id"]==first["id"]
    assert project("computer","get",name)["revision"]==computer["revision"]+2
    for file, expected in (("before.bin",data),("queue.txt",b"survived")):
        target=trial.root/("received-"+file)
        project("files","get",name,file,str(target))
        assert target.read_bytes()==expected
    new=project("files","put",name,"after.bin","-","--key","after",stdin=b"after")
    assert new["state"]=="succeeded" and new["result"]["sha256"]==hashlib.sha256(b"after").hexdigest()
    assert trial.sql("c","select pg_is_in_recovery()")=="t"
    assert trial.sql("c","select count(*) from compute.computers where revision="+str(computer["revision"]+3))=="1"
    business=elapsed(start)
    project("computer","delete",name,"--confirm",name,"--wait")
    assert run("cluster","status")["placed"]==0
    return dict(test="database-failover",hostCount=1,databases=3,mode="paired" if paired else "direct",
                termsAdvanced=True,liveSchedulerTerm=True,measuredRpcOnly=True,rpcDistanceToSynchronousCommit=depth,endpoints="stable" if paired else "rediscovered",runtime="runc",synchronous="remote_apply",
                pauseWithheldMs=withheld,pauseAckMs=applied,delaySeconds=delay,fencedMs=fence,promotedMs=promoted,
                nextSynchronousPeerMs=synchronized,authorizedApiMs=api,verifiedBusinessMs=business,
                incorrectClusterRejected=True,readOnlyRejected=True,incorrectSyncPeerRejected=True,
                oldPrimaryRemoved=True,authorizationPreserved=True,queuePolicyPreserved=True,
                sameGuest=True,leaseRestarted=restart,queuedMutationRecovered=True,priorFileVerified=True,
                idempotencyPreserved=True,newWriteOnThirdReplica=True,managedLifecycleGuard=True)

def main():
    if not __debug__ or os.environ.get("NINOID_TEST_DISPOSABLE")!="1":
        raise RuntimeError("Requires disposable test mode and Python assertions")
    os.umask(0o077)
    for var in ("DOCKER_CONTEXT","DOCKER_TLS_VERIFY","DOCKER_CERT_PATH"):
        os.environ.pop(var,None)
    socket=Path(os.environ.get("NINOID_DOCKER_SOCKET","/var/run/docker.sock"))
    assert socket.is_absolute() and socket.is_socket()
    os.environ["DOCKER_HOST"]="unix://"+str(socket)
    folder=Path(os.environ["NINOID_TEST_RECOVERY"])
    assert folder.is_absolute() and not folder.exists() and not folder.is_symlink()
    assert re.fullmatch("sha256:[0-9a-f]{64}",os.environ["NINOID_PG_IMAGE"])
    os.environ["NINOID_CLOUD_HOME"]=str(folder)
    os.environ["NINOID_TRUSTED_LOCAL_DISK"]="0"
    execute("./cloud","init","recovery", "0",os.environ["NINOID_TEST_IMAGE"])
    write(folder/"test-only",(folder/"instance").read_text())
    trial=Replicas(folder)
    try:
        trial.replicate()
        trial.negatives()
        trial.start()
        receipt=business(trial)
    finally:
        trial.cleanup()
    print(json.dumps({**receipt,"databaseVolumesCleaned":True},sort_keys=True))


if __name__=="__main__":
    main()
