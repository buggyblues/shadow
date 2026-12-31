import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { Readable } from 'node:stream'
import { parseEnv } from 'node:util'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

// This fixture cannot relay workspace data, system prompts, tool output or request
// headers. Only a single fixed test question is eligible for an upstream call.
// The optional socket belongs to a separate, disposable, operator-run test process.
export const question = 'What is 347 plus 286? Reply with just the digits.'
const model = 'gpt-5.4-mini'
const json = (v: unknown) => JSON.stringify(v)
function localEvents(protocol: 'responses' | 'chat', text: string) {
  const key = randomUUID().replaceAll('-', '')
  if (protocol === 'chat') {
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' +
      json({
        id: 'chatcmpl-' + key,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason }],
      }) +
      '\n\n'
    return (
      chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n'
    )
  }
  let seq = 0
  const message = {
    id: 'msg_' + key,
    role: 'assistant',
    type: 'message',
    status: 'in_progress',
    content: [],
  }
  const part = { type: 'output_text', text: '', annotations: [], logprobs: [] }
  const complete = { ...message, status: 'completed', content: [{ ...part, text }] }
  const response = {
    id: 'resp_' + key,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: 'in_progress',
    output: [],
  }
  const fields = { item_id: message.id, output_index: 0, content_index: 0 }
  const event = (type: string, payload: object) =>
    'event: ' + type + '\ndata: ' + json({ type, sequence_number: seq++, ...payload }) + '\n\n'
  return (
    event('response.created', { response }) +
    event('response.output_item.added', { output_index: 0, item: message }) +
    event('response.content_part.added', { ...fields, part }) +
    event('response.output_text.delta', { ...fields, delta: text, logprobs: [] }) +
    event('response.output_text.done', { ...fields, text, logprobs: [] }) +
    event('response.content_part.done', { ...fields, part: complete.content[0] }) +
    event('response.output_item.done', { output_index: 0, item: complete }) +
    event('response.completed', {
      response: {
        ...response,
        status: 'completed',
        output: [complete],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    })
  )
}

function live(socketPath: string, signal: AbortSignal) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: 'POST',
        path: '/responses',
        signal,
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        if (
          res.statusCode !== 200 ||
          !res.headers['content-type']?.startsWith('text/event-stream')
        ) {
          res.resume()
          reject(Error('Model not available'))
          return
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream, {
            headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
          }),
        )
      },
    )
    req.on('error', reject)
    req.setTimeout(45000, () => req.destroy())
    req.end(json({ model, input: question }))
  })
}

export function createModelHandler(
  token: string,
  socketPath = process.env.SHADOW_TEST_OPENAI_SOCKET,
) {
  if (!token || token.length < 24 || (socketPath && !socketPath.startsWith('/')))
    throw Error('Invalid local model fixture')
  let used = false
  const m = new Hono()
  m.use('*', bodyLimit({ maxSize: 1_048_576 }))
  m.on('POST', ['/responses', '/chat/completions'], async (c) => {
    if (c.req.header('authorization') !== 'Bearer ' + token) return c.json({ error: 'denied' }, 401)
    const body = await c.req.json().catch(() => null)
    const protocol = c.req.path.endsWith('/responses') ? 'responses' : 'chat'
    if (body?.model !== model || body?.stream !== true)
      return c.json({ error: 'unsupported_model_or_transport' }, 400)
    const messages = protocol === 'chat' ? body.messages : body.input
    const prompted =
      messages === question ||
      (Array.isArray(messages) &&
        messages.some((row) => row?.role === 'user' && json(row.content ?? '').includes(question)))
    const title = JSON.stringify(body).toLowerCase().includes('title generator')
    if (!prompted || title) {
      return c.body(localEvents(protocol, 'Local test'), 200, {
        'Content-Type': 'text/event-stream',
      })
    }
    // The isolated OpenCode worker cannot reach the public network. Use a fixed
    // question and adapt only the provider's answer to the selected wire format.
    if (process.env.SHADOW_TEST_DEEPSEEK === '1' && process.env.SHADOW_TEST_BOT === '1') {
      if (used) return c.json({ error: 'duplicate_live_request' }, 409)
      used = true
      const env = parseEnv(readFileSync(new URL('../../../../.env', import.meta.url), 'utf8'))
      if (!env.DEEPSEEK_API_KEY || !env.DEEPSEEK_MODEL) throw Error('Missing test model')
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(40000),
        headers: {
          Authorization: 'Bearer ' + env.DEEPSEEK_API_KEY,
          'Content-Type': 'application/json',
        },
        body: json({
          model: env.DEEPSEEK_MODEL,
          messages: [{ role: 'user', content: question }],
          max_tokens: 256,
        }),
      })
      if (!res.ok) return c.json({ error: 'live_provider_failed' }, 502)
      const result = (await res.json()) as { choices?: { message: { content: string } }[] }
      const answer = result.choices?.[0]?.message.content.trim()
      if (!answer) return c.json({ error: 'empty_answer' }, 502)
      return c.body(localEvents(protocol, answer), 200, { 'Content-Type': 'text/event-stream' })
    }
    if (process.env.SHADOW_TEST_BOT === '1')
      console.error('Isolated OpenCode test turn', protocol, socketPath ? 'external' : 'offline')
    if (!socketPath) {
      return c.body(localEvents(protocol, 'STUDIO_OFFLINE_TRANSPORT'), 200, {
        'Content-Type': 'text/event-stream',
      })
    }
    if (used || protocol !== 'responses') return c.json({ error: 'unsupported_live_request' }, 409)
    used = true
    return live(socketPath, c.req.raw.signal).catch(() =>
      c.json({ error: 'model_unavailable' }, 502),
    )
  })
  return m
}
