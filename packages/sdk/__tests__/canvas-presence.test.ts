import { afterEach, expect, it, vi } from 'vitest'
import {
  applyCanvasPresenceFrame,
  CANVAS_PRESENCE_PROTOCOL,
  type CanvasPresenceClientFrame,
  type CanvasPresencePerson,
  type CanvasPresenceState,
  encodeCanvasPresenceFrame,
  openCanvasPresence,
  parseCanvasPresenceFrame,
  ShadowPlatformClient,
} from '../src/platform-browser'

const share = '411eca27-c630-44b9-827a-af07cb559931'
const session = '64595308-ccde-480e-b625-ea2515574a00'
const origin = 'https://studio.example.test:8443'
const path = '/api/v1/canvas-shares/' + share + '/presence'
const profile = { id: 'user', name: '甲', avatarUrl: null }
const person = { ...profile, role: 'editor', status: 'active' } as const
const state: CanvasPresenceState = {
  pointer: { x: 1000000, y: -1000000, scope: '' },
  view: { x: -2, y: 5, zoom: 0.001, selection: ['a', 'b'] },
  activity: { kind: 'dragging', nodes: ['a', 'b'], scope: 'page', delta: { x: -1, y: 0.5 } },
  caret: { node: 'a', field: 'body', offset: 150000 },
  status: 'active',
}
afterEach(() => vi.unstubAllGlobals())

it('exchanges a stable HTTP session using the platform cookie and accepts older roster entries', async () => {
  const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    return Response.json({ people: body.leave ? [] : [profile] })
  })
  const client = new ShadowPlatformClient(origin, send)
  const signal = new AbortController().signal
  expect(
    await client.exchangeCanvasPresence(share.toUpperCase(), { session, ...state }, signal),
  ).toEqual({ people: [profile] })
  expect(await client.exchangeCanvasPresence(share, { session, leave: true })).toEqual({
    people: [],
  })
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe(origin + path)
  expect(init).toMatchObject({
    method: 'POST',
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  })
  expect(new Headers(init?.headers).has('authorization')).toBe(false)
  expect(JSON.parse(String(init?.body))).toEqual({ session, ...state })
  expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({ session, leave: true })
  await expect(client.exchangeCanvasPresence(share + '?x', { session })).rejects.toThrow()
  await expect(client.exchangeCanvasPresence(share, { session: '..' })).rejects.toThrow()
  await expect(client.exchangeCanvasPresence(share, { session, ...person })).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})

it('propagates denied HTTP access and rejects an invalid response', async () => {
  const denied = new ShadowPlatformClient(origin, async () => new Response(null, { status: 403 }))
  await expect(denied.exchangeCanvasPresence(share, { session })).rejects.toMatchObject({
    status: 403,
  })
  const invalid = new ShadowPlatformClient(origin, async () => Response.json({ people: [null] }))
  await expect(invalid.exchangeCanvasPresence(share, { session })).rejects.toThrow()
})

it('encodes exact v1 state and rejects identity fields, invalid bounds and excessive UTF-8 payloads', () => {
  expect(JSON.parse(encodeCanvasPresenceFrame({ type: 'state', state }))).toEqual({
    type: 'state',
    state,
  })
  expect(encodeCanvasPresenceFrame({ type: 'ping' })).toBe('{"type":"ping"}')
  const big = Array(64).fill('文'.repeat(200))
  for (const invalid of [
    { id: 'x' },
    { session },
    { role: 'owner' },
    { status: 'online' },
    { pointer: { ...state.pointer, x: Infinity } },
    { pointer: { ...state.pointer, scope: '😀'.repeat(101) } },
    { view: { ...state.view, zoom: 5 } },
    { view: { ...state.view, selection: Array(65).fill('a') } },
    { activity: { ...state.activity, nodes: [] } },
    { activity: { ...state.activity, delta: { x: 2, y: NaN } } },
    { caret: { ...state.caret, offset: -1 } },
    { activity: { ...state.activity, nodes: big }, view: { ...state.view, selection: big } },
  ])
    expect(() =>
      encodeCanvasPresenceFrame({ type: 'state', state: invalid as CanvasPresenceState }),
    ).toThrow()
  expect(() =>
    encodeCanvasPresenceFrame({ type: 'ping', state } as CanvasPresenceClientFrame),
  ).toThrow()
})

