import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const top = fileURLToPath(new URL('../../../', import.meta.url))
if (!process.argv[2]) throw Error('Specify a fresh build directory')
const target = resolve(process.argv[2])
if (existsSync(target)) throw Error('Specify a fresh build directory')
mkdirSync(target, { mode: 0o700 })
for (const item of [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  // pnpm resolves the SDK's bin while linking the server's production dependencies.
  'packages/sdk/bin/shadow-space-app.mjs',
  ...globSync(['apps/*/package.json', 'packages/*/package.json', 'website/package.json'], {
    cwd: top,
  }),
]) {
  cpSync(join(top, item), join(target, 'deps', item))
}
execFileSync(
  'pnpm',
  ['exec', 'tsup', '--config', 'tsup.account.config.ts', '--out-dir', join(target, 'runtime')],
  { cwd: join(top, 'apps/server'), stdio: 'inherit' },
)
const migrations = 'apps/server/src/db/migrations'
for (const item of globSync(['*.sql', 'meta/_journal.json'], { cwd: join(top, migrations) }))
  cpSync(join(top, migrations, item), join(target, 'runtime/migrations', item))
cpSync(fileURLToPath(new URL('./Account.Dockerfile', import.meta.url)), join(target, 'Dockerfile'))
