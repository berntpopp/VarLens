/**
 * The drive with the target of an export may stop answering while the main process creates
 * or removes its temporary file: Cancel works at once, and nothing stays behind later.
 *
 * @vitest-environment node
 */
import { beforeEach, expect, it, vi } from 'vitest'

const drive = vi.hoisted(() => ({
  asked: [] as string[],
  answer: (() => undefined) as (result: unknown) => void
}))
vi.mock('../../../src/main/services/drive/drive-files', () => ({
  onDrive: ({ task }: { task: string }, ...paths: string[]) => {
    drive.asked.push(`${task} ${paths.at(-1)}`)
    return new Promise((resolve) => (drive.answer = resolve))
  }
}))

import { isAnyThreadStuck } from '../../../src/main/services/drive/stuck-threads'
import { ExportWorkerClient } from '../../../src/main/workers/export-worker-client'

beforeEach(() => {
  drive.asked = []
})

it('is cancelled at once while the drive does not answer, and removes what comes late', async () => {
  const client = new ExportWorkerClient('/no/worker')
  const outcomes: string[] = []
  client.startCohort({
    dbPath: '/local/a.db',
    params: {},
    filters: {},
    outputFilePath: '/drive/out.xlsx',
    tempFilePath: '/drive/out.part',
    onProgress: () => undefined,
    onComplete: () => outcomes.push('complete'),
    onError: (error) => outcomes.push(error),
    onCancelled: () => outcomes.push('cancelled')
  })
  expect(client.isRunning).toBe(true)
  expect(drive.asked).toEqual(['reserveExportFile /drive/out.part'])

  await client.cancel()
  expect(outcomes).toEqual(['cancelled'])
  expect(client.isRunning).toBe(false)

  drive.answer({ dev: 1, ino: 2 })
  await vi.waitFor(() => expect(drive.asked).toContain('removeFile /drive/out.part'))
  expect(isAnyThreadStuck()).toBe(true)
  drive.answer(undefined)
  await vi.waitFor(() => expect(isAnyThreadStuck()).toBe(false))
  expect(outcomes).toEqual(['cancelled'])
})
