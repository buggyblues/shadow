"""Run in a temp directory. No live services, credentials or scheduler changes."""
import io
import os
from pathlib import Path
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

import backup
import common
import drill
import monitor
import ninoid
import schedule
import probes


class OperatorTest(unittest.TestCase):
    def setUp(self):
        umask = os.umask(0o077)
        self.addCleanup(os.umask, umask)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.site = common.Site(self.root, 'ninoid-fixture')
        self.site.key.write_bytes(b'test recipient')
        self.now = int(time.time())

    def fixture(self, age=1):
        stamp = self.now - age
        name = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime(stamp)) + '-abcd0123'
        folder = common.private_dir(self.site.backups / name)
        for file in common.PAYLOADS:
            (folder / file).write_bytes(b'opaque')
        data = {'format': backup.LAYOUT, 'id': name, 'release':'local', 'started':stamp,
                'finished':stamp, 'recipient':common.digest(self.site.key), 'tables':1,
                'buckets':dict.fromkeys(common.BUCKETS, 1), 'object_bytes':20,
                'payloads':backup.payloads(folder)}
        common.atomic(folder / 'summary.json', data)
        common.atomic(self.site.base / 'backup.json', {'ok':True, 'id':name, 'started':stamp})
        return folder

    def test_optional_desktop_policy_requires_an_exact_live_allowlist(self):
        stats = {'grants': {'ACCESS': 0, 'WORKSPACE': 2}}
        self.assertTrue(probes.check_desktop(self.site.base, stats))
        stats['grants'].update(ACCESS=2, SANDBOX=2, SANDBOX_CODE=2)
        self.assertFalse(probes.check_desktop(self.site.base, stats))
        allow = self.site.base / 'desktop-users'
        allow.write_text('b,a')
        allow.chmod(0o600)
        self.assertFalse(probes.check_desktop(self.site.base, stats))
        stats['desktop'] = probes.sha256(b'a,b').hexdigest()
        self.assertTrue(probes.check_desktop(self.site.base, stats))
        allow.chmod(0o644)
        self.assertFalse(probes.check_desktop(self.site.base, stats))
        allow.chmod(0o600)
        allow.write_text('a,c')
        self.assertFalse(probes.check_desktop(self.site.base, stats))
        allow.write_text('a,b')
        stats['grants']['APP'] = 1
        self.assertFalse(probes.check_desktop(self.site.base, stats))

    def test_slots_include_gateway_not_objects_volume(self):
        (self.root / 'compose.yaml').write_text('name: ninoid\nservices:\n  db:\n  objects:\n  accounts-b:\n  creative:\n  gateway:\nvolumes:\n  objects:\n')
        (self.root / '.env').write_text('TAG=release-abc\n' + ''.join(
            key.upper() + '_HOST=' + key + '.ninoid.test:18443\n' for key in ('api', 'hub', 'studio')))
        cfg, services = self.site.config()
        self.assertEqual(services['accounts'], 'ninoid-fixture-accounts-b-1')
        self.assertEqual(cfg['TAG'], 'release-abc')

    def test_scheduler_is_idempotent_and_preserves_other_cron_entries(self):
        existing = '0 * * * * echo unchanged\n'
        installed = schedule.schedule(existing, self.root, True)
        self.assertEqual(installed, schedule.schedule(installed, self.root, True))
        self.assertEqual(existing, schedule.schedule(installed, self.root, False))
        self.assertEqual(installed.count('ninoid.py'), 2)
        with self.assertRaises(common.Failure):
            schedule.schedule(schedule.BEGIN, self.root, False)

    def test_lock_disallows_overlap(self):
        with common.exclusive(self.site.base / 'backup.lock'):
            with self.assertRaisesRegex(common.Failure, 'busy'):
                backup.backup(self.site)

    def test_failure_does_not_publish_or_rotate(self):
        prior = self.fixture(30000)
        with patch('backup.produce', side_effect=RuntimeError('sensitive')):
            with self.assertRaisesRegex(common.Failure, '^backup.RuntimeError$'):
                backup.backup(self.site)
        self.assertEqual(list(self.site.backups.iterdir()), [prior])
        self.assertNotIn('sensitive', (self.site.base / 'backup.json').read_text())
        self.assertFalse(common.read(self.site.base / 'backup.json')['ok'])
        self.assertIsNone(backup.backup(self.site, True))

    def test_tick_skips_fresh_bundle_but_retries_bad_payload(self):
        path = self.fixture()
        self.assertIsNone(backup.backup(self.site, True))
        common.atomic(self.site.base / 'status.json', {'metrics':{'backup_id':path.name},
                                                      'checks':{'backup.integrity':False}})
        with patch('backup.capture', side_effect=common.Failure('expected')):
            with self.assertRaisesRegex(common.Failure, 'expected'):
                backup.backup(self.site, True)

    def test_tamper_and_symlink_blocked_before_docker(self):
        folder = self.fixture()
        file = folder / common.PAYLOADS[0]
        file.write_bytes(b'xxxxxx')
        with patch('drill.isolated') as live:
            with self.assertRaisesRegex(common.Failure, 'backup.digest'):
                drill.drill(folder, self.root)
            live.assert_not_called()
        file.unlink()
        file.symlink_to(folder / common.PAYLOADS[1])
        with self.assertRaisesRegex(common.Failure, 'permissions.file'):
            backup.inspect_bundle(folder)

    def test_wrong_recipient_and_report_rejected(self):
        folder = self.fixture()
        meta = backup.inspect_bundle(folder)
        self.site.key.write_bytes(b'wrong')
        with self.assertRaisesRegex(common.Failure, 'wrong_key'):
            drill.authenticate(folder, self.site.base, meta)
        with self.assertRaisesRegex(common.Failure, 'receipt.mismatch'):
            ninoid.receipt(self.site, {'id':folder.name,'summary_sha256':'0'*64})

    def test_retention_and_unknown_material(self):
        stale = self.fixture(35*backup.DAY)
        keep = [self.fixture(x) for x in (1,100,200)]
        untouched = self.site.backups / 'manual'
        untouched.mkdir()
        marker = stale / 'unrecognized'
        marker.touch()
        with self.assertRaisesRegex(common.Failure, 'rotation.unexpected'):
            backup.rotate(self.site.backups, self.now)
        marker.unlink()
        backup.rotate(self.site.backups, self.now)
        self.assertTrue(untouched.exists())
        self.assertFalse(stale.exists())
        self.assertTrue(all(p.exists() for p in keep))

    def test_no_rotation_if_latest_three_are_not_intact(self):
        stale = self.fixture(40*backup.DAY)
        for age in (100,200,300):
            path = self.fixture(age)
        (path / common.PAYLOADS[0]).write_bytes(b'damaged')
        with self.assertRaises(common.Failure):
            backup.rotate(self.site.backups, self.now)
        self.assertTrue(stale.exists())

    def test_tar_rejects_non_regular_members(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w') as tar:
            t = tarfile.TarInfo('manifest.json')
            t.type = tarfile.SYMTYPE
            t.linkname = '../outside'
            tar.addfile(t)
        buffer.seek(0)
        with tarfile.open(fileobj=buffer, mode='r|') as tar:
            with self.assertRaisesRegex(common.Failure,'recovery.member'):
                drill.member(tar,'manifest.json')

    def test_deduplication_reminder_and_recovery(self):
        prior = {}
        for offset, ok, events in [(0,False,[]), (60,False,['firing']), (120,False,[]),
                                   (monitor.REMINDER+60,False,['reminder']),
                                   (monitor.REMINDER+120,True,['resolved'])]:
            prior, got = monitor.transitions(prior, {'api.accounts':ok}, self.now+offset)
            self.assertEqual([v['event'] for v in got], events)
        self.assertEqual(prior, {})

    def test_critical_event_is_immediate_and_not_resolved_by_missing_probe(self):
        prior, events = monitor.transitions({}, {'backup.integrity':False}, self.now)
        self.assertEqual(events[0]['event'],'firing')
        self.assertEqual(monitor.transitions(prior, {}, self.now+1), (prior, []))

    def test_stale_heartbeat_and_expired_backup(self):
        monitor.record(self.site, {}, {}, {}, self.now-200)
        self.assertFalse(monitor.status(self.site)['ok'])
        self.fixture(backup.INTERVAL+1900)
        checks = {}
        monitor.backup_probe(self.site,self.now,{},checks,{},False)
        self.assertTrue(checks['backup.integrity'])
        self.assertFalse(checks['backup.fresh'])

    def test_status_file_and_local_alert_lifecycle(self):
        state = {}
        for i, ok in enumerate((False, False, False, True)):
            state = monitor.record(self.site, state, {'api.page':ok}, {}, self.now+i)
        self.assertTrue(monitor.status(self.site)['ok'])
        self.assertEqual(len((self.site.base / 'alerts.jsonl').read_text().splitlines()), 2)
        self.assertEqual((self.site.base / 'status.json').stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
