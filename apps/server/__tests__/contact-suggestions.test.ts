import { expect, it } from 'vitest'
import { contactQuery } from '../src/modules/social/services/friendship.service'

it('keeps handle and literal display name autocomplete distinct', () => {
  expect(contactQuery(' @Ink_Studio ')).toEqual({ handle: true, q: 'Ink_Studio' })
  expect(contactQuery(' 小 ')).toEqual({ handle: false, q: '小' })
  expect(contactQuery('귤')).toEqual({ handle: false, q: '귤' })
  for (const s of ['a', '@', '_%', '  ', 'name@example.org', 'a\u0000b'])
    expect(contactQuery(s)).toBeUndefined()
})
