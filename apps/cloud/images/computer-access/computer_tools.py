"""A single bounded request for the owner's existing workspace or :1 desktop.

Run using python3 -I /opt/computer_tools.py. No workspace code or imported
modules, host paths, process identifiers, command strings or display names
are accepted as instructions. The caller authorizes the operation and guest.
"""
import base64
from contextlib import contextmanager
import ctypes as c
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import socket
import stat
import struct
import subprocess
import sys
import time
import zlib

ROOT = Path('/work')
LAUNCHER = '/opt/browser.py'
LIMIT = 1024 * 1024
REQUEST_LIMIT = 4 * ((LIMIT + 2) // 3) + 8192
WIDTH, HEIGHT = 1280, 800
# Required keys and the only optional keys, grouped by capability. Validate
# before accessing files, opening an X connection or launching a browser.
SCHEMA = {
    'list': ({'path'}, set()),
    'read': ({'path'}, set()),
    'write': ({'path', 'data'}, {'expectedSha256'}),
    'mkdir': ({'path'}, set()),
    'browser': ({'target'}, set()),
    'page': ({'action'}, {'tab', 'node'}),
    'screenshot': (set(), set()),
    'click': ({'x', 'y'}, {'button', 'count'}),
    'move': ({'x', 'y'}, set()),
    'scroll': ({'x', 'y', 'steps'}, set()),
    'drag': ({'x', 'y', 'toX', 'toY'}, set()),
    'key': ({'keys'}, set()),
    'type': ({'text'}, set()),
}


class Rejected(Exception):
    """Only constant, public error codes may cross the process boundary."""


def require(condition, code='invalid_request'):
    if not condition:
        raise Rejected(code)


def components(path, allow_root=False):
    require(isinstance(path, str), 'invalid_path')
    if not path and allow_root:
        return []
    require(len(path.encode()) <= 512 and '\\' not in path and path.isprintable(), 'invalid_path')
    result = path.split('/')
    require(all(n not in ('', '.', '..') and len(n.encode()) <= 255 for n in result), 'invalid_path')
    return result


@contextmanager
def directory(parts):
    # Match bridge.directory's dir_fd discipline. Pin every directory, including
    # the mount root, without following mutable symlinks or changing cwd.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(ROOT, flags)
    try:
        for name in parts:
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def inspect_file(fd, name):
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'invalid_path')
    return info


def read_file(fd, name):
    before = inspect_file(fd, name)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
    with os.fdopen(os.open(name, flags, dir_fd=fd), 'rb') as source:
        info = os.fstat(source.fileno())
        require(os.path.samestat(before, info) and info.st_nlink == 1, 'conflict')
        data = source.read(LIMIT + 1)
        require(len(data) <= LIMIT, 'too_large')
        require(os.fstat(source.fileno()).st_ctime_ns == info.st_ctime_ns, 'conflict')
        return data, info


