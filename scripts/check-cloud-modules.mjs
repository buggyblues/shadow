import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative } from 'node:path'
import ts from 'typescript'

const root = fileURLToPath(new URL('../apps/server/src/', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')
const domains = new Set(
  'identity admin community messaging projects notifications billing commerce membership social applications integrations agents compute storage'.split(
    ' ',
  ),
)
const registries = new Set()
const assembly = ts.createSourceFile(
  'bootstrap/services.ts',
  read('bootstrap/services.ts'),
  ts.ScriptTarget.Latest,
  true,
)
const assembled = []
function visit(node) {
  if (ts.isSpreadAssignment(node) && ts.isCallExpression(node.expression)) {
    const callee = node.expression.expression
    if (ts.isIdentifier(callee) && callee.text.endsWith('Services')) assembled.push(callee.text)
  }
  ts.forEachChild(node, visit)
}
visit(assembly)

function checkRelativeImport(file, target) {
  const stem = target.replace(/\.js$/, '')
  assert(
    [target, stem + '.ts', join(stem, 'index.ts')].some((path) => existsSync(path)),
    'Missing server import ' + file + ' -> ' + relative(root, target),
  )
}

// Check the same server imports from tests and deployment helpers.
for (const dir of ['../__tests__', '../scripts', '../../cloud/testing']) {
  const parent = join(root, dir)
  for (const file of readdirSync(parent, { recursive: true })) {
    if (!/\.[cm]?[jt]s$/.test(file)) continue
    const path = join(parent, file)
    const text = readFileSync(path, 'utf8')
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith('.')) continue
      const target = join(dirname(path), fileName)
      if (relative(root, target).startsWith('..')) continue
      checkRelativeImport(relative(root, path), target)
    }
  }
}
const entrypoints = new Set(['index.ts', 'platform-api.ts'])
const bindings = new Map()
const allowed = JSON.parse(
  readFileSync(new URL('./cloud-module-exports.json', import.meta.url), 'utf8'),
)
const used = new Map()
function typeOnly(source, pos) {
  const declaration = source.statements.find(
    (statement) => statement.pos <= pos && statement.end > pos,
  )
  const clause = declaration?.importClause
  return (
    declaration?.isTypeOnly ||
    clause?.isTypeOnly ||
    (!clause?.name &&
      clause?.namedBindings?.elements?.length &&
      clause.namedBindings.elements.every((item) => item.isTypeOnly))
  )
}
for (const file of readdirSync(root, { recursive: true })) {
  if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue
  const code = read(file)
  const [layer, owner] = file.split('/')
  assert(
    !['handlers', 'dao', 'services', 'usecases', 'repositories', 'validators', 'gateways'].includes(
      layer,
    ),
    'Move implementation into its owning domain ' + file,
  )
  if (layer === 'modules') {
    assert(domains.has(owner), 'Unknown domain ' + file)
    if (file === `modules/${owner}/services.ts`) {
      registries.add(owner + 'Services')
      for (const [, key] of code.matchAll(/\b(\w+)\s*:\s*asClass\(/g)) {
        assert(!bindings.has(key), key + ' registered by ' + bindings.get(key) + ' and ' + file)
        bindings.set(key, file)
      }
    }
  }
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  for (const { fileName, pos } of ts.preProcessFile(code, true, true).importedFiles) {
    if (!fileName.startsWith('.')) continue
    const target = relative(root, join(root, dirname(file), fileName))
    const [outer, domain] = target.split('/')
    const edge = file + ' -> ' + target
    if (
      file === 'bootstrap/routes.ts' &&
      target === '../../../packages/contracts/account-business.v1.json'
    )
      continue
    assert(!target.startsWith('..'), edge)
    checkRelativeImport(file, join(root, target))
    if (outer === 'entrypoints') assert(entrypoints.has(file), edge)
    if (layer !== 'modules') continue
    const kind = file.split('/')[2]
    const targetKind = target.split('/')[2]
    if (kind === 'routes') assert(targetKind !== 'data', edge)
    if (kind === 'data')
      assert(!['routes', 'usecases', 'services', 'realtime'].includes(targetKind), edge)
    if (typeOnly(source, pos)) continue
    if (outer === 'modules' && owner !== domain) {
      const exported = target.slice('modules/'.length)
      assert(targetKind !== 'data', 'Cross-domain data access ' + edge)
      assert(allowed[exported]?.includes(owner), 'Unreviewed domain dependency ' + edge)
      if (!used.has(exported)) used.set(exported, new Set())
      used.get(exported).add(owner)
    }
    if (kind === 'services') assert(targetKind !== 'routes', edge)
    assert(
      !['bootstrap', 'entrypoints', 'app', 'handlers', 'services', 'dao'].includes(outer),
      edge,
    )
  }
}
for (const [target, domains] of Object.entries(allowed))
  assert.deepEqual(
    [...(used.get(target) ?? [])].sort(),
    domains,
    'Remove unused dependency ' + target,
  )
assert.deepEqual(
  assembled.sort(),
  [...registries].sort(),
  'Each domain service registry must be composed once in bootstrap/services.ts',
)
console.log(
  `Verified ${bindings.size} unique registrations across ${registries.size} domain service registries.`,
)
