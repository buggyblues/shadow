import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { vi } from 'vitest'

/** Loopback-only SMTP sink. It never forwards mail or opens outbound connections. */
export async function localMailbox() {
  const messages: string[] = []
  const clients = new Set<Socket>()
  let reject = false
  const server = createServer((socket) => {
    clients.add(socket)
    socket.on('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setEncoding('utf8')
    socket.write('220 localhost ESMTP\r\n')
    let stream = '',
      data: string[] | undefined
    socket.on('data', (chunk) => {
      stream += chunk
      while (stream.includes('\r\n')) {
        const end = stream.indexOf('\r\n')
        const line = stream.slice(0, end)
        stream = stream.slice(end + 2)
        if (data) {
          if (line !== '.') {
            data.push(line)
            continue
          }
          if (!reject) messages.push(data.join('\n').replace(/=\n/g, ''))
          data = undefined
          socket.write(reject ? '451 temporary failure\r\n' : '250 accepted\r\n')
        } else if (line === 'DATA') {
          socket.write('354 send content\r\n')
          data = []
        } else if (line === 'QUIT') socket.end('221 closing\r\n')
        else socket.write('250 localhost\r\n')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('SMTP test receiver unavailable')
  for (const key of [
    'RESEND_API_KEY',
    'EMAIL_RESEND_API_KEY',
    'EMAIL_OTP_WEBHOOK_URL',
    'EMAIL_SMTP_USER',
    'EMAIL_SMTP_PASSWORD',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'SMTP_HOST',
    'SMTP_FROM',
    'MAIL_FROM',
  ])
    vi.stubEnv(key, '')
  vi.stubEnv('EMAIL_SMTP_HOST', '127.0.0.1')
  vi.stubEnv('EMAIL_SMTP_PORT', String(addr.port))
  vi.stubEnv('EMAIL_SMTP_SECURE', 'false')
  vi.stubEnv('EMAIL_SMTP_FROM', 'test@example.test')
  return {
    messages,
    reject(active: boolean) {
      reject = active
    },
    lastCode() {
      const body = messages.at(-1)?.split('\n\n').slice(1).join('\n')
      const code = body?.match(/\b[0-9]{6}\b/)?.[0]
      if (!code) throw Error('Missing code from SMTP test delivery')
      return code
    },
    async close() {
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      vi.unstubAllEnvs()
    },
  }
}
