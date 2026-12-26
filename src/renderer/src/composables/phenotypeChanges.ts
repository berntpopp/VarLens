import { shallowRef } from 'vue'

export interface PhenotypeChange {
  /** Null: every case (HPO data was installed, or changes were missed). */
  caseId: number | null
  /** The HPO terms, or the sex, which CNV, STR and disease scores depend on. */
  input: 'hpo' | 'sex'
  /** By another user or tab: a list that is ordered by it stays as it is. */
  elsewhere: boolean
}

/**
 * Last change to an input of the scores (#600): a case's committed HPO terms
 * or sex, or newly installed HPO data. The shortlist refetches on it; a new
 * object per change so watchers always fire.
 */
export const phenotypeChange = shallowRef<PhenotypeChange | null>(null)

export function notifyPhenotypeChanged(
  caseId: number | null,
  input: PhenotypeChange['input'] = 'hpo',
  elsewhere = false
): void {
  phenotypeChange.value = { caseId, input, elsewhere }
}
