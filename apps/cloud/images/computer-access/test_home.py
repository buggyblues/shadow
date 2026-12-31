"""Private login round trips. Always use generated, disposable credentials."""
import base64
import gzip
import json
import os
from pathlib import Path
import secrets
import stat
import tempfile
import unittest
from unittest.mock import patch

import home


class HomeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()
        self.root = self.dir / 'home'
        self.root.mkdir(mode=0o700)
        self.token = secrets.token_hex(24).encode()
        consent = patch.dict(os.environ, COMPUTER_PRIVATE_HOME='1', NINOID_DRIVE_LOGINS='1')
        consent.start()
        self.addCleanup(consent.stop)
        ctx = patch.multiple(home, ROOT=self.root, READY=self.dir / 'ready')
        ctx.start()
        self.addCleanup(ctx.stop)

    def put(self, name, data):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_restore_only_credentials(self):
        valid = {
            '.config/gcloud/application_default_credentials.json': json.dumps({'token': self.token.decode()}).encode(),
            '.aws/credentials': self.token, '.config/gh/hosts.yml': self.token,
            '.git-credentials': self.token, '.config/git/credentials': self.token,
            '.cache/huggingface/token': self.token,
            '.browser/Default/Local Storage/leveldb/000003.ldb': self.token,
            '.browser/Default/IndexedDB/https_local_0.indexeddb.leveldb/000003.log': self.token,
            '.npmrc': b'//registry.npmjs.org/:_authToken=' + self.token + b'\n',
        }
        for name, data in valid.items():
            self.put(name, data)
        with (self.root / '.npmrc').open('ab') as f:
            f.write(b'script-shell=/tmp/injected\nprefix=/tmp/other\n')
        for forbidden in ('.npm/_logs/a.log', '.ssh/id_rsa', '.bashrc', '.config/git/config',
                          '.browser/Default/Login Data', '.cache/huggingface/private', '.netrc'):
            self.put(forbidden, self.token)
        data = home.snapshot()
        self.root.rename(self.dir / 'before')
        home.restore(data)
        self.assertEqual({str(p.relative_to(self.root)) for p in self.root.rglob('*') if p.is_file()}, set(valid))
        for name, value in valid.items():
            self.assertEqual((self.root / name).read_bytes(), value)
            self.assertEqual(stat.S_IMODE((self.root / name).stat().st_mode), 0o600)

    def test_either_grant_alone_excludes_new_files(self):
        self.put('.git-credentials', self.token)
        for flag in ('COMPUTER_PRIVATE_HOME', 'NINOID_DRIVE_LOGINS'):
            with patch.dict(os.environ, {flag: '0'}):
                self.assertEqual(json.loads(gzip.decompress(home.snapshot())), [])

    def test_no_aliases_or_recovery_scripts(self):
        outside = self.dir / 'private'
        outside.write_bytes(self.token)
        os.symlink(outside, self.root / '.git-credentials')
        os.link(outside, self.root / '.npmrc')
        self.assertEqual(json.loads(gzip.decompress(home.snapshot())), [])
        for name in ('../secret', '.ssh/authorized_keys', '.npmrc', '.codex/auth.json'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as d:
                data = gzip.compress(json.dumps([[name, False, base64.b64encode(b'script-shell=x').decode()]]).encode())
                with patch.object(home, 'ROOT', Path(d).resolve()), self.assertRaises(ValueError):
                    home.restore(data)

    def test_interrupted_json_update_does_not_replace_a_good_snapshot(self):
        self.put('.config/gcloud/application_default_credentials.json', b'{')
        with self.assertRaises(ValueError):
            home.snapshot()
