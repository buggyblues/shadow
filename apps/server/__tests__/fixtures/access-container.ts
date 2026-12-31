import { createHash } from 'node:crypto'
import { docker } from '../../src/lib/harness-docker'

export async function accessIsolation(token: string, legacyGeneration?: number) {
  const session = legacyGeneration === undefined ? token : token + ':' + legacyGeneration
  const name = 'shadow-access-' + createHash('sha256').update(session).digest('hex').slice(0, 32)
  return docker(
    'inspect',
    '--format',
    '{{.HostConfig.PidsLimit}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}}',
    name,
  )
}
