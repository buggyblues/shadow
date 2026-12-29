"""Disposable native Linux development storage experiment. No managed disks are used."""

import argparse
import contextlib
import errno
import json
import os
import pathlib
import shutil
import statistics
import subprocess
import tempfile
import time

Path = pathlib.Path
MIB = 1024 * 1024
SIZE = 256 * MIB
UID, GID = os.getuid(), os.getgid()
TOOL = os.environ.get("NINOID_TEST_FUSE_BIN","")
IMAGE = os.environ.get("NINOID_TEST_IMAGE","")

# Keep both the command and payload constant across the direct and bounded cases.
WORK = r"""
import errno,hashlib,json,os,pathlib,sqlite3,subprocess,sys,time,shutil
os.chdir('/workspace/data')
assert os.geteuid()!=0
root=pathlib.Path('sample')
root.mkdir(mode=0o700)
os.chdir(root)
def run(*args):
    p=subprocess.run(args,capture_output=True)
    if p.returncode: raise RuntimeError(str(args[0])+': '+p.stderr.decode()[-440:])
    return p.stdout
phase={}
def step(name):
    global start
    phase[name]=round((time.monotonic()-start)*1e3,2)
    start=time.monotonic()
start=time.monotonic()
try:
    fd=os.open('readonly',os.O_CREAT|os.O_WRONLY|os.O_EXCL,0o444)
    os.write(fd,b'git')
    os.close(fd)
    phase['create0444']='ok'
except OSError as e:
    phase['create0444']=errno.errorcode[e.errno]
pathlib.Path('readonly').unlink(missing_ok=True)
run('git','init','--quiet')
for n in range(128):
    pathlib.Path(str(n)+'.txt').write_text(('test-%03d'%n)*64)
try:
    run('git','add','.')
    run('git','-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','initial')
    run('git','fsck','--no-progress')
    assert not run('git','status','--porcelain')
    step('git128Ms')
except RuntimeError as e:
    if 'insufficient permission for adding an object' not in str(e): raise
    phase['git128Ms']=None
    phase['gitResult']='object insertion denied'
    start=time.monotonic()
run(sys.executable,'-m','venv','--without-pip','venv')
assert run('venv/bin/python','-c','print(1)')==b'1\n'
script=pathlib.Path('executable')
script.write_text('#!/bin/sh\necho ok\n')
script.chmod(0o700)
os.symlink(script,'link')
assert run('./link')==b'ok\n'
step('venvExecMs')
a,b=[sqlite3.connect('db',timeout=0.1) for _ in range(2)]
assert a.execute('PRAGMA journal_mode=WAL').fetchone()==('wal',)
for con in (a,b): con.execute('PRAGMA synchronous=FULL')
a.execute('create table events(v int primary key)')
for x in range(40):
    with a: a.execute('insert into events values(?)',(x,))
    assert b.execute('select max(v) from events').fetchone()[0]==x
a.execute('begin immediate')
try: b.execute('begin immediate')
except sqlite3.OperationalError as e: assert 'locked' in str(e)
else: raise AssertionError('double sqlite lock')
a.rollback()
b.close()
assert a.execute('pragma integrity_check').fetchone()==('ok',)
a.close()
step('sqliteWal40Ms')
buf=b'1234'*(1<<18)
with open('part','wb') as w:
    for _ in range(32): w.write(buf)
    w.flush()
    os.fsync(w.fileno())
os.replace('part','data')
fd=os.open('.',os.O_DIRECTORY)
os.fsync(fd)
os.close(fd)
step('write32SyncMs')
with open('data','rb') as f:
    h=hashlib.sha256()
    for _ in range(32): h.update(f.read(1<<20))
step('read32Ms')
ref=hashlib.sha256()
for _ in range(32): ref.update(buf)
assert h.digest()==ref.digest()
os.chdir('..')
shutil.rmtree('sample')
print(json.dumps(phase))
"""

FILL = r"""
import errno,json,os
os.chdir('/workspace/data')
st=os.statvfs('.')
n=0
try:
    with open('fill','wb',buffering=0) as f:
        chunk=b'X'*(1<<20)
        for _ in range(270):
            n+=f.write(chunk)
        os.fsync(f.fileno())
except OSError as e:
    if e.errno!=errno.ENOSPC: raise
else: raise AssertionError('write limit was bypassed')
os.unlink('fill')
with open('recovered','wb') as f:
    f.write(b'can-write-after-full')
    f.flush()
    os.fsync(f.fileno())
print(json.dumps(dict(capacity=st.f_blocks*st.f_frsize,available=st.f_bavail*st.f_frsize,
                      filledBytes=n,limitErrno='ENOSPC')))
"""

