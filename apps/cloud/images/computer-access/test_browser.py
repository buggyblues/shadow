"""Local launcher checks. No Docker, browser process or network required."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import browser


class LauncherTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.work = self.base / 'work'
        self.work.mkdir()
        root = patch.object(browser, 'ROOT', self.work)
        root.start()
        self.addCleanup(root.stop)

    def test_workspace(self):
        self.assertEqual(browser.target(''), self.work.as_uri() + '/')
        page = self.work / 'demo #1.html'
        page.touch()
        self.assertEqual(browser.target(str(page)), page.as_uri())
        outside = self.base / 'other'
        outside.touch()
        link = self.work / 'link'
        link.symlink_to(outside)
        for candidate in (outside, link, self.work, self.work / '..' / 'other'):
            with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                browser.target(str(candidate))

    def test_loopback(self):
        for url in ('http://localhost:1024/', 'http://[::1]:65535/', 'http://127.0.0.1:8080/?a=b'):
            self.assertEqual(browser.target(url), url)
        for url in ('http://host.invalid:8080/', 'https://localhost:8080/',
                    'http://user@localhost:8080/', 'http://localhost:5900/',
                    'http://localhost:1023/', 'http://localhost:65536/',
                    '//host.invalid/page', 'file:///work/index.html', 'about:config'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                browser.target(url)

    def test_pinned_https_only(self):
        with patch.dict('os.environ', {'COMPUTER_HTTPS_HOSTS': 'docs.example.com'}):
            page = 'https://docs.example.com/path'
            self.assertEqual(browser.target(page), page)
            for url in ('https://docs.example.com.evil.test/', 'https://user@docs.example.com/',
                        'https://docs.example.com:8443/', 'https://169.254.169.254/'):
                with self.subTest(url=url), self.assertRaises(ValueError):
                    browser.target(url)

    def test_public_https_is_explicit_and_does_not_extend_page_inspection(self):
        page = 'https://www.python.org/about/?lang=en'
        with patch.dict('os.environ', {}, clear=True):
            with self.assertRaises(ValueError):
                browser.target(page)
        with patch.dict('os.environ', {'COMPUTER_PUBLIC_HTTPS': '1'}, clear=True):
            self.assertEqual(browser.target(''), 'chrome://newtab/')
            for allowed in (page, 'https://docs.rs:443/', 'https://例子.中国/',
                            'http://127.0.0.1:8080/'):
                self.assertEqual(browser.target(allowed), allowed)
            with self.assertRaises(ValueError):
                browser.target(page, interactive=False)
            for denied in ('https://user@docs.rs/', 'https://docs.rs:444/', 'http://docs.rs/',
                           'https://169.254.169.254/', 'https://10.0.0.1/', 'https://[::1]/',
                           'https://metadata.google.internal/', 'https://local.lan/',
                           'https://docs.rs\\intranet/', 'https://docs.rs:/'):
                with self.subTest(denied=denied), self.assertRaises(ValueError):
                    browser.target(denied)

    def test_legacy_budget(self):
        with patch.object(browser, 'CGROUP', self.base), patch('sys.argv', ['browser']):
            for folder in (self.base / 'pids', self.base):
                folder.mkdir(exist_ok=True)
                (folder / 'pids.max').write_text('128\n')
                with self.assertRaisesRegex(ValueError, '256-task'):
                    browser.main()


if __name__ == '__main__':
    unittest.main()
