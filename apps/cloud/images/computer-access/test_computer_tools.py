"""Unit tests for computer_tools.py. No Docker, X11 server or network required."""
import base64
import ctypes as c
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch
import zlib

import browser_pipe
import computer_tools
import home


def parse_png(data):
    assert data[:8] == b'\x89PNG\r\n\x1a\n'
    pos = 8
    chunks = {}
    while pos < len(data):
        length = struct.unpack('>I', data[pos : pos + 4])[0]
        tag = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + length]
        crc = struct.unpack('>I', data[pos + 8 + length : pos + 12 + length])[0]
        assert crc == (zlib.crc32(tag + body) & 0xffffffff)
        chunks.setdefault(tag, []).append(body)
        pos += 12 + length
    assert pos == len(data)
    width, height, depth, color, comp, flt, interlace = struct.unpack('>IIBBBBB', chunks[b'IHDR'][0])
    assert (depth, color, comp, flt, interlace) == (8, 2, 0, 0, 0)
    raw = zlib.decompress(b''.join(chunks[b'IDAT']))
    stride = 1 + width * 3
    assert len(raw) == stride * height
    rows = []
    for y in range(height):
        assert raw[y * stride] == 0
        rows.append(raw[y * stride + 1 : (y + 1) * stride])
    return width, height, rows


