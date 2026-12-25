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

const FILE_DELETION: RunningWork = {
  name: 'the deletion of a database file',
  atQuit: 'the file may stay.'
}

/** Deletions of database files, each until it is over. */
export const fileDeletions = new Set<unknown>()

export function describeRunningWork(workers: readonly string[] = []): RunningWork[] {
  const jobs = jobRunner.list({ status: 'running' }).map(({ kind }) => JOBS[kind])
  return [...new Set([...jobs, ...workers.map((name) => WORKERS[name] ?? { name })])]
}

export interface LostWork extends Required<RunningWork> {
  /** Which jobs that are, to tell them from others of the same name. */
  parts: unknown[]
}

/** What the end of the app would cut off now, and what does not go on by itself. */
export function describeWorkLostAtQuit(keyChange: object | null): LostWork[] {
  const running: Array<[RunningWork, unknown]> = jobRunner
    .list({ status: 'running' })
    .map(({ kind, id }) => [JOBS[kind], id])
  for (const deletion of fileDeletions) running.unshift([FILE_DELETION, deletion])
  if (keyChange !== null) running.unshift([KEY_CHANGE, keyChange])
  const lost = new Map<string, LostWork>()
  for (const [{ name, atQuit }, part] of running) {
    if (atQuit === undefined) continue
    lost.set(name, { name, atQuit, parts: [...(lost.get(name)?.parts ?? []), part] })
  }
  return [...lost.values()]
}
