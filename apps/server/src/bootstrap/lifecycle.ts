import type { Server } from 'socket.io'
import { closeDatabaseConnections } from '../db'
import { closeRedisClient } from '../infrastructure/redis'
import type { AppContainer } from './services'

export type Stop = () => void | Promise<unknown>

// Drain outstanding work before disposing shared dependencies. Shutdown is
// idempotent even when both service signals arrive during the same request.
export function lifecycle(steps: Stop[]) {
  let closing: Promise<void> | undefined
  return () =>
    (closing ??= (async () => {
      const errors: unknown[] = []
      for (const step of steps) {
        try {
          await step()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Shutdown failed')
    })())
}

export function onShutdown(container: AppContainer, steps: Stop[], io?: Server) {
  const close = lifecycle([
    ...steps,
    ...(io ? [() => io.close()] : []),
    () => container.dispose(),
    closeRedisClient,
    closeDatabaseConnections,
  ])
  const stop = () => {
    void close().catch(() => {
      console.error('Service shutdown failed')
      process.exitCode = 1
    })
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  return close
}
