// Run through integration.mjs --suite. It supplies an isolated bucket, dedicated
// PostgreSQL connection and the loopback account fixture. Never use production credentials.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const stage = process.cwd()
const [suite, ...names] = process.argv.slice(2)
assert.match((await readFile('.studio-revision', 'utf8')).trim(), /^[a-f0-9]{40}$/)
assert.match(process.env.NINOID_S3_BUCKET ?? '', /^creative-test-suite-[a-f0-9-]{36}$/)
for (const name of [
  'NINOID_TEST_DATABASE_URL',
  'NINOID_S3_ENDPOINT',
  'NINOID_TEST_ACCOUNT_SERVICE',
])
  assert.ok(process.env[name], 'Missing private test service ' + name)
await mkdir(join(stage, 'build'), { recursive: true })
const directory = await mkdtemp(join(stage, 'build/.shadow-hosted-tests-'))
const reports = join(stage, 'build/hosted-reports')
async function node(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: stage,
    stdio: 'inherit',
    env: { ...process.env, NINOID_TEST_TARGET: 'cloud', ...env },
  })
  const [code, signal] = await once(child, 'close')
  if (code !== 0) throw Error(args[0] + ' failed (' + (signal ?? code) + ')')
}
try {
  if (suite === 'community' && !names.length) {
    const file = join(directory, 'community.json')
    await node(['tests/community/run-api.ts'], { NINOID_COMMUNITY_REPORT: file })
    const report = JSON.parse(await readFile(file, 'utf8'))
    assert.ok(report.total > 0, 'Cold HTTP suite did not run')
    assert.equal(report.failed, 0)
    assert.equal(report.passed, report.total)
    assert.equal(report.cleanup.databaseSchemaRemoved, true)
    assert.equal(report.cleanup.objectPrefixEmpty, true)
  } else if (suite === 'types' && !names.length) {
    const file = join(directory, 'tsconfig.json')
    const config = JSON.parse(await readFile('tsconfig.json', 'utf8'))
    await writeFile(
      file,
      JSON.stringify({
        extends: join(stage, 'tsconfig.json'),
        include: [
          ...config.include,
          'tests/agents-integration/**/*.ts',
          'tests/community/**/*.ts',
          'apps/studio/hub/src/**/*.ts',
          'apps/studio/hub/src/**/*.tsx',
          'apps/studio/hub/vite.config.ts',
          'plugins/*/cloud/**/*.ts',
          'plugins/*/cloud/**/*.tsx',
          'tools/import-workspace.ts',
          'tools/import-full-studio.ts',
          'tools/bot-eval/**/*.ts',
        ].map((glob) => join(stage, glob)),
        exclude: ['**/node_modules', '**/dist'].map((glob) => join(stage, glob)),
      }),
    )
    await node(['node_modules/typescript/bin/tsc', '--noEmit', '-p', file])
  } else if (suite === 'unit') {
    const workers = names.some((arg) => /^--maxWorkers(?:=|$)/.test(arg)) ? [] : ['--maxWorkers=1']
    await node([
      'node_modules/vitest/vitest.mjs',
      'run',
      ...workers,
      '--hookTimeout=200000',
      '--testTimeout=180000',
      ...names,
    ])
  } else if (suite === 'browser') {
    await node(['node_modules/@playwright/test/cli.js', 'test', '--reporter=list', ...names])
  } else if (suite === 'plugins' && !names.length) {
    await mkdir(reports, { recursive: true })
    for (const owner of ['tasks', 'agents']) {
      await node([
        'tools/verify-plugin-extraction.mjs',
        '--working-tree',
        '--owner',
        owner,
        '--out',
        join(reports, owner),
      ])
    }
  } else if (suite === 'inventory' && !names.length) {
    assert.ok(process.env.NINOID_PLUGIN_ARTIFACTS, 'Missing prepared plugin archives')
    const kit = join(directory, 'kit')
    const libraries = join(directory, 'libraries')
    const out = join(reports, 'inventory')
    await node(['tools/reviewed-contracts.mjs'])
    await node(['tools/plugin-kit.mjs', '--sdk', kit])
    await node([
      'tools/plugin-extract.mjs',
      '--working-tree',
      '--kit',
      kit,
      '--out',
      out,
      '--lifecycle',
    ])
    await node(['tools/host-libraries.mjs', '--out', libraries])
    await node([
      'tools/plugin-extract-host.mjs',
      '--working-tree',
      '--libraries',
      libraries,
      '--index',
      join(out, 'lifecycle-index.json'),
      '--out',
      join(out, 'host.json'),
    ])
  } else if (suite === 'flow' && names.length) {
    for (const name of names) {
      assert.match(name, /^[a-z][a-z0-9-]*$/)
      await node(
        [
          'tests/community/' + name + '.ts',
          ...(name === 'plugin-parity-probe-flow' ? ['--browser'] : []),
          ...(name === 'platform-hot-reload' ? ['--plugins-only'] : []),
        ],
        {
          ...(name === 'project-device-worker-flow' && { NINOID_TEST_NATIVE_TOOLS: '1' }),
          ...(name === 'browser-flow' && { NINOID_TEST_INBOX: '1' }),
        },
      )
    }
  } else throw Error('Unknown hosted test suite')
} finally {
  await rm(directory, { recursive: true, force: true })
}
