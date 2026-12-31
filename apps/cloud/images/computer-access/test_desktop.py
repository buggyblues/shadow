"""Test the guest's menus with and without a launchable browser."""
import os
import resource
from configparser import ConfigParser
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch

from desktop import launchers


class DesktopTests(TestCase):
    def test_menu_and_dock_share_the_same_launchers(self):
        for browser in (True, False):
            with self.subTest(browser=browser), TemporaryDirectory() as folder:
                runtime = Path(folder)
                assets = launchers.ASSETS
                launchers.configure(runtime, browser)
                commands = set()
                for item in (runtime / 'applications').glob('*.desktop'):
                    entry = ConfigParser(interpolation=None)
                    entry.read(item)
                    app = entry['Desktop Entry']
                    self.assertTrue(Path(app['Icon']).is_file())
                    self.assertTrue(app['Name[zh_CN]'])
                    commands.add(app['Exec'])

                self.assertEqual(f'{assets}/activate browser' in commands, browser)
                self.assertIn(f'{assets}/activate folder', commands)
                self.assertIn(f'{assets}/activate term', commands)
                self.assertIn(f'{assets}/activate edit', commands)
                self.assertIn(f'{assets}/activate trash', commands)
                commands.add(f'{assets}/activate apps')
                dock = (runtime / 'tint2rc').read_text().splitlines()
                # Use the Openbox dock, where client focus grabs cannot eat a rapid click.
                self.assertIn('panel_dock = 1', dock)
                self.assertIn('panel_size = 425 78', dock)
                buttons = [s.split(' = ')[1] for s in dock if s.startswith('button_lclick_command')]
                self.assertEqual(set(buttons), commands)
                self.assertEqual(buttons[-1], f'{assets}/activate trash')
                self.assertEqual(len(buttons), 6 if browser else 5)
                self.assertIn('panel_items = ' + 'P' * (len(buttons) - 1) + ':P', dock)

    def test_dock_caps_only_its_own_soft_limit(self):
        for soft in (1024, 4096, 1048576, resource.RLIM_INFINITY):
            hard = resource.RLIM_INFINITY
            with self.subTest(soft=soft), patch.dict(os.environ, {}, clear=True), \
                    patch.object(resource, 'getrlimit', return_value=(soft, hard)), \
                    patch.object(resource, 'setrlimit') as limit, patch.object(os, 'execvp') as run:
                launchers.start_dock(Path('/tmp/runtime'))
                if soft in (1024, 4096):
                    limit.assert_not_called()
                    self.assertNotIn('NINOID_DOCK_NOFILE', os.environ)
                else:
                    limit.assert_called_once_with(resource.RLIMIT_NOFILE, (4096, hard))
                    expected = 'unlimited' if soft == resource.RLIM_INFINITY else str(soft)
                    self.assertEqual(os.environ['NINOID_DOCK_NOFILE'], expected)
                run.assert_called_once_with('tint2', ['tint2', '-c', '/tmp/runtime/tint2rc'])

    def test_browser_requires_a_launcher_and_sufficient_task_budget(self):
        with patch('os.access', return_value=False):
            self.assertFalse(launchers.browser_available())
        with patch('os.access', return_value=True), patch.object(Path, 'is_file', return_value=True):
            for limit, expected in [('128', False), ('256', True), ('max', True)]:
                with patch.object(Path, 'read_text', return_value=limit):
                    self.assertEqual(launchers.browser_available(), expected)


if __name__ == '__main__':
    main()
