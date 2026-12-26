/**
 * One call of every `window.api` method that has optional arguments, with all
 * of them left out. A new optional argument without an entry is a type error.
 * tests/web-gate/omitted-arguments.test.ts sends them to the web dispatcher.
 */
import type { WindowAPI } from '../../../src/shared/types/api'
import { WINDOW_API_SAMPLE_ARGS as SAMPLES } from '../types/window-api-sample-args'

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

/** A save without the values the user has seen, its last argument. */
const unguarded = (args: readonly unknown[]): unknown[] => [...args.slice(0, -1), undefined]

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
  'caseMetadata.assignHpoTerm': [7, 'HP:0001250', 'Seizure', undefined, undefined],
  'geneLists.create': ['Epilepsy genes', undefined],
  'auth.createUser': ['analyst2', 'Analyst', 'a-temporary-password-2026', undefined],
  'panels.activate': [7, 9, undefined],
  'panels.autocomplete': ['BRC', undefined],
  'gnomad.getVariants': ['BRCA1', undefined],
  'gnomad.getClinVarVariants': ['BRCA1', undefined],
  'jobs.list': [undefined],
  'annotations.upsertGlobal': unguarded(SAMPLES.annotations.upsertGlobal),
  'annotations.upsertPerCase': unguarded(SAMPLES.annotations.upsertPerCase),
  'annotations.batchUpsertPerCase': unguarded(SAMPLES.annotations.batchUpsertPerCase),
  'caseMetadata.upsert': unguarded(SAMPLES.caseMetadata.upsert),
  'caseMetadata.updateCohort': unguarded(SAMPLES.caseMetadata.updateCohort),
  'caseMetadata.deleteCohort': unguarded(SAMPLES.caseMetadata.deleteCohort),
  'caseMetadata.setCohorts': unguarded(SAMPLES.caseMetadata.setCohorts),
  'caseMetadata.removeHpoTerm': unguarded(SAMPLES.caseMetadata.removeHpoTerm),
  'caseMetadata.upsertDataInfo': unguarded(SAMPLES.caseMetadata.upsertDataInfo),
  'caseMetadata.upsertExternalId': unguarded(SAMPLES.caseMetadata.upsertExternalId),
  'caseMetadata.deleteExternalId': unguarded(SAMPLES.caseMetadata.deleteExternalId),
  'caseComments.update': unguarded(SAMPLES.caseComments.update),
  'caseComments.delete': unguarded(SAMPLES.caseComments.delete),
  'caseMetrics.upsert': unguarded(SAMPLES.caseMetrics.upsert),
  'caseMetrics.delete': unguarded(SAMPLES.caseMetrics.delete),
  'transcripts.switch': unguarded(SAMPLES.transcripts.switch),
  'transcripts.insertAndSwitch': unguarded(SAMPLES.transcripts.insertAndSwitch),
  'tags.update': unguarded(SAMPLES.tags.update),
  'tags.delete': unguarded(SAMPLES.tags.delete),
  'tags.setVariantTags': unguarded(SAMPLES.tags.setVariantTags),
  'geneLists.delete': unguarded(SAMPLES.geneLists.delete),
  'geneLists.setGenes': unguarded(SAMPLES.geneLists.setGenes),
  'presets.update': unguarded(SAMPLES.presets.update),
  'presets.delete': unguarded(SAMPLES.presets.delete),
  'panels.update': unguarded(SAMPLES.panels.update),
  'panels.delete': unguarded(SAMPLES.panels.delete),
  'panels.setGenes': unguarded(SAMPLES.panels.setGenes),
  'analysisGroups.update': unguarded(SAMPLES.analysisGroups.update),
  'analysisGroups.delete': unguarded(SAMPLES.analysisGroups.delete)
} satisfies Record<OptionalArgumentMethod, unknown[] | null>
