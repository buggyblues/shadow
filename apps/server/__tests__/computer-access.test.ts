import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  accessRequest,
  accessRoutes,
  botToolRequest,
  isDesktopToolOp,
  toolAllowedForAccess,
} from '../src/modules/compute/services/computer-access.service'
import { DesktopArbitrator, RfbInputTracker } from '../src/ws/computer-access.gateway'

it('only accepts local application ports and pinned secure WebSocket routes', () => {
  for (const input of [
    { mode: 'port', port: 80 },
    { mode: 'port', port: 5900 },
    { mode: 'preview', port: 9000, host: 'example.org' },
    { mode: 'terminal', command: 'anything' },
    { mode: 'files', port: 1024 },
  ])
    expect(accessRequest.safeParse(input).success).toBe(false)
  expect(accessRequest.parse({ mode: 'port', port: 3000 })).toEqual({ mode: 'port', port: 3000 })
  for (const url of [
    'ws://example.org/access',
    'wss://user@example.org/access',
    'https://example.org/access',
  ])
    expect(() => accessRoutes(JSON.stringify({ host: url }))).toThrow()
  expect(accessRoutes('{"host":"wss://example.org/access"}').size).toBe(1)
})

it('validates bot computer tool requests and enforces access capability boundaries', () => {
  const proof = { turnId: randomUUID(), claimId: randomUUID(), generation: 1 }
  expect(botToolRequest.safeParse({ op: 'authorize', ...proof }).success).toBe(true)
  expect(botToolRequest.safeParse({ op: 'list', path: '', ...proof }).success).toBe(true)
  expect(
    botToolRequest.safeParse({ op: 'click', x: 640, y: 400, button: 'left', ...proof }).success,
  ).toBe(true)
  for (const bad of [
    { op: 'exec', command: 'id', ...proof },
    { op: 'screenshot', display: ':0', ...proof },
    { op: 'click', x: 1280, y: 0, ...proof },
    { op: 'click', x: 0, y: -1, ...proof },
    { op: 'key', keys: [], ...proof },
    { op: 'key', keys: ['a', 'b', 'c', 'd', 'e'], ...proof },
    { op: 'type', text: '', ...proof },
    { op: 'write', path: 'a.txt', data: 'AA==', expectedSha256: 'short', ...proof },
    { op: 'list', path: '', turnId: 'bad', claimId: proof.claimId, generation: 1 },
  ])
    expect(botToolRequest.safeParse(bad).success).toBe(false)

  for (const op of ['list', 'read', 'write', 'mkdir'] as const) {
    expect(toolAllowedForAccess(op, 'isolated')).toBe(false)
    expect(toolAllowedForAccess(op, 'workspace')).toBe(true)
    expect(toolAllowedForAccess(op, 'desktop')).toBe(true)
    expect(isDesktopToolOp(op)).toBe(false)
  }
  for (const op of ['browser', 'screenshot', 'click', 'key', 'type'] as const) {
    expect(toolAllowedForAccess(op, 'isolated')).toBe(false)
    expect(toolAllowedForAccess(op, 'workspace')).toBe(false)
    expect(toolAllowedForAccess(op, 'desktop')).toBe(true)
    expect(isDesktopToolOp(op)).toBe(true)
  }
})

it('enforces desktop mutual exclusion across human noVNC input and multiple Bots', () => {
  const arb = new DesktopArbitrator(5000, 10000)
  // Bot A acquires desktop; competing Bot B and in-flight human input are blocked.
  const releaseA = arb.acquireBot('bot-a', true, 1000)
  expect(releaseA).not.toBeNull()
  expect(arb.acquireBot('bot-b', true, 1010)).toBeNull()
  expect(arb.acquireBot('bot-b', false, 1010)).toBeNull()
  expect(arb.onHumanInput(1020)).toBe(false)

  // After Bot A finishes its call, its short lease still fences Bot B until expiry.
  releaseA!(1050)
  expect(arb.acquireBot('bot-b', true, 2000)).toBeNull()
  // Bot A itself can continue its sequence.
  const releaseA2 = arb.acquireBot('bot-a', true, 2100)
  expect(releaseA2).not.toBeNull()
  releaseA2!(2150)

  // Human input immediately preempts Bot A's idle lease and blocks Bot mutations for humanHoldMs.
  expect(arb.onHumanInput(3000)).toBe(true)
  expect(arb.acquireBot('bot-a', true, 4000)).toBeNull()
  expect(arb.acquireBot('bot-b', true, 7999)).toBeNull()
  // After humanHoldMs expires, a Bot can acquire the desktop again.
  const releaseB = arb.acquireBot('bot-b', true, 8000)
  expect(releaseB).not.toBeNull()
  releaseB!(8050)
  // After botLeaseMs expires without activity, Bot A can acquire again.
  const releaseA3 = arb.acquireBot('bot-a', true, 18050)
  expect(releaseA3).not.toBeNull()
  releaseA3!(18100)
})

