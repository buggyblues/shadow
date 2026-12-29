import { expect, it } from 'vitest'
import { ComputeError, NinoidCompute } from '../src/compute'

const token = 'c'.repeat(64)
const origin = 'https://compute.example.test'

it('keeps compute credentials off the URL, redirects and account cookies', async () => {
  const client = new NinoidCompute(origin, token, async (url, init) => {
    expect(String(url)).toBe(origin + '/api/compute/v1/request')
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    })
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
    expect(init?.body).not.toContain(token)
    return Response.json({ role: 'project' })
  })
  expect(await client.whoami()).toEqual({ role: 'project' })
  expect(JSON.stringify(client)).not.toContain(token)
  for (const path of [
    'http://localhost',
    'https://user@host',
    'https://host/q',
    'https://host?token=bad',
  ])
    expect(() => new NinoidCompute(path, token)).toThrow(TypeError)
})
it('preserves a job key on explicit retry, then polls the same job without resubmission', async () => {
  const requests: unknown[] = []
  const client = new NinoidCompute(origin, token, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    if (requests.length === 1)
      return Response.json({ error: 'tenant_full', retryAfterMs: 1 }, { status: 429 })
    return Response.json({ id: 7, state: requests.length === 2 ? 'queued' : 'unknown' })
  })
  const task = await client.run({ computer: 'one', tool: 'file.list', key: 'once' }, { retries: 1 })
  expect(task.state).toBe('unknown')
  expect(requests).toHaveLength(3)
  expect(requests[0]).toEqual(requests[1])
  expect(requests[2]).toEqual({ op: 'task.get', id: 7 })
})
it('keeps authorization failures and hard quotas terminal', async () => {
  let count = 0
  const client = new NinoidCompute(origin, token, async () => {
    count++
    return Response.json({ error: 'budget' }, { status: 429 })
  })
  await expect(
    client.run({ computer: 'one', tool: 'system.info', key: 'once' }, { retries: 2 }),
  ).rejects.toMatchObject(new ComputeError('budget', 429))
  expect(count).toBe(1)
})
it('distinguishes a zero budget, a missing cap, and scope confirmation', async () => {
  const seen: unknown[] = []
  const client = new NinoidCompute(origin, token, async (_, init) => {
    seen.push(JSON.parse(String(init?.body)))
    return Response.json({ ok: true })
  })
  const scope = { tenant: 'one', project: 'demo' }
  const update = { ...scope, version: 2, currency: 'CNY', limitMicros: 0 }
  await client.budget()
  await client.budget(scope)
  await client.setBudget(update)
  expect(() => client.setBudget({ ...update, limitMicros: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
  expect(() => client.clearBudget({ ...scope, version: 3, confirm: 'one' })).toThrow()
  await client.clearBudget({ ...scope, version: 3, confirm: 'demo' })
  expect(seen).toEqual([
    { op: 'budget.get' },
    { op: 'budget.get', ...scope },
    { op: 'budget.set', ...update },
    { op: 'budget.clear', ...scope, version: 3, confirm: 'demo' },
  ])
})
it('expresses reserved queue capacity and binds maintenance to one ID and generation', async () => {
  const seen: unknown[] = []
  const client = new NinoidCompute(origin, token, async (_, init) => {
    seen.push(JSON.parse(String(init?.body)))
    return Response.json({ ok: true })
  })
  await client.putTenant({ tenant: 'studio', pending: 8, reservedPending: 2 })
  await client.fleet({ node: 'vm1', kind: 'computer', after: 100 })
  const target = { node: 'vm1', id: 101, generation: 7 }
  expect(() => client.sleepIdle(target, 102)).toThrow()
  await client.sleepIdle(target, 101)
  expect(() => client.moveIdle(target, 'vm1', 101)).toThrow()
  expect(() => client.moveIdle(target, 'vm2', 102)).toThrow()
  await client.moveIdle(target, 'vm2', 101)
  const pending = { ...target, node: null, movingTo: 'vm2', state: 'pending' as const }
  expect(() => client.replanMove({ ...pending, node: 'vm1' }, 'vm3', 101)).toThrow()
  expect(() => client.replanMove(pending, 'vm2', 101)).toThrow()
  await client.replanMove(pending, 'vm3', 101)
  expect(seen).toEqual([
    { op: 'tenant.put', tenant: 'studio', pending: 8, reservedPending: 2 },
    { op: 'fleet.list', node: 'vm1', kind: 'computer', after: 100 },
    { op: 'fleet.sleep', node: 'vm1', id: 101, generation: 7, confirm: 101 },
    { op: 'fleet.move', node: 'vm1', id: 101, generation: 7, destination: 'vm2', confirm: 101 },
    { op: 'fleet.replan', node: 'vm2', id: 101, generation: 7, destination: 'vm3', confirm: 101 },
  ])
})

it('rejects an invalid resume position and corrupted downloads', async () => {
  const checksum = '0'.repeat(64)
  const client = new NinoidCompute(origin, token, async (_, init) => {
    const q = JSON.parse(String(init?.body))
    if (q.op === 'asset.begin')
      return Response.json({ id: 1, sha256: q.sha256, received: 1, bytes: 3 })
    if (q.op === 'asset.status')
      return Response.json({ id: 1, sha256: checksum, bytes: 3, complete: true })
    if (q.op === 'asset.read') return Response.json({ offset: 0, sha256: checksum, data: 'YWJj' })
    throw new Error('unexpected request')
  })
  await expect(client.uploadAsset('pc', 'v', Uint8Array.of(1, 2, 3))).rejects.toMatchObject({
    code: 'invalid_offset',
  })
  await expect(client.downloadAsset('pc', 'v')).rejects.toMatchObject({ code: 'checksum_mismatch' })
})

it('pins review and download to the artifact ID and checksum', async () => {
  const sha256 = '0'.repeat(64)
  const calls: unknown[] = []
  const client = new NinoidCompute(origin, token, async (_, init) => {
    const q = JSON.parse(String(init?.body))
    calls.push(q)
    if (q.op === 'artifact.read')
      return Response.json({ id: 8, content_type: 'image/jpeg', data: 'YWJj', bytes: 3, sha256 })
    return Response.json({ id: 8, status: 'approved', version: 1 })
  })
  await expect(client.downloadArtifact(8, sha256)).rejects.toMatchObject({
    code: 'checksum_mismatch',
  })
  expect(() => client.removeArtifact(8, sha256, 9)).toThrow()
  expect((await client.reviewArtifact(8, sha256, 'approve')).version).toBe(1)
  await client.removeArtifact(8, sha256, 8)
  expect(calls).toEqual([
    { op: 'artifact.read', id: 8, sha256 },
    { op: 'artifact.approve', id: 8, sha256 },
    { op: 'artifact.remove', id: 8, sha256, confirm: 8 },
  ])
})

it('keeps policy review separate from applying it and supports scoped usage estimates', async () => {
  const calls: unknown[] = []
  const policy = {
    version: 1,
    cluster: 'dev',
    clusterId: 'unique',
    limit: 64,
    tenants: [],
    nodes: [],
    projects: [],
  }
  const fingerprint = 'a'.repeat(64)
  const client = new NinoidCompute(origin, token, async (_, init) => {
    const q = JSON.parse(String(init?.body))
    calls.push(q)
    if (q.op === 'policy.export') return Response.json(policy)
    return Response.json({ fingerprint, applied: q.op === 'policy.apply' })
  })
  const doc = await client.exportPolicy()
  const plan = await client.planPolicy(doc)
  expect(plan.applied).toBe(false)
  expect(() => client.applyPolicy(doc, 'yes')).toThrow()
  expect((await client.applyPolicy(doc, plan.fingerprint)).applied).toBe(true)
  await client.usage({ tenant: 't', project: 'p', kind: 'app', hourlyPrice: '0.25' })
  expect(calls).toEqual([
    { op: 'policy.export' },
    { op: 'policy.plan', policy },
    { op: 'policy.apply', policy, confirm: fingerprint },
    { op: 'usage', tenant: 't', project: 'p', kind: 'app', hourlyPrice: '0.25' },
  ])
})

it('uses only the current controller for a one-time, bounded session and observes the save revision', async () => {
  const events: Record<string, unknown>[] = []
  const client = new NinoidCompute(origin, token, async (_url, init) => {
    const q = JSON.parse(String(init?.body))
    events.push(q)
    if (q.op === 'session.open')
      return Response.json({
        path: '//other.test/stream',
        ticket: 'd'.repeat(64),
        protocol: 'ninoid.session.v1',
      })
    if (q.op === 'session.save')
      return Response.json({ workspace_seq: 4, workspace_state: 'checkpoint' })
    return Response.json({ workspace_seq: 5, workspace_state: 'live' })
  })
  await expect(
    client.connectSession('work', 'terminal', { rows: 20, columns: 48 }),
  ).rejects.toMatchObject({ code: 'invalid_session' })
  expect(events[0]).toEqual({
    op: 'session.open',
    computer: 'work',
    mode: 'terminal',
    rows: 20,
    columns: 48,
  })
  await expect(client.saveAndWait('work')).rejects.toMatchObject({ code: 'stale_target' })
  expect(events.map((q) => q.op)).toEqual(['session.open', 'session.save', 'computer.get'])
  const previous = { id: 7, generation: 2, workspace_seq: 4, name: 'work', tools: ['file.list'] }
  await client.discardSession('work', 'work', previous)
  expect(events[3]).toEqual({
    op: 'session.discard',
    computer: 'work',
    confirm: 'work',
    ifMatch: { id: 7, generation: 2, workspace_seq: 4 },
  })
})
it('polls one version through a failed update and waits for one durable turn without resending', async () => {
  const body: Record<string, unknown>[] = []
  const client = new NinoidCompute(origin, token, async (_url, init) => {
    const q = JSON.parse(String(init?.body))
    body.push(q)
    if (q.op === 'app.deploy') return Response.json({ version: 2, state: 'candidate' })
    if (q.op === 'app.logs')
      return Response.json({ state: 'failed', version: 2, logs: 'diagnostic' })
    if (q.op === 'bot.receipt') return Response.json({ state: 'succeeded', reply: 'done' })
    return Response.json({ state: 'queued', key: q.key })
  })
  const deployment = {
    name: 'garden',
    key: 'second',
    version: 1,
    entry: 'index.html',
    files: { 'index.html': 'Welcome' },
  }
  const v = await client.deploy('app', deployment)
  expect(await client.waitForRelease('app', 'garden', v.version)).toEqual({
    version: 2,
    state: 'failed',
  })
  const submitted = await client.sendBot('worker', 'one', 'hi', 'e1')
  expect((await client.waitForBot('worker', submitted.key)).reply).toBe('done')
  expect(body).toEqual([
    { op: 'app.deploy', ...deployment },
    { op: 'app.logs', version: 2, name: 'garden' },
    { op: 'bot.send', session: 'one', name: 'worker', text: 'hi', key: 'e1' },
    { op: 'bot.receipt', name: 'worker', key: 'e1' },
  ])
})

it('publishes only the pinned source paths without downloading a workspace', async () => {
  const snapshot = {
    id: 'ab12cd00-9777-47a8-8877-0f5a2d26976e',
    name: 'v1',
    paths: ['main.py', 'lib.py', 'private'],
    revision: 2,
  }
  const body: Record<string, unknown>[] = []
  const client = new NinoidCompute(origin, token, async (_url, init) => {
    const q = JSON.parse(String(init?.body))
    body.push(q)
    if (q.op === 'snapshot.create') return Response.json({ snapshot })
    if (q.op === 'snapshot.list') return Response.json({ items: [snapshot] })
    return Response.json({ version: 1, state: 'candidate' })
  })
  const pinned = await client.createSnapshot('edit', 'v1')
  expect(await client.snapshots('edit')).toEqual([pinned])
  const release = {
    computer: 'edit',
    snapshotId: pinned.id,
    name: 'notes',
    entry: 'main.py',
    include: ['lib.py'],
    key: 'initial',
    version: 0,
  }
  expect((await client.publish('bot', release)).version).toBe(1)
  expect(body).toEqual([
    { op: 'snapshot.create', computer: 'edit', snapshot: 'v1' },
    { op: 'snapshot.list', computer: 'edit' },
    { op: 'bot.publish', ...release },
  ])
})

it('uses an offered runtime and leaves preset defaults to the controller', async () => {
  const requests: unknown[] = []
  const client = new NinoidCompute(origin, token, async (_url, init) => {
    const q = JSON.parse(String(init?.body))
    requests.push(q)
    return Response.json(
      q.op === 'computer.options'
        ? {
            remaining: 1,
            paused: false,
            items: [
              {
                preset: 'site',
                cpu: 500,
                mem: 256,
                requires: ['static', 'terminal'],
                initialFiles: ['index.html'],
                choices: [{ runtime: 'runc', free: true }],
              },
            ],
          }
        : { id: 7, preset: 'site', cpu: 500, mem: 256 },
    )
  })
  const [site] = (await client.computerOptions()).items
  const spec = {
    preset: site.preset,
    storageMiB: 16 as const,
    region: 'private-vm',
    offerVersion: 4,
  }
  await client.setOffer({ version: 3, region: 'private-vm', rates: null })
  await client.quote('runc', spec)
  const computer = await client.create('edit', site.choices[0].runtime, spec)
  expect(computer.mem).toBe(256)
  await client.setAutosave('edit', 30, 1)
  expect(requests).toEqual([
    { op: 'computer.options' },
    { op: 'cluster.offer', version: 3, region: 'private-vm', rates: null },
    { op: 'computer.quote', runtime: 'runc', ...spec },
    { op: 'computer.create', computer: 'edit', runtime: 'runc', ...spec },
    { op: 'computer.autosave', computer: 'edit', everySeconds: 30, version: 1 },
  ])
})

it('keeps a bounded observation separate from the queue deadline', async () => {
  const client = new NinoidCompute(origin, token, async (_, init) => {
    const body = JSON.parse(String(init?.body))
    expect(body).toEqual({
      op: 'task.dispatch',
      context: 'sales',
      key: 'day',
      tool: 'report.create',
      input: { name: 'reports/daily.md', text: 'Ready' },
      waitMs: 5000,
      observeMs: 950,
    })
    return Response.json({ id: 7, state: 'queued' })
  })
  const accepted = await client.dispatch({
    context: 'sales',
    key: 'day',
    tool: 'report.create',
    input: { name: 'reports/daily.md', text: 'Ready' },
    waitMs: 5000,
    observeMs: 950,
  })
  expect(accepted.id).toBe(7)
})

it('requests a computer before sending the reviewed monthly ceiling', async () => {
  const sent: unknown[] = []
  const proposal = 'f'.repeat(32)
  const client = new NinoidCompute(origin, token, async (_, init) => {
    const q = JSON.parse(String(init?.body))
    sent.push(q)
    return Response.json({
      proposal,
      computer: 'linux-9',
      context: 'work',
      action: 'create',
      monthlyMicros: 250,
      currency: 'EUR',
    })
  })
  const info = await client.planComputer('work', 'python')
  expect(sent).toEqual([{ op: 'computer.plan', context: 'work', purpose: 'python' }])
  const approval = {
    proposal: info.proposal,
    confirm: info.computer,
    context: info.context,
    currency: 'EUR',
    maxMonthlyMicros: 300,
  }
  await client.approveComputer(approval)
  expect(sent[1]).toEqual({ ...approval, op: 'computer.approve' })
})

it('keeps control-plane grants and single-domain requests separate', async () => {
  const sent: unknown[] = []
  const client = new NinoidCompute(origin, token, async (url, init) => {
    expect(String(url)).toBe(origin + '/api/compute/v1/request')
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return Response.json({ ok: true, id: 4, items: [] })
  })
  const grant = {
    host: 'site.example.test',
    name: 'garden',
    digest: 'a'.repeat(64),
    kind: 'app' as const,
    ttl: 600,
  }
  const event = {
    host: 'bot.example.test',
    name: 'inbox',
    session: 'new',
    key: 'hello',
    text: 'hey',
    observeMs: 1250,
  }
  await client.issueEndpoint(grant)
  await client.listEndpoints()
  await client.endpointFetch(grant.host, grant.name, { path: '/news' })
  await client.endpointEvent(event)
  await client.revokeEndpoint(4)
  expect(sent).toEqual([
    { ...grant, op: 'endpoint.issue' },
    { op: 'endpoint.list' },
    { op: 'endpoint.fetch', name: grant.name, host: grant.host, path: '/news' },
    { op: 'endpoint.event', ...event },
    { op: 'endpoint.revoke', id: 4 },
  ])
})
