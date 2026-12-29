import { verifyBusinessReply } from './business-contract'
import { randomUUID } from 'node:crypto'
import { asValue } from 'awilix'
import { Server } from 'socket.io'
import { createAccountApp } from '../../src/bootstrap/platform'
import { createAppContainer } from '../../src/bootstrap/services'
import { db as testDatabase } from '../../src/db'
import { createFederationHandler } from '../../src/modules/integrations/routes/platform-federation.handler'
import { accountSite } from '../../src/middleware/platform-account'

export const origin = 'http://127.0.0.1:52783'
export function businessFixture(targetOrigin = origin, db = testDatabase) {
  const origin = targetOrigin
  // Each independent fixture represents a different test client network.
  const source = '2001:db8::' + randomUUID().slice(0, 8).match(/.{4}/g)!.join(':')
  const site = accountSite(origin)!
  const container = createAppContainer(db)
  const io = new Server()
  container.register({ io: asValue(io) })
  const app = createAccountApp({
    site,
    container,
    io,
    federation: createFederationHandler(db, site, container.resolve('authService').provision),
  })
  async function call(
    cookie: string,
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const url = origin + (path.startsWith('/api/') ? path : '/api/v1/business' + path)
    const response = await app.request(url, {
      method,
      headers: {
        host: site.host,
        origin,
        cookie,
        'x-real-ip': source,
        ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
    })
    const pathname = new URL(url).pathname
    if (response.ok && pathname.startsWith('/api/v1/business/'))
      await verifyBusinessReply(method, pathname, response)
    if (!response.ok && pathname.startsWith('/api/v1/business/')) {
      const failure = await response
        .clone()
        .json()
        .catch(() => null)
      if (typeof failure?.code !== 'string' || !/^[A-Z][A-Z0-9_]{1,80}$/.test(failure.code))
        throw Error(
          'Missing business error code for ' +
            method +
            ' ' +
            pathname +
            ' (' +
            response.status +
            ')',
        )
    }
    return response
  }
  async function account() {
    const response = await call('', '/api/auth/sign-up/email', 'POST', {
      name: 'Cloud member',
      email: randomUUID() + '@example.test',
      password: randomUUID(),
    })
    if (!response.ok) throw Error('signup failed ' + response.status)
    const data = await response.json()
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    return {
      id: data.user.id as string,
      cookie,
      request: (path: string, method?: string, body?: unknown, headers?: Record<string, string>) =>
        call(cookie, path, method, body, headers),
    }
  }
  return { app, container, call, account, io }
}