it('classifies RFB viewer traffic vs human keyboard/pointer input cleanly', () => {
  const tracker = new RfbInputTracker()
  let humanEvents = 0
  const allow = () => {
    humanEvents++
    return true
  }
  const deny = () => {
    humanEvents++
    return false
  }
  // Handshake: 12B version + 1B security + 1B ClientInit + 10B FramebufferUpdateRequest (type 3)
  const handshake = Buffer.concat([
    Buffer.from('RFB 003.008\n'),
    Buffer.of(1),
    Buffer.of(1),
    Buffer.from([3, 0, 0, 0, 0, 0, 5, 0, 3, 32]),
  ])
  expect(tracker.process(handshake, allow)).toEqual(handshake)
  expect(humanEvents).toBe(0)

  // PointerEvent (type 5, 6 bytes) and KeyEvent (type 4, 8 bytes) trigger human input arbitration.
  const pointer = Buffer.from([5, 1, 2, 128, 1, 144])
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61])
  const update = Buffer.from([3, 0, 0, 0, 0, 0, 5, 0, 3, 32])
  // When Bot desktop op is active, input frames are dropped while FramebufferUpdateRequest passes.
  expect(tracker.process(Buffer.concat([pointer, update, key]), deny)).toEqual(update)
  expect(humanEvents).toBe(2)
  // When idle, human input passes through.
  expect(tracker.process(Buffer.concat([pointer, key]), allow)).toEqual(
    Buffer.concat([pointer, key]),
  )
  expect(humanEvents).toBe(4)
})

const rfbStart = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.of(1, 1)])
const continuous = Buffer.of(150, 1, 0, 0, 0, 0, 5, 0, 3, 32)
const clipboardCaps = Buffer.from('06000000fffffff81f00000100000000', 'hex')
const fence = (size: number) =>
  Buffer.concat([Buffer.of(248, 0, 0, 0, 0, 0, 0, 1, size), Buffer.alloc(size, 5)])

it('keeps TigerVNC continuous updates passive across every WebSocket split', () => {
  const wire = Buffer.concat([rfbStart, continuous, fence(0), clipboardCaps, fence(17), fence(64)])
  const unexpectedInput = () => {
    throw Error('A viewer took control')
  }
  for (let i = 0; i <= wire.length; i++) {
    const tracker = new RfbInputTracker()
    const first = tracker.process(wire.subarray(0, i), unexpectedInput)
    const second = tracker.process(wire.subarray(i), unexpectedInput)
    expect(Buffer.concat([first, second])).toEqual(wire)
  }
})

it('passes viewer updates during a Bot call while gating real input and clipboard changes', () => {
  const tracker = new RfbInputTracker()
  const arb = new DesktopArbitrator()
  const admit = () => arb.onHumanInput(1000)
  const init = Buffer.concat([rfbStart, continuous, clipboardCaps])
  expect(tracker.process(init, admit)).toEqual(init)
  const done = arb.acquireBot('bot', true, 1000)
  expect(done).not.toBeNull()
  const key = Buffer.of(4, 1, 0, 0, 0, 0, 0, 97)
  const wire = Buffer.concat([
    key,
    continuous,
    Buffer.of(5, 1, 2, 128, 1, 144),
    Buffer.from('060000000000000161', 'hex'), // Text
    fence(2),
    Buffer.from('06000000fffffffc08000001', 'hex'), // Extended clipboard notification
    Buffer.from('06000000fffffff81f00000100000001', 'hex'), // Different capabilities
    Buffer.from('ff000001000000610000001e', 'hex'), // QEMU key event
    clipboardCaps,
  ])
  const forwarded = Array.from(wire, (byte) => tracker.process(Buffer.of(byte), admit))
  expect(Buffer.concat(forwarded)).toEqual(Buffer.concat([continuous, fence(2), clipboardCaps]))
  done!()
  expect(tracker.process(wire, () => arb.onHumanInput(2000))).toEqual(wire)
  expect(arb.acquireBot('bot', true, 6999)).toBeNull()
  expect(arb.acquireBot('bot', true, 7000)).not.toBeNull()
})

it('keeps unknown and oversized messages subject to input arbitration', () => {
  for (const message of [
    fence(65),
    Buffer.of(250, 1),
    Buffer.from('0600000080000000', 'hex'),
    Buffer.from('0600000000100001', 'hex'),
  ]) {
    const tracker = new RfbInputTracker()
    expect(tracker.process(Buffer.concat([rfbStart, message]), () => false)).toEqual(rfbStart)
    expect(tracker.process(continuous, () => false)).toHaveLength(0)
  }
})
