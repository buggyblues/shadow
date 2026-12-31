import { describe, expect, it } from 'vitest'
import { createDocsScreenshotFixtures } from '../e2e/docs-screenshot-faker.mjs'

describe('IM documentation scenarios', () => {
  const fixtures = createDocsScreenshotFixtures('im-test')

  it('generates distinct captures without desktop layout or wallpaper data', () => {
    const names = fixtures.map(({ view }) => view.screenshot)
    expect(new Set(names).size).toBe(fixtures.length)
    expect(fixtures.map(({ view }) => view.capture.kind).sort()).toEqual([
      'builtin',
      'channel',
      'channel',
      'file',
      'home',
    ])
    for (const fixture of fixtures) {
      expect(fixture.view.screenshot).toMatch(/^docs-im-.*\.png$/)
      expect(fixture).not.toHaveProperty('desktop')
      expect(fixture.media.publicAssets).not.toHaveProperty('wallpaper')
    }
  })

  it('captures only supported views without creating user workloads', () => {
    for (const fixture of fixtures) {
      const plan = fixture.view.capture
      if (plan.kind === 'file')
        expect(fixture.files).toContainEqual(expect.objectContaining({ name: plan.fileName }))
      if (plan.kind === 'builtin') expect(plan.builtinKey).toBe('cloud-computers')
      if (plan.kind === 'channel')
        expect(fixture.channels).toContainEqual(expect.objectContaining({ key: 'briefing' }))
      expect(fixture).not.toHaveProperty('cloudComputer')
      expect(fixture).not.toHaveProperty('inboxTask')
    }
  })
})