MARK = r"""
import os,sqlite3
os.chdir('/workspace/data')
a=sqlite3.connect('crash.sqlite')
assert a.execute('pragma journal_mode=wal').fetchone()==('wal',)
a.execute('pragma synchronous=full')
a.execute('create table marks(v int primary key)')
for n in range(16):
    with a: a.execute('insert into marks values(?)',(n,))
with open('incoming','wb') as f:
    f.write(b'ack-before-exit')
    f.flush()
    os.fsync(f.fileno())
os.replace('incoming','ack')
fd=os.open('.',os.O_DIRECTORY)
os.fsync(fd)
os.close(fd)
os._exit(0)
"""

CHECK = r"""
import os,sqlite3
os.chdir('/workspace/data')
assert open('ack','rb').read()==b'ack-before-exit'
a=sqlite3.connect('file:crash.sqlite?mode=rw',uri=True)
assert a.execute('pragma integrity_check').fetchone()==('ok',)
assert a.execute('select count(*) from marks').fetchone()==(16,)
"""

def run(*args, check=True, timeout=30, **kw):
    return subprocess.run(args, check=check, capture_output=True, text=True, timeout=timeout, **kw)


def mount_info(path):
    return next((x for x in Path('/proc/self/mountinfo').read_text().splitlines()
                 if x.split(' ')[4] == str(path)), None)


@contextlib.contextmanager
def mounted(d):
    point = d/'export'/'data'
    assert mount_info(point) is None and not list(point.iterdir())
    opt = 'no_default_opts,default_permissions,nodev,nosuid,rw'
    if args.single_check:
        opt += ',fakeroot'
    env = {**os.environ, "LD_LIBRARY_PATH": os.environ["NINOID_TEST_FUSE_LIB"]}
    with (d/'helper.log').open('a') as log:
        p = subprocess.Popen([TOOL, d/'block', point, '-f', '-o', opt],
                             env=env, stdout=log, stderr=log)
    try:
        for _ in range(100):
            if p.poll() is not None:
                raise RuntimeError("fuse2fs exited early")
            if mount_info(point):
                break
            time.sleep(0.05)
        info = mount_info(point)
        assert info and ' - fuse' in info and f'user_id={UID}' in info
        assert all(s in info for s in ('nosuid','nodev','default_permissions'))
        assert 'allow_other' not in info
        for _ in range(40):
            if point.stat().st_uid == UID:
                break
            time.sleep(0.05)
        if point.stat().st_uid != UID:
            raise RuntimeError(f'wrong owner {point.stat().st_uid} '+(d/'helper.log').read_text()[-200:])
        point.chmod(0o700)
        yield p
    finally:
        if mount_info(point):
            run('fusermount3','-u',point)
        p.wait(timeout=10)
        assert mount_info(point) is None


def docker(d, script, bounded=True, as_other=False):
    source = d/'export'
    mount = f'type=bind,source={source},target=/workspace,readonly,bind-recursive=writable,bind-propagation=rprivate'
    if not bounded:
        mount = f'type=bind,source={d/"direct"},target=/workspace,bind-propagation=rprivate'
    user = ('1000:1000' if UID != 1000 else '1001:1001') if as_other else f'{UID}:{GID}'
    cid = run('docker','create', '--label=ninoid.test-only='+d.name,
              '--network','none','--cap-drop','ALL','--security-opt=no-new-privileges',
              '--read-only','--memory','224m','--memory-swap','224m','--cpus','.65',
              '--pids-limit','32','--tmpfs','/tmp:size=16m,mode=1777,nosuid,nodev',
              '--mount',mount,'--user',user,'--env','HOME=/workspace/data',
              '--entrypoint','python3',IMAGE,'-c',script).stdout.strip()
    assert len(cid)==64 and all(c in '0123456789abcdef' for c in cid)
    try:
        config = json.loads(run('docker','inspect',cid).stdout)[0]
        assert config['Config']['Labels']['ninoid.test-only']==d.name
        if bounded:
            bind = config['HostConfig']['Mounts'][0]
            assert bind['ReadOnly'] and bind['BindOptions']['ReadOnlyNonRecursive']
        out = run('docker','start','-a',cid,check=False,timeout=70)
        if out.returncode:
            raise RuntimeError(f'guest bounded={bounded}: '+out.stderr[-500:])
        return out.stdout
    finally:
        run('docker','rm','-f',cid)


def median(results):
    return {k:round(statistics.median(x[k] for x in results),2) for k,v in results[0].items() if isinstance(v,float) and all(isinstance(x.get(k),float) for x in results)}