class FakeX11:
    def __init__(self, width=1280, height=800, pixels=None, bpp=32, byte_order=0,
                 masks=(0xff0000, 0x00ff00, 0x0000ff), xtest_ok=True, fail_event_at=None):
        self.width = width
        self.height = height
        self.bpp = bpp
        self.byte_order = byte_order
        self.masks = masks
        self.xtest_ok = xtest_ok
        self.fail_event_at = fail_event_at
        self.opened = []
        self.closed = 0
        self.destroyed = 0
        self.synced = 0
        self.freed = 0
        self.events = []
        self._buf = None
        self._img = None
        if pixels is not None:
            self._buf = c.create_string_buffer(pixels, len(pixels))
            self._img = computer_tools._XImage(
                width=width,
                height=height,
                xoffset=0,
                format=2,
                data=c.addressof(self._buf),
                byte_order=byte_order,
                bitmap_unit=32,
                bitmap_bit_order=byte_order,
                bitmap_pad=32,
                depth=24,
                bytes_per_line=len(pixels) // height,
                bits_per_pixel=bpp,
                red_mask=masks[0],
                green_mask=masks[1],
                blue_mask=masks[2],
            )
        # Deterministic synthetic keymap for ASCII + control keys.
        self._named = {
            b'Control_L': 0xffe3,
            b'Control_R': 0xffe4,
            b'Alt_L': 0xffe9,
            b'Alt_R': 0xffea,
            b'Shift_L': 0xffe1,
            b'Shift_R': 0xffe2,
            b'Super_L': 0xffeb,
            b'Super_R': 0xffec,
            b'Return': 0xff0d,
            b'Tab': 0xff09,
            b'Escape': 0xff1b,
            b'BackSpace': 0xff08,
            b'Delete': 0xffff,
            b'Insert': 0xff63,
            b'space': 0x0020,
            b'Up': 0xff52,
            b'Down': 0xff54,
            b'Left': 0xff51,
            b'Right': 0xff53,
            b'Home': 0xff50,
            b'End': 0xff57,
            b'Page_Up': 0xff55,
            b'Page_Down': 0xff56,
            **{f'F{n}'.encode(): 0xffbd + n for n in range(1, 13)},
        }
        self._sym_to_code = {}
        self._code_to_syms = {}
        code = 10
        # Map named special keys
        for sym in self._named.values():
            self._sym_to_code[sym] = code
            self._code_to_syms[code] = (sym, 0)
            code += 1
        # Map lowercase/uppercase letter pairs
        for offset in range(26):
            lo = ord('a') + offset
            hi = ord('A') + offset
            self._sym_to_code[lo] = code
            self._sym_to_code[hi] = code
            self._code_to_syms[code] = (lo, hi)
            code += 1
        # Map shifted US punctuation/digits
        pairs = [
            ('1', '!'), ('2', '@'), ('3', '#'), ('4', '$'), ('5', '%'),
            ('6', '^'), ('7', '&'), ('8', '*'), ('9', '('), ('0', ')'),
            ('-', '_'), ('=', '+'), ('[', '{'), (']', '}'), (';', ':'),
            ("'", '"'), (',', '<'), ('.', '>'), ('/', '?'), ('`', '~'),
            ('\\', '|'),
        ]
        for lo_c, hi_c in pairs:
            lo, hi = ord(lo_c), ord(hi_c)
            self._sym_to_code[lo] = code
            self._sym_to_code[hi] = code
            self._code_to_syms[code] = (lo, hi)
            code += 1
        self._mappings = []

    def XOpenDisplay(self, name):
        self.opened.append(name)
        return 0x1234

    def XCloseDisplay(self, _dpy):
        self.closed += 1
        return 0

    def XDefaultScreen(self, _dpy):
        return 0

    def XRootWindow(self, _dpy, _screen):
        return 99

    def XDisplayWidth(self, _dpy, _screen):
        return self.width

    def XDisplayHeight(self, _dpy, _screen):
        return self.height

    def XGetImage(self, _dpy, _root, x, y, w, h, _planes, _fmt):
        if self._img is None:
            return c.POINTER(computer_tools._XImage)()
        assert (x, y, w, h) == (0, 0, self.width, self.height)
        return c.pointer(self._img)

    def XDestroyImage(self, _img):
        self.destroyed += 1
        return 0

    def XStringToKeysym(self, name):
        return self._named.get(name, 0)

    def XKeysymToKeycode(self, _dpy, sym):
        return self._sym_to_code.get(sym, 0)

    def XGetKeyboardMapping(self, _dpy, keycode, _count, syms_per_ref):
        pair = self._code_to_syms.get(keycode)
        if not pair:
            return c.POINTER(c.c_ulong)()
        syms_per_ref._obj.value = 2
        arr = (c.c_ulong * 2)(pair[0], pair[1])
        self._mappings.append(arr)
        return c.cast(arr, c.POINTER(c.c_ulong))

    def XFree(self, _ptr):
        self.freed += 1
        return 0

    def XSync(self, _dpy, _discard):
        self.synced += 1
        return 0

    def XTestQueryExtension(self, _dpy, *_refs):
        return 1 if self.xtest_ok else 0

    def _record(self, event):
        self.events.append(event)
        if self.fail_event_at is not None and len(self.events) == self.fail_event_at:
            return 0
        return 1

    def XTestFakeMotionEvent(self, _dpy, screen, x, y, _delay):
        return self._record(('motion', screen, x, y))

    def XTestFakeButtonEvent(self, _dpy, button, press, _delay):
        return self._record(('button', button, press))

    def XTestFakeKeyEvent(self, _dpy, keycode, press, _delay):
        return self._record(('key', keycode, press))


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.work = self.base / 'work'
        self.work.mkdir()
        p = patch.object(computer_tools, 'ROOT', self.work)
        p.start()
        self.addCleanup(p.stop)

    def test_workspace_crud_and_cas(self):
        self.assertEqual(computer_tools.dispatch({'op': 'list', 'path': ''}), {'items': []})
        self.assertEqual(computer_tools.dispatch({'op': 'mkdir', 'path': 'src'}), {'ok': True})
        payload = base64.b64encode(b'hello').decode()
        created = computer_tools.dispatch({'op': 'write', 'path': 'src/a.txt', 'data': payload})
        self.assertTrue(created['ok'])
        sha = hashlib.sha256(b'hello').hexdigest()
        self.assertEqual(created['sha256'], sha)
        # Creating over an existing file without expectedSha256 fails.
        with self.assertRaises(FileExistsError):
            computer_tools.dispatch({'op': 'write', 'path': 'src/a.txt', 'data': payload})
        # Reading returns exact bytes and digest.
        self.assertEqual(
            computer_tools.dispatch({'op': 'read', 'path': 'src/a.txt'}),
            {'data': payload, 'sha256': sha},
        )
        # Listing includes folder and file.
        root_items = computer_tools.dispatch({'op': 'list', 'path': ''})['items']
        self.assertEqual(len(root_items), 1)
        self.assertEqual(root_items[0]['name'], 'src')
        self.assertTrue(root_items[0]['folder'])
        # Wrong expectedSha256 is rejected with conflict.
        with self.assertRaises(computer_tools.Rejected) as ctx:
            computer_tools.dispatch({
                'op': 'write',
                'path': 'src/a.txt',
                'data': base64.b64encode(b'next').decode(),
                'expectedSha256': '0' * 64,
            })
        self.assertEqual(str(ctx.exception), 'conflict')
        # Matching expectedSha256 replaces atomically.
        updated = computer_tools.dispatch({
            'op': 'write',
            'path': 'src/a.txt',
            'data': base64.b64encode(b'next').decode(),
            'expectedSha256': sha,
        })
        self.assertEqual(updated['sha256'], hashlib.sha256(b'next').hexdigest())
        self.assertEqual((self.work / 'src/a.txt').read_bytes(), b'next')

    def test_workspace_security_boundaries(self):
        outside = self.base / 'secret.txt'
        outside.write_text('top-secret')
        (self.work / 'link.txt').symlink_to(outside)
        regular = self.work / 'real.txt'
        regular.write_text('ok')
        (self.work / 'hard.txt').hardlink_to(regular)
        # Symlinks and multi-link files are hidden from list and rejected on read.
        self.assertEqual(computer_tools.dispatch({'op': 'list', 'path': ''}), {'items': []})
        for path in ('link.txt', 'hard.txt', '../secret.txt', '/etc/passwd', 'a\\b', '', '.', '..'):
            with self.subTest(path=path), self.assertRaises(computer_tools.Rejected):
                computer_tools.dispatch({'op': 'read', 'path': path})
        # Oversized read and write rejected.
        big = self.work / 'big.bin'
        big.write_bytes(b'x' * (computer_tools.LIMIT + 1))
        with self.assertRaises(computer_tools.Rejected) as ctx:
            computer_tools.dispatch({'op': 'read', 'path': 'big.bin'})
        self.assertEqual(str(ctx.exception), 'too_large')
        with self.assertRaises(computer_tools.Rejected) as ctx:
            computer_tools.dispatch({
                'op': 'write',
                'path': 'too-big.bin',
                'data': base64.b64encode(b'x' * (computer_tools.LIMIT + 1)).decode(),
            })
        self.assertEqual(str(ctx.exception), 'too_large')
        # Non-canonical base64 rejected.
        with self.assertRaises(computer_tools.Rejected) as ctx:
            computer_tools.dispatch({'op': 'write', 'path': 'bad.bin', 'data': 'not-base64!'})
        self.assertEqual(str(ctx.exception), 'invalid_data')


class BrowserTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.work = self.base / 'work'
        self.work.mkdir()
        p = patch.object(computer_tools, 'ROOT', self.work)
        p.start()
        self.addCleanup(p.stop)

    def test_browser_validation_and_launch(self):
        page = self.work / 'index.html'
        page.write_text('<h1>ok</h1>')
        launcher_mod = {'target': lambda v: v, 'BROWSER': '/usr/bin/chromium'}
        proc = MagicMock()
        proc.wait.side_effect = subprocess.TimeoutExpired(cmd='chromium', timeout=0.4)
        with (
            patch('runpy.run_path', return_value=launcher_mod),
            patch('os.access', return_value=True),
            patch('subprocess.Popen', return_value=proc) as popen,
        ):
            res = computer_tools.dispatch({'op': 'browser', 'target': 'index.html'})
            self.assertEqual(res, {'ok': True})
            args = popen.call_args.args[0]
            self.assertEqual(args, [sys.executable, '-I', computer_tools.LAUNCHER, str(page)])
            res2 = computer_tools.dispatch({'op': 'browser', 'target': 'http://127.0.0.1:8080/'})
            self.assertEqual(res2, {'ok': True})

        for bad in (
            'https://example.com/',
            'http://example.com:8080/',
            'file:///work/index.html',
            'about:config',
            '../secret.html',
            'missing.html',
        ):
            with self.subTest(bad=bad), self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch({'op': 'browser', 'target': bad})
            self.assertEqual(str(ctx.exception), 'invalid_target')


