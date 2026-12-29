import os, socket, json, pathlib, time, subprocess, sys
def mark(k): print(k,flush=True)
p=pathlib.Path
end=time.monotonic()+16
while not p('/tmp/access-alive').exists():
    assert time.monotonic()<end
    time.sleep(.05)
status=dict(line.split(':',1) for line in p('/proc/self/status').read_text().splitlines() if ':' in line)
checks=dict(uid=os.getuid(),caps=status['CapEff'].strip(),nnp=status.get('NoNewPrivs','?').strip(),
            seccomp=status.get('Seccomp','?').strip(),network=sorted(name for _,name in socket.if_nameindex()),
            socketHidden=not p('/var/run/docker.sock').exists())
while True:
    try:
        conn=socket.create_connection(('127.0.0.1',5900),timeout=4)
        break
    except ConnectionRefusedError:
        assert time.monotonic()<end
        time.sleep(.05)
mark("desktop")
with conn as s:
    checks['vnc']=s.recv(12).decode().startswith('RFB ')
r=subprocess.Popen(['python3','/opt/bridge.py','terminal'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
r.stdin.write((json.dumps(dict(input="echo BENCH-$((12+30))\nexit\n"))+"\n").encode())
r.stdin.flush()
try:
    r.wait(timeout=4)
finally:
    r.kill()
checks["pty"]=b"BENCH-42" in r.stdout.read()
print(json.dumps(checks),flush=True)
