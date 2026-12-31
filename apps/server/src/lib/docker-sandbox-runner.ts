import { execFile } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { containerSpecs, parseComputeHost } from '../modules/compute/services/compute-capacity'
import type { SandboxRunner } from '../modules/compute/services/sandbox-job.service'
import { codeUsers, executionResult } from './sandbox-contract'
import { maxTransfer } from './workspace-limits'
import { verifiedBytes } from './workspace-transfer'

const exec = promisify(execFile)
const options = { timeout: 10000, maxBuffer: 65536, killSignal: 'SIGKILL' as const }
const count = z.number().int().nonnegative().max(32768)
const artifact = z.object({ bytes: count, lines: count, words: count }).strict()

// PID 1 runs outside the guest program and its blocking stdio. The daemon
// tears down the entire PID namespace on exit, including detached children.
// No user input is interpolated into code, container labels or argv.
const supervisor = `
  const {spawn}=require('node:child_process')
  const child=spawn(process.execPath, ['/opt/shadow/job.mjs'],{stdio:'inherit'})
  const limit=setTimeout(()=>process.exit(124),Number(process.argv[1]))
  child.once('exit',code=>process.exit(code??1))
`

export function sandboxBudget(ms = 300000) {
  if (!Number.isFinite(ms) || ms <= 0) throw Error('Sandbox deadline expired')
  return String(Math.min(300000, Math.ceil(ms)))
}

export async function dockerSandboxRunner(
  image: string,
  programmers = codeUsers(),
): Promise<SandboxRunner> {
  if (!image || image.startsWith('-')) throw new Error('Set SHADOW_SANDBOX_IMAGE')
  const host = parseComputeHost(
    (await exec('docker', ['info', '--format', '{{.ID}} {{.NCPU}} {{.MemTotal}}'], options)).stdout,
  )
  const { daemon } = host
  const spec = containerSpecs.sandbox
  const pinned = (
    await exec('docker', ['image', 'inspect', '--format', '{{.Id}}', image], options)
  ).stdout.trim()
  if (!daemon || !/^sha256:[a-f0-9]{64}$/.test(pinned)) throw new Error('Invalid Docker runtime')
  return {
    programmers,
    host,
    id: 'docker:' + daemon,
    async run(id, request, signal) {
      const { transfer, input, task } = request
      const entries = transfer?.entries ?? []
      if (entries.reduce((n, e) => n + e.bytes, 0) > maxTransfer)
        throw Error('Workspace exceeds runner capacity')
      signal.throwIfAborted()
      // Finish creation even on cancellation so teardown can find the container.
      const { stdout } = await exec(
        'docker',
        [
          'create',
          '--pull=never',
          '--rm',
          '-i',
          '--name',
          'shadow-job-' + id,
          '--label',
          'shadow.job=' + id,
          '--network',
          'none',
          '--read-only',
          '--tmpfs',
          `/workspace:rw,noexec,nosuid,nodev,size=${spec.diskMiB}m,uid=1000,gid=1000,mode=0700`,
          '--user',
          '1000:1000',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--cpus',
          String(spec.cpu),
          '--memory',
          spec.memoryMiB + 'm',
          '--memory-swap',
          spec.memoryMiB + 'm',
          '--pids-limit',
          '64',
          '--log-driver',
          'none',
          '--entrypoint',
          'node',
          pinned,
          '-e',
          supervisor,
          sandboxBudget(request.timeoutMs),
        ],
        options,
      )
      signal.throwIfAborted()
      const container = stdout.trim()
      if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Invalid container id')
      const running = exec('docker', ['start', '-ai', container], {
        ...options,
        timeout: 301000,
        maxBuffer: 6291456,
        signal,
      })
      async function* frames() {
        yield Buffer.from(JSON.stringify({ task, input, entries }) + '\n')
        if (transfer) for (const entry of entries) yield* verifiedBytes(transfer.userId, entry)
        yield Buffer.from('END')
      }
      const [result] = await Promise.all([
        running,
        pipeline(frames(), running.child.stdin!, { signal }),
      ])
      const value = JSON.parse(result.stdout)
      if (request.task === 'text-stats') return artifact.parse(value)
      const resultData = executionResult.parse(value)
      const expected = resultData.error ? [] : JSON.parse(request.input).outputs
      if (JSON.stringify(expected) !== JSON.stringify(resultData.files.map((f) => f.name)))
        throw new Error('Unexpected sandbox outputs')
      return resultData
    },
    async remove(id) {
      const name = 'shadow-job-' + id
      const { stdout } = await exec(
        'docker',
        [
          'container',
          'ls',
          '-aq',
          '--no-trunc',
          '--filter',
          'name=^/' + name + '$',
          '--filter',
          'label=shadow.job=' + id,
        ],
        options,
      )
      const container = stdout.trim()
      if (!container) return
      if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Invalid container id')
      try {
        await exec('docker', ['rm', '-f', container], options)
      } catch (error) {
        // --rm can win the race between listing and deleting. A failure
        // to reach the daemon must still propagate to the cleanup queue.
        const found = await exec(
          'docker',
          ['ps', '-aq', '--no-trunc', '--filter', 'id=' + container],
          options,
        )
        if (found.stdout.trim()) throw error
      }
    },
  }
}