class DesktopTests(unittest.TestCase):
    def test_screenshot_bgrx_lsb_and_msb(self):
        # 2x2 image: (R=10,G=20,B=30), (R=40,G=50,B=60) / (R=70,G=80,B=90), (R=100,G=110,B=120)
        pixels_lsb = bytes([
            30, 20, 10, 0,   60, 50, 40, 0,
            90, 80, 70, 0,  120, 110, 100, 0,
        ])
        fake = FakeX11(width=2, height=2, pixels=pixels_lsb, bpp=32, byte_order=0)
        with patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
            res = computer_tools.dispatch({'op': 'screenshot'})
        self.assertEqual(fake.opened, [b':1'])
        self.assertEqual(fake.closed, 1)
        self.assertEqual(fake.destroyed, 1)
        self.assertEqual(res['mimeType'], 'image/png')
        self.assertEqual((res['width'], res['height']), (2, 2))
        png = base64.b64decode(res['data'])
        self.assertEqual(res['sha256'], hashlib.sha256(png).hexdigest())
        w, h, rows = parse_png(png)
        self.assertEqual((w, h), (2, 2))
        self.assertEqual(rows, [bytes([10, 20, 30, 40, 50, 60]), bytes([70, 80, 90, 100, 110, 120])])

        # Also verify 32bpp MSBFirst (XRGB: pad, R, G, B)
        pixels_msb = bytes([
            0, 10, 20, 30,   0, 40, 50, 60,
            0, 70, 80, 90,   0, 100, 110, 120,
        ])
        fake_msb = FakeX11(width=2, height=2, pixels=pixels_msb, bpp=32, byte_order=1)
        with patch.object(computer_tools, 'load_x11', return_value=(fake_msb, fake_msb)):
            res_msb = computer_tools.dispatch({'op': 'screenshot'})
        _, _, rows_msb = parse_png(base64.b64decode(res_msb['data']))
        self.assertEqual(rows_msb, rows)

    def test_screenshot_unavailable(self):
        fake = FakeX11(width=2, height=2, pixels=None)
        with patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
            with self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch({'op': 'screenshot'})
        self.assertEqual(str(ctx.exception), 'desktop_unavailable')
        self.assertEqual(fake.closed, 1)

    def test_click_validation_and_events(self):
        fake = FakeX11(width=1280, height=800)
        with patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
            self.assertEqual(computer_tools.dispatch({'op': 'click', 'x': 640, 'y': 400}), {'ok': True})
            self.assertEqual(
                computer_tools.dispatch({'op': 'click', 'x': 10, 'y': 20, 'button': 'right'}),
                {'ok': True},
            )
        self.assertEqual(fake.events, [
            ('motion', 0, 640, 400), ('button', 1, 1), ('button', 1, 0),
            ('motion', 0, 10, 20), ('button', 3, 1), ('button', 3, 0),
        ])
        self.assertEqual(fake.synced, 2)
        self.assertEqual(fake.closed, 2)
        for bad in (
            {'op': 'click', 'x': True, 'y': 0},
            {'op': 'click', 'x': -1, 'y': 0},
            {'op': 'click', 'x': 1280, 'y': 0},
            {'op': 'click', 'x': 0, 'y': 800},
            {'op': 'click', 'x': 1.5, 'y': 10},
            {'op': 'click', 'x': 10, 'y': 10, 'button': 'double'},
            {'op': 'click', 'x': 10, 'y': 10, 'button': 1},
        ):
            with self.subTest(bad=bad), self.assertRaises(computer_tools.Rejected):
                computer_tools.dispatch(bad)

    def test_key_chord_and_security(self):
        fake = FakeX11()
        with patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
            self.assertEqual(computer_tools.dispatch({'op': 'key', 'keys': ['ctrl', 'l']}), {'ok': True})
        ctrl = fake._sym_to_code[fake._named[b'Control_L']]
        key_l = fake._sym_to_code[ord('l')]
        self.assertEqual(fake.events, [
            ('key', ctrl, 1), ('key', key_l, 1), ('key', key_l, 0), ('key', ctrl, 0),
        ])
        self.assertEqual(fake.synced, 1)
        self.assertEqual(fake.closed, 1)

        # Partial failure releases already pressed keys.
        failing = FakeX11(fail_event_at=2)
        with patch.object(computer_tools, 'load_x11', return_value=(failing, failing)):
            with self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch({'op': 'key', 'keys': ['ctrl', 'l']})
        self.assertEqual(str(ctx.exception), 'desktop_unavailable')
        self.assertEqual(failing.events, [('key', ctrl, 1), ('key', key_l, 1), ('key', ctrl, 0)])

        for bad in (
            [],
            ['ctrl', 'alt', 'shift', 'a', 'b'],
            ['ctrl', 'control'],
            ['Terminate_Server'],
            ['XF86PowerOff'],
            [''],
            [123],
            'Return',
        ):
            with self.subTest(bad=bad), patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
                with self.assertRaises(computer_tools.Rejected) as ctx:
                    computer_tools.dispatch({'op': 'key', 'keys': bad})
                self.assertEqual(str(ctx.exception), 'invalid_key')

    def test_type_shifted_characters_and_limits(self):
        fake = FakeX11()
        with patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
            self.assertEqual(computer_tools.dispatch({'op': 'type', 'text': 'aA:\n\t'}), {'ok': True})
        shift = fake._sym_to_code[fake._named[b'Shift_L']]
        key_a = fake._sym_to_code[ord('a')]
        key_colon = fake._sym_to_code[ord(':')]
        key_ret = fake._sym_to_code[fake._named[b'Return']]
        key_tab = fake._sym_to_code[fake._named[b'Tab']]
        self.assertEqual(fake.events, [
            ('key', key_a, 1), ('key', key_a, 0),
            ('key', shift, 1),
            ('key', key_a, 1), ('key', key_a, 0),
            ('key', key_colon, 1), ('key', key_colon, 0),
            ('key', shift, 0),
            ('key', key_ret, 1), ('key', key_ret, 0),
            ('key', key_tab, 1), ('key', key_tab, 0),
        ])
        self.assertEqual(fake.freed, 3)  # a, A, :

        # Failure while shift is held still releases shift.
        failing = FakeX11(fail_event_at=2)
        with patch.object(computer_tools, 'load_x11', return_value=(failing, failing)):
            with self.assertRaises(computer_tools.Rejected):
                computer_tools.dispatch({'op': 'type', 'text': 'A'})
        self.assertEqual(failing.events[-1], ('key', shift, 0))

        with patch.object(computer_tools, 'paste_utf8', return_value={'ok': True}) as paste:
            computer_tools.dispatch({'op': 'type', 'text': '中文'})
            paste.assert_called_once_with('中文')
        for bad in ('', 'x' * 513, 'hi\x00there', 'esc\x1b', '\ud800', 123):
            with self.subTest(bad=bad), self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch({'op': 'type', 'text': bad})
            self.assertEqual(str(ctx.exception), 'invalid_text')


