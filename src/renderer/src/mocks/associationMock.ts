import type { AssociationAPI } from '../../../shared/types/association-api'

export const mockAssociationApi: AssociationAPI = {
  runAssociation: async () => ({
    results: [],
    warnings: [],
    non_autosomal_variants: 0,
    elapsed_ms: 0,
    primary_test: 'fisher'
  }),
  cancelAssociation: async () => {},
  onAssociationProgress: () => () => {},
  resumeAssociation: async () => null
}
