/** Ephemeral canvas state. The server supplies identity and filters fields by role. */
export const CANVAS_PRESENCE_PROTOCOL = 'ninoid.canvas-presence.v1'
type Point = { x: number; y: number }
export type CanvasPresenceState = {
  status?: 'active' | 'idle'
  pointer?: Point & { scope: string }
  view?: Point & { zoom: number; selection: string[] }
  caret?: { node: string; field: 'title' | 'body'; offset: number }
  activity?: {
    kind: 'selecting' | 'dragging' | 'editing' | 'resizing'
    scope: string
    nodes: string[]
    delta?: Point
  }
}
export type CanvasPresenceInput = CanvasPresenceState & { session: string; leave?: boolean }
export type CanvasPresencePerson = CanvasPresenceState & {
  id: string
  name: string
  avatarUrl: string | null
  /** Older HTTP servers omit role and status. Never infer edit permission from presence. */
  role?: 'owner' | 'editor' | 'viewer'
}
export type CanvasPresenceClientFrame =
  | { type: 'ping' }
  | { type: 'state'; state: CanvasPresenceState }
export type CanvasPresenceFrame =
  | { type: 'snapshot'; people: CanvasPresencePerson[] }
  | { type: 'patch'; people: CanvasPresencePerson[]; removed: string[] }
  | { type: 'pong' }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
function check(condition: unknown): asserts condition {
  if (!condition) throw new TypeError('Invalid canvas presence data')
}
function fields(value: unknown, ...allowed: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  )
}
const scoped = (value: unknown) => typeof value === 'string' && value.length <= 200
const id = (value: unknown) => scoped(value) && value !== ''
const nodes = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 64 && Array.from(value).every(id)
const number = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && value >= min && value <= max
const point = (p: Record<string, unknown>) =>
  number(p.x, -1_000_000, 1_000_000) && number(p.y, -1_000_000, 1_000_000)

function validateState(data: unknown): asserts data is CanvasPresenceState {
  check(fields(data, 'status', 'pointer', 'view', 'activity', 'caret'))
  const { status, pointer, view, activity, caret } = data
  if (status !== undefined) check(status === 'active' || status === 'idle')
  if (pointer !== undefined)
    check(fields(pointer, 'x', 'y', 'scope') && point(pointer) && scoped(pointer.scope))
  if (view !== undefined)
    check(
      fields(view, 'x', 'y', 'zoom', 'selection') &&
        point(view) &&
        number(view.zoom, 0.001, 4) &&
        nodes(view.selection),
    )
  if (caret !== undefined)
    check(
      fields(caret, 'node', 'field', 'offset') &&
        id(caret.node) &&
        (caret.field === 'title' || caret.field === 'body') &&
        Number.isInteger(caret.offset) &&
        number(caret.offset, 0, 150000),
    )
  if (activity !== undefined) {
    check(
      fields(activity, 'kind', 'nodes', 'scope', 'delta') &&
        typeof activity.kind === 'string' &&
        ['selecting', 'dragging', 'editing', 'resizing'].includes(activity.kind) &&
        scoped(activity.scope) &&
        nodes(activity.nodes) &&
        activity.nodes.length > 0,
    )
    const { delta } = activity
    if (delta !== undefined) check(fields(delta, 'x', 'y') && point(delta))
  }
}

function path(shareId: string) {
  check(typeof shareId === 'string' && uuid.test(shareId))
  return '/api/v1/canvas-shares/' + shareId.toLowerCase() + '/presence'
}

export function canvasPresenceRequest(shareId: string, input: CanvasPresenceInput) {
  const { session, leave, ...state } = input
  check(
    typeof session === 'string' &&
      uuid.test(session) &&
      (leave === undefined || typeof leave === 'boolean'),
  )
  validateState(state)
  return {
    path: path(shareId),
    body: JSON.stringify({ session: session.toLowerCase(), leave, ...state }),
  }
}

