import { expect } from 'vitest'
import contract from '../../../../packages/contracts/account-business.v1.json' with { type: 'json' }

const models: Record<string, Record<string, string>> = contract.schemas
function verify(type: string, actual: unknown, label: string): void {
  if (type.endsWith('?'))
    return actual == null ? undefined : verify(type.slice(0, -1), actual, label)
  if (type === 'unknown') return
  if (type.endsWith('[]')) {
    expect(Array.isArray(actual), label + ' should be an array').toBe(true)
    for (const item of actual as unknown[]) verify(type.slice(0, -2), item, label + '[]')
    return
  }
  if (type === 'integer') {
    expect(Number.isSafeInteger(actual), label + ' should be an integer').toBe(true)
    return
  }
  if (['string', 'key', 'id', 'boolean'].includes(type)) {
    expect(typeof actual, label).toBe(type === 'boolean' ? 'boolean' : 'string')
    if (type === 'id')
      expect(actual, label + ' should be a UUID').toMatch(
        /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i,
      )
    return
  }
  expect(
    Boolean(actual) && typeof actual === 'object' && !Array.isArray(actual),
    label + ' should be an object',
  ).toBe(true)
  if (type === 'object') return
  const model = models[type]
  expect(model, 'missing model ' + type).toBeDefined()
  expect(
    Object.keys(actual as object).filter((k) => !Object.hasOwn(model!, k)),
    label + ' should omit undeclared fields',
  ).toEqual([])
  for (const [name, field] of Object.entries(model!))
    verify(field, (actual as Record<string, unknown>)[name], label + '.' + name)
}

const route = (method: string, path: string) =>
  contract.operations.find(
    (entry) =>
      entry.method === method &&
      new RegExp('^' + contract.base + entry.path.replace(/:\w+/g, '[^/]+') + '$').test(path),
  )

const reported = new Set<string>()
export async function verifyBusinessReply(method: string, path: string, response: Response) {
  const op = route(method, path)
  if (!op) throw Error('Unexpected business route ' + method + ' ' + path)
  expect(response.status, op.name).toBe(op.status ?? 200)
  if (op.response === 'binary') expect(response.body).not.toBeNull()
  else verify(op.response, await response.clone().json(), op.name)
  if (process.env.SHADOW_TEST_BUSINESS_COVERAGE === '1' && !reported.has(op.name)) {
    reported.add(op.name)
    console.info('BUSINESS_OK ' + op.name)
  }
  return op
}