class MainBoundaryTests(unittest.TestCase):
    def _run_main(self, raw_bytes):
        stdin = MagicMock()
        stdin.buffer = io.BytesIO(raw_bytes)
        stdout = io.StringIO()
        with patch.object(sys, 'stdin', stdin), patch.object(sys, 'stdout', stdout):
            code = computer_tools.main()
        return code, json.loads(stdout.getvalue())

    def test_schema_and_error_code_boundaries(self):
        for raw, expected in (
            (b'', 'invalid_request'),
            (b'{not json', 'invalid_request'),
            (b'[]', 'invalid_request'),
            (b'{"op":"exec","cmd":"id"}', 'invalid_request'),
            (b'{"op":"screenshot","display":":0"}', 'invalid_request'),
            (b'{"op":"click","x":1}', 'invalid_request'),
            (b'{"op":"click","x":NaN,"y":1}', 'invalid_request'),
            (b'x' * (computer_tools.REQUEST_LIMIT + 1), 'too_large'),
        ):
            with self.subTest(expected=expected, sample=raw[:40]):
                code, reply = self._run_main(raw)
                self.assertEqual(code, 1)
                self.assertEqual(reply, {'error': expected})

    def test_os_error_sanitization(self):
        with patch.object(computer_tools, 'dispatch', side_effect=OSError(errno.ENOENT, '/secret/path')):
            code, reply = self._run_main(b'{"op":"screenshot"}')
        self.assertEqual(code, 1)
        self.assertEqual(reply, {'error': 'not_found'})
        self.assertNotIn('secret', json.dumps(reply))

        with patch.object(computer_tools, 'dispatch', side_effect=RuntimeError('/internal/leak')):
            code, reply = self._run_main(b'{"op":"screenshot"}')
        self.assertEqual(code, 1)
        self.assertEqual(reply, {'error': 'failed'})
        self.assertNotIn('leak', json.dumps(reply))

    def test_isolated_subprocess_and_png_limit(self):
        script = Path(computer_tools.__file__).resolve()
        proc = subprocess.run(
            [sys.executable, '-I', str(script)],
            input=b'{"op":"exec","cmd":"whoami"}',
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(json.loads(proc.stdout.decode()), {'error': 'invalid_request'})
        self.assertEqual(proc.stderr, b'')

        with patch.object(computer_tools, 'LIMIT', 64):
            with self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.encode_png(2, 2, b'\x00' + b'\x01\x02\x03' * 2 + b'\x00' + b'\x04\x05\x06' * 2)
            self.assertEqual(str(ctx.exception), 'too_large')


class ExtendedCuaAndRuntimeTests(unittest.TestCase):
    def test_pointer_move_scroll_drag_and_double_click(self):
        fake = FakeX11(width=1280, height=800)
        with patch.object(computer_tools, 'load_x11', return_value=(fake, fake)):
            self.assertEqual(computer_tools.dispatch({'op': 'move', 'x': 100, 'y': 200}), {'ok': True})
            self.assertEqual(
                computer_tools.dispatch({'op': 'click', 'x': 100, 'y': 200, 'count': 2}),
                {'ok': True},
            )
            self.assertEqual(
                computer_tools.dispatch({'op': 'scroll', 'x': 50, 'y': 60, 'steps': -2}),
                {'ok': True},
            )
            self.assertEqual(
                computer_tools.dispatch({'op': 'drag', 'x': 10, 'y': 20, 'toX': 130, 'toY': 140}),
                {'ok': True},
            )
        self.assertEqual(fake.events[0], ('motion', 0, 100, 200))
        self.assertEqual(fake.events[1:6], [
            ('motion', 0, 100, 200),
            ('button', 1, 1), ('button', 1, 0),
            ('button', 1, 1), ('button', 1, 0),
        ])
        # Scroll up (negative steps) uses X11 button 4.
        self.assertEqual(fake.events[6:11], [
            ('motion', 0, 50, 60),
            ('button', 4, 1), ('button', 4, 0),
            ('button', 4, 1), ('button', 4, 0),
        ])
        # Drag presses button 1, interpolates 12 motion steps, then releases button 1.
        drag_events = fake.events[11:]
        self.assertEqual(drag_events[0], ('motion', 0, 10, 20))
        self.assertEqual(drag_events[1], ('button', 1, 1))
        self.assertEqual(drag_events[-2], ('motion', 0, 130, 140))
        self.assertEqual(drag_events[-1], ('button', 1, 0))

        # Mid-drag failure still releases mouse button and syncs.
        failing = FakeX11(width=1280, height=800, fail_event_at=4)
        with patch.object(computer_tools, 'load_x11', return_value=(failing, failing)):
            with self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch({'op': 'drag', 'x': 10, 'y': 20, 'toX': 130, 'toY': 140})
        self.assertEqual(str(ctx.exception), 'desktop_unavailable')
        self.assertEqual(failing.events[-1], ('button', 1, 0))
        self.assertGreaterEqual(failing.synced, 1)

    def test_page_strict_schema_and_paste_gtk_errors(self):
        tab = 'A' * 32
        for bad in (
            {'op': 'page', 'action': 'tabs', 'tab': tab},
            {'op': 'page', 'action': 'tabs', 'node': 1},
            {'op': 'page', 'action': 'inspect'},
            {'op': 'page', 'action': 'inspect', 'tab': tab, 'node': 1},
            {'op': 'page', 'action': 'focus', 'tab': tab},
            {'op': 'page', 'action': 'focus', 'tab': tab, 'node': 0},
            {'op': 'page', 'action': 'activate', 'tab': 'lowercase' + 'a' * 23},
        ):
            with self.subTest(bad=bad), self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch(bad)
            self.assertEqual(str(ctx.exception), 'invalid_request')

        # Missing libgtk-3.so.0 (e.g. BROWSER=none image) maps cleanly to desktop_unavailable.
        with patch.object(computer_tools.c, 'CDLL', side_effect=OSError('missing libgtk')):
            with self.assertRaises(computer_tools.Rejected) as ctx:
                computer_tools.dispatch({'op': 'type', 'text': '中文'})
            self.assertEqual(str(ctx.exception), 'desktop_unavailable')

    def test_browser_pipe_stale_socket_recovery(self):
        with TemporaryDirectory(dir='/tmp') as tmp:
            sock_path = os.path.join(tmp, 'browser-control.sock')
            # Create a stale Unix socket file with no listener.
            stale = socket.socket(socket.AF_UNIX)
            stale.bind(sock_path)
            stale.close()
            self.assertTrue(os.path.exists(sock_path))
            with patch.object(browser_pipe, 'SOCKET', sock_path):
                listener = browser_pipe._bind_or_handoff(['/usr/bin/chromium'])
                try:
                    listener.listen(1)
                    # While live, a second call hands off via os.execv instead of unlinking.
                    with patch('os.execv', side_effect=RuntimeError('handoff')) as execv:
                        with self.assertRaisesRegex(RuntimeError, 'handoff'):
                            browser_pipe._bind_or_handoff(['/usr/bin/chromium', 'about:blank'])
                        execv.assert_called_once_with(
                            '/usr/bin/chromium', ['/usr/bin/chromium', 'about:blank'],
                        )
                finally:
                    listener.close()

    def test_private_login_paths_only(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            src, dst = base / 'original', base / 'restored'
            keep = ['.codex/auth.json', '.local/share/opencode/auth.json',
                    '.config/gh/hosts.yml', '.config/glab-cli/config.yml',
                    '.browser/Default/Local Storage/leveldb/000001.log',
                    '.browser/Default/IndexedDB/https_site.test_0.indexeddb.leveldb/000007.ldb']
            exclude = ['.env', '.codex/config.toml', '.codex/history.jsonl',
                       '.browser/Default/Login Data', '.browser/Default/Extensions/manifest.json',
                       '.browser/Default/IndexedDB/https_site.test_0.indexeddb.leveldb/LOCK',
                       '.ssh/known_hosts', '.config/git/credentials', '.config/gcloud/logs/call.log']
            for name in keep + exclude:
                path = src / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b'{"fixture":true}' if name.endswith('auth.json') else b'test-state')
                path.chmod(0o755)
            (src / '.browser/Default/Cookies').symlink_to(src / '.env')
            os.link(src / '.env', src / '.browser/Local State')
            with patch.object(home, 'ROOT', src):
                saved = home.snapshot()
            with patch.object(home, 'ROOT', dst), patch.object(home, 'READY', base / 'ready'):
                home.restore(saved)
                with self.assertRaises(ValueError):
                    home.restore(saved)
            self.assertEqual(sorted(str(p.relative_to(dst)) for p in dst.rglob('*') if p.is_file()), sorted(keep))
            for name in keep:
                self.assertEqual((dst / name).read_bytes(), (src / name).read_bytes())
                self.assertEqual((dst / name).stat().st_mode & 0o777, 0o600)

    def test_private_login_invalid_or_oversized_never_admitted(self):
        row = ['.codex/auth.json', False, 'e30=']
        for payload in ([['../.codex/auth.json', False, 'AA==']],
                        [['/tmp/home/.codex/auth.json', False, 'AA==']],
                        [['.codex/auth.json', True, 'dGVzdA==']],
                        [['.codex/auth.json', False, '???']],
                        [['.codex/auth.json', False, 'ew==']],
                        [row, row], [row] * 2049):
            with TemporaryDirectory() as tmp:
                base = Path(tmp).resolve()
                with patch.object(home, 'ROOT', base / 'profile'), patch.object(home, 'READY', base / 'ready'):
                    with self.assertRaises((ValueError, FileExistsError)):
                        home.restore(home.gzip.compress(json.dumps(payload).encode()))
                self.assertFalse((base / 'ready').exists())
        with TemporaryDirectory() as tmp, patch.object(home, 'LIMIT', 256):
            base = Path(tmp).resolve()
            with patch.object(home, 'ROOT', base / 'profile'), patch.object(home, 'READY', base / 'ready'):
                with self.assertRaises(ValueError):
                    home.restore(home.gzip.compress(b'[]' + b' ' * 1024))
                self.assertFalse((base / 'ready').exists())
                auth = base / 'profile/.codex/auth.json'
                auth.parent.mkdir(mode=0o700)
                auth.write_bytes(b'x' * 257)
                with self.assertRaises(ValueError):
                    home.snapshot()

    def test_rejects_torn_credentials_and_sqlite_sidecar_links(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            with patch.object(home, 'ROOT', base):
                key = base / '.codex/auth.json'
                key.parent.mkdir()
                key.write_text('{"tokens":')
                with self.assertRaises(ValueError):
                    home.snapshot()
                key.write_text('{"tokens":{}}')
                self.assertTrue(home.snapshot())
                cookie = base / '.browser/Default/Cookies'
                cookie.parent.mkdir(parents=True)
                sqlite3.connect(cookie).close()
                (cookie.parent / 'Cookies-wal').symlink_to(key)
                with self.assertRaises(ValueError):
                    home.snapshot()

    def test_home_snapshot_and_restore_with_wal_cookies(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            src = base / 'src'
            dst = base / 'dst'
            src.mkdir(mode=0o700)
            (src / '.gitconfig').write_text('[user]\nname=Test\n')
            (src / '.local/bin').mkdir(parents=True)
            tool = src / '.local/bin/hello'
            tool.write_text('#!/bin/sh\necho hi\n')
            tool.chmod(0o700)
            # Symlinks and disallowed files must not enter the snapshot.
            (src / '.ssh').mkdir()
            (src / '.ssh/id_rsa').write_text('never')
            (src / '.local/link').symlink_to('/etc/hosts')
            # Real SQLite WAL database for Chromium Cookies.
            cookies_dir = src / '.browser/Default/Network'
            cookies_dir.mkdir(parents=True)
            cookies_path = cookies_dir / 'Cookies'
            conn = sqlite3.connect(cookies_path)
            conn.execute('PRAGMA journal_mode=WAL')
            conn.execute('CREATE TABLE cookies (name TEXT, val TEXT)')
            conn.execute("INSERT INTO cookies VALUES ('sid', 'ok')")
            conn.commit()
            try:
                with patch.object(home, 'ROOT', src):
                    archive = home.snapshot()
            finally:
                conn.close()

            with patch.object(home, 'ROOT', dst), patch.object(home, 'READY', base / 'ready'):
                home.restore(archive)
            self.assertTrue((base / 'ready').exists())
            self.assertFalse((dst / '.gitconfig').exists())
            self.assertFalse((dst / '.local/bin/hello').exists())
            self.assertFalse((dst / '.ssh').exists())
            self.assertFalse((dst / '.local/link').exists())
            restored_db = sqlite3.connect(dst / '.browser/Default/Network/Cookies')
            try:
                rows = restored_db.execute('SELECT name, val FROM cookies').fetchall()
                self.assertEqual(rows, [('sid', 'ok')])
            finally:
                restored_db.close()


if __name__ == '__main__':
    unittest.main()
