import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { caseRow, globalRow } from '../../../src/renderer/src/composables/annotation-cache'
import { useAnnotationDialogs } from '../../../src/renderer/src/composables/useAnnotationDialogs'
import { cacheAnnotation } from '../helpers/annotation-database'

const VARIANT = { id: 11, chr: 'chr1', pos: 100, ref: 'A', alt: 'G' }
const build = (): string => 'GRCh38'

function setup(saved: boolean) {
  const annotations = {
    upsertGlobalComment: vi.fn(async () => saved),
    upsertPerCaseComment: vi.fn(async () => saved)
  }
  const dialogs = useAnnotationDialogs(ref(1), annotations as never, ref('case'), build)
  dialogs.openCommentDialog(VARIANT as never)
  return dialogs
}

const CHANGED = {
  globalComment: 'note',
  perCaseComment: 'note',
  globalChanged: true,
  perCaseChanged: true,
  globalSeen: new Set<string | null>(),
  perCaseSeen: new Set([null])
}

describe('useAnnotationDialogs comment save', () => {
  it('closes the dialog once the comment is saved', async () => {
    const dialogs = setup(true)
    await dialogs.handleCommentSave(CHANGED)
    expect(dialogs.commentDialogOpen.value).toBe(false)
  })

  // #486: closing would discard the typed comment of a write that never landed.
  it('keeps the dialog open when the save failed', async () => {
    const dialogs = setup(false)
    await dialogs.handleCommentSave(CHANGED)
    expect(dialogs.commentDialogOpen.value).toBe(true)
  })

  it('never closes as if saved when no case can take the comment', async () => {
    const upsertPerCaseComment = vi.fn(async () => true)
    const dialogs = useAnnotationDialogs(
      ref(1),
      { upsertPerCaseComment } as never,
      ref('all'),
      build
    )
    dialogs.openCommentDialog(VARIANT as never)
    await dialogs.handleCommentSave({ ...CHANGED, globalChanged: false })

    expect(upsertPerCaseComment).not.toHaveBeenCalled()
    expect(dialogs.commentDialogOpen.value).toBe(true)
  })

  describe('while a save is on its way', () => {
    function heldSave() {
      const answers: Array<(saved: boolean) => void> = []
      const held = () => new Promise<boolean>((resolve) => answers.push(resolve))
      const caseId = ref<number | null>(1)
      const annotations = { upsertGlobalComment: vi.fn(held), upsertPerCaseComment: vi.fn(held) }
      const dialogs = useAnnotationDialogs(caseId, annotations as never, ref('case'), build)
      dialogs.openCommentDialog(VARIANT as never)
      return { answers, caseId, annotations, dialogs }
    }

    it('sends both comments at once, for the case that is open then', async () => {
      const { answers, caseId, annotations, dialogs } = heldSave()
      const saving = dialogs.handleCommentSave(CHANGED)
      caseId.value = 2

      expect(annotations.upsertGlobalComment).toHaveBeenCalledTimes(1)
      expect(annotations.upsertPerCaseComment.mock.calls).toEqual([
        [1, 11, 'chr1', 100, 'A', 'G', 'note', CHANGED.perCaseSeen]
      ])
      answers.forEach((answer) => answer(true))
      await saving
    })

    it.each([
      ['another row', { ...VARIANT, id: 12, pos: 200 }],
      ['the same row again', VARIANT]
    ])('does not close the dialog opened since for %s', async (_name, next) => {
      const { answers, dialogs } = heldSave()
      const saving = dialogs.handleCommentSave({ ...CHANGED, globalChanged: false })
      dialogs.commentDialogOpen.value = false // Cancel
      dialogs.openCommentDialog(next as never)
      answers.forEach((answer) => answer(true))
      await saving

      expect(dialogs.commentDialogOpen.value).toBe(true)
    })
  })
})

describe('useAnnotationDialogs hasAcmgEvidence', () => {
  const EVIDENCE = '{"pathogenic":["PM2","PP3"]}'
  function withEvidence(scope: 'case' | 'all', perCase: string | null, global: string | null) {
    cacheAnnotation(caseRow(1, VARIANT.id, VARIANT), { acmg_evidence: perCase })
    cacheAnnotation(globalRow('GRCh38', VARIANT)!, { acmg_evidence: global })
    return useAnnotationDialogs(ref(1), {} as never, ref(scope), build)
  }

  it.each([
    ['case', EVIDENCE, null, true],
    ['case', null, EVIDENCE, false],
    ['all', null, EVIDENCE, true],
    ['all', EVIDENCE, null, false],
    ['case', '{"pathogenic":[],"benign":[]}', null, false],
    ['case', '{"notes":"segregates"}', null, false]
  ] as const)('scope %s (per-case %s, global %s) -> %s', (scope, perCase, global, expected) => {
    expect(withEvidence(scope, perCase, global).hasAcmgEvidence(VARIANT as never)).toBe(expected)
  })
})
