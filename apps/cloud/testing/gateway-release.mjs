import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../deploy/gateway-release.sh', import.meta.url))
const slots = fileURLToPath(new URL('../deploy/release-slots.mjs', import.meta.url))
const read = (path) => readFileSync(new URL('../deploy/' + path, import.meta.url), 'utf8')
for (const [service, account] of [
  ['creative', 'accounts'],
  ['creative-b', 'accounts'],
  ['creative', 'accounts-b'],
]) {
  test(
    'a gateway update preserves ' + service + ' and ' + account + ', Hub proof and pinned images',
    () => {
      const cwd = mkdtempSync(join(tmpdir(), 'ninoid-gateway-'))
      try {
        const base = 'release-123456789abc'
        const from = join(cwd, 'releases', base)
        mkdirSync(join(from, 'gateway'), { recursive: true })
        const manifest = read('compose.yaml')
          .replaceAll('  accounts:\n', '  ' + account + ':\n')
          .replaceAll('\n  creative:\n', '\n  ' + service + ':\n')
          .replace('\n      creative:\n', '\n      ' + service + ':\n')
          .replace('ninoid-accounts:${TAG:?}', 'ninoid-accounts:release-original')
        const config = read('Caddyfile')
          .replaceAll('accounts:3000', account + ':3000')
          .replace('reverse_proxy creative:4010', 'reverse_proxy ' + service + ':4010')
        writeFileSync(join(cwd, '.env'), 'TAG=' + base + '\n')
        const source = read('compose.yaml').replace(
          'ninoid-accounts:${TAG:?}',
          'ninoid-accounts:release-original',
        )
        writeFileSync(join(from, 'compose.yaml'), source)
        writeFileSync(join(from, 'gateway/Caddyfile'), read('Caddyfile'))
        const prepare = (slot) =>
          spawnSync(process.execPath, [slots, from, slot, service], { encoding: 'utf8' })
        assert.notEqual(prepare('db').status, 0)
        assert.equal(prepare(account).status, 0)
        assert.equal(readFileSync(join(from, 'compose.yaml'), 'utf8'), manifest)
        assert.equal(readFileSync(join(from, 'gateway/Caddyfile'), 'utf8'), config)
        for (const file of ['gateway/Gateway.Dockerfile', 'build-release.sh', 'init-env.sh'])
          writeFileSync(join(from, file), '')
        writeFileSync(join(cwd, 'activate.sh'), 'printf %s "$1" > active\n')
        writeFileSync(join(cwd, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
        function run(input, hash = createHash('sha256').update(input).digest('hex')) {
          return spawnSync('/bin/sh', [script, base, hash], {
            cwd,
            env: { PATH: cwd + ':/usr/bin:/bin:/sbin:/usr/sbin' },
            input,
            encoding: 'utf8',
          })
        }
        assert.notEqual(run(config, '0'.repeat(64)).status, 0)
        assert.notEqual(run(config.replace('/data/hub-verification', '/data/missing')).status, 0)
        assert.notEqual(run(config.replace(service + ':4010', 'creative-a:4010')).status, 0)
        assert.notEqual(run(config.replace(account + ':3000', 'accounts-a:3000')).status, 0)
        assert.notEqual(
          run(config.replace('@services ' + account, '@services accounts-a')).status,
          0,
        )
        const result = run(config)
        assert.equal(result.status, 0, result.stderr)
        const to = join(cwd, 'releases', readFileSync(join(cwd, 'active'), 'utf8'))
        assert.equal(readFileSync(join(to, 'gateway/Caddyfile'), 'utf8'), config)
        assert.equal(
          readFileSync(join(to, 'compose.yaml'), 'utf8'),
          manifest.replace('ninoid-creative:${TAG:?}', 'ninoid-creative:' + base),
        )
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    },
  )
}
