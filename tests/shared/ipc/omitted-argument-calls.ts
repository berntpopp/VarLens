/**
 * One call of every `window.api` method that has optional arguments, with all
 * of them left out. A new optional argument without an entry is a type error.
 * tests/web-gate/omitted-arguments.test.ts sends them to the web dispatcher.
 */
import type { WindowAPI } from '../../../src/shared/types/api'

type HasOptionalArgument<F> = F extends (...args: infer A) => unknown
  ? undefined extends A[number]
    ? true
    : false
  : false

type OptionalArgumentMethod = {
  [D in keyof WindowAPI & string]: {
    [M in keyof WindowAPI[D] & string]: HasOptionalArgument<WindowAPI[D][M]> extends true
      ? `${D}.${M}`
      : never
  }[keyof WindowAPI[D] & string]
}[keyof WindowAPI & string]

const COORDINATES = ['1', 100, 'A', 'T']

/** The arguments as the web client puts them into the request; null: no request is made. */
export const OMITTED_ARGUMENT_CALLS = {
  'variants.query': [7, {}, undefined, undefined, undefined, undefined, undefined, undefined],
  'variants.search': [7, 'BRCA1', undefined],
  'variants.geneSymbols': [7, 'BRC', undefined],
  // The web client adds the run id behind the optional arguments.
  'import.start': ['UPLOAD', 'Case', undefined, 'run-import'],
  'import.startMultiFile': [
    'Case',
    [{ filePath: 'UPLOAD', variantType: 'snv', caller: null, annotationFormat: null }],
    undefined,
    undefined,
    'run-multi'
  ],
  // Downloads: one object, not positional arguments.
  'export.variants': null,
  'export.cohort': null,
  // Its one argument is not optional, only untyped.
  'cohort.runAssociation': null,
  // Desktop only.
  'database.open': null,
  'database.create': null,
  'database.viewsReplaced': null,
  'batchImport.checkDuplicates': [['UPLOAD'], undefined, undefined],
  'batchImport.start': [['UPLOAD'], 'skip', undefined, 'run-batch', undefined, undefined],
  'batchImport.extractZip': ['ZIP', undefined],
  'annotations.batchGet': [null, [{ chr: '1', pos: 100, ref: 'A', alt: 'T' }], undefined],
  'vep.fetch': [...COORDINATES, undefined],
  'hpo.search': ['seizure', undefined],
  'myvariant.fetch': [...COORDINATES, undefined],
  'spliceai.fetch': [...COORDINATES, undefined],
  'caseMetadata.createCohort': ['Trios', undefined],
  'caseMetadata.assignHpoTerm': [7, 'HP:0001250', 'Seizure', undefined],
  'geneLists.create': ['Epilepsy genes', undefined],
  'auth.createUser': ['analyst2', 'Analyst', 'a-temporary-password-2026', undefined],
  'panels.activate': [7, 9, undefined],
  'panels.autocomplete': ['BRC', undefined],
  'gnomad.getVariants': ['BRCA1', undefined],
  'gnomad.getClinVarVariants': ['BRCA1', undefined],
  'jobs.list': [undefined]
} satisfies Record<OptionalArgumentMethod, unknown[] | null>