def init(d):
    block = d/'block'
    with block.open('xb') as f:
        os.posix_fallocate(f.fileno(),0,SIZE)
    run('mkfs.ext4','-q','-m','0','-E',f'nodiscard,root_owner={UID}:{GID}',block)
    assert block.stat().st_size == SIZE and block.stat().st_blocks*512>=SIZE
    (d/'export').mkdir(mode=0o711)
    (d/'export'/'data').mkdir(mode=0o700)
    (d/'direct').mkdir(mode=0o700)
    (d/'direct'/'data').mkdir(mode=0o700)


def fsck(d):
    return run('e2fsck','-fn',d/'block',check=False).returncode


def probe(d):
    init(d)
    (d/'export').chmod(0o711)
    p = d/'export'/'data'
    with mounted(d) as proc:
        docker(d, """
import errno,os
try: os.listdir('/workspace/data')
except PermissionError: pass
else: raise AssertionError('unauthorized path')
""",as_other=True)
        docker(d, """
import os,errno
try: open('/workspace/escaped','xb')
except OSError as e: assert e.errno==errno.EROFS
else: raise AssertionError('parent writable')
assert os.statvfs('/workspace').f_flag&os.ST_RDONLY
with open('/workspace/data/private','xb') as f: f.write(b'private')
os.chmod('/workspace/data/private',0o400)
try: open('/workspace/data/private','wb')
except PermissionError: pass
else: raise AssertionError('mode ignored')
try: os.chown('/workspace/data/private',0,0)
except PermissionError: pass
else: raise AssertionError('changed owner')
os.unlink('/workspace/data/private')
assert not os.statvfs('/workspace/data').f_flag&os.ST_RDONLY
""")
        direct,bounded=[],[]
        for n in range(3):
            for mode in ([False,True] if n!=1 else [True,False]):
                (bounded if mode else direct).append(json.loads(docker(d,WORK,mode)))
        cap = json.loads(docker(d,FILL))
        pss = next(int(line.split()[1]) for line in Path(f'/proc/{proc.pid}/smaps_rollup').read_text().splitlines()
                   if line.startswith('Pss:'))
        assert not (d/'export'/'escaped').exists() and (d/'block').stat().st_size==SIZE
    assert fsck(d)==0
    with mounted(d):
        assert (p/'recovered').read_bytes()==b'can-write-after-full'
    assert fsck(d)==0
    return dict(imageMiB=SIZE//MIB,rawDirect=direct,rawBounded=bounded,
                medianDirect=median(direct),medianBounded=median(bounded),helperPssKiB=pss,
                bounds=cap,unprivileged=True,otherUidDenied=True,readOnlyParent=True,
                cleanRemount=True,fsckClean=True)


def crash(d):
    init(d)
    point=d/'export'/'data'
    with mounted(d) as proc:
        docker(d,MARK)
        proc.kill()
        proc.wait(timeout=10)
        try:
            (point/'late').write_text('late')
        except OSError as e:
            blocked=errno.errorcode[e.errno]
        else:
            raise AssertionError('backing directory exposed during helper loss')
    initial = fsck(d)
    result = dict(initialFsckCode=initial,blocked=blocked)
    if initial != 0:
        # Only the synthetic disposable image from this test is eligible for preen.
        result['preenCode']=run('e2fsck','-p',d/'block',check=False).returncode
    result['checkedFsckCode']=fsck(d)
    if result['checkedFsckCode']==0:
        try:
            with mounted(d):
                docker(d,CHECK)
        except RuntimeError:
            result['markerAndWal']='lost'
        else:
            result['markerAndWal']='survived'
    return result


def trial(fn):
    d = Path(tempfile.mkdtemp(prefix='bounded-',dir=Path.cwd()))
    try:
        return fn(d)
    finally:
        assert not mount_info(d/'export'/'data')
        shutil.rmtree(d)


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--single-check', action='store_true',help='test kernel-enforced permissions without a second helper-level DAC check')
    args = parser.parse_args()
    if os.environ.get('NINOID_TEST_DISPOSABLE')!='1' or UID==0 or GID==0 or not Path(TOOL).is_absolute():
        raise SystemExit('requires a disposable unprivileged fixture')
    assert str(Path.cwd()).isascii() and not any(x in str(Path.cwd()) for x in ', \n')
    assert shutil.disk_usage('.').free>4*1024*MIB
    IMAGE = run('docker','image','inspect','--format','{{.Id}}',IMAGE).stdout.strip()
    assert IMAGE.startswith('sha256:')
    data=trial(probe)
    data['helperSigkill']=[trial(crash) for _ in range(3)]
    data['permissionChecks']='kernel' if args.single_check else 'kernel+helper'
    data['modeAndOwnerEnforced']=True
    data['helperVersion']=os.environ.get('NINOID_TEST_FUSE_VERSION','unknown')
    print(json.dumps(data,indent=2))
