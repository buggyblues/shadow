import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
const registry = process.env.SHADOWOB_RUNNER_IMAGE_REGISTRY || 'ghcr.io'
const namespace = process.env.SHADOWOB_RUNNER_IMAGE_NAMESPACE || 'buggyblues'
const tag = process.env.SHADOWOB_RUNNER_IMAGE_TAG || 'latest'
const image =
  process.env.SHADOWOB_SANDBOX_RUNNER_IMAGE || `${registry}/${namespace}/sandbox-runner:${tag}`
function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 30000, stdio: 'pipe' }).trim()
}
const id = docker(
  'run',
  '--rm',
  '-d',
  '--network=none',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  image,
)
try {
  for (let i = 0; i < 20; i++) {
    try {
      docker(
        'exec',
        id,
        'node',
        '--input-type=module',
        '-e',
        `
        if (process.getuid() !== 1000) throw Error('unexpected uid')
        for (const path of ['/live','/ready']) {
          if (!(await fetch('http://127.0.0.1:3100'+path)).ok) throw Error(path)
        }
      `,
      )
      console.log('Sandbox probes passed')
      break
    } catch (err) {
      if (i === 19) throw err
      await delay(300)
    }
  }
} finally {
  docker('stop', '--time=3', id)
}
