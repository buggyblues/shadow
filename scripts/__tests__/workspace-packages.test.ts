import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { packageChecks } from '../ensure-dev-builds.mjs'
import { getPublishablePackages, getWorkspacePackages } from '../lib/workspace-packages.mjs'

describe('workspace package discovery', () => {
  const workspaces = getWorkspacePackages()

  it('publishes the CLI and SDK without apps, private packages or images', () => {
    const targets = getPublishablePackages(workspaces)
    expect(targets.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['@shadowob/sdk', '@shadowob/cli']),
    )
    for (const target of targets) {
      expect(workspaces.get(target.name)?.pkg.private).toBeFalsy()
      expect(path.basename(path.dirname(target.pkgDir))).toBe('packages')
    }
  })

  it('can resolve every dev build target and public runtime entry from the workspace', () => {
    const root = path.resolve(import.meta.dirname, '../..')
    const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    const built = [...scripts['build:packages'].matchAll(/--filter (\S+)/g)].map(([, name]) => name)
    expect(built.sort()).toEqual(packageChecks.map(({ name }) => name).sort())
    for (const check of packageChecks) {
      const entry = workspaces.get(check.name)
      expect(entry?.pkgDir).toBe(path.resolve(root, check.dir))
      const outputs = Object.values(entry?.pkg.exports ?? {}) as { import?: string }[]
      for (const output of outputs) {
        if (output.import) expect(check.outputEntries).toContain(output.import.replace(/^\.\//, ''))
      }
    }
  })
})