it('replaces entire people on a patch and clears the old room on a new snapshot', () => {
  const roster = new Map<string, CanvasPresencePerson>()
  const apply = (frame: unknown) =>
    applyCanvasPresenceFrame(roster, parseCanvasPresenceFrame(JSON.stringify(frame)))
  apply({
    type: 'snapshot',
    people: [
      { ...person, ...state },
      { ...person, id: 'other' },
    ],
  })
  apply({ type: 'patch', people: [{ ...person, status: 'idle' }], removed: ['other'] })
  apply({ type: 'pong' })
  expect([...roster.values()]).toEqual([{ ...person, status: 'idle' }])
  apply({ type: 'snapshot', people: [] })
  expect(roster.size).toBe(0)
  for (const frame of [
    { type: 'patch', people: [] },
    { type: 'pong', people: [] },
    { type: 'snapshot', people: [person, person] },
    { type: 'snapshot', people: [profile] },
    { type: 'snapshot', people: [{ ...person, role: 'unknown' }] },
    { type: 'patch', people: [], removed: [false] },
  ])
    expect(() => apply(frame)).toThrow()
  expect(() => parseCanvasPresenceFrame(new ArrayBuffer(1))).toThrow()
  expect(() => parseCanvasPresenceFrame(' '.repeat(4194305) + '{"type":"pong"}')).toThrow()
})

class BrowserSocket {
  static OPEN = 1
  static latest: BrowserSocket
  readyState = 1
  bufferedAmount = 0
  send = vi.fn()
  close = vi.fn()
  onmessage!: (event: { data: unknown }) => void
  onclose!: (event: { code: number }) => void
  constructor(
    public url: URL,
    public protocol: string,
  ) {
    BrowserSocket.latest = this
  }
}

it('only opens a same-origin browser stream, waits for the snapshot and does not retry', () => {
  const receive = vi.fn(),
    disconnected = vi.fn()
  expect(() => openCanvasPresence(share, receive)).toThrow()
  vi.stubGlobal('window', {
    location: new URL('http://studio.example.test'),
    WebSocket: BrowserSocket,
  })
  expect(() => openCanvasPresence(share, receive)).toThrow()
  vi.stubGlobal('window', { location: new URL(origin + '/studio/'), WebSocket: BrowserSocket })
  expect(() => openCanvasPresence(share + '#x', receive)).toThrow()
  const stream = openCanvasPresence(share, receive, disconnected)
  const socket = BrowserSocket.latest
  expect(socket.url.href).toBe('wss://studio.example.test:8443' + path + '/stream')
  expect(socket.protocol).toBe('ninoid.canvas-presence.v1')
  expect(stream.send({ type: 'ping' })).toBe(false)
  socket.onmessage({ data: '{"type":"snapshot","people":[]}' })
  expect(receive).toHaveBeenCalledWith({ type: 'snapshot', people: [] })
  expect(stream.send({ type: 'state', state })).toBe(true)
  expect(socket.send).toHaveBeenCalledWith(encodeCanvasPresenceFrame({ type: 'state', state }))
  socket.bufferedAmount = 65537
  expect(stream.send({ type: 'ping' })).toBe(false)
  socket.onclose({ code: 4403 })
  expect(disconnected).toHaveBeenCalledWith(4403)
  expect(BrowserSocket.latest).toBe(socket)
})

it('closes on a missing snapshot, bad protocol or binary data before notifying the consumer', () => {
  const receive = vi.fn()
  vi.stubGlobal('window', { location: new URL(origin), WebSocket: BrowserSocket })
  for (const [protocol, data] of [
    ['', '{"type":"snapshot","people":[]}'],
    [CANVAS_PRESENCE_PROTOCOL, '{"type":"patch","people":[],"removed":[]}'],
    [CANVAS_PRESENCE_PROTOCOL, new Uint8Array(2)],
  ] as const) {
    openCanvasPresence(share, receive)
    const socket = BrowserSocket.latest
    socket.protocol = protocol
    socket.onmessage({ data })
    expect(socket.close).toHaveBeenCalledWith(4002)
  }
  expect(receive).not.toHaveBeenCalled()
})
