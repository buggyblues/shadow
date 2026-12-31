// Publish a browser-only SDK and the public account API contract, without
// server dependencies or a second copy of the account implementation.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { accountContract } from './src/account-contract.ts'

if (!process.argv[2]) throw Error('Supply a new release directory')
const out = resolve(process.argv[2])
const dataByName = new Map()
const files = {}
const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
const emit = (name, data) => {
  dataByName.set(name, data)
  files[name] = createHash('sha256').update(data).digest('hex')
}
// Rename SDK identifiers in both declarations and code. Leave wire values,
// third-party comments, CSS and license notices byte-for-byte intact.
function platformBindings(name, source) {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest)
  const edits = []
  function visit(node) {
    if (ts.isIdentifier(node) && /^(?:Shadow[A-Z]|SHADOW_PROJECT_)/.test(node.text)) {
      const value = node.text
        .replace(/^Shadow/, 'Cloud')
        .replace(/^SHADOW_PROJECT_/, 'CLOUD_PROJECT_')
      edits.push([node.getStart(file), node.end, value])
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  for (const [start, end, value] of edits.reverse())
    source = source.slice(0, start) + value + source.slice(end)
  return source
}
for (const name of [
  'computer-browser.js',
  'computer-browser.d.ts',
  'computer-browser.css',
  'computer-browser.LICENSE.txt',
  'platform-browser.js',
  'platform-browser.d.ts',
]) {
  const sdk = read('./dist/' + name)
  emit(name, name.startsWith('platform-browser.') ? platformBindings(name, sdk) : sdk)
}
emit('socket.io-client-LICENSE.txt', read('./node_modules/socket.io-client/LICENSE'))
emit('account-api.json', JSON.stringify(accountContract('session')) + '\n')
const version = JSON.parse(read('./package.json')).version
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid SDK version')
const manifest = JSON.stringify({ version, files }, null, 2) + '\n'
const pin = new URL('./browser-releases/' + version + '.json', import.meta.url)
if (existsSync(pin)) {
  if (readFileSync(pin, 'utf8') !== manifest)
    throw Error('Immutable SDK release ' + version + ' differs. Use a new SDK version.')
} else if (process.argv.includes('--pin')) {
  writeFileSync(pin, manifest, { flag: 'wx' })
} else if (!process.argv.includes('--preview')) {
  throw Error(
    'Unpinned SDK version. Use --preview for local verification or --pin for an approved version.',
  )
}
mkdirSync(out)
for (const [name, data] of dataByName) writeFileSync(join(out, name), data, { flag: 'wx' })
writeFileSync(join(out, 'release.json'), manifest, { flag: 'wx' })
