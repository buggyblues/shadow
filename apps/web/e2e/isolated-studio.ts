import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { type APIRequestContext, expect } from '@playwright/test'

export async function isolatedStudio() {
  const password = randomUUID()
  const child = spawn('node_modules/.bin/tsx', ['__tests__/fixtures/platform-session.ts'], {
    cwd: resolve('../server'),
    env: { ...process.env, SHADOW_TEST_TEAM_PASSWORD: password },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(child, 'close')
  try {
    let origin = ''
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith('PLATFORM ')) continue
      origin = line.slice(9)
      break
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected an isolated site')
    const close = async () => {
      child.stdin.end()
      const [code] = await closed
      if (code !== 0) throw Error('Isolated Studio cleanup failed')
    }
    return { origin, password, close }
  } catch (error) {
    child.stdin.end()
    await closed
    throw error
  }
}

type RequestOptions = { method?: string; revision?: number }

export function client(request: APIRequestContext, origin: string) {
  function call(
    path: string,
    data: object | undefined,
    options: RequestOptions & { status: 204 | 400 | 403 | 404 | 409 },
  ): Promise<void>
  function call<T = { id: string }>(
    path: string,
    data?: object,
    options?: RequestOptions & { status?: 200 | 201 },
  ): Promise<T>
  async function call(
    path: string,
    data?: object,
    options: RequestOptions & { status?: number } = {},
  ): Promise<unknown> {
    const status = options.status ?? 200
    const response = await request.fetch(origin + '/api/' + path, {
      method: options.method ?? (data ? 'POST' : 'GET'),
      headers: {
        origin,
        ...(path === 'cloud/computers' && data ? { 'Idempotency-Key': randomUUID() } : {}),
        ...(options.revision === undefined
          ? {}
          : { 'if-match': JSON.stringify(String(options.revision)) }),
      },
      data,
    })
    // Report only the method and resource. Credentials must not appear in fixture failures.
    expect(response.status(), path).toBe(status)
    if (status === 204 || status >= 400) return
    return response.json()
  }
  return call
}
