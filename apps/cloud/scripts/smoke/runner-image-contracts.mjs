import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const sandbox = new URL('../../images/sandbox-runner/', import.meta.url)
for (const [filename, entry, ports] of [
  ['Dockerfile', 'host.mjs', ['EXPOSE 3100']],
  ['Dockerfile.jobs', 'job.mjs', []],
]) {
  test(`${filename} uses the unprivileged sandbox entrypoint`, () => {
    const lines = readFileSync(new URL(filename, sandbox), 'utf8').split('\n')
    for (const directive of [
      'USER 1000:1000',
      'WORKDIR /workspace',
      ...ports,
      `CMD ["node", "/opt/shadow/${entry}"]`,
    ]) {
      assert.ok(lines.includes(directive), 'Missing sandbox image directive ' + directive)
    }
  })
}

function transfer(t, trailer) {
  const cwd = mkdtempSync(join(tmpdir(), 'shadow-job-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const bytes = Buffer.from([0, 10, 255, 69, 78, 68])
  const name = 'sample/二进制.bin'
  const header = JSON.stringify({
    task: 'text-stats',
    input: 'hello\nworld',
    entries: [{ name, bytes: bytes.length }],
  })
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('job.mjs', sandbox))], {
    cwd,
    timeout: 5000,
    encoding: 'utf8',
    input: Buffer.concat([Buffer.from(header + '\n'), bytes, Buffer.from(trailer)]),
  })
  assert.ifError(result.error)
  assert.deepEqual(readFileSync(join(cwd, name)), bytes)
  return result
}

test('job receives nested binary files independently of the transfer marker', (t) => {
  const result = transfer(t, 'END')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { bytes: 11, words: 2, lines: 2 })
})

test('job emits no result for an uncommitted workspace transfer', (t) => {
  const result = transfer(t, '')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Incomplete input/)
  assert.equal(result.stdout, '')
})
