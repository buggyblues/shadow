import assert from 'node:assert/strict'
import test from 'node:test'
import { testDirectives } from './test-directives.mjs'

test('only explicit, documented, top-level environment gates for browser fixtures are allowed', () => {
  const web = 'apps/web/e2e/cloud.spec.ts'
  const gate =
    "test.skip(!process.env.SHADOW_TEST_CREATIVE || process.env.SHADOW_TEST_BROWSER !== '1', 'Needs isolated services')"
  assert.deepEqual(testDirectives(web, gate), [])
  assert.equal(testDirectives('apps/server/__tests__/cloud.test.ts', gate).length, 1)
  for (const source of [
    'test.skip()',
    "test.skip('unavailable',()=>{})",
    "test.skip(true,'failed')",
    gate.replace('!process.env.SHADOW_TEST_CREATIVE', 'true'),
    'function nested(){' + gate + '}',
    'it.only("all",()=>{})',
    "test['skip'](false)",
    "test.describe.skip('test',()=>{})",
  ]) {
    assert.equal(testDirectives(web, source).length, 1, source)
  }
  assert.deepEqual(testDirectives(web, gate + "\ntest.only('isolated',()=>{})"), [
    { line: 2, method: 'only' },
  ])
})
