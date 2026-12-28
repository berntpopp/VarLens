/**
 * One full, valid argument list per `window.api` method.
 *
 * The type makes the table complete: a new method, or a new optional
 * parameter on an existing one, is a compile error in
 * `npm run typecheck:contracts` until it is listed here, and the runtime tests
 * then prove that the assembled preload forwards it
 * (`tests/shared/ipc/window-api-forwarding.test.ts`) and that the main-process
 * handler accepts what the preload sends
 * (`tests/main/ipc/preload-handler-round-trip.test.ts`).
 */
import type { WindowAPI } from '../../../src/shared/types/api'

type AllArgs<F> = F extends (...args: infer P) => unknown ? Required<P> : never

export type WindowApiSampleArgs = {
  [D in keyof WindowAPI]: { [M in keyof WindowAPI[D]]: AllArgs<WindowAPI[D][M]> }
}

/** Rows the round-trip test seeds first, so that ids below point at something. */
export const CASE_ID = 1
export const VARIANT_ID = 1

const BUILD = 'GRCh38'
const VARIANT = ['chr17', 7676154, 'G', 'C'] as const
const noop = (): void => undefined

const postgresProfile = {
  name: 'lab',
  host: 'localhost',
  port: 5432,
  database: 'varlens',
  username: 'reader',
  schema: 'public',
  sslMode: 'disable' as const,
  poolMax: 5,
  connectionTimeoutMillis: 1000,
  statementTimeoutMs: 1000,
  lockTimeoutMs: 1000,
  idleInTransactionSessionTimeoutMs: 1000,
  secrets: { password: 'not-a-real-password' }
}

