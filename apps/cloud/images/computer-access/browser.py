#!/usr/bin/python3 -I
"""Open an approved page on the same X11 display as the remote desktop."""
import os
import re
import runpy
from pathlib import Path
import sys
from urllib.parse import urlsplit

ROOT = Path('/work')
BROWSER = '/usr/bin/chromium'
CGROUP = Path('/sys/fs/cgroup')


def public_page(url):
    try:
        name = url.hostname.encode('idna').decode('ascii')
    except UnicodeError:
        return False
    return bool(len(name) <= 253 and re.fullmatch(
        r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})',
        name) and name.rsplit('.', 1)[-1] not in {
            'local', 'localhost', 'lan', 'localdomain', 'internal', 'home',
            'invalid', 'test', 'example', 'onion', 'arpa', 'alt', 'corp', 'private'})


def target(value, *, interactive=True):
    online = interactive and os.getenv('COMPUTER_PUBLIC_HTTPS') == '1'
    if not value:
        return 'chrome://newtab/' if online else ROOT.as_uri() + '/'
    url = urlsplit(value)
    if (url.scheme == 'https' and url.hostname and url.port in (None, 443)
            and value.isprintable() and '\\' not in value and not url.netloc.endswith(':')
            and url.username is None and url.password is None
            and ((online and public_page(url))
                 or url.hostname in os.getenv('COMPUTER_HTTPS_HOSTS', '').split(','))):
        return value
    if url.scheme or url.netloc:
        if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1')
                or url.username is not None or url.password is not None
                or not url.port or url.port < 1024 or url.port == 5900):
            raise ValueError('Expected a local application URL')
        return value
    page = Path(value).resolve(strict=True)
    if not page.is_relative_to(ROOT) or not page.is_file():
        raise ValueError('Expected a workspace file')
    return page.as_uri()


def has_task_budget():
    # Legacy interactive sessions have only 128 tasks. Starting Chromium there
    # can exhaust the allowance and block terminal and file operations.
    for path in (CGROUP / 'pids.max', CGROUP / 'pids/pids.max'):
        if path.is_file():
            limit = path.read_text().strip()
            return limit == 'max' or int(limit) >= 256
    return True


def main():
    if len(sys.argv) > 2:
        raise ValueError('Expected a single file or URL')
    page = target(sys.argv[1] if len(sys.argv) == 2 else '')
    if not has_task_budget():
        raise ValueError('Chromium requires a cloud computer with a 256-task allowance')
    # Leave Chromium's own sandbox and site separation at their defaults. Keep
    # all browser state, including recovery data, outside the shared workspace.
    profile = Path('/tmp/home/.browser')
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.environ.update(HOME='/tmp/home', DISPLAY=':1', XDG_CACHE_HOME='/tmp/home/.cache',
                      XDG_CONFIG_HOME='/tmp/home/.config', LP_NUM_THREADS='1')
    args = [BROWSER, '--user-data-dir=' + str(profile),
                       *(['--proxy-server=http://127.0.0.1:3128', '--disable-quic']
                         if os.getenv('COMPUTER_HTTPS_HOSTS') or os.getenv('COMPUTER_PUBLIC_HTTPS') == '1' else []),
                       '--no-first-run', '--no-default-browser-check',
                       '--disable-background-networking', '--disable-sync',
                       '--disable-gpu', '--renderer-process-limit=3',
                       '--disk-cache-size=8388608', '--start-maximized', page]
    if os.getenv('COMPUTER_PRIVATE_HOME') == '1':
        return runpy.run_path('/opt/browser_pipe.py')['launch_private'](args)
    # A human browsing grant doesn't add websites to the page inspection API.
    runpy.run_path('/opt/browser_pipe.py')['launch'](args, lambda url: target(url, interactive=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(f'browser: {error}')
