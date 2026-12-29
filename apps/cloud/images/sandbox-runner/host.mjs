import { access, constants, mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

const state = process.env.SHADOWOB_RUNNER_STATE_DIR || join(process.env.HOME, '.sandbox')
const workspace = process.env.SHADOWOB_WORKSPACE || '/workspace'
await mkdir(state, { recursive: true })

const server = createServer(async (req, res) => {
  if (req.url === '/live') return res.writeHead(200).end('ok')
  if (req.url !== '/ready') return res.writeHead(404).end()
  try {
    await Promise.all([state, workspace].map((path) => access(path, constants.W_OK)))
    res.writeHead(200).end('ready')
  } catch {
    res.writeHead(503).end('storage unavailable')
  }
})
server.listen(3100, '0.0.0.0')
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close())
