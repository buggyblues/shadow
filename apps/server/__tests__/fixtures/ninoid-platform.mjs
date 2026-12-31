// Executed inside an offline test container. Route only model traffic to a
// loopback SSE responder. Leave Ninoid's built-in capability probe intact.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import * as runtime from './runtime.mjs'

const url = 'http://127.0.0.1:3801'
// A network-less worker can also exercise the real Shadow API over a test-only
// stdio relay. Never print bearer tokens, even ones minted for this fixture.
const relay = process.env.SHADOW_TEST_RELAY === '1'
const waiting = new Map()
if (relay)
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, status, data } = JSON.parse(line)
    waiting.get(id)?.({ status, data })
    waiting.delete(id)
  })
let owner,
  claim,
  renewed = false
const turn = {
  id: crypto.randomUUID(),
  clientId: crypto.randomUUID(),
  conversationId: 'conversation',
  visibilityScope: 'project/example',
  generation: 7,
  eventSeq: 0,
  bindingRevision: 0,
  text: 'draft',
  title: 'draft',
  selected: 0,
  pageId: 'page-1',
}
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const part of req) raw += part
  const body = JSON.parse(raw || '{}')
  const route = req.url.split('/').at(-1)
  console.log(route, body.status ?? '')
  if (route === 'messages') {
    if (relay && process.env.SHADOW_TEST_LIVE_MODEL === '1') {
      const id = crypto.randomUUID()
      const response = new Promise((resolve) => waiting.set(id, resolve))
      console.log('model ' + JSON.stringify({ id, messages: body.messages }))
      const { status, data } = await response
      res.writeHead(status, { 'content-type': 'text/event-stream' }).end(data)
      return
    }
    await sleep(9000)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of [
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ])
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    res.end()
    return
  }
  if (relay) {
    const id = crypto.randomUUID()
    const response = new Promise((resolve) => waiting.set(id, resolve))
    const auth = createHash('sha256')
      .update(req.headers.authorization ?? '')
      .digest('hex')
    console.log('relay ' + JSON.stringify({ id, auth, method: req.method, path: req.url, body }))
    const { status, data } = await response
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    return
  }
  assert.equal(req.headers.authorization, 'Bearer fixture')
  let result = { ok: true }
  if (route === 'whoami')
    result = { protocol: 2, projectId: 'example', botId: 'bot', acceptsRuntimeOwner: true }
  if (route === 'runtime') {
    assert.equal(body.protocol, 2)
    assert.equal(body.provider, 'deepseek-harness')
    owner = body.runtimeOwner
    assert.ok(owner)
  }
  if (route === 'claim' && !claim) {
    assert.equal(body.runtimeOwner, owner)
    claim = body.claimId
    assert.ok(claim)
    result = { turn }
  }
  if (route === 'renew' || route === 'events') {
    assert.equal(body.generation, 7)
    assert.equal(body.claimId, claim)
    assert.ok(req.url.includes('/' + turn.id + '/'))
    if (route === 'renew') renewed = true
    else if (body.status !== 'running') {
      console.log('terminal', body.status, body.reply, body.activity)
      assert.equal(body.status, 'completed')
      assert.equal(body.reply, 'done')
      assert.ok(renewed)
      assert.ok(body.eventSeq > 0)
      await writeFile('/tmp/result', JSON.stringify({ owner, claim }))
    }
  }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(result))
})
await new Promise((resolve) => server.listen(3801, '127.0.0.1', resolve))
await runtime.loadConfiguredHarnessPlugins()
const driver = runtime.getHarnessPlugin('deepseek-harness')
const start = driver.startTextTurn
driver.startTextTurn = async function (ctx) {
  if (ctx.probeUrl) return start.call(this, ctx)
  const path = ctx.w.cwd + '/project/dir/file'
  const value = await readFile(path, 'utf8')
  assert.ok(value === 'seed' || value === 'edited')
  const memory = ctx.w.cwd + '/memory/state'
  const old = ctx.w.cwd + '/project/obsolete'
  if (value === 'seed') {
    await unlink(old)
    await writeFile(memory, 'persisted')
  } else {
    assert.equal(await readFile(memory, 'utf8'), 'persisted')
    await assert.rejects(readFile(old), { code: 'ENOENT' })
  }
  await writeFile(path, 'edited')
  await writeFile('/tmp/before', value)
  return start.call(this, { ...ctx, probeUrl: url })
}
if (relay) console.log('relay-ready')
await import('./harness.mjs')