function validatePeople(value: unknown, stream: boolean): asserts value is CanvasPresencePerson[] {
  check(Array.isArray(value) && value.length <= 96)
  const seen = new Set<string>()
  for (const person of value) {
    check(person && typeof person === 'object' && !Array.isArray(person))
    const { id: actor, name, avatarUrl, role, ...state } = person
    check(
      id(actor) &&
        !seen.has(actor) &&
        typeof name === 'string' &&
        (avatarUrl === null || typeof avatarUrl === 'string'),
    )
    seen.add(actor)
    if (stream || role !== undefined)
      check(role === 'owner' || role === 'editor' || role === 'viewer')
    validateState(state)
    if (stream) check(state.status !== undefined)
  }
}

export function parseCanvasPresenceResponse(value: unknown) {
  check(fields(value, 'people'))
  validatePeople(value.people, false)
  return { people: value.people }
}

export function encodeCanvasPresenceFrame(frame: CanvasPresenceClientFrame): string {
  if (frame.type === 'ping') check(fields(frame, 'type'))
  else {
    check(frame.type === 'state' && fields(frame, 'type', 'state'))
    validateState(frame.state)
  }
  const json = JSON.stringify(frame)
  check(new TextEncoder().encode(json).byteLength <= 64 * 1024)
  return json
}

export function parseCanvasPresenceFrame(data: unknown): CanvasPresenceFrame {
  check(typeof data === 'string' && data.length <= 4 * 1024 * 1024)
  const frame: unknown = JSON.parse(data)
  check(fields(frame, 'type', 'people', 'removed'))
  if (frame.type === 'pong') {
    check(fields(frame, 'type'))
    return { type: 'pong' }
  }
  validatePeople(frame.people, true)
  if (frame.type === 'snapshot') {
    check(!Object.hasOwn(frame, 'removed'))
    return { type: 'snapshot', people: frame.people }
  }
  check(frame.type === 'patch' && Array.isArray(frame.removed) && frame.removed.every(id))
  return { type: 'patch', people: frame.people, removed: frame.removed }
}

/** Mutates one connection's roster. A patch replaces each changed actor's entire state. */
export function applyCanvasPresenceFrame(
  roster: Map<string, CanvasPresencePerson>,
  frame: CanvasPresenceFrame,
) {
  if (frame.type === 'pong') return
  if (frame.type === 'snapshot') roster.clear()
  else for (const actor of frame.removed) roster.delete(actor)
  for (const person of frame.people) roster.set(person.id, person)
}

/** One browser connection, no retries, heartbeats, token or configurable host. */
export function openCanvasPresence(
  shareId: string,
  receive: (frame: CanvasPresenceFrame) => void,
  disconnected?: (code: number) => void,
) {
  if (typeof window === 'undefined' || window.location.protocol !== 'https:')
    throw new TypeError('Canvas presence requires an HTTPS browser page')
  const url = new URL(path(shareId) + '/stream', window.location.origin)
  url.protocol = 'wss:'
  const socket = new window.WebSocket(url, CANVAS_PRESENCE_PROTOCOL)
  let ready = false
  socket.onmessage = ({ data }) => {
    let frame: CanvasPresenceFrame
    try {
      check(socket.protocol === CANVAS_PRESENCE_PROTOCOL)
      frame = parseCanvasPresenceFrame(data)
      check(ready || frame.type === 'snapshot')
    } catch {
      socket.close(4002)
      return
    }
    ready = true
    receive(frame)
  }
  socket.onclose = ({ code }) => disconnected?.(code)
  return {
    send(frame: CanvasPresenceClientFrame) {
      if (
        !ready ||
        socket.readyState !== window.WebSocket.OPEN ||
        socket.bufferedAmount > 64 * 1024
      )
        return false
      socket.send(encodeCanvasPresenceFrame(frame))
      return true
    },
    close: () => socket.close(),
  }
}
