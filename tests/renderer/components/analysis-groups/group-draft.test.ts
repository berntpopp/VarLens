import { beforeEach, describe, expect, it } from 'vitest'

import {
  saveGroupDraft,
  type GroupDraft
} from '../../../../src/renderer/src/components/analysis-groups/group-draft'
import type { WindowAPI } from '../../../../src/shared/types/api'
import { createMockApi } from '../../../utils/mock-api'

const kid = { caseId: 11, role: 'proband', affectedStatus: 'affected', individualId: null } as const
const dad = { caseId: 12, role: 'other', affectedStatus: 'unknown', individualId: null } as const

describe('saveGroupDraft', () => {
  let api: ReturnType<typeof createMockApi>
  beforeEach(() => {
    api = createMockApi()
  })

  it('deletes a newly created group when its members cannot be stored, unless others filled it', async () => {
    api.analysisGroups.create.mockResolvedValue({ id: 9 })
    api.analysisGroups.update.mockRejectedValueOnce(new Error('boom'))
    const draft: GroupDraft = { id: null, name: 'F', groupType: 'family', members: [kid, dad] }

    await expect(saveGroupDraft(api as unknown as WindowAPI, draft, {})).rejects.toThrow('boom')
    expect(api.analysisGroups.delete).toHaveBeenCalledExactlyOnceWith(9, {
      members: [[], [kid, dad]]
    })
  })

  it('leaves the rest to the database when an edit fails: it stores all of it or nothing', async () => {
    const draft: GroupDraft = { id: 5, name: ' T ', groupType: 'family', members: [kid, dad] }
    api.analysisGroups.update.mockRejectedValueOnce(new Error('boom'))
    const expected = { name: ['S'], members: [[kid]] }

    await expect(saveGroupDraft(api as unknown as WindowAPI, draft, expected)).rejects.toThrow(
      'boom'
    )
    expect(api.analysisGroups.update.mock.calls).toEqual([
      [5, { name: 'T', members: [kid, dad] }, expected]
    ])
    expect(api.analysisGroups.delete).not.toHaveBeenCalled()
  })
})
