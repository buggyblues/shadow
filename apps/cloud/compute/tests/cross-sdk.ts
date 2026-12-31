// Test-only trusted local tunnel. Run after exporting NODE_EXTRA_CA_CERTS.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { NinoidCompute } from '../../../../packages/sdk/src/compute'

async function main() {
  const home = process.env.NINOID_CLOUD_HOME
  const key = process.env.NINOID_SDK_CASE
  assert(home && key && /^[a-f0-9]{12}$/.test(key))
  const read = (name: string) => readFileSync(resolve(home, name), 'utf8').trim()
  const address = read('address')
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  const client = new NinoidCompute('https://' + address, read('demo.token'))
  const pc = 'sdk-' + key
  const app = 'sdkapp-' + key
  const bot = 'sdkbot-' + key
  const scope = await client.whoami()
  assert.equal(scope.role, 'project')
  const budget = await client.budget()
  assert.equal(budget.project, scope.project)
  assert.match(budget.period, /^\d{4}-\d{2}$/)
  if (process.argv[2] === 'create') {
    const options = await client.computerOptions()
    const development = options.items.find((item) => item.preset === 'development')
    if (process.env.NINOID_TEST_DEVELOPMENT === '1') {
      assert(development && development.choices.some((choice) => choice.runtime === 'runc'))
      const dev = 'sdkdev-' + key
      await client.create(dev, 'runc', { preset: development.preset })
      const live = await client.ready(dev)
      assert.equal(live.home, 'local')
      assert.equal(live.homeService?.schedule?.total, 0)
      assert.equal(live.homeService?.schedule?.invalid, false)
      await client.computer(dev, 'sleep')
      for (let i = 0; i < 120 && (await client.computer(dev)).state !== 'sleeping'; i++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal((await client.computer(dev)).state, 'sleeping')
    }
    const site = options.items.find((item) => item.preset === 'site')
    assert(site && site.choices.some((choice) => choice.runtime === 'runc'))
    assert.deepEqual(site.initialFiles, ['index.html'])
    const spec = {
      preset: site.preset,
      storageMiB: 16 as const,
      offerVersion: options.offer.version,
      region: options.offer.region,
    }
    const quote = await client.quote('runc', spec)
    assert(quote.supported && quote.free && quote.storageMiB === 16)
    const current = await client.create(pc, 'runc', spec)
    assert.equal(current.storage_mib, 16)
    assert.equal(current.autosave_seconds, 60)
    const configured = await client.setAutosave(pc, 300, current.config_version)
    assert.equal(configured.autosave_seconds, 300)
    assert.equal(configured.config_version, current.config_version + 1)
    assert.equal(current.id, (await client.ready(pc)).id)
    assert.equal(current.mem, site.mem)
    const selection = await client.picker('approval-' + key, 'file.list')
    assert.equal(selection.recommended, pc)
    assert.equal(selection.binding, null)
    const proposal = await client.planComputer('approval-' + key, 'website')
    assert.equal(proposal.action, 'reuse')
    assert.equal(proposal.computer, pc)
    const agreed = await client.approveComputer({
      proposal: proposal.proposal,
      context: proposal.context,
      confirm: pc,
    })
    assert.equal(agreed.replayed, false)
    await client.unbind(proposal.context, agreed.binding)
    const target = { context: 'sdk-' + key, tool: 'file.list' as const, computer: pc }
    assert.equal((await client.select(target)).binding, null)
    const selected = await client.run({ ...target, key: 'route-' + key })
    assert(selected.selection?.binding && selected.selection.computer === pc)
    assert.equal((await client.bind(target)).binding, selected.selection.binding)
    const starter = await client.run({
      computer: pc,
      tool: 'file.get',
      key: 'sdk-home-' + key,
      input: { name: 'index.html' },
    })
    assert.match(
      Buffer.from((starter.result as { data: string }).data, 'base64').toString('utf8'),
      /<title>Ninoid<\/title>/,
    )
    const job = await client.run({
      computer: pc,
      tool: 'file.put',
      key: 'sdk-put-' + key,
      input: { name: 'story.txt', text: 'Ninoid 云电脑\n' },
    })
    assert.equal(job.state, 'succeeded')
    const asset = await client.uploadAsset(
      pc,
      'blob',
      Uint8Array.from({ length: 131097 }, (_, i) => i % 251),
    )
    assert.equal(asset.received, 131097)
    const frame = await client.uploadAsset(
      pc,
      'frame.png',
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    )
    const render = await client.run({
      computer: pc,
      key: 'preview-' + key,
      tool: 'media.preview',
      input: { asset: frame.name, sha256: frame.sha256 },
    })
    assert.equal(render.state, 'succeeded')
    const manifest = await client.artifact((render.result as { artifact: number }).artifact)
    assert.equal(manifest.source.id, frame.id)
    assert.equal(manifest.status, 'pending')
    const entry = await client.run({
      computer: pc,
      tool: 'file.put',
      key: 'app-entry-' + key,
      input: { name: 'index.html', text: '<h1>云端</h1>' },
    })
    assert.equal(entry.state, 'succeeded')
    const source = await client.createSnapshot(pc, 'first')
    assert.deepEqual(await client.snapshots(pc), [source])
    const pub = await client.publish('app', {
      name: app,
      entry: 'index.html',
      computer: pc,
      snapshotId: source.id,
      key: 'start',
      version: 0,
      runtime: 'runc',
    })
    assert.equal((await client.waitForRelease('app', app, pub.version)).state, 'active')
    assert.equal((await client.hosted('app', app)).ready, true)
    await client.computer(pc, 'hold')
    const term = await client.connectSession(pc, 'terminal', { columns: 55, rows: 18 })
    try {
      await new Promise<void>((resolve, reject) => {
        let output = ''
        const t = setTimeout(() => reject(new Error('terminal timeout')), 12000)
        term.addEventListener('open', () =>
          term.send(
            new TextEncoder().encode('export SDK_TEST=7148; stty size; echo $((SDK_TEST+1))\r'),
          ),
        )
        term.addEventListener('message', (event) => {
          output += Buffer.from(event.data).toString()
          // tmux dedicates its last line to the status bar.
          if (output.includes('7149') && output.includes('17 55')) {
            clearTimeout(t)
            resolve()
          }
        })
        term.addEventListener('error', () => {
          clearTimeout(t)
          reject(new Error('terminal denied'))
        })
      })
    } finally {
      term.close()
    }
    const held = await client.computer(pc)
    assert.equal(held.workspace_state, 'live')
    await assert.rejects(
      () => client.discardSession(pc, pc, { ...held, generation: held.generation + 1 }),
      { code: 'stale_target' },
    )
    console.log('TS wrote files, rendered a preview, published an app and set a shell variable')
  } else {
    const release = (await client.hosted('bot', bot)).active
    assert.deepEqual(release?.origin?.paths, ['actor.py'])
    assert.equal(release?.origin?.snapshot, 'bot')
    const turn = await client.waitForBot(bot, 'hello')
    assert.equal(turn.reply, '1 次')
    const event = await client.sendBot(bot, 'one', 'hi', 'again')
    assert.equal((await client.waitForBot(bot, event.key)).reply, '2 次')
    assert.equal(
      (await client.listHosted('bot')).items.find((r) => r.name === bot)?.activeReady,
      true,
    )
    const scopedToken = randomBytes(32).toString('hex')
    const host = 'bot.example.test'
    const grant = await client.issueEndpoint({
      host,
      name: bot,
      kind: 'bot',
      ttl: 180,
      digest: createHash('sha256').update(scopedToken).digest('hex'),
    })
    const target = new NinoidCompute('https://' + address, scopedToken)
    try {
      assert.ok(
        (await client.listEndpoints()).items.some((e) => e.id === grant.id && e.host === host),
      )
      const input = {
        host,
        name: bot,
        key: 'hello',
        session: 'one',
        text: 'channel',
        observeMs: 1500,
      }
      let first = await target.endpointEvent(input)
      if (first.state !== 'succeeded') first = await target.endpointEvent(input)
      assert.equal(first.reply, '1 次')
      assert.equal((await target.endpointEvent(input)).id, first.id)
      await assert.rejects(() => target.whoami())
    } finally {
      await client.revokeEndpoint(grant.id)
    }
    await assert.rejects(() =>
      target.endpointEvent({ name: bot, host, session: 'one', key: 'hello', text: 'channel' }),
    )
    await client.stopHosted('bot', bot, 1, bot)
    assert.equal((await client.releaseHistory('app', app)).items.length, 2)
    const restored = await client.rollback('app', app, 2, 1, 'restore')
    assert.equal((await client.waitForRelease('app', app, restored.version)).state, 'active')
    assert.equal(
      Buffer.from((await client.appRequest(app)).data, 'base64').toString(),
      '<h1>云端</h1>',
    )
    await client.stopHosted('app', app, 3, app)
    const job = await client.run({
      computer: pc,
      tool: 'file.get',
      key: 'sdk-read-' + key,
      input: { name: 'response.txt' },
    })
    assert.equal(
      Buffer.from((job.result as { data: string }).data, 'base64').toString('utf8'),
      '已收到',
    )
    const payload = await client.downloadAsset(pc, 'reply')
    assert.deepEqual(
      payload,
      Uint8Array.from({ length: 65537 }, (_, i) => i % 151),
    )
    const current = await client.computer(pc)
    const item = (await client.artifacts({ status: 'approved' })).items.find(
      (x) => x.computer === current.id,
    )
    assert(item?.version)
    assert((await client.reviewArtifact(item.id, item.sha256, 'approve')).replayed)
    await client.request({ op: 'computer.delete', computer: pc, confirm: pc })
    for (let i = 0; i < 100 && (await client.computer(pc)).state !== 'deleted'; i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal((await client.computer(pc)).state, 'deleted')
    assert.equal((await client.downloadArtifact(item.id, item.sha256)).length, item.bytes)
    assert.equal((await client.removeArtifact(item.id, item.sha256, item.id)).version, item.version)
    console.log('TS verified Python approval and downloaded after disposal')
  }
}
main().catch((err: Error) => {
  console.error(err.name, err.message)
  process.exitCode = 1
})
