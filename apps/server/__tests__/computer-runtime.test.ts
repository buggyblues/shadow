import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import {
  hostCapacity,
  runtimeLimits,
  runtimeSpec,
  standard,
  stateMount,
} from '../src/lib/computer-runtime'

it('rejects oversize reservations and reserves memory above the temporary disk', () => {
  expect(runtimeSpec.parse(standard)).toEqual(standard)
  for (const invalid of [
    { cpu: 0 },
    { cpu: 1.5 },
    { diskMiB: 900 },
    { memoryMiB: 128 },
    { idleMinutes: -1 },
    { idleMinutes: 10081 },
  ]) {
    expect(runtimeSpec.safeParse({ ...standard, ...invalid }).success).toBe(false)
  }
  expect(() => hostCapacity(2, 4096, { SHADOW_HARNESS_CPU: '3' })).toThrow()
  expect(hostCapacity(4, 4096, { SHADOW_HARNESS_DISK_MIB: '512' })).toEqual({
    cpu: 4,
    memoryMiB: 4096,
    diskMiB: 512,
  })
})
it.skipIf(!process.env.SHADOW_TEST_HARNESS)(
  'enforces managed CPU, memory and state disk limits inside Docker',
  () => {
    const docker = (...args: string[]) =>
      execFileSync('docker', args, { encoding: 'utf8', timeout: 15000 }).trim()
    const cid = docker(
      'run',
      '-d',
      '--network=none',
      '--user',
      '1000:1000',
      '--read-only',
      ...runtimeLimits({ ...standard, cpu: 1 }),
      ...stateMount('', 512),
      '--entrypoint',
      'node',
      process.env.SHADOW_TEST_HARNESS!,
      '-e',
      'setTimeout(()=>{},30000)',
    )
    try {
      expect(
        docker(
          'inspect',
          '--format',
          '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}',
          cid,
        ),
      ).toBe('1000000000 1610612736 1610612736')
      expect(
        docker(
          'exec',
          cid,
          'node',
          '-e',
          "const fs=require('fs');fs.writeFileSync('/state/check','ok');const s=fs.statfsSync('/state');console.log(s.blocks*s.bsize)",
        ),
      ).toBe('536870912')
    } finally {
      docker('rm', '-f', cid)
    }
  },
  30000,
)
