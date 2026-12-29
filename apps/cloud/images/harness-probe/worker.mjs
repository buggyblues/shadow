// Local conformance fixture only. It has no Studio identity or provider credentials.
import { createServer } from 'node:http'
const handleText = async (text) => text.normalize('NFC').trim().replace(/\s+/gu, ' ')
let accepting = true
let active = 0
createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'POST' && req.url === '/drain') accepting = false
  else if (req.method !== 'GET' || req.url !== '/status') {
    res.writeHead(404).end()
    return
  }
  // Exercise the text handler before reporting readiness.
  active++
  const sample = await handleText('  shadow   probe ')
  active--
  if (sample !== 'shadow probe') {
    res.writeHead(503).end()
    return
  }
  res.end(
    JSON.stringify({
      protocol: 1,
      harnessId: 'shadow-probe',
      harnessVersion: '1.0.0',
      sdkVersion: 'probe-1',
      accepting,
      active,
    }),
  )
}).listen(3101, '127.0.0.1')
