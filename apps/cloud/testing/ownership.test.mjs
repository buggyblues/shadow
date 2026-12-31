import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { accountContract } from '../../../packages/sdk/src/account-contract.ts'

const root = new URL('../../../', import.meta.url)
const source = new URL('apps/server/src/', root)
test('application data is consumed through versioned projections', () => {
  const privateTables =
    /\b(?:from|join|into|update|delete\s+from)\s+(?:\w+\.)?"?(?:studio_(?!service_access_v1\b)|community_(?:notes|likes|ratings|follows|comments|media_assets|media_blobs|media_bindings)\b|platform_(?:spaces|memberships)\b)/i
  for (const path of readdirSync(source, { recursive: true })) {
    if (!path.endsWith('.ts') || path.endsWith('.test.ts')) continue
    assert.doesNotMatch(readFileSync(new URL(path, source), 'utf8'), privateTables, path)
  }
})

test('deployment consumes an image without exporting a product checkout', () => {
  assert.equal(existsSync(new URL('services/studio-cloud/', root)), false)
  for (const path of ['package-release.sh', 'build-release.sh', 'api-context.mjs']) {
    const script = readFileSync(new URL('../deploy/' + path, import.meta.url), 'utf8')
    assert.doesNotMatch(
      script,
      /git (?:clone|archive|checkout)|NINOID_SOURCE|prepare\.mjs|shared-host\.mjs/,
    )
  }
})

// The single-site snippet routes general /api/v1/* requests to Studio. Verify
// the order of its account exceptions as well as the multi-site service list.
function gatewayDestination(file) {
  const text = readFileSync(new URL(file, import.meta.url), 'utf8')
  const snippet = text.match(/^\((?:shadow_)?platform\) \{([\s\S]*?)^\}$/m)?.[1]
  assert.ok(snippet, file)
  const matchers = new Map()
  const proxies = []
  for (const line of snippet.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts[0].startsWith('@') && parts[1] === 'path_regexp') {
      const match = new RegExp(parts[3])
      matchers.set(parts[0], (path) => match.test(path))
    }
    if (parts[0].startsWith('@') && parts[1] === 'path') {
      matchers.set(parts[0], (path) =>
        parts
          .slice(2)
          .some((pattern) =>
            pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern,
          ),
      )
    }
    if (parts[0] === 'reverse_proxy') {
      const named = parts[1].startsWith('@')
      const target = parts[named ? 2 : 1]
      const matches = named ? matchers.get(parts[1]) : () => true
      assert.ok(matches, 'Unknown proxy matcher in ' + line)
      assert.match(target, /accounts:|SHADOW_API_PORT|creative:|SHADOW_CREATIVE_PORT/)
      proxies.push({ matches, account: /accounts:|SHADOW_API_PORT/.test(target) })
    }
  }
  return (path) => proxies.find((route) => route.matches(path))?.account
}

test('both public gateways forward the complete account contract before creative routes', () => {
  const { paths } = accountContract('session')
  for (const file of ['../Caddyfile', '../deploy/Caddyfile']) {
    const account = gatewayDestination(file)
    for (const route of [
      ...Object.keys(paths),
      '/api/v1/webhooks/stripe',
      '/socket.io/',
      '/health',
    ]) {
      assert.equal(account(route.replaceAll(/\{[^}]+\}/g, 'sample')), true, file + ' ' + route)
    }
    for (const route of [
      '/api/v1/creators/sample/follow',
      '/api/v1/feed',
      '/openapi.json',
      '/api/v1/concepts',
    ]) {
      assert.equal(account(route), false, file + ' ' + route)
    }
  }
})
