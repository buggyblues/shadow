import { describe, expect, it } from 'vitest'
import { isMessageReferenceCard } from '../src'

describe('message reference cards', () => {
  const reference = { kind: 'message_reference', title: 'Source' }
  const target = { channelId: 'general', messageId: 'message' }

  it('retains channel references with and without an explicit kind', () => {
    expect(isMessageReferenceCard({ ...reference, target })).toBe(true)
    expect(
      isMessageReferenceCard({ ...reference, target: { ...target, kind: 'channel_message' } }),
    ).toBe(true)
  })

  it('filters incomplete references and unsupported targets', () => {
    expect(isMessageReferenceCard({ ...reference, target: { channelId: 'general' } })).toBe(false)
    expect(
      isMessageReferenceCard({ ...reference, target: { ...target, kind: 'inbox_message' } }),
    ).toBe(false)
    expect(isMessageReferenceCard({ kind: 'poll', title: 'Vote', target })).toBe(false)
  })
})
