// Called by the real browser integration test. The session travels over
// stdin, never via argv, logs, a test report or a second credential file.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const { origin, cookie, project, actor, revoked } = JSON.parse(readFileSync(0, 'utf8'))
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected a test listener')
const load = (name) => import(pathToFileURL(resolve('apps/desktop/src', name)).href)
const { readPlatformBuild } = await load('main/platform-navigation.ts')
const { projectEditor, readProjectSession } = await load('rpc/project-session.ts')
await readPlatformBuild(origin, fetch)
let status
try {
  const data = await readProjectSession(
    async (url, options) => {
      if (new URL(url).origin !== origin || options.credentials !== 'include')
        throw Error('Wrong session origin')
      const headers = new Headers(options.headers)
      headers.set('cookie', cookie)
      const response = await fetch(url, { ...options, headers })
      status = response.status
      return response
    },
    origin,
    project,
    AbortSignal.timeout(10000),
  )
  if (revoked || projectEditor(data, project) !== actor) throw Error('Wrong desktop editor')
} catch (error) {
  if (!revoked || status !== 401) throw error
}
