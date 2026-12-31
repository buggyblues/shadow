import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
const script = fileURLToPath(new URL('../deploy/update-provider.sh', import.meta.url))

test('changes one OAuth pair at a time without leaking values and restores the previous pair after a failed health check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ninoid-fake-provider-'))
  try {
    for (const file of ['.env', 'oauth.env']) writeFileSync(join(dir, file), '', { mode: 0o600 })
    writeFileSync(join(dir, 'compose.yaml'), 'services:\n  accounts-b:\n')
    writeFileSync(join(dir, 'flock'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    writeFileSync(
      join(dir, 'docker'),
      `#!/bin/sh
case "$*" in *"--no-deps"*"--wait"*" accounts-b") ;; *) exit 2 ;; esac
if grep -q broken oauth.env;then exit 1;fi
`,
      { mode: 0o700 },
    )
    const show = () => readFileSync(join(dir, 'oauth.env'), 'utf8')
    function run(provider, id, value = 'only_a_fixture_value') {
      const result = spawnSync('/bin/sh', [script, provider], {
        cwd: dir,
        env: { PATH: dir + ':/usr/bin:/bin' },
        input: id + '\n' + value + '\n',
        encoding: 'utf8',
      })
      assert.equal((result.stdout + result.stderr).includes('only_a_fixture_value'), false)
      return result.status
    }
    assert.equal(run('github', 'example_1234'), 0)
    assert.equal(run('google', 'sample.apps.googleusercontent.com'), 0)
    assert.equal(run('github', 'sample_12345'), 0)
    const previous = show()
    assert.ok(previous.includes('GOOGLE_CLIENT_ID=sample.apps.googleusercontent.com'))
    assert.ok(previous.includes('GITHUB_CLIENT_ID=sample_12345'))
    assert.equal(previous.trim().split('\n').length, 4)
    assert.notEqual(run('google', 'broken.apps.googleusercontent.com'), 0)
    for (const value of [
      'bad',
      'not_allowed_more\nEXTRA=1',
      'no$dollar_in_the_env_value',
      'invalid entry with spaces',
    ])
      assert.notEqual(run('github', 'example_1234', value), 0)
    assert.equal(show(), previous)
    assert.equal(statSync(join(dir, 'oauth.env')).mode & 0o777, 0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
