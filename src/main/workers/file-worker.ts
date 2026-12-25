/**
 * Runs operations on files of the user outside the Electron main thread
 * (`drive-files.ts`): each may take for ever when the file is on a network drive that
 * does not answer. A thread that hangs is left alone, and another one is started.
 */
import { parentPort } from 'worker_threads'
import { encodeWorkerError } from '../database/worker-error-codec'
import { enterTask } from '../services/drive/change-gate'
import { DRIVE_FILE_TASKS } from '../services/drive/drive-file-tasks'
import type { FileWorkerRequest } from '../services/drive/drive-files'

if (!parentPort) throw new Error('Must be run as worker thread')

const port = parentPort

port.on('message', async ({ task, args, gate }: FileWorkerRequest) => {
  // One at a time: the next one is only sent after the answer.
  enterTask(gate)
  try {
    const run = DRIVE_FILE_TASKS[task] as (...args: unknown[]) => unknown
    port.postMessage({ result: await run(...args) })
  } catch (error) {
    port.postMessage({ error: encodeWorkerError(error) })
  }
})
