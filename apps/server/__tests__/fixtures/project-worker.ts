import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import type { Sql } from 'postgres'
import { expect } from 'vitest'
import type { Database } from '../../src/db'
import * as schema from '../../src/db/schema'
import { runtimeLimits, standard, stateMount } from '../../src/lib/computer-runtime'
import type { HarnessRelease } from '../../src/lib/harness-contract'
import { harnessDocker } from '../../src/lib/harness-docker'
import { runtimeCredential } from '../../src/lib/project-agent'
import {
  loadBinding,
  nodeBindings,
  provision,
  volumeIdentity,
} from '../../src/lib/workload-binding'
import {
  checkpointWorker,
  latestCheckpoint,
  publishCheckpoint,
} from '../../src/modules/agents/services/harness-checkpoint.service'
import {
  advertise,
  offerKey,
  placeWorker,
  pulseWorkers,
} from '../../src/modules/agents/services/harness-scheduler.service'

type Target = { db: Database; owner: string; id: string; release: HarnessRelease }
export const livePrompt =
  'Reply with only the lowercase word done. No tools, punctuation or explanation.'
export async function assignProjectWorker({ db, owner, id, release }: Target, daemon: string) {
  const [computer] = await db
    .select()
    .from(schema.cloudComputers)
    .where(eq(schema.cloudComputers.id, id))
  const hostingId = computer?.hostingId
  if (!hostingId) throw Error('No project agent')
  const [offer] = await nodeBindings(db, hostingId)
  if (!offer) throw Error('Missing offer')
  await advertise(db, daemon, 1, { [offerKey(offer)]: volumeIdentity(offer) })
  expect(await placeWorker(db, { daemon })).toBe(true)
  const [lease] = await db
    .update(schema.harnessLeases)
    .set({ workspaceRevision: 1 })
    .where(eq(schema.harnessLeases.hostingId, hostingId))
    .returning()
  if (!lease) throw Error('No lease')
  const binding = await loadBinding(hostingId, owner, release, db)
  const token = runtimeCredential(lease.token, id, hostingId)
  expect(binding.agentToken).toBe(token)

  return { lease, binding, token, hostingId }
}
export async function runProjectWorker({
  db,
  client,
  owner,
  release,
  id,
  app,
  live,
  turns,
}: Target & { client: Sql; app: Hono; live: boolean; turns: () => Promise<unknown> }) {
  const imageId = release.imageId
  const prompt = livePrompt
  const daemon = 'relay-' + id
  const { lease, binding, token, hostingId } = await assignProjectWorker(
    { db, owner, release, id },
    daemon,
  )
  const runtime = await harnessDocker()
  const fixture = readFileSync(new URL('./ninoid-platform.mjs', import.meta.url), 'utf8')
  const name = 'shadow-harness-test-' + id
  const b = { ...binding, url: 'http://127.0.0.1:3801', network: 'none' }
  const identity = volumeIdentity(b)
  await db
    .update(schema.harnessLeases)
    .set({ identity })
    .where(eq(schema.harnessLeases.token, lease.token))
  const location = { daemon, hostingId, userId: owner, identity, volume: identity }
  const child = spawn('docker', [
    'run',
    '--name',
    name,
    '-i',
    '--label',
    'shadow.lease=' + lease.token,
    '--label',
    'shadow.hosting=' + hostingId,
    '--network',
    'none',
    '--init',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700',
    ...stateMount(identity, standard.diskMiB),
    '--user',
    '1000:1000',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...runtimeLimits(
      process.env.SHADOW_TEST_SMALL_WORKER === '1'
        ? { ...standard, cpu: 1, memoryMiB: 512 }
        : standard,
    ),
    '--pids-limit',
    '256',
    '-e',
    'SHADOW_TEST_RELAY=1',
    '-e',
    'SHADOW_TEST_LIVE_MODEL=' + (live ? '1' : '0'),
    '--entrypoint',
    'node',
    imageId,
    '--input-type=module',
    '-e',
    fixture,
  ])
  const expected = createHash('sha256')
    .update('Bearer ' + token)
    .digest('hex')
  let ready = false,
    problem = '',
    errors = ''
  child.stderr.on('data', (chunk) => {
    errors += String(chunk).slice(0, 500)
  })
  const events: string[] = []
  const lines = createInterface({ input: child.stdout })
  // Keep provider secrets outside the isolated worker. Forward only the synthetic
  // test prompt, never the workspace, system prompt, tools or runtime credentials.
  let calls = 0
  async function model(line: string) {
    const { id, messages } = JSON.parse(line)
    if (
      ++calls !== 1 ||
      !JSON.stringify(messages).includes(prompt) ||
      !process.env.DEEPSEEK_API_KEY
    )
      throw Error('Unexpected live model request')
    const response = await fetch('https://api.deepseek.com/anthropic/v1/messages', {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + process.env.DEEPSEEK_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: process.env.DEEPSEEK_MODEL,
        messages: [{ role: 'user', content: prompt }],
        stream: true,
        max_tokens: 256,
      }),
      signal: AbortSignal.timeout(25000),
    })
    if (!response.ok) throw Error('Live model HTTP ' + response.status)
    const data = await response.text()
    // Exercise lease renewal even when inference finishes before the heartbeat.
    await sleep(9000)
    child.stdin.write(JSON.stringify({ id, status: response.status, data }) + '\n')
  }
  lines.on('line', (line) => {
    if (live && line.startsWith('model ')) {
      void model(line.slice(6)).catch((err) => {
        problem = err.message
      })
      return
    }
    if (line === 'relay-ready') ready = true
    if (!line.startsWith('relay ')) return
    const message = JSON.parse(line.slice(6))
    if (message.auth !== expected) {
      problem = 'wrong runtime credential'
      return
    }
    const { path, method, body } = message
    events.push(path.split('/').at(-1))
    Promise.resolve(
      app.request(path, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify(body),
      }),
    )
      .then(async (res) => {
        if (!res.ok)
          problem =
            'Rejected Ninoid request ' + path + ' ' + res.status + ' ' + Object.keys(body).join(',')
        child.stdin.write(
          JSON.stringify({ id: message.id, status: res.status, data: await res.json() }) + '\n',
        )
      })
      .catch(() => {
        problem = 'invalid platform response'
      })
  })
  child.stdin.on('error', () => {
    problem = 'worker pipe closed'
  })
  try {
    for (let i = 0; i < 100 && !ready && child.exitCode === null; i++) await sleep(100)
    if (!ready) throw Error('Failed to start test worker ' + errors)
    await provision(db, name, b, lease.token)
    for (let i = 0; i < 60; i++) {
      await sleep(700)
      if (problem || child.exitCode !== null)
        throw Error(problem || 'Exited ' + child.exitCode + ' ' + events.join(',') + ' ' + errors)
      await pulseWorkers(db, { daemon })
      const state = await runtime.check(name, false)
      if (!state.checkpoint) continue
      if (state.checkpoint.base > 0) {
        expect(await turns()).toMatchObject({
          turns: [{ status: 'saving', reply: 'done', checkpoint: null }],
        })
        await expect(
          publishCheckpoint(db, location, state.checkpoint, name, randomUUID()),
        ).rejects.toThrow('Worker lease lost')
        const quota = process.env.SHADOW_WORKSPACE_QUOTA_BYTES
        process.env.SHADOW_WORKSPACE_QUOTA_BYTES = '1'
        try {
          await expect(
            publishCheckpoint(db, location, state.checkpoint, name, lease.token),
          ).rejects.toThrow('quota')
        } finally {
          if (quota === undefined) delete process.env.SHADOW_WORKSPACE_QUOTA_BYTES
          else process.env.SHADOW_WORKSPACE_QUOTA_BYTES = quota
        }
        // Simulate a lease expiring after the turn, shared project and
        // checkpoint have all been written, but before transaction commit.
        const prior = await latestCheckpoint(db, location)
        await client.unsafe(`create function expire_checkpoint() returns trigger language plpgsql as $$
            begin update cloud_harness_leases set expires_at=clock_timestamp() where hosting_id=new.hosting_id;
            return new; end $$`)
        await client.unsafe(
          'create trigger expire_checkpoint after insert or update on cloud_harness_checkpoints for each row execute function expire_checkpoint()',
        )
        try {
          await expect(
            publishCheckpoint(db, location, state.checkpoint, name, lease.token),
          ).rejects.toThrow('Worker lease lost')
        } finally {
          await client.unsafe('drop trigger expire_checkpoint on cloud_harness_checkpoints')
        }
        expect(await latestCheckpoint(db, location)).toEqual(prior)
        expect(await turns()).toMatchObject({
          turns: [{ status: 'saving', checkpoint: null }],
        })
      }
      await checkpointWorker(db, location, state.checkpoint, name, lease.token)
      await expect(
        publishCheckpoint(db, location, state.checkpoint, name, randomUUID()),
      ).rejects.toThrow('Worker lease lost')
      await expect(publishCheckpoint(db, location, state.checkpoint, name)).rejects.toThrow(
        'Worker lease lost',
      )
      if (state.checkpoint.base > 0) break
    }
    if (live) {
      expect(calls).toBe(1)
    }
    expect(events).toEqual(
      expect.arrayContaining(['whoami', 'runtime', 'claim', 'renew', 'events']),
    )
    expect(await turns()).toMatchObject({
      turns: [{ status: 'completed', checkpoint: 2, reply: 'done' }],
    })
    expect(
      (await latestCheckpoint(db, location))?.manifest.entries.some(
        (e) => e.name === 'memory/state',
      ),
    ).toBe(true)
    const [head] = await db
      .select()
      .from(schema.sandboxSnapshots)
      .where(eq(schema.sandboxSnapshots.workspaceId, b.workspaceId))
      .orderBy(sql`revision desc`)
    expect(head?.revision).toBe(2)
    expect(head?.manifest?.entries.map((e) => e.name)).toEqual(['dir/file'])
  } finally {
    lines.close()
    await runtime.remove(name).catch(() => {})
    child.kill()
  }
}
