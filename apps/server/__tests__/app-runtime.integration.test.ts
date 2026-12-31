import { installComputeOwners } from './fixtures/compute-owners'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { appHost } from '../src/lib/application-contract'
import { docker } from '../src/lib/harness-docker'
import { objectKey, workspaceClient } from '../src/lib/workspace-objects'
import { applicationHost } from '../src/modules/applications/services/application-host.service'
import { createApplicationSchema } from './fixtures/application-schema'

process.env.JWT_SECRET ??= 'test-app-runtime'
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')

it.skipIf(!process.env.SHADOW_TEST_APP || !process.env.SHADOW_TEST_RUSTFS)(
  'builds a locked npm project and a Python wheel without egress, fences aliases and scrubs secrets',
  async () => {
    const ns = 'runtime_' + randomUUID().replaceAll('-', '')
    const sql = postgres(process.env.DATABASE_URL!, { connection: { search_path: ns } })
    const db = drizzle(sql, { schema })
    const userId = randomUUID(),
      id = randomUUID(),
      workspaceId = randomUUID(),
      zone = ns.replace('_', '-') + '.test'
    const app = applicationHost(db, zone, process.env.SHADOW_TEST_APP!, new Set([userId]), 1)
    const bucket = 'runtime-' + randomUUID()
    const rust = workspaceClient()
    await rust.makeBucket(bucket)
    try {
      vi.stubEnv('SHADOW_APP_DOMAIN', zone)
      vi.stubEnv('SHADOW_APP_ENV_KEY', 'aa'.repeat(32))
      vi.stubEnv('SHADOW_APP_USERS', userId)
      vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', userId)
      vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
      vi.stubEnv('SHADOW_APP_CUSTOM_ZONES', 'customer.test')
      await createApplicationSchema(sql, ns)
      await installComputeOwners(sql, userId)
      await db
        .insert(schema.cloudComputers)
        .values({ id, workspaceId, userId, publicId: id, requestKey: 'new', requestDigest: 'new' })
      async function seed(revision: number, files: Record<string, string | Buffer>) {
        const entries = []
        for (const [name, data] of Object.entries(files)) {
          const bytes = Buffer.from(data),
            sha256 = createHash('sha256').update(bytes).digest('hex')
          await rust.putObject(bucket, objectKey(userId, sha256), bytes)
          entries.push({ name, sha256, bytes: bytes.length, binary: true as const })
        }
        await db.insert(schema.sandboxSnapshots).values({
          userId,
          workspaceId,
          revision,
          name: 'Test',
          manifest: { version: 1, bucket, entries },
        })
      }
      let proof = ''
      const api = withDevices(
        db,
        createComputerControlHandler(
          db,
          userId,
          '',
          new Map(),
          async (name, token) => name === 'site.customer.test' && token === proof,
        ),
      )
      const call = (method: string, data?: object, suffix = '') =>
        api.request('/' + id + '/app' + suffix, {
          method,
          headers: {
            Authorization: 'Bearer ' + deviceToken(userId),
            'Content-Type': 'application/json',
          },
          body: data && JSON.stringify(data),
        })
      const page = (path = '/', domain = appHost(id, zone)) =>
        new Promise<string>((resolve, reject) => {
          const addr = app.server.address()
          if (!addr || typeof addr === 'string') throw Error()
          request({ host: '127.0.0.1', port: addr.port, path, headers: { host: domain } }, (r) => {
            let body = ''
            r.on('data', (part) => {
              body += part
            })
            r.on('end', () => resolve(r.statusCode + ' ' + body))
          })
            .on('error', reject)
            .end()
        })
      app.server.listen(0, '127.0.0.1')
      await once(app.server, 'listening')
      const wait = async (value: string) => {
        await vi.waitFor(
          async () => {
            await app.reconcile()
            expect(await page()).toBe('200 ' + value)
          },
          { timeout: 25000, interval: 500 },
        )
      }
      const pkg = {
        name: 'test-app',
        version: '1.0.0',
        dependencies: { demo: 'file:deps/demo' },
        scripts: { build: 'node build.cjs' },
      }
      await seed(1, {
        'package.json': JSON.stringify(pkg),
        'package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': pkg,
            'deps/demo': { name: 'demo', version: '1.0.0' },
            'node_modules/demo': { resolved: 'deps/demo', link: true },
          },
        }),
        'deps/demo/package.json': '{"name":"demo","version":"1.0.0","main":"index.js"}',
        'deps/demo/index.js': "module.exports='built'",
        'build.cjs':
          "if(process.env.API_TOKEN)process.exit(1);const fs=require('fs');fs.mkdirSync('dist');fs.writeFileSync('dist/index.html',require('demo'));fs.writeFileSync('dist/.hidden.txt','secret')",
      })
      const secret = 'runtime-only-secret'
      const req = { generation: 0, revision: 1, env: { API_TOKEN: secret } }
      const published = await call('PUT', req)
      expect(published.status).toBe(202)
      expect(await published.text()).not.toContain(secret)
      await wait('built')
      expect(await page('/.hidden.txt')).toBe('404 ')
      expect(await page('/../package.json')).toBe('404 ')
      const domain = { generation: 1, domain: 'site.customer.test' }
      const claim = await call('PUT', domain, '/domain')
      expect(claim.status).toBe(200)
      expect((await call('POST', domain, '/domain')).status).toBe(422)
      expect(await page('/', domain.domain)).toBe('404 ')
      proof = ((await claim.json()) as { challenge: string }).challenge
      expect((await call('POST', domain, '/domain')).status).toBe(200)
      expect(await page('/', domain.domain)).toBe('200 built')
      expect((await call('DELETE', domain, '/domain')).status).toBe(200)
      expect(await page('/', domain.domain)).toBe('404 ')
      const wheel = execFileSync('python3', [
        '-c',
        `import io,sys,zipfile
f=io.BytesIO()
with zipfile.ZipFile(f,'w') as z:
 z.writestr('example.py','message="python"')
 z.writestr('example-1.0.dist-info/WHEEL','Wheel-Version: 1.0\\nGenerator: fixture\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
 z.writestr('example-1.0.dist-info/METADATA','Metadata-Version: 2.1\\nName: example\\nVersion: 1.0\\n')
 z.writestr('example-1.0.dist-info/RECORD','example.py,,\\n')
sys.stdout.buffer.write(f.getvalue())`,
      ])
      await seed(2, {
        'vendor/example-1.0-py3-none-any.whl': wheel,
        'requirements.txt':
          'example==1.0 --hash=sha256:' + createHash('sha256').update(wheel).digest('hex'),
        'app.py': `import http.server,os,example
print(os.environ['API_TOKEN'])
class Handler(http.server.BaseHTTPRequestHandler):
 def do_HEAD(self):
  self.send_response(200)
  self.end_headers()
 def do_GET(self):
  self.do_HEAD()
  self.wfile.write(example.message.encode())
http.server.HTTPServer(('127.0.0.1',int(os.environ['PORT'])),Handler).serve_forever()`,
      })
      expect((await call('PUT', { revision: 2, generation: 1 })).status).toBe(202)
      await wait('python')
      await app.reconcile()
      const logs = await (await call('GET', undefined, '/logs')).text()
      expect(logs).toContain('[redacted]')
      expect(logs).not.toContain(secret)
      expect(JSON.stringify(await db.select().from(schema.cloudComputers))).not.toContain(secret)
      expect(
        await docker('inspect', '--format', '{{json .Config}}', 'shadow-app-' + id + '-2'),
      ).not.toContain(secret)
    } finally {
      app.server.close()
      for (const g of [1, 2]) await docker('rm', '-f', 'shadow-app-' + id + '-' + g).catch(() => {})
      await sql.unsafe('drop schema if exists ' + ns + ' cascade')
      await sql.end()
      for await (const f of rust.listObjectsV2(bucket, '', true))
        if (f.name) await rust.removeObject(bucket, f.name)
      await rust.removeBucket(bucket)
      vi.unstubAllEnvs()
    }
  },
  90000,
)
