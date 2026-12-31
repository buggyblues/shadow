import { it, expect } from 'vitest'
import { ShadowPlatformClient } from '../src/platform-browser'
import { accountContract } from '../src/account-contract'
import contract from '../../contracts/account-business.v1.json'

it('exercises every first-party SDK method against its documented wire path', async () => {
  const origin = 'https://studio.localhost'
  const id = 'd3fcb26e-103d-480a-bff1-6c154ec3ce32'
  const paths = accountContract('session').paths
  let sent: { path: string; init: RequestInit } | undefined
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    sent = { path: String(url), init: init! }
    return Response.json({ ok: true })
  })
  for (const op of contract.operations) {
    const placeholders = op.path.match(/:\w+/g) ?? []
    const args: unknown[] = placeholders.map(() => id)
    const data = { resourceId: 'foo&bar', capability: 'use' }
    if (op.body || op.query) args.push(data)
    if (op.multipart) args.push(new File(['sample'], 'sample.txt'))
    const method = Reflect.get(client.business, op.name)
    const reply = await method.call(client.business, ...args)
    if (op.response === 'binary') expect(reply).toBeInstanceOf(Response)
    const route = contract.base + op.path.replace(/:(\w+)/g, '{$1}')
    expect(paths[route]?.[op.method.toLowerCase()], op.name).toBeDefined()
    const request = new URL(sent!.path)
    expect(request.origin).toBe(origin)
    expect(request.pathname).toBe(contract.base + op.path.replace(/:\w+/g, id))
    expect(sent!.init.method).toBe(op.method)
    expect(sent!.init.credentials).toBe('same-origin')
    if (op.multipart) {
      expect(paths[route]?.post).toMatchObject({
        requestBody: {
          content: { 'multipart/form-data': { schema: { required: ['file', 'message'] } } },
        },
      })
      const form = sent!.init.body as FormData
      expect(form.get('message')).toBe(JSON.stringify(data))
      expect((form.get('file') as File).name).toBe('sample.txt')
    } else if (op.body) expect(JSON.parse(String(sent!.init.body))).toEqual(data)
    if (op.query) expect(request.searchParams.get('resourceId')).toBe(data.resourceId)
  }
  for (const path of ['..', 'a/b', '%2e', 'a?b', 'a#b'])
    expect(() => client.business.getOrder(path)).toThrow()
})

it('describes path identifiers, pagination, shared failures and rate limits across all business operations', () => {
  const { paths, components } = accountContract('session')
  for (const op of contract.operations) {
    const template = contract.base + op.path.replace(/:(\w+)/g, '{$1}')
    const operation = paths[template]![op.method.toLowerCase()]!
    const failures = operation.responses as Record<string, { $ref?: string }>
    for (const status of [400, 401, 403, 404, 409, 429, 502, 503]) {
      const component = 'AccountBusiness' + status
      expect(failures[status]?.$ref).toEqual('#/components/responses/' + component)
      expect(components.responses[component]?.content['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/AccountBusinessError',
      })
    }
    for (const parameter of operation.parameters as {
      in: string
      name: string
      schema: Record<string, unknown>
    }[]) {
      const { name, schema } = parameter
      if (parameter.in === 'path') {
        if (name === 'serverId' || name === 'emoji') {
          const pattern = new RegExp(String(schema.pattern), 'u')
          expect(pattern.test(name === 'serverId' ? '虾豆-1' : '🥳')).toBe(true)
          for (const invalid of ['', 'x/y', 'a?b', 'a#b', '%2f', '\\foo'])
            expect(pattern.test(invalid)).toBe(false)
        } else expect(schema.format).toBe('uuid')
      }
      if (name === 'limit') expect(schema).toMatchObject({ minimum: 1, maximum: 100 })
      if (name === 'offset') expect(schema).toMatchObject({ minimum: 0, maximum: 99999999 })
    }
  }
})

it('exposes a bounded delay on account errors without retrying the request', async () => {
  for (const [header, expected] of [
    ['42', 42],
    ['-2', undefined],
    ['120seconds', undefined],
    ['9999999999', undefined],
  ] as const) {
    let calls = 0
    const client = new ShadowPlatformClient('https://studio.localhost', async () => {
      calls++
      return Response.json(
        { code: 'RATE_LIMITED' },
        { status: 429, headers: { 'Retry-After': header } },
      )
    })
    await expect(client.business.getWallet()).rejects.toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      retryAfterSeconds: expected,
    })
    expect(calls).toBe(1)
  }
})
