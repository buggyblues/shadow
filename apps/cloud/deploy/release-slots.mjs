import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Rewrite only a new release's service keys, dependencies and upstreams.
// Image names and the stateful database, storage and certificate volumes stay stable.
const [, , directory, accounts = 'accounts', creative = 'creative'] = process.argv
if (!directory || !/^accounts(-[ab])?$/.test(accounts) || !/^creative(-[ab])?$/.test(creative))
  throw Error('Expected release directory and valid accounts / creative slots')
const manifest = join(directory, 'compose.yaml')
const gateway = join(directory, 'gateway/Caddyfile')
let compose = readFileSync(manifest, 'utf8')
let config = readFileSync(gateway, 'utf8')
for (const [source, name, port, count] of [
  ['accounts', accounts, 3000, 2],
  ['creative', creative, 4010, 1],
]) {
  const keys = new RegExp('^(  |      )' + source + ':$', 'gm')
  const servers = new RegExp('\\b' + source + ':' + port + '\\b', 'g')
  if (compose.match(keys)?.length !== 2 || config.match(servers)?.length !== count)
    throw Error('Unexpected release layout for ' + source)
  compose = compose.replace(keys, '$1' + name + ':')
  config = config.replace(servers, name + ':' + port)
}
writeFileSync(manifest, compose)
writeFileSync(gateway, config)
