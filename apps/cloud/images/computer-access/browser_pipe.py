"""Expose selected Chromium operations on a private guest socket, never TCP."""
import fcntl
import json
import os
from pathlib import Path
import select
import socket
import time
from urllib.parse import unquote, urlsplit

SOCKET = '/tmp/home/browser-control.sock'


def _bind_or_handoff(args):
    listener = socket.socket(socket.AF_UNIX)
    try:
        listener.bind(SOCKET)
        return listener
    except OSError:
        listener.close()
    # Distinguish a live Chromium controller from a stale socket left by a crash.
    probe = socket.socket(socket.AF_UNIX)
    try:
        probe.settimeout(0.2)
        probe.connect(SOCKET)
    except OSError:
        Path(SOCKET).unlink(missing_ok=True)
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(SOCKET)
        return listener
    finally:
        probe.close()
    # Chromium sends a second launch to its existing process.
    os.execv(args[0], args)


# The private desktop has no debugging socket. The only allowed control
# message is a constant Browser.close written by this launcher. Chromium
# commits its own pending cookies. Never inspect a tab or export cookies.
LOCK = Path('/tmp/private-browser.lock')
CLOSING = Path('/tmp/private-browser.closing')


def profile_lock():
    return os.fdopen(os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                             0o600), 'r+b')


def close_private():
    deadline = time.monotonic() + 10
    with profile_lock() as lock:
        CLOSING.mkdir(mode=0o700, exist_ok=True)
        try:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError('Browser still running')
                    time.sleep(.05)
        finally:
            CLOSING.rmdir()


def launch_private(args):
    with profile_lock() as lock:
        if CLOSING.exists():
            raise ValueError('Profile is closing')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            # An existing Chromium process handles the additional window.
            os.execv(args[0], args)
        if CLOSING.exists():
            raise ValueError('Profile is closing')
        pid, send, receive = _open_browser(args)
        try:
            closing = False
            while not os.waitpid(pid, os.WNOHANG)[0]:
                if CLOSING.exists() and not closing:
                    os.write(send, b'{"id":1,"method":"Browser.close"}\0')
                    closing = True
                if select.select([receive], [], [], .15)[0] and not os.read(receive, 4096):
                    os.waitpid(pid, 0)
                    return
        finally:
            os.close(send)
            os.close(receive)


def _open_browser(args):
    incoming, send = os.pipe()
    receive, outgoing = os.pipe()
    pid = os.fork()
    if not pid:
        os.dup2(incoming, 3, inheritable=True)
        os.dup2(outgoing, 4, inheritable=True)
        os.execv(args[0], [*args[:1], '--remote-debugging-pipe', *args[1:]])
    os.close(incoming)
    os.close(outgoing)
    return pid, send, receive


def launch(args, target):
    listener = _bind_or_handoff(args)
    listener.listen(2)
    os.chmod(SOCKET, 0o600)
    pid, send, receive = _open_browser(args)
    buffer = bytearray()
    serial = 0

    def call(method, params, session=None):
        nonlocal serial
        serial += 1
        request = dict(id=serial, method=method, params=params)
        if session:
            request['sessionId'] = session
        os.write(send, json.dumps(request).encode() + b'\0')
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if b'\0' not in buffer:
                if not select.select([receive], [], [], .25)[0]:
                    continue
                chunk = os.read(receive, 65536)
                if not chunk or len(buffer) > 4 * 1024 * 1024:
                    raise EOFError()
                buffer.extend(chunk)
                continue
            end = buffer.index(0)
            message = json.loads(buffer[:end])
            del buffer[:end+1]
            if message.get('id') == serial:
                return message['result']
        raise TimeoutError()

    def action(request):
        pages = {}
        for tab in call('Target.getTargets', {})['targetInfos']:
            if tab['type'] != 'page':
                continue
            url = urlsplit(tab['url'])
            try:
                if url.scheme == 'file':
                    if url.netloc or not Path(unquote(url.path)).resolve().is_relative_to('/work'):
                        continue
                elif url.scheme in ('http', 'https'):
                    target(tab['url'])
                else:
                    continue
            except (ValueError, OSError):
                continue
            pages[tab['targetId']] = tab['title'][:160]
        if request['action'] == 'tabs':
            return dict(ok=True, tabs=list(pages.items())[:32])
        tab = request['tab']
        if tab not in pages:
            raise ValueError()
        if request['action'] == 'activate':
            call('Target.activateTarget', {'targetId': tab})
            return dict(ok=True)
        session = call('Target.attachToTarget', {'targetId': tab, 'flatten': True})['sessionId']
        try:
            if request['action'] == 'focus':
                call('DOM.focus', {'backendNodeId': request['node']}, session)
                return dict(ok=True)
            if request['action'] != 'inspect':
                raise ValueError()
            nodes = call('Accessibility.getFullAXTree', {'depth': 12}, session)['nodes']
            # No values, URLs, cookies, scripts or raw protocol responses.
            return dict(ok=True, nodes=[
                dict(node=n['backendDOMNodeId'], role=n['role']['value'],
                     name=str(n.get('name', {}).get('value', ''))[:160])
                for n in nodes if 'backendDOMNodeId' in n and not n['ignored']
                and n['role']['value'] in ('link', 'button', 'textbox', 'combobox', 'checkbox',
                                           'heading', 'radio', 'tab', 'menuitem', 'searchbox')
            ][:128])
        finally:
            try:
                call('Target.detachFromTarget', {'sessionId': session})
            except (OSError, KeyError, ValueError):
                pass

    try:
        listener.settimeout(.5)
        while not os.waitpid(pid, os.WNOHANG)[0]:
            try:
                client, _ = listener.accept()
            except TimeoutError:
                continue
            with client:
                client.settimeout(1)
                try:
                    req = json.loads(client.makefile('rb').readline(512))
                    client.sendall(json.dumps(action(req)).encode())
                except (OSError, ValueError, KeyError, TypeError):
                    continue
    finally:
        os.close(send)
        os.close(receive)
        listener.close()
        Path(SOCKET).unlink(missing_ok=True)
