/**
 * Gene batches over a MessagePort, from the read-only SQLite worker to the engine on the main
 * thread. The receiver asks for each batch, so the reader never runs far ahead of it; closing the
 * port ends the reader and with it its transaction.
 */
import { MessageChannel, type MessagePort } from 'worker_threads'
import type { AssociationBatch } from './types'

/** Sent instead of a batch after the last one. */
const END = null

export async function sendBatches(
  batches: Iterable<AssociationBatch>,
  port: MessagePort
): Promise<void> {
  let requests = 0
  let closed = false
  let wake: () => void = () => undefined
  port.on('message', () => {
    requests++
    wake()
  })
  port.on('close', () => {
    closed = true
    wake()
  })
  /** False when the receiver wants no more. */
  const requested = async (): Promise<boolean> => {
    while (requests === 0 && !closed) await new Promise<void>((resolve) => (wake = resolve))
    requests--
    return !closed
  }
  try {
    for (const batch of batches) {
      if (!(await requested())) return
      port.postMessage(batch)
    }
    if (await requested()) port.postMessage(END)
  } finally {
    port.close()
  }
}

/** `start` runs `sendBatches` on the other end. Returns only after that has settled. */
export async function* receiveBatches(
  start: (port: MessagePort) => Promise<unknown>
): AsyncGenerator<AssociationBatch> {
  const { port1: port, port2 } = new MessageChannel()
  const sender = start(port2)
  const failure = new Promise<never>((_resolve, reject) => sender.catch(reject))
  failure.catch(() => undefined)
  let info: AssociationBatch['info'] | undefined
  try {
    for (;;) {
      const answer = new Promise<AssociationBatch | typeof END>((resolve) =>
        port.once('message', resolve)
      )
      port.postMessage('next')
      const batch = await Promise.race([answer, failure])
      if (batch === END) return
      // Every message is a copy; the run needs its samples only once.
      info ??= batch.info
      yield { info, genes: batch.genes }
    }
  } finally {
    port.close()
    await sender.catch(() => undefined)
  }
}
