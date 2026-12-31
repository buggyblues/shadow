"""Scheduled work from a real Linux terminal, including offline execution,
one coalesced wake, manual concurrency, bounded output and a guest crash.
"""
import base64
import json
import os
import secrets
import time

from development import Machine,elapsed,guard,inventory
from startup import docker,owned


TASK="""import fcntl,os,sqlite3,sys,time
lock=open('worker.lock','w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
db=sqlite3.connect('runs.db')
db.execute('create table if not exists reports(id text primary key,slot integer unique,skipped integer)')
env=os.environ
assert env['NINOID_SCHEDULE']=='report' and env['NINOID_TRIGGER']=='schedule'
db.execute('insert into reports values (?,?,?)',(env['NINOID_RUN_ID'],int(env['NINOID_SLOT_UTC']),int(env['NINOID_SKIPPED'])))
db.commit()
print('result-'+'x'*6000,flush=True)
print('stderr',file=sys.stderr)
time.sleep(.3)
"""
HISTORY="""import json,sqlite3,subprocess,sys,time
def runs(name):
    return json.loads(subprocess.check_output(['ninoid-schedule','history',name]))
def wait(name,finish):
    for _ in range(110):
        entries=runs(name)
        if entries and finish(entries):
            return entries
        time.sleep(.1)
    raise RuntimeError("unexpected result")
case=sys.argv[1]
if case in ('first','wake'):
    jobs=wait('report',lambda a:len(a)>=2 and a[0]['status']=='succeeded' and (case=='first' or any(x['skipped']>0 for x in a)))
    db=sqlite3.connect('runs.db')
    rows=db.execute('select id,slot,skipped from reports order by slot desc').fetchall()
    assert [tuple(x) for x in rows[:len(jobs)]]==[(x['id'],x['slot'],x['skipped']) for x in jobs]
    assert all(j['status']=='succeeded' and j['output'].startswith('result-') and len(j['output'])==2048 and j['truncated'] for j in jobs)
    if case=='wake':
        assert sum(x['skipped']>0 for x in jobs)==1
        assert all((a['slot']-b['slot'])==(a['skipped']+1)*5 for a,b in zip(jobs,jobs[1:]))
elif case=='deadline':
    jobs=wait('deadline',lambda a:a[0]['status']=='timedOut')
    assert len(jobs)==1 and jobs[0]['manual'] and jobs[0]['durationMs']>=2000
    assert jobs[0]['output'].strip()=='entered'
elif case=='cancel':
    jobs=wait('cancel',lambda a:a[0]['status']=='cancelled')
    assert len(jobs)==1
elif case=='crash':
    jobs=wait('crash',lambda a:a[0]['status']=='interrupted')
    assert len(jobs)==1 and jobs[0]['manual']
    assert open('called').read().splitlines()==[jobs[0]['id']]
"""

def exercise():
    guard()
    assert os.environ.get("NINOID_TEST_GUEST_FAILURE")=="1"
    pc=Machine("startup-"+secrets.token_hex(4))
    initial=inventory()
    def cmd(script):
        return pc.cmd('cd "$HOME" && '+script)
    def upload(name,source):
        return cmd("echo "+base64.b64encode(source.encode()).decode()+" | base64 -d > "+name)
    def status(predicate):
        def match(row):
            current=(row.get("homeService") or {}).get("schedule")
            if not current:
                return False
            assert set(current)=={"total","enabled","failed","next","running","invalid"}
            assert not current["invalid"]
            return row["online"] and predicate(current)
        return pc.wait(match,24)
    try:
        pc.send("computer.create",preset="development",runtime="runc")
        pc.ready()
        status(lambda s:s["total"]==0)
        volumes=inventory()-initial
        assert len(volumes)==1
        pc.attach()
        upload("report.py",TASK)
        upload("check.py",HISTORY)
        upload("run.sh","exec python3 report.py\n")
        upload("delay.sh","echo entered >&2\nsleep 30\ntouch timeout-leak\n")
        upload("stop.sh",'echo "$NINOID_RUN_ID" >> called\nsleep 45\ntouch crash-leak\n')
        cmd("ln -s run.sh invalid.sh && ! ninoid-schedule install bad --every 1h invalid.sh && ! ninoid-schedule install bad --every 1s run.sh")
        start=time.monotonic()
        cmd('ninoid-schedule install report --every 5s run.sh --timeout 8s')
        pc.release()
        status(lambda s:s["enabled"]==1)
        time.sleep(10.8)
        pc.attach()
        cmd("python3 check.py first")
        first=elapsed(start)
        pc.release()
        pc.send("computer.sleep")
        pc.wait(lambda s:s["state"]=="sleeping")
        time.sleep(12.5)
        start=time.monotonic()
        pc.send("computer.start")
        pc.ready()
        pc.attach()
        cmd("python3 check.py wake")
        woke=elapsed(start)
        cmd('ninoid-schedule disable report && ninoid-schedule install deadline --every 1d delay.sh --timeout 2s && ninoid-schedule run deadline && ! ninoid-schedule run deadline')
        cmd("python3 check.py deadline")
        cmd('ninoid-schedule install cancel --every 1d delay.sh && ninoid-schedule run cancel && sleep .8 && ninoid-schedule disable cancel && python3 check.py cancel')
        cmd("ninoid-schedule remove cancel && ninoid-schedule install crash --every 1d stop.sh && ninoid-schedule run crash")
        row=status(lambda s:s["total"]==3 and s["enabled"]==2 and s["running"] and s["failed"]==1)
        cmd('test -s called && test ! -f timeout-leak')
        pc.disconnect()
        cid=owned(row,volumes)
        start=time.monotonic()
        assert docker("kill","--signal=KILL",cid)==cid
        new=pc.ready(row["generation"])
        assert new["recoveries"]==1
        status(lambda s:s["total"]==3 and s["enabled"]==2 and not s["running"] and s["failed"]==2)
        pc.attach()
        cmd("python3 check.py crash && test ! -f crash-leak && test ! -f timeout-leak")
        recovered=elapsed(start)
        cmd('ninoid-schedule disable deadline && ninoid-schedule disable crash && ninoid-schedule list')
        pc.release()
        status(lambda s:s["enabled"]==0 and s["total"]==3)
        pc.delete()
        assert inventory()==initial
        return dict(test="schedule",runtime="runc",intervalSeconds=5,detachedVerificationMs=first,
                    wakeVerifiedMs=woke,interruptionVerifiedMs=recovered,offlineReports=True,
                    uniqueSlots=True,coalescedSleep=True,boundedLogs=True,failedHistory=True,
                    timeoutEnforced=True,duplicateTriggerDenied=True,manualCancellation=True,
                    ambiguousRunNotRepeated=True,linkRejected=True,aggregateOnly=True,noVolumeLeak=True)
    finally:
        pc.delete()


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
