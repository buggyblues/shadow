"""Exercise the guest's actual CUA protocol inside an empty, offline desktop."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import time
import zlib


def tool(op, **fields):
    result = subprocess.run(
        ['python3', '-I', '/opt/computer_tools.py'],
        input=json.dumps(dict(op=op, **fields)), capture_output=True, text=True, timeout=8,
    )
    body = json.loads(result.stdout)
    assert result.returncode == 0, (op, body.get('error'))
    return body


def wait_page(color):
    deadline = time.monotonic() + 18
    while time.monotonic() < deadline:
        shot = tool('screenshot')
        png = base64.b64decode(shot['data'], validate=True)
        assert hashlib.sha256(png).hexdigest() == shot['sha256']
        assert (shot['width'], shot['height']) == (1280, 800)
        offset, chunks = 8, []
        while offset < len(png):
            size = int.from_bytes(png[offset:offset + 4], 'big')
            if png[offset + 4:offset + 8] == b'IDAT':
                chunks.append(png[offset + 8:offset + 8 + size])
            offset += 12 + size
        if zlib.decompress(b''.join(chunks)).count(bytes.fromhex(color)) > 100000:
            return
        time.sleep(.25)
    raise AssertionError('Desktop did not show expected page: ' + color)


def visible_window(window_class, visible=True):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        found = subprocess.run(['xdotool', 'search', '--onlyvisible', '--class', window_class],
                               capture_output=True, text=True, timeout=2)
        if found.returncode == 0 and visible:
            return found.stdout.splitlines()[0]
        if found.returncode == 1 and not visible:
            return None
        time.sleep(.1)
    raise AssertionError(f'Expected {window_class} visible={visible}')


assert not any(Path('/work').iterdir()), 'Use an empty disposable workspace'
assert {p.name for p in Path('/sys/class/net').iterdir()} == {'lo'}
deadline = time.monotonic() + 5
while not Path('/tmp/access-alive').exists():
    assert time.monotonic() < deadline, 'Desktop startup timed out'
    time.sleep(.05)
assert not Path('/tmp/home/.browser').exists()

# Exercise the real Dock with the same CUA click path used by a desktop Bot.
dock = visible_window('^tint2$')
info = subprocess.check_output(['xwininfo', '-id', dock], text=True)
bounds = {k.strip(): v.strip() for k, sep, v in (line.partition(':') for line in info.splitlines()) if sep}
assert (bounds['Absolute upper-left X'], bounds['Absolute upper-left Y']) == ('427', '706')
assert (bounds['Width'], bounds['Height']) == ('425', '78')
workarea = subprocess.check_output(['xprop', '-root', '_NET_WORKAREA'], text=True)
assert workarea.strip().endswith('0, 0, 1280, 706')
tool('click', x=600, y=420, button='right')
visible_window('^xfce4-appfinder$')
tool('key', keys=['esc'])
visible_window('^xfce4-appfinder$', visible=False)
assert not any(Path('/work').iterdir())
assert Path('/tmp/runtime/Xauthority').stat().st_mode & 0o077 == 0
files_class = r'^org\.gnome\.Nautilus$'
tool('click', x=533, y=745)
files_id = visible_window(files_class)
subprocess.run(['xdotool', 'windowminimize', files_id], check=True, timeout=2)
visible_window(files_class, visible=False)
tool('click', x=533, y=745)
assert visible_window(files_class) == files_id, 'Dock opened another file window'
subprocess.run(['xdotool', 'windowactivate', '--sync', files_id], check=True, timeout=2)
tool('key', keys=['alt', 'F4'])
visible_window(files_class, visible=False)
assert not any(Path('/work').iterdir()), 'Desktop wrote into the shared workspace'

page = b'''<!doctype html><input style="position:fixed;inset:0;width:100%;height:100%;
background:#15d9aa" onkeydown="if(event.key==='Enter' && this.value==='cua42\\u4e2d\\u6587')
this.style.background='#bc49ea'">'''
tool('write', path='probe.html', data=base64.b64encode(page).decode())
tool('browser', target='probe.html')
wait_page('15d9aa')
tab = tool('page', action='tabs')['tabs'][0][0]
tool('page', action='activate', tab=tab)
nodes = tool('page', action='inspect', tab=tab)['nodes']
field = next(n['node'] for n in nodes if n['role'] == 'textbox')
tool('page', action='focus', tab=tab, node=field)
tool('move', x=500, y=350)
tool('scroll', x=500, y=350, steps=2)
tool('drag', x=510, y=370, toX=610, toY=370)
tool('click', x=640, y=400, count=2)
tool('click', x=640, y=400)
tool('type', text='cua42')
tool('type', text='中文')
tool('key', keys=['enter'])
wait_page('bc49ea')


def status(proc):
    return dict(line.split(':\t', 1) for line in (proc / 'status').read_text().splitlines()
                if ':\t' in line)


baseline = int(status(Path('/proc/self'))['Seccomp_filters'])
renderers = 0
for proc in Path('/proc').glob('[0-9]*'):
    try:
        args = (proc / 'cmdline').read_bytes().replace(b'\0', b' ').split()
        if b'--type=renderer' not in args:
            continue
        info = status(proc)
        assert info['NoNewPrivs'] == '1' and int(info['CapEff'], 16) == 0
        assert baseline > 0 and int(info['Seccomp_filters']) > baseline
        renderers += 1
    except FileNotFoundError:
        continue
assert renderers
ports = {int(row.split()[1].split(':')[1], 16)
         for family in ('tcp', 'tcp6')
         for row in Path('/proc/net', family).read_text().splitlines()[1:]
         if row.split()[3] == '0A'}
assert ports == {5900}, ports
assert Path('/sys/fs/cgroup/pids.events').read_text().strip() == 'max 0'
print('Chromium CUA: screenshot, click, type, key and renderer sandbox passed')
