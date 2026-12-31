import { readFileSync, writeFileSync } from 'node:fs'
import { defineConfig } from 'tsup'

// Include the notices and the exact upstream source locations with the browser bundle.
function notices(name: string, files: string[]) {
  const read = (file: string) => readFileSync(`node_modules/${name}/${file}`, 'utf8')
  const { version } = JSON.parse(read('package.json'))
  const source = `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`
  return [
    `${name} ${version}\nSource: ${source}`,
    ...files.map((file) => {
      const content = read(file)
      if (!file.endsWith('.js')) return content
      // The attribution for the embedded VNC implementation is in the source header.
      const header = content.match(/^\/\*[\s\S]*?\*\//)?.[0]
      if (!header) throw Error('Missing third-party notice: ' + file)
      return header
    }),
  ].join('\n\n')
}

// Each browser entry must work by itself when copied into the Studio/Hub build.
const clients = ['src/platform-browser.ts', 'src/computer-browser.ts']
export default defineConfig({
  entry: [...clients, 'src/computer-browser.css'],
  format: ['esm'],
  splitting: false,
  dts: process.env.SHADOWOB_BUILD_DTS !== '0' && { entry: clients },
  platform: 'browser',
  noExternal: [/.*/],
  clean: false,
  outDir: 'dist',
  async onSuccess() {
    const licenses = [
      notices('@novnc/novnc', [
        'LICENSE.txt',
        'AUTHORS',
        'docs/LICENSE.MPL-2.0',
        'docs/LICENSE.BSD-2-Clause',
        'docs/LICENSE.BSD-3-Clause',
        'core/crypto/des.js',
        'vendor/pako/LICENSE',
      ]),
      notices('@xterm/xterm', ['LICENSE']),
      notices('@xterm/addon-fit', ['LICENSE']),
    ]
    writeFileSync('dist/computer-browser.LICENSE.txt', licenses.join('\n\n'))
  },
})
