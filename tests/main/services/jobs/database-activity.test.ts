import { describe, expect, it } from 'vitest'
import { toSerializableError } from '../../../../src/main/ipc/serializable-error'
import { spawnRebuildWorker } from '../../../../src/main/ipc/handlers/cohort-logic'
import {
  assertNoActiveDatabaseWork,
  giveUpDatabaseWork,
  listActiveDatabaseWork,
  trackDatabaseWorker
} from '../../../../src/main/services/jobs/database-activity'
import { isAnyThreadStuck } from '../../../../src/main/services/drive/stuck-threads'
import { jobRunner } from '../../../../src/main/services/jobs/runner'

function pending(): { promise: Promise<void>; release: () => void; fail: (e: Error) => void } {
  let release: () => void = () => undefined
  let fail: (e: Error) => void = () => undefined
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve
    fail = reject
  })
  return { promise, release, fail }
}

describe('database activity', () => {
  it('reports nothing when the database is idle', () => {
    expect(listActiveDatabaseWork()).toEqual([])
  })

  it('reports running JobRunner jobs until they settle', async () => {
    const gate = pending()
    const job = jobRunner.enqueue('import_single', {}, () => gate.promise)

    expect(listActiveDatabaseWork()).toEqual(['import single'])

    gate.release()
    await job.result
    expect(listActiveDatabaseWork()).toEqual([])
  })

  it('keeps a label active until every worker registered under it has settled', async () => {
    const first = pending()
    const second = pending()
    const a = trackDatabaseWorker('rebuild', first.promise)
    const b = trackDatabaseWorker('rebuild', second.promise)

    first.release()
    await a
    expect(listActiveDatabaseWork()).toEqual(['rebuild'])

    second.fail(new Error('worker crashed'))
    await expect(b).rejects.toThrow('worker crashed')
    expect(listActiveDatabaseWork()).toEqual([])
  })

  it('refuses other steps with the names of what is running, as the user reads them', async () => {
    const [importing, rebuilding] = [pending(), pending()]
    const job = jobRunner.enqueue('import_batch', {}, () => importing.promise)
    void trackDatabaseWorker('cohort summary rebuild', rebuilding.promise)

    const refusal = ((): unknown => {
      try {
        return assertNoActiveDatabaseWork('open another database')
      } catch (error) {
        return toSerializableError(error)
      }
    })()
    expect(refusal).toMatchObject({
      code: 'CONFLICT',
      userMessage:
        'VarLens cannot open another database yet. Still running: an import, an update of the ' +
        'cohort overview. Wait until that is finished and try again.'
    })
    importing.release()
    rebuilding.release()
    await job.result
  })

  it('can be given up: nobody waits for it, but its threads are known to be left', async () => {
    const [hungJob, hungWorker] = [pending(), pending()]
    const job = jobRunner.enqueue('case_delete', {}, () => hungJob.promise)
    void trackDatabaseWorker('rebuild', hungWorker.promise)

    const isTold = expect(job.result).rejects.toThrow('the drive is lost')
    await giveUpDatabaseWork(new Error('the drive is lost'))
    // Whoever gave it up goes on at once, with another database.
    expect(() => assertNoActiveDatabaseWork('switch database')).not.toThrow()
    await isTold
    expect(isAnyThreadStuck()).toBe(true)
    const next = jobRunner.enqueue('case_delete', {}, async () => 'done')
    await expect(next.result).resolves.toBe('done')

    hungJob.release()
    hungWorker.release()
    await new Promise((done) => setImmediate(done))
    expect(isAnyThreadStuck()).toBe(false)
  })

  it('counts the cohort-summary rebuild worker, which runs outside the JobRunner', async () => {
    // No bundled worker exists under Vitest, so the spawn fails — after it was
    // registered, and it must be released again.
    const rebuild = spawnRebuildWorker('/nonexistent/varlens.db')

    expect(listActiveDatabaseWork()).toEqual(['cohort summary rebuild'])

    await expect(rebuild).rejects.toThrow()
    expect(listActiveDatabaseWork()).toEqual([])
  })
})
