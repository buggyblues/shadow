import { io } from 'socket.io-client'

/** Supply the private test cookie jar to a real Socket.IO connection. */
export function accountLoopback(origin: string, cookie: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected loopback')
  return io(origin, {
    transports: ['websocket'],
    forceNew: true,
    autoConnect: false,
    reconnection: false,
    extraHeaders: { origin, cookie },
  })
}
