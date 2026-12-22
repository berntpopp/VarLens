/**
 * Graceful shutdown with an end. `app.close()` waits for every open request;
 * one that does not end (a slow download, a stuck import) must not run into the
 * container's SIGKILL, because the audit rows are flushed only after the wait.
 *
 * Both limits stay below the 10 s that `docker stop` grants.
 */
import type { Server } from 'node:http'

import type { FastifyInstance } from 'fastify'

/** Requests still open after this are cut, so that the close hooks can run. */
export const SHUTDOWN_DRAIN_MS = 4_000
/** The process ends after this, whatever is still pending. */
export const SHUTDOWN_DEADLINE_MS = 9_000

export interface ShutdownOptions {
  app: Pick<FastifyInstance, 'close' | 'log' | 'server'>
  metricsServer: Server | undefined
  exit?: (code: number) => void
  drainMs?: number
  deadlineMs?: number
}

export function createShutdown(options: ShutdownOptions): (signal: string) => Promise<void> {
  const { app, metricsServer } = options
  const exit = options.exit ?? ((code: number): void => process.exit(code))

  return async (signal) => {
    app.log.info({ signal }, 'shutting down')
    const drain = setTimeout(() => {
      app.log.warn({ signal }, 'closing requests that did not finish in time')
      app.server.closeAllConnections()
      metricsServer?.closeAllConnections()
    }, options.drainMs ?? SHUTDOWN_DRAIN_MS)
    const deadline = setTimeout(() => {
      app.log.error({ signal }, 'shutdown deadline reached, exiting with work pending')
      exit(1)
    }, options.deadlineMs ?? SHUTDOWN_DEADLINE_MS)

    let code = 0
    try {
      await app.close()
      if (metricsServer !== undefined) await closeServer(metricsServer)
    } catch (err) {
      app.log.error({ err }, 'error during shutdown')
      code = 1
    }
    clearTimeout(drain)
    clearTimeout(deadline)
    exit(code)
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) reject(error)
      else resolve()
    })
  })
}
