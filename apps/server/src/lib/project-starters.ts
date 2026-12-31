import { z } from 'zod'

// All starters run offline, using only the built-in libraries in both images.
export const starter = z.enum(['blank', 'static', 'node', 'python'])
export function starterFiles(template: z.infer<typeof starter> = 'blank') {
  switch (template) {
    case 'blank':
      return []
    case 'static':
      return [
        {
          name: 'index.html',
          content: `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shadow</title>
<style>
body{margin:0;display:grid;min-height:100vh;place-items:center;background:#101925;color:#eff6ff;font:500 clamp(24px,6vw,72px) system-ui}
main{display:flex;align-items:center;gap:.5em}i{width:.45em;aspect-ratio:1;border-radius:50%;background:#6ee7b7;box-shadow:0 0 .8em #6ee7b780}
</style>
<main><i></i>Shadow</main>
</html>
`,
        },
      ]
    case 'node':
      return [
        {
          name: 'server.mjs',
          content: `import { createServer } from 'node:http'
createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ project: 'Shadow', runtime: 'Node.js' }))
}).listen(Number(process.env.PORT || 8080), '127.0.0.1')
`,
        },
      ]
    case 'python':
      return [
        {
          name: 'app.py',
          content: `import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({'project': 'Shadow', 'runtime': 'Python'}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

ThreadingHTTPServer(('127.0.0.1', int(os.getenv('PORT', '8080'))), Handler).serve_forever()
`,
        },
      ]
  }
}
