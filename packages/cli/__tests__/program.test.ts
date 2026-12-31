import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import packageJson from '../package.json'
import { createProgram, isMainModule } from '../src/index'

describe('CLI program metadata and options', () => {
  it('uses the package version and leaves profile selection to subcommands', () => {
    const program = createProgram()

    expect(program.version()).toBe(packageJson.version)
    expect(program.options.some((option) => option.long === '--profile')).toBe(false)

    const auth = program.commands.find((command) => command.name() === 'auth')
    const login = auth?.commands.find((command) => command.name() === 'login')
    expect(login?.options.some((option) => option.long === '--profile')).toBe(true)

    const names = program.commands.map((command) => command.name())
    expect(names).not.toContain('local-bridge')
    expect(names).not.toContain('cloud')
    expect(names).not.toContain('inbox')
    expect(names).not.toContain('notifications')
  })

  it('supports Space App manifests, grants and commands without legacy runtime flags', () => {
    const app = createProgram().commands.find((command) => command.name() === 'space-app')
    const commands = app?.commands.map((command) => command.name())
    expect(commands).toEqual(expect.arrayContaining(['install', 'publish', 'grant', 'call']))
    expect(commands).not.toContain('expose')
    expect(commands).not.toContain('watch-exposures')
    const publish = app?.commands.find((command) => command.name() === 'publish')
    const flags = publish?.options.map((option) => option.long)
    expect(flags).toContain('--manifest-file')
    expect(flags).not.toContain('--port')
    expect(flags).not.toContain('--deployment')
    const call = app?.commands.find((command) => command.name() === 'call')
    expect(call?.options.some((option) => option.long?.startsWith('--task-'))).toBe(false)
  })

  it('recognizes the executable entry through a symlink', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shadow-cli-main-'))
    const entryPath = join(directory, 'shadowob')
    symlinkSync(fileURLToPath(import.meta.url), entryPath)

    try {
      expect(isMainModule(import.meta.url, entryPath)).toBe(true)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })
})
