"""Explicitly opted-in loopback exercise, never connects to a production site."""
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest

from backup import backup
from common import HERE, PAYLOADS, Site, run
from drill import drill
from monitor import monitor
from ninoid import receipt


@unittest.skipUnless(os.environ.get('NINOID_OPS_LOCAL'), 'needs an isolated Compose fixture')
class LocalRecoveryTest(unittest.TestCase):
    def test_real_dump_import_and_alarms(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        source = Path(os.environ['NINOID_OPS_LOCAL'])
        project = os.environ['NINOID_LOCAL_PROJECT']
        self.assertRegex(project, r'^ninoid-[a-z0-9-]+$')
        self.assertTrue(os.environ['DOCKER_HOST'].startswith('unix:///'))
        self.assertFalse(os.environ.get('DOCKER_CONTEXT'))
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            root = Path(tmp)
            # Do not copy passwords or OAuth secrets into the fixture.
            lines = (source / '.env').read_text().splitlines()
            allowed = ('TAG=', 'API_HOST=', 'HUB_HOST=', 'STUDIO_HOST=')
            (root / '.env').write_text('\n'.join(k for k in lines if k.startswith(allowed)))
            for filename in ('compose.yaml', 'local-ca.pem'):
                shutil.copyfile(source / filename, root / filename)
            site = Site(root, project)
            site.config()
            key = root / 'test'
            run(['sh', HERE / 'init-key.sh', key])
            shutil.copyfile(key / 'recipient.asc', site.key)
            first = backup(site)
            self.assertIsNone(backup(site, True))
            folder = site.backups / first['id']
            # Prove recovery.asc alone works on a host with a new keyring.
            restored = root / 'rescue'
            home = restored / 'gnupg'
            home.mkdir(parents=True, mode=0o700)
            shutil.copyfile(site.key, restored / 'recipient.asc')
            try:
                run(['gpg','--no-options','--homedir',home,'--batch','--import',key/'recovery.asc'])
                result = drill(folder, restored)
            finally:
                run(['gpgconf', '--homedir', home, '--kill', 'gpg-agent'])
            receipt(site, result)
            self.assertEqual(result['objects'],sum(first['buckets'].values()))
            self.assertEqual(result['tables'],first['tables'])
            before = monitor(site, True)
            for check in ('api.auth_gate','api.catalog','hub.page','studio.login_redirect',
                          'docker.gateway','storage.authenticated','backup.integrity','recovery.recent'):
                self.assertTrue(before['checks'][check],check)
            # Corrupt only the disposable ciphertext after recovery. First alarm
            # is immediate, the duplicate is suppressed, tick generates a replacement.
            with (folder / PAYLOADS[0]).open('r+b') as out:
                start = out.read(1)
                out.seek(0)
                out.write(bytes([start[0] ^ 1]))
            self.assertFalse(monitor(site)['checks']['backup.integrity'])
            self.assertFalse(monitor(site)['checks']['backup.integrity'])
            self.assertNotEqual(first['id'], backup(site, True)['id'])
            self.assertTrue(monitor(site)['checks']['backup.integrity'])
            alerts = [json.loads(row) for row in (site.base / 'alerts.jsonl').read_text().splitlines()]
            self.assertEqual([r['event'] for r in alerts if r['check']=='backup.integrity'],
                             ['firing', 'resolved'])


if __name__ == '__main__':
    unittest.main()
