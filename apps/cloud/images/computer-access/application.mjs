// The immutable launcher runs in an unprivileged, network-isolated container.
// No host paths, control plane credentials or runtime secrets reach the build.
import { spawn } from 'node:child_process'
import {
  existsSync,
  readFileSync,
  unlinkSync,
  realpathSync,
  statSync,
  createReadStream,
  writeFileSync,
  mkdirSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve, extname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
const root = '/work'
const entry = resolve(root, process.argv[2])
if (!entry.startsWith(root + '/')) throw Error('Invalid application path')
const env = {
  HOME: '/tmp/home',
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  PYTHONDONTWRITEBYTECODE: '1',
}
mkdirSync(env.HOME, { recursive: true, mode: 0o700 })

async function waitFor(file, ms) {
  const until = Date.now() + ms
  while (!existsSync(file)) {
    if (Date.now() > until) throw Error('Provisioning timeout')
    await sleep(100)
  }
}
async function run(cmd, args, vars, timeout) {
  const child = spawn(cmd, args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: vars,
    cwd: root,
    timeout,
    killSignal: 'SIGKILL',
  })
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  if (code !== 0) throw Error('Process failed')
}
function safeStatic(name) {
  const path = resolve(dirname(entry), name)
  if (
    !path.startsWith(dirname(entry) + '/') ||
    name
      .split('/')
      .some((p) => !p || p.startsWith('.') || p === 'node_modules' || p === 'vendor') ||
    realpathSync(path) !== path ||
    !statSync(path).isFile()
  )
    throw Error()
  return path
}
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
}
function serve() {
  createServer((req, res) => {
    if (!['HEAD', 'GET'].includes(req.method)) return res.writeHead(405).end()
    try {
      const path = decodeURIComponent(req.url.split('?')[0]).slice(1)
      const name = path
        ? path.endsWith('/')
          ? path + 'index.html'
          : path
        : entry.split('/').at(-1)
      if (
        /(^|\/)(package(-lock)?\.json|requirements\.txt|npm-shrinkwrap\.json|tsconfig\.json)$/i.test(
          name,
        )
      )
        throw Error()
      const type = types[extname(name).toLowerCase()]
      if (!type) throw Error()
      const file = safeStatic(name)
      res.writeHead(200, {
        'content-type': type,
        'x-content-type-options': 'nosniff',
        'content-length': statSync(file).size,
      })
      if (req.method === 'HEAD') return res.end()
      createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res)
    } catch {
      res.writeHead(404).end()
    }
  }).listen(8080, '127.0.0.1')
}
async function build() {
  const vars = {
    ...env,
    npm_config_cache: '/tmp/cache',
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  }
  if (existsSync('package.json')) {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
    if (existsSync('package-lock.json')) {
      console.log('[build] npm ci --offline')
      await run('npm', ['ci', '--offline', '--ignore-scripts', '--include=dev'], vars, 90000)
    } else if (Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length)
      throw Error('Include package-lock.json and offline dependencies')
    if (pkg.scripts?.build) {
      console.log('[build] npm run build')
      await run('npm', ['run', 'build'], vars, 90000)
    }
  }
  if (entry.endsWith('.py') && existsSync('requirements.txt')) {
    console.log('[build] installing locked wheels')
    await run(
      'python3',
      [
        '-I',
        '-m',
        'pip',
        'install',
        '--disable-pip-version-check',
        '--no-input',
        '--no-cache-dir',
        '--no-index',
        '--find-links',
        'vendor',
        '--target',
        '/tmp/python',
        '--require-hashes',
        '--only-binary=:all:',
        '-r',
        'requirements.txt',
      ],
      env,
      90000,
    )
  }
  if (!statSync(entry).isFile() || realpathSync(entry) !== entry)
    throw Error('Missing build output')
}
try {
  await waitFor('/tmp/ready', 60000)
  const values = JSON.parse(readFileSync('/tmp/config', 'utf8'))
  unlinkSync('/tmp/config')
  await build()
  writeFileSync('/tmp/built', 'ok', { flag: 'wx', mode: 0o600 })
  console.log('[build] complete')
  const runtime = {
    ...env,
    ...values,
    NODE_ENV: 'production',
    PORT: '8080',
    PYTHONPATH: '/tmp/python',
  }
  console.log('[runtime] starting')
  if (entry.endsWith('.html')) serve()
  else if (entry.endsWith('.py')) await run('python3', ['-u', entry], runtime, 0)
  else await run('node', ['--', entry], runtime, 0)
} catch (error) {
  console.error('[shadow]', error.message)
  process.exit(1)
}
