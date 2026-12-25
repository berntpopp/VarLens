/** What the user reads about work that is still running. */
import type { JobKind } from '../../../shared/types/jobs'
import { jobRunner } from './runner'

export interface RunningWork {
  /** Within a sentence, with its article. */
  name: string
  /** What becomes of it when the app ends now, after a comma; missing: it goes on another time. */
  atQuit?: string
}

const IMPORT: RunningWork = {
  name: 'an import',
  atQuit: 'it is cancelled: files that are done stay, the one it is at is not imported.'
}
const COHORT_UPDATE: RunningWork = { name: 'an update of the cohort overview' }

const JOBS: Record<JobKind, RunningWork> = {
  import_single: IMPORT,
  import_batch: IMPORT,
  cohort_rebuild: COHORT_UPDATE,
  association: {
    name: 'an association analysis',
    atQuit: 'it ends without a result.'
  },
  export: { name: 'an export', atQuit: 'its file is not written.' },
  case_delete: {
    name: 'a deletion of cases',
    atQuit: 'it stops: cases that are not deleted yet stay in the database.'
  }
}

/** Workers outside the JobRunner by their label, see `trackDatabaseWorker`. */
const WORKERS: Partial<Record<string, RunningWork>> = {
  'cohort summary rebuild': COHORT_UPDATE,
  'database encryption migration': { name: 'the encryption of the database' },
  'interrupted import recovery': { name: 'the removal of an interrupted import' },
  'multi-file import append': IMPORT
}

const KEY_CHANGE: RunningWork = {
  name: 'an encryption or password change of the database',
  atQuit:
    'it is done completely or not at all. If the new password does not open the database ' +
    'next time, use the old one.'
}

export function describeRunningWork(workers: readonly string[] = []): RunningWork[] {
  const jobs = jobRunner.list({ status: 'running' }).map(({ kind }) => JOBS[kind])
  return [...new Set([...jobs, ...workers.map((name) => WORKERS[name] ?? { name })])]
}

/** What the end of the app would cut off now, and what does not go on by itself. */
export function describeWorkLostAtQuit(isChangingKey: boolean): Array<Required<RunningWork>> {
  const work = [...(isChangingKey ? [KEY_CHANGE] : []), ...describeRunningWork()]
  return work.filter((one): one is Required<RunningWork> => one.atQuit !== undefined)
}
