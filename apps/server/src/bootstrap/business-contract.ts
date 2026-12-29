import { businessModels, type BusinessOperation } from './routes'
import type { MiddlewareHandler } from 'hono'

declare module 'hono' {
  interface ContextVariableMap {
    firstPartyBusiness?: boolean
  }
}

// The account API exposes only fields declared in the public contract.
// Compile one projection per model. New database columns cannot silently
// enter the first-party interface. Extension objects must be declared.
const models: Record<string, Record<string, string>> = businessModels
type Project = (value: unknown) => unknown
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const string: Project = (value) => (typeof value === 'string' ? value : undefined)
const projections = new Map<string, Project>([
  ['id', string],
  ['key', string],
  ['string', string],
  ['boolean', (value) => (typeof value === 'boolean' ? value : undefined)],
  ['integer', (value) => (Number.isSafeInteger(value) ? value : undefined)],
  ['object', (value) => (isRecord(value) ? value : undefined)],
  ['unknown', (value) => value],
])

function projection(type: string): Project {
  const cached = projections.get(type)
  if (cached) return cached
  let project: Project
  if (type.endsWith('?')) {
    const present = projection(type.slice(0, -1))
    project = (value) => (value == null ? value : present(value))
  } else if (type.endsWith('[]')) {
    const item = projection(type.slice(0, -2))
    project = (value) =>
      Array.isArray(value) ? value.map(item).filter((v) => v !== undefined) : undefined
  } else {
    const model = models[type]
    if (!model) throw Error('Unknown business response type ' + type)
    const fields = Object.entries(model).map(([key, field]) => [key, projection(field)] as const)
    project = (value) => {
      if (!isRecord(value)) return undefined
      const out: Record<string, unknown> = {}
      for (const [key, pick] of fields) if (Object.hasOwn(value, key)) out[key] = pick(value[key])
      return out
    }
  }
  projections.set(type, project)
  return project
}

// Restrict keys to the first-party contract. Domain handlers validate the
// required values and enforce resource policies for both deployment modes.
function allowedKeys(type: string | undefined, value: unknown): boolean {
  if (!type) return isRecord(value) && Object.keys(value).length === 0
  if (type.endsWith('?')) return allowedKeys(type.slice(0, -1), value)
  if (type.endsWith('[]'))
    return Array.isArray(value) && value.every((item) => allowedKeys(type.slice(0, -2), item))
  const model = models[type]
  if (!model) return true
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, field]) => Object.hasOwn(model, key) && allowedKeys(model[key], field),
    )
  )
}

export function businessOperation(op: BusinessOperation): MiddlewareHandler {
  const project = op.response === 'binary' ? null : projection(op.response)
  return async (c, next) => {
    if (!allowedKeys(op.query, c.req.query())) return c.json({ code: 'INVALID_QUERY_FIELDS' }, 400)
    if (
      !op.multipart &&
      c.req.raw.body &&
      // Node's HTTP adapter can represent an empty DELETE with an empty
      // stream. Do not infer the presence of JSON from a stream alone.
      !(op.method === 'DELETE' && !op.body && (await c.req.text()).length === 0) &&
      !allowedKeys(op.body, await c.req.json().catch(() => null))
    )
      return c.json({ code: 'INVALID_REQUEST_FIELDS' }, 400)
    c.set('firstPartyBusiness', true)
    await next()
    if (!project || !c.res.ok) return
    const value = project(await c.res.json())
    if (value === undefined) throw Error('Invalid first-party response')
    c.res.headers.delete('Content-Length')
    c.res.headers.delete('ETag')
    c.res = c.json(value as Record<string, unknown>, c.res.status as 200)
  }
}