def entries(fd, parts):
    items = []
    with os.scandir(fd) as listing:
        for entry in listing:
            try:
                components('/'.join([*parts, entry.name]))
                info = entry.stat(follow_symlinks=False)
            except (FileNotFoundError, Rejected, UnicodeError):
                continue
            folder = stat.S_ISDIR(info.st_mode)
            if folder or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
                items.append(dict(name=entry.name, folder=folder, bytes=info.st_size))
                if len(items) == 1024:
                    break
    return dict(items=items)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_file(fd, name, request):
    encoded = request['data']
    require(isinstance(encoded, str), 'invalid_data')
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise Rejected('invalid_data') from None
    require(len(data) <= LIMIT, 'too_large')
    require(base64.b64encode(data).decode() == encoded, 'invalid_data')
    expected = request.get('expectedSha256')
    if 'expectedSha256' in request:
        require(isinstance(expected, str) and re.fullmatch('[0-9a-f]{64}', expected))
    # Serialize competing tool writes. The desktop editor may not take this
    # lock, so also recheck its file identity and change time before replacing.
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if expected:
        try:
            previous, info = read_file(fd, name)
        except FileNotFoundError:
            raise Rejected('conflict') from None
        require(digest(previous) == expected and info.st_mode & 0o200, 'conflict')
    temporary = '.write-' + secrets.token_hex(16)
    raw = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                  0o600, dir_fd=fd)
    try:
        with os.fdopen(raw, 'wb') as out:
            out.write(data)
            out.flush()
            if expected:
                os.fchmod(out.fileno(), info.st_mode & 0o777)
            os.fsync(out.fileno())
            staged = os.fstat(out.fileno())
        require(os.path.samestat(staged, inspect_file(fd, temporary)), 'conflict')
        if expected:
            current = inspect_file(fd, name)
            require(os.path.samestat(current, info) and current.st_ctime_ns == info.st_ctime_ns,
                    'conflict')
            os.replace(temporary, name, src_dir_fd=fd, dst_dir_fd=fd)
            temporary = None
        else:
            # link() publishes the complete file only if the name is unused.
            os.link(temporary, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
    finally:
        if temporary:
            os.unlink(temporary, dir_fd=fd)
    return dict(ok=True, sha256=digest(data))


def workspace(op, request):
    parts = components(request['path'], allow_root=op == 'list')
    if op == 'list':
        with directory(parts) as fd:
            return entries(fd, parts)
    name = parts.pop()
    with directory(parts) as fd:
        if op == 'read':
            data, _ = read_file(fd, name)
            return dict(data=base64.b64encode(data).decode(), sha256=digest(data))
        if op == 'mkdir':
            os.mkdir(name, 0o700, dir_fd=fd)
            return dict(ok=True)
        return write_file(fd, name, request)


def browser_target(value):
    require(isinstance(value, str) and value.isprintable() and '\\' not in value,
            'invalid_target')
    if not value:
        return ''
    if value.startswith('https://'):
        require(len(value.encode()) <= 2048, 'invalid_target')
        return value  # browser.target enforces the operator's allowlist.
    if value.startswith('http://'):
        require(len(value.encode()) <= 2048 and re.match(
            r'^http://(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]{1,5}(?:[/?#]|$)', value
        ), 'invalid_target')
        return value
    require('://' not in value and not re.match(r'^[a-zA-Z][\w+.-]*:', value), 'invalid_target')
    parts = components(value.removeprefix(str(ROOT) + '/'))
    with directory(parts[:-1]) as fd:
        inspect_file(fd, parts[-1])
    return str(ROOT.joinpath(*parts))


def open_browser(value):
    # Use the same validated launcher and profile as the owner's terminal.
    # Validate again in the child immediately before the browser is started.
    try:
        target = browser_target(value)
        launcher = runpy.run_path(LAUNCHER)
        launcher['target'](target)
    except (Rejected, OSError, ValueError):
        raise Rejected('invalid_target') from None
    require(os.access(launcher['BROWSER'], os.X_OK), 'browser_unavailable')
    child = subprocess.Popen(
        [sys.executable, '-I', LAUNCHER, target], cwd=ROOT,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        require(child.wait(timeout=0.4) == 0, 'browser_unavailable')
    except subprocess.TimeoutExpired:
        pass  # A first launch owns the browser until the user closes it.
    return dict(ok=True)


DISPLAY = b':1'
ALL_PLANES = c.c_ulong(-1).value
ZPIXMAP = 2
BUTTONS = {'left': 1, 'middle': 2, 'right': 3}
KEY_ALIASES = {
    'ctrl': 'Control_L',
    'control': 'Control_L',
    'control_l': 'Control_L',
    'control_r': 'Control_R',
    'alt': 'Alt_L',
    'alt_l': 'Alt_L',
    'alt_r': 'Alt_R',
    'shift': 'Shift_L',
    'shift_l': 'Shift_L',
    'shift_r': 'Shift_R',
    'super': 'Super_L',
    'meta': 'Super_L',
    'super_l': 'Super_L',
    'super_r': 'Super_R',
    'enter': 'Return',
    'return': 'Return',
    'tab': 'Tab',
    'esc': 'Escape',
    'escape': 'Escape',
    'backspace': 'BackSpace',
    'delete': 'Delete',
    'del': 'Delete',
    'insert': 'Insert',
    'space': 'space',
    'up': 'Up',
    'down': 'Down',
    'left': 'Left',
    'right': 'Right',
    'home': 'Home',
    'end': 'End',
    'pageup': 'Page_Up',
    'page_up': 'Page_Up',
    'pagedown': 'Page_Down',
    'page_down': 'Page_Down',
    **{f'f{n}': f'F{n}' for n in range(1, 13)},
}


class _XImage(c.Structure):
    _fields_ = [
        ('width', c.c_int),
        ('height', c.c_int),
        ('xoffset', c.c_int),
        ('format', c.c_int),
        ('data', c.c_void_p),
        ('byte_order', c.c_int),
        ('bitmap_unit', c.c_int),
        ('bitmap_bit_order', c.c_int),
        ('bitmap_pad', c.c_int),
        ('depth', c.c_int),
        ('bytes_per_line', c.c_int),
        ('bits_per_pixel', c.c_int),
        ('red_mask', c.c_ulong),
        ('green_mask', c.c_ulong),
        ('blue_mask', c.c_ulong),
    ]


def load_x11():
    try:
        x11 = c.CDLL('libX11.so.6')
        xtst = c.CDLL('libXtst.so.6')
    except OSError:
        raise Rejected('desktop_unavailable') from None
    x11.XOpenDisplay.argtypes = [c.c_char_p]
    x11.XOpenDisplay.restype = c.c_void_p
    x11.XCloseDisplay.argtypes = [c.c_void_p]
    x11.XCloseDisplay.restype = c.c_int
    x11.XDefaultScreen.argtypes = [c.c_void_p]
    x11.XDefaultScreen.restype = c.c_int
    x11.XRootWindow.argtypes = [c.c_void_p, c.c_int]
    x11.XRootWindow.restype = c.c_ulong
    x11.XDisplayWidth.argtypes = [c.c_void_p, c.c_int]
    x11.XDisplayWidth.restype = c.c_int
    x11.XDisplayHeight.argtypes = [c.c_void_p, c.c_int]
    x11.XDisplayHeight.restype = c.c_int
    x11.XGetImage.argtypes = [
        c.c_void_p, c.c_ulong, c.c_int, c.c_int, c.c_uint, c.c_uint, c.c_ulong, c.c_int,
    ]
    x11.XGetImage.restype = c.POINTER(_XImage)
    x11.XDestroyImage.argtypes = [c.POINTER(_XImage)]
    x11.XDestroyImage.restype = c.c_int
    x11.XStringToKeysym.argtypes = [c.c_char_p]
    x11.XStringToKeysym.restype = c.c_ulong
    x11.XKeysymToKeycode.argtypes = [c.c_void_p, c.c_ulong]
    x11.XKeysymToKeycode.restype = c.c_ubyte
    x11.XGetKeyboardMapping.argtypes = [c.c_void_p, c.c_ubyte, c.c_int, c.POINTER(c.c_int)]
    x11.XGetKeyboardMapping.restype = c.POINTER(c.c_ulong)
    x11.XFree.argtypes = [c.c_void_p]
    x11.XFree.restype = c.c_int
    x11.XSync.argtypes = [c.c_void_p, c.c_int]
    x11.XSync.restype = c.c_int
    xtst.XTestQueryExtension.argtypes = [
        c.c_void_p, c.POINTER(c.c_int), c.POINTER(c.c_int), c.POINTER(c.c_int), c.POINTER(c.c_int),
    ]
    xtst.XTestQueryExtension.restype = c.c_int
    xtst.XTestFakeMotionEvent.argtypes = [c.c_void_p, c.c_int, c.c_int, c.c_int, c.c_ulong]
    xtst.XTestFakeMotionEvent.restype = c.c_int
    xtst.XTestFakeButtonEvent.argtypes = [c.c_void_p, c.c_uint, c.c_int, c.c_ulong]
    xtst.XTestFakeButtonEvent.restype = c.c_int
    xtst.XTestFakeKeyEvent.argtypes = [c.c_void_p, c.c_uint, c.c_int, c.c_ulong]
    xtst.XTestFakeKeyEvent.restype = c.c_int
    return x11, xtst


@contextmanager
def display(need_input=False):
    x11, xtst = load_x11()
    dpy = x11.XOpenDisplay(DISPLAY)
    require(dpy, 'desktop_unavailable')
    try:
        if need_input:
            ev, err, maj, min_v = c.c_int(), c.c_int(), c.c_int(), c.c_int()
            require(
                xtst.XTestQueryExtension(dpy, c.byref(ev), c.byref(err), c.byref(maj), c.byref(min_v)),
                'desktop_unavailable',
            )
        yield x11, xtst, dpy, x11.XDefaultScreen(dpy)
    finally:
        x11.XCloseDisplay(dpy)


def _png_chunk(tag, body):
    return struct.pack('>I', len(body)) + tag + body + struct.pack('>I', zlib.crc32(tag + body) & 0xffffffff)


def encode_png(width, height, scanlines):
    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    head = b'\x89PNG\r\n\x1a\n' + _png_chunk(b'IHDR', ihdr)
    tail = _png_chunk(b'IEND', b'')
    for level in (6, 9):
        png = head + _png_chunk(b'IDAT', zlib.compress(scanlines, level)) + tail
        if len(png) <= LIMIT:
            return png
    raise Rejected('too_large')


def _channel_offset(mask, bpp, byte_order):
    require(mask in (0xff, 0xff00, 0xff0000, 0xff000000), 'desktop_unavailable')
    shift = (mask & -mask).bit_length() - 1
    index = shift // 8
    step = bpp // 8
    require(0 <= index < step, 'desktop_unavailable')
    return index if byte_order == 0 else (step - 1) - index


def screenshot():
    with display(need_input=False) as (x11, _xtst, dpy, screen):
        width = x11.XDisplayWidth(dpy, screen)
        height = x11.XDisplayHeight(dpy, screen)
        require(1 <= width <= WIDTH and 1 <= height <= HEIGHT, 'desktop_unavailable')
        root = x11.XRootWindow(dpy, screen)
        image = x11.XGetImage(dpy, root, 0, 0, width, height, ALL_PLANES, ZPIXMAP)
        require(bool(image), 'desktop_unavailable')
        try:
            meta = image.contents
            require(
                meta.width == width and meta.height == height and bool(meta.data),
                'desktop_unavailable',
            )
            require(meta.bits_per_pixel in (24, 32), 'desktop_unavailable')
            step = meta.bits_per_pixel // 8
            stride = meta.bytes_per_line
            require(stride >= width * step, 'desktop_unavailable')
            r_i = _channel_offset(meta.red_mask, meta.bits_per_pixel, meta.byte_order)
            g_i = _channel_offset(meta.green_mask, meta.bits_per_pixel, meta.byte_order)
            b_i = _channel_offset(meta.blue_mask, meta.bits_per_pixel, meta.byte_order)
            raw = c.string_at(meta.data, stride * height)
        finally:
            x11.XDestroyImage(image)
    row_bytes = width * step
    scanline_len = 1 + width * 3
    scanlines = bytearray(scanline_len * height)
    raw_view = memoryview(raw)
    out_view = memoryview(scanlines)
    for y in range(height):
        src = raw_view[y * stride : y * stride + row_bytes]
        dst = out_view[y * scanline_len + 1 : (y + 1) * scanline_len]
        dst[0::3] = src[r_i::step]
        dst[1::3] = src[g_i::step]
        dst[2::3] = src[b_i::step]
    png = encode_png(width, height, scanlines)
    return dict(
        mimeType='image/png',
        width=width,
        height=height,
        data=base64.b64encode(png).decode(),
        sha256=digest(png),
    )


def pointer(op, x, y, button='left', count=1, steps=1, toX=0, toY=0):
    require(type(x) is int and type(y) is int, 'invalid_request')
    require(0 <= x < WIDTH and 0 <= y < HEIGHT, 'invalid_request')
    require(isinstance(button, str) and button in BUTTONS, 'invalid_request')
    require(type(count) is int and count in (1, 2))
    require(type(steps) is int and 0 < abs(steps) <= 12)
    require(type(toX) is int and type(toY) is int and 0 <= toX < WIDTH and 0 <= toY < HEIGHT)
    code = BUTTONS[button]
    if op == 'scroll':
        code, count = (5 if steps > 0 else 4), abs(steps)
    with display(need_input=True) as (x11, xtst, dpy, screen):
        width = x11.XDisplayWidth(dpy, screen)
        height = x11.XDisplayHeight(dpy, screen)
        require(0 <= x < width and 0 <= y < height, 'invalid_request')
        require(toX < width and toY < height)
        try:
            require(xtst.XTestFakeMotionEvent(dpy, screen, x, y, 0) != 0, 'desktop_unavailable')
            for _ in range(0 if op == 'move' else count):
                require(xtst.XTestFakeButtonEvent(dpy, code, 1, 0) != 0, 'desktop_unavailable')
                try:
                    if op == 'drag':
                        for tick in range(1, 13):
                            px, py = x + (toX-x)*tick//12, y + (toY-y)*tick//12
                            require(xtst.XTestFakeMotionEvent(dpy, screen, px, py, 12) != 0,
                                    'desktop_unavailable')
                finally:
                    xtst.XTestFakeButtonEvent(dpy, code, 0, 0)
        finally:
            x11.XSync(dpy, 0)
    return dict(ok=True)


def _resolve_keysym(x11, name):
    require(isinstance(name, str) and 1 <= len(name) <= 32, 'invalid_key')
    if len(name) == 1 and 0x20 <= ord(name) <= 0x7e:
        return ord(name)
    canonical = KEY_ALIASES.get(name.lower())
    require(canonical is not None, 'invalid_key')
    sym = x11.XStringToKeysym(canonical.encode('ascii'))
    require(sym != 0, 'invalid_key')
    return sym


def press_keys(keys):
    require(isinstance(keys, list) and 1 <= len(keys) <= 4, 'invalid_key')
    with display(need_input=True) as (x11, xtst, dpy, _screen):
        codes = []
        for name in keys:
            sym = _resolve_keysym(x11, name)
            code = x11.XKeysymToKeycode(dpy, sym)
            require(code != 0 and code not in codes, 'invalid_key')
            codes.append(code)
        pressed = []
        try:
            for code in codes:
                require(xtst.XTestFakeKeyEvent(dpy, code, 1, 0) != 0, 'desktop_unavailable')
                pressed.append(code)
        finally:
            for code in reversed(pressed):
                xtst.XTestFakeKeyEvent(dpy, code, 0, 0)
            x11.XSync(dpy, 0)
    return dict(ok=True)


def _needs_shift(x11, dpy, keycode, keysym):
    syms_per = c.c_int(0)
    mapping = x11.XGetKeyboardMapping(dpy, keycode, 1, c.byref(syms_per))
    require(bool(mapping), 'desktop_unavailable')
    try:
        count = syms_per.value
        if count >= 1 and mapping[0] == keysym:
            return False
        if count >= 2 and mapping[1] == keysym:
            return True
        raise Rejected('invalid_text')
    finally:
        x11.XFree(mapping)


def load_gtk():
    try:
        gtk = c.CDLL('libgtk-3.so.0')
    except OSError:
        raise Rejected('desktop_unavailable') from None
    gtk.gtk_init_check.argtypes = [c.c_void_p, c.c_void_p]
    gtk.gtk_init_check.restype = c.c_int
    gtk.gdk_atom_intern_static_string.argtypes = [c.c_char_p]
    gtk.gdk_atom_intern_static_string.restype = c.c_void_p
    gtk.gtk_clipboard_get.argtypes = [c.c_void_p]
    gtk.gtk_clipboard_get.restype = c.c_void_p
    gtk.gtk_clipboard_set_text.argtypes = [c.c_void_p, c.c_char_p, c.c_int]
    gtk.gtk_clipboard_set_text.restype = None
    gtk.gtk_clipboard_clear.argtypes = [c.c_void_p]
    gtk.gtk_clipboard_clear.restype = None
    gtk.gtk_events_pending.argtypes = []
    gtk.gtk_events_pending.restype = c.c_int
    gtk.gtk_main_iteration_do.argtypes = [c.c_int]
    gtk.gtk_main_iteration_do.restype = c.c_int
    gtk.gdk_display_get_default.argtypes = []
    gtk.gdk_display_get_default.restype = c.c_void_p
    gtk.gdk_display_sync.argtypes = [c.c_void_p]
    gtk.gdk_display_sync.restype = None
    return gtk


def paste_utf8(text):
    # Serve the selection only during the authorized input operation. Never
    # read a previous clipboard value or pass the text via process arguments.
    gtk = load_gtk()
    require(gtk.gtk_init_check(None, None), 'desktop_unavailable')
    atom = c.c_void_p(gtk.gdk_atom_intern_static_string(b'CLIPBOARD'))
    clipboard = c.c_void_p(gtk.gtk_clipboard_get(atom))
    require(clipboard.value, 'desktop_unavailable')
    gtk.gtk_clipboard_set_text(clipboard, text.encode('utf-8'), -1)
    # Flush XSetSelectionOwner to :1 before sending Ctrl+V on a separate X connection.
    dpy = gtk.gdk_display_get_default()
    if dpy:
        gtk.gdk_display_sync(dpy)
    while gtk.gtk_events_pending():
        gtk.gtk_main_iteration_do(0)
    try:
        press_keys(['ctrl', 'v'])
        deadline = time.monotonic() + .5
        while time.monotonic() < deadline:
            gtk.gtk_main_iteration_do(0)
            time.sleep(.002)
    finally:
        gtk.gtk_clipboard_clear(clipboard)
        if dpy:
            gtk.gdk_display_sync(dpy)
    return dict(ok=True)


def type_text(text):
    require(isinstance(text, str) and 1 <= len(text) <= 512, 'invalid_text')
    require(all(ch in ('\n', '\t') or ch.isprintable() for ch in text), 'invalid_text')
    if not text.isascii():
        return paste_utf8(text)
    with display(need_input=True) as (x11, xtst, dpy, _screen):
        shift_sym = x11.XStringToKeysym(b'Shift_L')
        shift_code = x11.XKeysymToKeycode(dpy, shift_sym) if shift_sym else 0
        return_sym = x11.XStringToKeysym(b'Return')
        tab_sym = x11.XStringToKeysym(b'Tab')
        plan = []
        for ch in text:
            if ch == '\n':
                sym = return_sym
            elif ch == '\t':
                sym = tab_sym
            else:
                sym = ord(ch)
            require(sym != 0, 'invalid_text')
            code = x11.XKeysymToKeycode(dpy, sym)
            require(code != 0, 'invalid_text')
            shifted = False if ch in ('\n', '\t') else _needs_shift(x11, dpy, code, sym)
            if shifted:
                require(shift_code != 0, 'desktop_unavailable')
            plan.append((code, shifted))
        shift_down = False
        try:
            for code, shifted in plan:
                if shifted and not shift_down:
                    require(xtst.XTestFakeKeyEvent(dpy, shift_code, 1, 0) != 0, 'desktop_unavailable')
                    shift_down = True
                elif not shifted and shift_down:
                    require(xtst.XTestFakeKeyEvent(dpy, shift_code, 0, 0) != 0, 'desktop_unavailable')
                    shift_down = False
                require(xtst.XTestFakeKeyEvent(dpy, code, 1, 0) != 0, 'desktop_unavailable')
                require(xtst.XTestFakeKeyEvent(dpy, code, 0, 0) != 0, 'desktop_unavailable')
        finally:
            if shift_down:
                xtst.XTestFakeKeyEvent(dpy, shift_code, 0, 0)
            x11.XSync(dpy, 0)
    return dict(ok=True)


def dispatch(request):
    require(type(request) is dict, 'invalid_request')
    op = request.get('op')
    require(isinstance(op, str) and op in SCHEMA, 'invalid_request')
    required, optional = SCHEMA[op]
    keys = set(request) - {'op'}
    require(required.issubset(keys) and keys.issubset(required | optional), 'invalid_request')
    if op in ('list', 'read', 'write', 'mkdir'):
        return workspace(op, request)
    if op == 'page':
        action = request['action']
        require(action in ('tabs', 'inspect', 'focus', 'activate'))
        require((action == 'tabs') == ('tab' not in request))
        require((action == 'focus') == ('node' in request))
        if action != 'tabs':
            require(isinstance(request.get('tab'), str) and
                    re.fullmatch('[0-9A-F]{32}', request['tab']))
        if action == 'focus':
            require(type(request.get('node')) is int and request['node'] > 0)
        try:
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(5)
                client.connect('/tmp/home/browser-control.sock')
                client.sendall(json.dumps(request).encode() + b'\n')
                reply = json.loads(client.makefile('rb').read(262144))
                require(type(reply) is dict, 'browser_unavailable')
                return reply
        except (OSError, ValueError):
            raise Rejected('browser_unavailable') from None
    if op == 'browser':
        return open_browser(request['target'])
    if op == 'screenshot':
        return screenshot()
    if op in ('move', 'drag', 'scroll', 'click'):
        return pointer(**request)
    if op == 'key':
        return press_keys(request['keys'])
    return type_text(request['text'])


def _os_error_code(error):
    if error.errno == errno.ENOENT:
        return 'not_found'
    if error.errno in (errno.EEXIST, errno.EAGAIN, errno.EWOULDBLOCK):
        return 'conflict'
    if error.errno in (errno.ENOTDIR, errno.EISDIR, errno.ELOOP, errno.EINVAL, errno.ENAMETOOLONG):
        return 'invalid_path'
    if error.errno in (errno.ENOSPC, errno.EDQUOT):
        return 'too_large'
    if error.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
        return 'denied'
    return 'failed'


def _reject_constant(_value):
    raise ValueError('Non-standard JSON constant')


def handle_bytes(raw):
    require(len(raw) > 0, 'invalid_request')
    require(len(raw) <= REQUEST_LIMIT, 'too_large')
    try:
        payload = json.loads(raw.decode('utf-8'), parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError):
        raise Rejected('invalid_request') from None
    return dispatch(payload)


def main():
    try:
        raw = sys.stdin.buffer.read(REQUEST_LIMIT + 1)
        result = handle_bytes(raw)
        sys.stdout.write(json.dumps(result, separators=(',', ':')) + '\n')
        sys.stdout.flush()
        return 0
    except Rejected as error:
        sys.stdout.write(json.dumps({'error': str(error)}, separators=(',', ':')) + '\n')
        sys.stdout.flush()
        return 1
    except OSError as error:
        sys.stdout.write(json.dumps({'error': _os_error_code(error)}, separators=(',', ':')) + '\n')
        sys.stdout.flush()
        return 1
    except Exception:
        sys.stdout.write('{"error":"failed"}\n')
        sys.stdout.flush()
        return 1


if __name__ == '__main__':
    sys.exit(main())
