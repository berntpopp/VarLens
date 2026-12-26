/**
 * Pooled clients carry two 30 s timers (src/main/storage/config.ts): the
 * server's `statement_timeout` and node-postgres' client-side `query_timeout`.
 * Work that legitimately runs longer — a background summary rebuild, hiding a
 * large case, a migration, an export stream — has to lift both. Raising only
 * the server one leaves the client rejecting at 30 s while the server keeps
 * running the statement.
 */
import type { Pool, PoolClient } from 'pg'
import QueryStream from 'pg-query-stream'

/** An export is paced by its consumer (a download); bound an abandoned one. */
const STREAM_STATEMENT_TIMEOUT_MS = 30 * 60 * 1000
/**
 * How long the consumer of a stream may go without taking a row. The server
 * timeout above cannot end that wait: PostgreSQL only delivers it with the
 * next fetch, so a paused download would keep its pool connection for good.
 */
const STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Lift pg's "Query read timeout" on a checked-out client; call the returned
 * function before releasing it. pg arms that timer from
 * `config.query_timeout || client.connectionParameters.query_timeout`
 * (pg/lib/client.js): a property on the client itself is never read, and a
 * per-query 0 falls through the `||` to the pool's value.
 */
export function liftClientQueryTimeout(client: object): () => void {
  const timeouts = (client as { connectionParameters?: { query_timeout?: number } })
    .connectionParameters
  if (timeouts === undefined) return () => undefined
  const saved = timeouts.query_timeout
  timeouts.query_timeout = 0
  return () => {
    timeouts.query_timeout = saved
  }
}

/**
 * Run `sql` (ROLLBACK, RESET …) keeping the caller's own error. Returns the
 * failure, if any: pass it to `client.release(...)` so the pool destroys a
 * connection that is still inside a transaction instead of handing it out.
 */
export async function runOrDestroy(
  client: Pick<PoolClient, 'query'>,
  sql: string
): Promise<Error | undefined> {
  try {
    await client.query(sql)
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * Stream a query whose rows may take longer than both timeouts to consume.
 * A consumer that takes no row for `idleMs` loses the connection, and so does
 * everyone when the server closes it: the next read throws, because the output
 * written so far is not the whole result.
 */
export async function* streamLongQuery(
  pool: Pick<Pool, 'connect'>,
  sql: string,
  values: unknown[],
  idleMs: number = STREAM_IDLE_TIMEOUT_MS
): AsyncGenerator<Record<string, unknown>> {
  const client: Pick<PoolClient, 'query' | 'release' | 'on' | 'off'> = await pool.connect()
  const restoreQueryTimeout = liftClientQueryTimeout(client)
  let abandoned: Error | undefined
  let rejectRead: (reason: Error) => void = () => undefined
  // Runs from a timer or a connection event, also while this generator is
  // suspended at `yield`, where no `finally` can: destroying the connection is
  // the only way to give its slot back. A cursor read that is waiting for the
  // connection never settles by itself, so the read is rejected here.
  const abandon = (reason: Error): void => {
    if (abandoned !== undefined) return
    abandoned = reason
    restoreQueryTimeout()
    client.off('error', onLoss)
    client.off('end', onLoss)
    client.release(reason)
    rejectRead(reason)
  }
  const onLoss = (error?: Error): void =>
    abandon(
      new Error(
        `Export stream lost its database connection${error === undefined ? '' : `: ${error.message}`}`
      )
    )
  client.on('error', onLoss)
  client.on('end', onLoss)
  const untilAbandoned = <T>(read: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      rejectRead = reject
      if (abandoned !== undefined) reject(abandoned)
      read.then(resolve, reject)
    })
  let rows: AsyncIterator<Record<string, unknown>> | undefined
  try {
    // Session-level, not SET LOCAL: an open transaction would sit "idle in
    // transaction" while the consumer drains the last batch.
    await untilAbandoned(client.query(`SET statement_timeout = ${STREAM_STATEMENT_TIMEOUT_MS}`))
    rows = client.query(new QueryStream(sql, values))[Symbol.asyncIterator]()
    for (;;) {
      const next = await untilAbandoned(rows.next())
      if (next.done === true) break
      const idle = setTimeout(
        () => abandon(new Error(`Export stream abandoned: no row was read for ${idleMs} ms`)),
        idleMs
      )
      try {
        yield next.value
      } finally {
        clearTimeout(idle)
      }
      // Not through the stream: closing its cursor needs the connection.
      if (abandoned !== undefined) throw abandoned
    }
  } finally {
    if (abandoned === undefined) {
      // Closes the cursor when the consumer stopped early. A connection lost
      // here is already given back, and the consumer wants no more rows.
      await untilAbandoned(Promise.resolve(rows?.return?.())).catch((error: unknown) => {
        if (abandoned === undefined) throw error
      })
    }
    if (abandoned === undefined) {
      // RESET returns to the value the pool connected with.
      const failure = await runOrDestroy(client, 'RESET statement_timeout')
      if (abandoned === undefined) {
        client.off('error', onLoss)
        client.off('end', onLoss)
        restoreQueryTimeout()
        client.release(failure)
      }
    }
  }
}
