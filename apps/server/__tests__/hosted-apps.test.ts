import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  hostedAppInput,
  maxStaticFile,
  selectStaticEntry,
  staticPath,
} from '../src/lib/hosted-app-contract'
import { unpackHostedZip } from '../src/lib/hosted-archive'
import { hostedDocument, playerHeaders } from '../src/lib/hosted-player'

function zip(name: string, content: string) {
  return new JSZip()
    .file(name, content, { createFolders: false })
    .generateAsync({ type: 'base64', compression: 'DEFLATE' })
}
describe('immutable hosted assets', () => {
  it('requires a typed package, not a URL, shell, unversioned workspace, or caller-supplied object', () => {
    for (const source of [
      { type: 'url', url: 'https://external.invalid' },
      { type: 'html', html: 'Hi', env: {} },
      { type: 'workspace', path: 'dist' },
      { type: 'object', sha256: 'a'.repeat(64) },
    ]) {
      expect(hostedAppInput.safeParse({ kind: 'game', title: 'Demo', source }).success).toBe(false)
    }
  })
  it('fails closed on ambiguous trees, secret files, invalid HTML entries and size overflows', () => {
    for (const name of [
      '.env',
      'config.json',
      'keys/secret.key',
      '../index.html',
      'dist/.env.js',
      'js/node_modules/a.js',
      'dir\\\\file.js',
      'service-account.json',
      'index.html?token=x',
    ]) {
      expect(() => staticPath(name)).toThrow()
    }
    for (const items of [
      ['a.js'],
      ['index.html', 'index.html'],
      ['index.html', 'index.html/a.js'],
    ]) {
      expect(() => selectStaticEntry(items.map((name) => ({ name, bytes: 1 })))).toThrow()
    }
    expect(() => selectStaticEntry([{ name: 'index.html', bytes: maxStaticFile + 1 }])).toThrow()
    expect(() => selectStaticEntry([{ name: 'index.html', bytes: 0 }])).toThrow()
    expect(selectStaticEntry([{ name: '游戏/index.html', bytes: 4 }])).toBe('游戏/index.html')
  })
  it('reads actual UTF-8 archives and validates original paths and bytes before creating a release', async () => {
    const input = await zip('测试/index.html', '<h1>hello</h1>')
    expect((await unpackHostedZip(input)).get('测试/index.html')?.toString()).toBe('<h1>hello</h1>')
    await expect(unpackHostedZip(await zip('../index.html', 'invalid'))).rejects.toThrow()
    await expect(
      unpackHostedZip(await zip('index.html', 'a'.repeat(maxStaticFile + 1))),
    ).rejects.toThrow()
    const corrupt = Buffer.from(input, 'base64')
    const crcOffset = corrupt.readUInt32LE(corrupt.length - 6) + 16
    corrupt[crcOffset] = corrupt[crcOffset]! ^ 1
    await expect(unpackHostedZip(corrupt.toString('base64'))).rejects.toThrow()
    await expect(unpackHostedZip(input + '%')).rejects.toThrow()
  })
  it('separates packaged bytes from the bootstrap and confines script execution to an opaque frame', () => {
    const page = hostedDocument(
      'index.html',
      new Map([
        ['index.html', Buffer.from('<button>fixture</button>')],
        ['a.js', Buffer.from('</script><script>alert(123)</script>')],
      ]),
    )
    expect(page).not.toContain('alert(123)')
    expect(page.match(/<\/script>/g)).toHaveLength(1)
    const csp = playerHeaders['Content-Security-Policy']
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).not.toContain('allow-same-origin')
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("frame-ancestors 'self'")
  })
})
