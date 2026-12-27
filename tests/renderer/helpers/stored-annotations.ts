/**
 * A tiny annotation store behind the mocked `window.api`: loads can be held
 * back or made to fail, writes merge the sent fields like the real backends.
 */
import { vi } from 'vitest'
import {
  mergedOverrideReasonMissing,
  OVERRIDE_REASON_REQUIRED,
  overrideReasonMissing
} from '../../../src/shared/acmg/acmg-evidence'
import { createMockApi } from '../../utils/mock-api'

export const LOCUS = { chr: '1', pos: 5, ref: 'A', alt: 'G' } as const
export const CASE_ID = 7
export const VARIANT_ID = 42
export const STORED_EVIDENCE = JSON.stringify({
  pathogenic: [
    { code: 'PVS1', strength: 'very_strong', source: 'manual', confirmed: true },
    { code: 'PS1', strength: 'strong', source: 'manual', confirmed: true }
  ],
  benign: [],
  notes: 'stored notes'
})

type Row = Record<string, unknown>

export interface StoredAnnotations {
  global: Row
  perCase: Row
  /** How the next loads behave. */
  mode: 'ok' | 'held' | 'fail'
  /** Lets every held load finish. */
  release: () => void
  api: ReturnType<typeof createMockApi>
}

export function installStoredAnnotations(): StoredAnnotations {
  const base = {
    acmg_classification: 'Pathogenic',
    acmg_evidence: STORED_EVIDENCE,
    starred: 1,
    created_at: 1,
    updated_at: 1
  }
  let held: Array<() => void> = []
  const store: StoredAnnotations = {
    global: { id: 1, ...LOCUS, ...base, global_comment: 'stored global comment' },
    perCase: {
      id: 2,
      case_id: CASE_ID,
      variant_id: VARIANT_ID,
      ...base,
      per_case_comment: 'stored case comment'
    },
    mode: 'ok',
    release: () => {
      store.mode = 'ok'
      held.forEach((go) => go())
      held = []
    },
    api: createMockApi()
  }
  const reached = async (): Promise<void> => {
    if (store.mode === 'fail') throw new Error('database busy')
    if (store.mode === 'held') await new Promise<void>((resolve) => held.push(resolve))
  }
  /** The real rule, as the API boundary and the storage apply it (#567). */
  const accept = (updates: Row, row: Row): Row => {
    if (overrideReasonMissing(updates) || mergedOverrideReasonMissing(updates, row)) {
      throw new Error(OVERRIDE_REASON_REQUIRED)
    }
    return { ...row, ...updates }
  }
  const entry = (): Row => ({ global: { ...store.global }, perCase: { ...store.perCase } })
  Object.assign(store.api.annotations, {
    getGlobal: vi.fn(async () => (await reached(), { ...store.global })),
    getForVariant: vi.fn(async () => (await reached(), entry())),
    batchGet: vi.fn(async () => (await reached(), { '1:5:A:G': entry() })),
    upsertGlobal: vi.fn(async (_c: string, _p: number, _r: string, _a: string, updates: Row) => {
      store.global = accept(updates, store.global)
      return { ...store.global }
    }),
    upsertPerCase: vi.fn(async (_case: number, _variant: number, updates: Row) => {
      store.perCase = accept(updates, store.perCase)
      return { ...store.perCase }
    })
  })
  window.api = store.api as unknown as typeof window.api
  return store
}
