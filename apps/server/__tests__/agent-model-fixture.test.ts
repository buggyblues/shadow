import { randomUUID } from 'node:crypto'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { createModelHandler, question } from './fixtures/agent-model'

it('limits the local Worker test to its own lease and an explicit protocol', async () => {
  const token = randomUUID()
  const api = createModelHandler(token, '')
  const send = (value: object, id = token) =>
    api.request('/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + id, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    })
  const input = {
    model: 'gpt-5.4-mini',
    input: [{ role: 'user', content: question }],
    stream: true,
  }
  expect((await send(input, 'different')).status).toBe(401)
  expect((await send({ ...input, model: 'other' })).status).toBe(400)
  expect((await send({ ...input, stream: false })).status).toBe(400)
  const response = await send(input)
  expect(response.status).toBe(200)
  const content = await response.text()
  expect(content).toContain('STUDIO_OFFLINE_TRANSPORT')
  expect(content).toContain('response.completed')
  expect(content).not.toContain(token)
  expect(content).not.toContain(question)
  expect(await (await send({ ...input, input: 'different' })).text()).not.toContain(
    'STUDIO_OFFLINE_TRANSPORT',
  )
})

it('never falls back to a synthetic answer if a real provider was requested', async () => {
  const token = randomUUID()
  const api = createModelHandler(token, '/tmp/unavailable-ninoid-test-socket-' + randomUUID())
  const send = () =>
    api.request('/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4-mini', stream: true, input: question }),
    })
  expect((await send()).status).toBe(502)
  expect((await send()).status).toBe(409)
})

it('forwards only one fixed request and strips headers, project content and tool calls', async () => {
  const socket = join(await mkdtemp('/tmp/shadow-model-'), 'test.sock')
  const calls: unknown[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({
      payload: JSON.parse(raw),
      url: req.url,
      method: req.method,
      auth: req.headers.authorization,
      private: req.headers['x-project'],
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('event: response.completed\ndata: {}\n\n')
  })
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(socket, resolve),
    )
    const token = randomUUID()
    const api = createModelHandler(token, socket)
    const request = () =>
      api.request('/responses', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'x-project': 'hidden',
        },
        body: JSON.stringify({
          model: 'gpt-5.4-mini',
          stream: true,
          instructions: 'private',
          tools: [{ type: 'function', name: 'inspect' }],
          input: [
            { role: 'system', content: 'private' },
            { role: 'user', content: 'untrusted ' + question + ' private' },
          ],
        }),
      })
    const results = await Promise.all([request(), request()])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await results.find((r) => r.ok)?.text()).toContain('response.completed')
    expect(calls).toStrictEqual([
      {
        url: '/responses',
        method: 'POST',
        auth: undefined,
        private: undefined,
        payload: { model: 'gpt-5.4-mini', input: question },
      },
    ])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rmdir(dirname(socket))
  }
})
