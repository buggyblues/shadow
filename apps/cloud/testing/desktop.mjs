// Verify compatibility with Ninoid's real desktop IPC and local project tests.
// Only use an isolated stage. Never write test copies into a development tree.
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const stage = resolve(process.argv[2] || '')
await stat(join(stage, '.studio-revision'))
await stat(join(stage, 'apps/desktop/worker-build.ts'))
const load = (name) => import(pathToFileURL(join(stage, name)).href)
const { IdentityService } = await load('packages/platform/src/runtime/identity/service.ts')
const { buildWorker } = await load('apps/desktop/worker-build.ts')
const sandbox = await mkdtemp(join(stage, 'build/desktop-check-'))
const copies = []
const tests = [
  'apps/desktop/src/rpc/project-session.test.ts',
  'apps/desktop/src/rpc/frame-session.test.ts',
  'apps/desktop/src/project-views.test.ts',
  'apps/studio/src/runtime/data-host.test.ts',
  'apps/studio/src/runtime/studio-capabilities.test.ts',
  'apps/studio/src/runtime/project-navigation.test.ts',
  'packages/workspace/src/runtime/canvas/local.test.ts',
]
try {
  // The upstream build enforces its own no-PostgreSQL/no-S3 rule using
  // esbuild's bytesInOutput. It also verifies the injected plugin ports.
  execFileSync(process.execPath, ['--test', 'apps/cli/tests/scope-contract.test.ts'], {
    cwd: stage,
    stdio: 'inherit',
  })
  await buildWorker(stage, sandbox)
  console.log('Ninoid desktop worker built without cloud storage')
  for (const baseURL of ['http://127.0.0.1:4010', 'https://ninoid.example']) {
    const cookie = new IdentityService({ baseURL, store: {} }).sessionCookieName()
    for (const file of [
      'apps/desktop/src/rpc/frame-session.test.ts',
      'apps/desktop/src/project-views.test.ts',
    ]) {
      const test = await readFile(join(stage, file), 'utf8')
      const input = test.replaceAll("name: 'session_token'", 'name: ' + JSON.stringify(cookie))
      if (input === test)
        throw Error('Desktop session fixture changed. Verify the new cookie lifecycle.')
      const variant = file.replace('.test.ts', '-shadow-' + randomUUID() + '.test.ts')
      await writeFile(join(stage, variant), input, { flag: 'wx' })
      copies.push(variant)
    }
  }
  execFileSync(
    join(stage, 'node_modules/.bin/vitest'),
    ['run', '--maxWorkers=1', '--testTimeout=90000', ...tests, ...copies],
    {
      cwd: stage,
      stdio: 'inherit',
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        npm_config_offline: 'true',
      },
    },
  )
} finally {
  await Promise.all(copies.map((file) => rm(join(stage, file), { force: true })))
  await rm(sandbox, { recursive: true, force: true })
}