export const WINDOW_API_SAMPLE_ARGS: WindowApiSampleArgs = {
  cases: {
    list: [],
    query: [{ limit: 10, offset: 0 }],
    delete: [901],
    deleteAll: [],
    deleteBatch: [[901]],
    startDelete: [{ mode: 'ids', ids: [901] }],
    availableBuilds: [],
    buildReviews: [],
    resolveBuildReviews: [[{ caseId: CASE_ID, build: BUILD }]]
  },
  variants: {
    query: [
      CASE_ID,
      { gene_symbol: 'TP53' },
      0,
      25,
      [{ key: 'pos', order: 'asc' }],
      true,
      false,
      'c'
    ],
    getFilterOptions: [CASE_ID],
    search: [CASE_ID, 'TP53', 5],
    geneSymbols: [CASE_ID, 'TP', 5],
    typeCounts: [CASE_ID],
    columnMeta: [{ caseId: CASE_ID, columnKey: 'consequence' }],
    typesPresent: [{ caseId: CASE_ID }],
    shortlist: [{ caseId: CASE_ID, presetId: 1 }],
    onAnnotationChanged: [noop]
  },
  import: {
    selectFile: [],
    selectFiles: [],
    selectBedFile: [],
    enrollDroppedFiles: [[]],
    start: ['/data/a.vcf', 'case a', { genomeBuild: BUILD }],
    startMultiFile: [
      'case a',
      [{ filePath: '/data/a.vcf', variantType: 'snv', caller: null, annotationFormat: null }],
      { genomeBuild: BUILD },
      { passOnly: true }
    ],
    vcfPreview: ['/data/a.vcf'],
    jsonPreview: ['/data/a.json'],
    vcfMultiPreview: [['/data/a.vcf']],
    cancel: [],
    onProgress: [noop]
  },
  system: {
    getVersion: [],
    getCpuCount: [],
    setWorkerThreads: [2],
    getCapabilities: []
  },
  export: {
    variants: [CASE_ID, { gene_symbol: 'TP53' }, 'case a', { format: 'csv' }],
    cohort: [{ gene_symbol: 'TP53' }, { format: 'csv' }],
    revealInFolder: ['/data/export.xlsx'],
    cancel: [],
    onProgress: [noop]
  },
  shell: {
    openExternal: ['https://www.ensembl.org/'],
    updateDomains: [['example.org']]
  },
  database: {
    selectFile: [],
    selectSaveLocation: ['lab.db'],
    open: ['/data/lab.db', 'pw'],
    create: ['/data/new.db', 'pw', 'setup passphrase'],
    rekey: ['new-pw-123'],
    migrateToEncrypted: [{ consent: false }],
    finishWrites: [],
    viewsReplaced: ['session-1', false],
    cancelSwitch: [],
    onDriveState: [noop],
    onQuit: [async () => undefined],
    deletePlaintextBackup: ['/data/lab.db.bak'],
    setRecoveryPassphrase: ['recovery passphrase'],
    info: [],
    capabilities: [],
    postgresDiagnostics: [],
    postgresProfilesList: [],
    postgresProfileSave: [postgresProfile],
    postgresProfileRemove: ['profile-1'],
    postgresProfileTest: [postgresProfile],
    postgresProfileOpen: ['profile-1'],
    recentList: [],
    getOverview: [],
    removeRecent: ['/data/lab.db'],
    deleteFile: ['/data/lab.db'],
    showInFolder: ['/data/lab.db']
  },
  batchImport: {
    selectFiles: [],
    selectFolder: [],
    checkDuplicates: [['/data/a.vcf'], '.vcf', true],
    start: [['/data/a.vcf'], 'skip', '.vcf', 'run-1', BUILD, { fieldProfile: undefined }],
    cancel: [],
    onProgress: [noop],
    onComplete: [noop],
    onFileComplete: [noop],
    selectZip: [],
    testZipPassword: ['/data/a.zip', 'pw'],
    extractZip: ['/data/a.zip', 'pw'],
    cleanupZipTemp: ['extraction-1']
  },
  cohort: {
    getVariants: [{ limit: 10, offset: 0 }],
    getSummary: [],
    getCarriers: [
      { chr: 'chr17', pos: 7676154, ref: 'G', alt: 'C', variant_type: 'snv', genome_build: BUILD }
    ],
    getGeneBurden: [],
    getColumnMeta: [],
    getSummaryStatus: [],
    onSummaryRebuilt: [noop],
    runAssociation: [
      {
        groupA_ids: [1],
        groupB_ids: [2],
        primary_test: 'fisher',
        weight_scheme: 'uniform',
        covariates: [],
        filters: {},
        max_threads: 1
      }
    ],
    cancelAssociation: [],
    onAssociationProgress: [noop],
    resumeAssociation: [noop]
  },
  annotations: {
    getGlobal: [...VARIANT, BUILD],
    upsertGlobal: [...VARIANT, { global_comment: 'note' }, BUILD, { global_comment: [null] }],
    getPerCase: [CASE_ID, VARIANT_ID],
    upsertPerCase: [CASE_ID, VARIANT_ID, { starred: true }, { starred: [false] }],
    batchUpsertPerCase: [
      CASE_ID,
      [VARIANT_ID],
      { starred: true },
      { [VARIANT_ID]: { starred: [false, true] } }
    ],
    getForVariant: [CASE_ID, ...VARIANT],
    batchGet: [null, [{ chr: 'chr17', pos: 7676154, ref: 'G', alt: 'C' }], BUILD]
  },
  vep: {
    fetch: [...VARIANT, BUILD],
    cancel: [],
    clearCache: [],
    getCacheStats: []
  },
  hpo: { search: ['seizure', 5], clearCache: [] },
  myvariant: { fetch: [...VARIANT, BUILD] },
  spliceai: { fetch: [...VARIANT, BUILD] },
  caseMetadata: {
    get: [CASE_ID],
    upsert: [CASE_ID, { sex: 'female' }, { sex: [null] }],
    listCohorts: [],
    createCohort: ['cohort a', 'description'],
    updateCohort: [1, { name: 'cohort b' }, { name: ['cohort a'] }],
    deleteCohort: [901, { name: ['cohort c'] }],
    assignCohort: [CASE_ID, 1],
    removeCohort: [CASE_ID, 1],
    setCohorts: [CASE_ID, [1], { cohortIds: [[]] }],
    assignHpoTerm: [CASE_ID, 'HP:0001250', 'Seizure', { key: true }, { status: [null] }],
    removeHpoTerm: [CASE_ID, 'HP:0001250', { status: ['key'] }],
    getDataInfo: [CASE_ID],
    upsertDataInfo: [CASE_ID, {}, { platform: [null] }],
    listExternalIds: [CASE_ID],
    upsertExternalId: [CASE_ID, 'lab', 'X1', { id_value: [null] }],
    deleteExternalId: [CASE_ID, 'lab', { id_value: ['X1'] }],
    distinctHpoTerms: [],
    distinctPlatforms: [],
    distinctExternalIdTypes: [],
    getFullMetadata: [CASE_ID],
    onChanged: [noop]
  },
  caseComments: {
    list: [CASE_ID],
    create: [CASE_ID, 'Interpretation', 'text'],
    update: [1, 'other text', { content: ['text'] }],
    delete: [1, { content: ['other text'] }]
  },
  caseMetrics: {
    listDefinitions: [],
    createDefinition: ['depth', 'numeric', 'x', 'qc'],
    listForCase: [CASE_ID],
    upsert: [CASE_ID, 1, { numeric_value: 3 }, { numeric_value: [null] }],
    delete: [CASE_ID, 1, { numeric_value: [3] }]
  },
  transcripts: {
    list: [VARIANT_ID],
    switch: [VARIANT_ID, 'ENST00000269305', { transcript: ['ENST00000269305'] }],
    insertAndSwitch: [
      VARIANT_ID,
      {
        transcript_id: 'ENST00000269305',
        gene_symbol: 'TP53',
        consequence: 'MODERATE',
        func: 'missense_variant',
        cdna: 'c.215C>G',
        aa_change: 'p.Pro72Arg',
        hpo_sim_score: null,
        moi: null,
        is_selected: 0
      },
      { transcript: ['ENST00000269305'] }
    ]
  },
  tags: {
    list: [],
    create: ['tag a', '#ff0000'],
    update: [1, { name: 'tag b' }, { name: ['tag a'] }],
    delete: [901, { name: ['tag c'] }],
    getUsageCount: [1],
    getVariantTags: [CASE_ID, VARIANT_ID],
    assignVariantTag: [CASE_ID, VARIANT_ID, 1],
    removeVariantTag: [CASE_ID, VARIANT_ID, 1],
    setVariantTags: [CASE_ID, VARIANT_ID, [1], { tagIds: [[]] }]
  },
  logs: { onMessage: [noop] },
  geneLists: {
    list: [],
    create: ['list a', 'description'],
    delete: [901, { genes: [['TP53']] }],
    getGenes: [1],
    setGenes: [1, ['TP53'], { genes: [[]] }]
  },
  regionFiles: {
    list: [],
    create: ['regions a', 'description'],
    delete: [901],
    importBed: [1, '/data/a.bed']
  },
  updater: {
    checkForUpdate: [],
    downloadUpdate: [],
    installUpdate: [],
    getStatus: [],
    onStatusChange: [noop]
  },
  audit: {
    getByEntity: ['case:1'],
    query: [{ limit: 5, offset: 0 }]
  },
  auth: {
    login: ['ana', 'password-1'],
    logout: [],
    currentUser: [],
    isAccountsEnabled: [],
    createUser: ['ana', 'Ana', 'Temporary-pass-1', 'viewer'],
    listUsers: [],
    deactivateUser: ['ana'],
    reactivateUser: ['ana'],
    setRole: ['ana', 'viewer'],
    resetPassword: ['ana', 'Temporary-pass-2'],
    changePassword: ['password-1', 'Temporary-pass-3'],
    desktopStatus: [],
    desktopSignIn: [],
    desktopCancelSignIn: [],
    desktopLock: []
  },
  presets: {
    list: [],
    create: [{ name: 'preset a', filterJson: {} }],
    update: [1, { name: 'preset b' }, { name: ['preset a'], filterJson: [{}] }],
    delete: [901, { name: ['preset c'] }],
    reorder: [[{ id: 1, sortOrder: 2 }]]
  },
  panels: {
    list: [],
    get: [1],
    create: [{ name: 'panel a', source: 'manual' }],
    update: [{ id: 1, name: 'panel b' }, { name: ['panel a'] }],
    delete: [901, { updated_at: [1] }],
    duplicate: [1, 'panel c'],
    setGenes: [1, [{ hgncId: 'HGNC:11998', symbol: 'TP53' }], { genes: [[]] }],
    getGenes: [1],
    activate: [CASE_ID, 1, 100],
    deactivate: [CASE_ID, 1],
    activeForCase: [CASE_ID],
    resolutionStatus: [{ panelIds: [1], caseId: CASE_ID }],
    validateSymbols: [['TP53']],
    autocomplete: ['TP5', 5],
    searchPanelApp: ['kidney', 'uk'],
    importPanelApp: [{ panelId: 1, region: 'uk', confidenceThreshold: 'green', name: 'panel d' }],
    generateStringDb: [
      { seedGenes: ['TP53'], requiredScore: 700, networkType: 'functional', name: 'panel e' }
    ],
    exportBed: [1, BUILD, 50]
  },
  geneRef: { info: [], assemblies: [], update: [] },
  analysisGroups: {
    list: [],
    get: [1],
    create: [{ name: 'trio', groupType: 'family', description: 'description' }],
    update: [1, { name: 'trio b' }, { name: ['trio'] }],
    delete: [901, { updated_at: [1] }],
    addMember: [{ groupId: 1, caseId: CASE_ID, role: 'proband', affectedStatus: 'affected' }],
    removeMember: [1, CASE_ID],
    getForCase: [CASE_ID]
  },
  protein: {
    getMapping: ['TP53'],
    getDomains: ['P04637'],
    getStructure: ['P04637'],
    getGeneStructure: ['TP53']
  },
  gnomad: {
    getVariants: ['TP53', 'gnomad_r4'],
    getClinVarVariants: ['TP53', 'gnomad_r4']
  },
  perf: { reportInteractive: [], getSnapshot: [], resetSnapshot: [], isEnabled: [] },
  debug: { queryCountersGet: [], queryCountersReset: [] },
  jobs: {
    list: [{ kind: 'case_delete', status: 'running' }],
    get: ['job-1'],
    progress: ['job-1'],
    cancel: ['job-1'],
    onChanged: [noop]
  },
  referenceServices: { status: [], setPolicy: [{ vep: true }] },
  hpoData: { status: [], update: [], explainGene: [CASE_ID, 'TP53'] }
}
