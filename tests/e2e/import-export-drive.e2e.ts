/**
 * Imports from and exports to a network drive that stops answering, see
 * helpers/hanging-drive.c. The database is on a drive that always answers.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import AdmZip from 'adm-zip'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  endApp,
  measureMain,
  quit,
  simulateDrive,
  type SimulatedDrive
} from './helpers/hanging-drive'
import { launchSeededApp, stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'

/** The longest that a click may wait for the main process, on a busy test machine. */
const FROZEN_MS = 1_500
/** By then an operation without a Cancel must have given up. */
const GIVEN_UP = { timeout: 30_000 }

const HEADER = '##fileformat=VCFv4.2\n##reference=GRCh38\n##contig=<ID=chr1,length=248956422>\n'
const vcf = (rows: number): string =>
  `${HEADER}##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">\n` +
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n' +
  Array.from({ length: rows }, (_, i) => `chr1\t${1000 + i}\t.\tA\tT\t50\tPASS\t.\tGT\t0/1\n`).join('')

interface Session extends SimulatedDrive {
  app: ElectronApplication
  page: Page
  /** Of the files on the drive, and one on the local disk. */
  paths: Record<'a' | 'b' | 'large' | 'json' | 'bed' | 'zip' | 'folder' | 'local', string>
}

async function withFilesOnDrive(run: (session: Session) => Promise<void>): Promise<void> {
  const drive = simulateDrive()
  const at = (name: string): string => join(drive.dir, 'drive', name)
  const paths = {
    a: at('a.vcf'),
    b: at('b.vcf'),
    large: at('large.vcf'),
    json: at('c.json'),
    bed: at('regions.bed'),
    zip: at('cases.zip'),
    folder: at('cases'),
    local: join(drive.dir, 'local', 'local.vcf')
  }
  for (const path of [paths.a, paths.b, paths.local]) writeFileSync(path, vcf(50))
  writeFileSync(paths.large, vcf(90_000))
  writeFileSync(paths.json, '{"metadata":{},"samples":{"S1":{"variants":[]},"S2":{}}}')
  writeFileSync(paths.bed, 'chr1\t900\t2000\n')
  mkdirSync(paths.folder)
  writeFileSync(join(paths.folder, 'd.vcf'), vcf(50))
  const zip = new AdmZip()
  zip.addFile('e.vcf', Buffer.from(vcf(50)))
  zip.writeZip(paths.zip)

  const app = await drive.launch(() => launchSeededApp('database'))
  try {
    const page = await app.firstWindow()
    for (const path of Object.values(paths)) {
      if (path === paths.folder) continue
      await stubOpenDialog(app, path)
      await page.evaluate(() => window.api.import.selectFile())
    }
    await run({ ...drive, app, page, paths })
  } finally {
    drive.comeBack()
    await endApp(app)
    rmSync(drive.dir, { recursive: true, force: true })
  }
}

const spec = (filePath: string) => ({
  filePath,
  variantType: 'snv',
  caller: null,
  annotationFormat: null
})

/** Starts a call in the page without waiting for it. */
function begin<A, R>(page: Page, call: (argument: A) => Promise<R>, argument: A): Promise<R> {
  const answer = page.evaluate(call as never, argument as never) as Promise<R>
  answer.catch(() => undefined)
  return answer
}

const caseNames = (page: Page): Promise<string[]> =>
  page.evaluate(async () => {
    const cases = await window.api.cases.list()
    if (!Array.isArray(cases)) throw new Error(JSON.stringify(cases))
    return cases.map(({ name }) => name).sort()
  })

const importFile = (page: Page, file: string, name: string): Promise<unknown> =>
  begin(
    page,
    ([path, caseName]) => window.api.import.start(path, caseName, { genomeBuild: 'GRCh38' }),
    [file, name] as const
  )

/** Of `answer` after a cancel, which must come at once. */
async function soon<T>(answer: Promise<T>): Promise<T> {
  const start = Date.now()
  const result = await answer
  expect(Date.now() - start).toBeLessThan(3_000)
  return result
}

/** Drops files from the desktop on the page, and gives what the app takes of them. */
async function drop(page: Page, files: string[]): Promise<() => Promise<unknown>> {
  await page.evaluate(() => {
    const input = document.createElement('input')
    Object.assign(input, { type: 'file', multiple: true, id: 'dropped' })
    document.body.append(input)
  })
  await page.locator('#dropped').setInputFiles(files)
  return () =>
    page.evaluate(() => {
      const { files } = document.querySelector<HTMLInputElement>('#dropped')!
      return window.api.import.enrollDroppedFiles([...files!])
    })
}

test.setTimeout(170_000)

test('in ordinary use the main thread stays away from the files of the user', async () => {
  await withFilesOnDrive(async ({ app, page, paths, dir, watchMain }) => {
    const dropped = await drop(page, [paths.a, paths.b])
    const touched = watchMain(app)
    expect(await dropped()).toEqual([paths.a, paths.b])
    await stubOpenDialog(app, paths.bed)
    expect(await page.evaluate(() => window.api.import.selectBedFile())).toBe(paths.bed)
    await stubOpenDialog(app, paths.folder)
    const [found] = (await page.evaluate(() => window.api.batchImport.selectFolder())) as string[]
    expect(found).toBe(join(paths.folder, 'd.vcf'))
    await stubOpenDialog(app, paths.zip)
    const zip = await page.evaluate(() => window.api.batchImport.selectZip())
    expect(zip).toEqual({ filePath: paths.zip, isEncrypted: false })
    const extraction = await page.evaluate(
      (path) => window.api.batchImport.extractZip(path),
      paths.zip
    )
    expect(extraction).toMatchObject({ errors: [] })

    const previews = await page.evaluate(
      async ({ a, b, json }) => [
        await window.api.import.vcfPreview(a),
        await window.api.import.vcfMultiPreview([a, b]),
        await window.api.import.jsonPreview(json),
        await window.api.batchImport.checkDuplicates([a, json], undefined, true)
      ],
      paths
    )
    expect(previews).toMatchObject([
      { samples: ['S1'] },
      { siblingBedFiles: [paths.bed] },
      {},
      { files: [{}, { samples: [{ name: 'S1' }, { name: 'S2' }] }] }
    ])

    const imported = await page.evaluate(
      ([files, bedFile]) =>
        window.api.import.startMultiFile('multi', files, { genomeBuild: 'GRCh38' }, { bedFile }),
      [[spec(paths.a), spec(paths.b)], paths.bed] as const
    )
    expect(imported).toMatchObject({ files: [{ variantCount: 50 }, { variantCount: 50 }] })
    const batch = await page.evaluate(
      (file) => window.api.batchImport.start([file], 'skip', undefined, 'run', 'GRCh38'),
      found
    )
    expect(batch).toMatchObject({ succeeded: 1 })
    const regions = await page.evaluate(async (bed) => {
      const file = await window.api.regionFiles.create('regions')
      return window.api.regionFiles.importBed((file as { id: number }).id, bed)
    }, paths.bed)
    expect(regions).toMatchObject({ region_count: 1 })

    const target = join(dir, 'drive', 'out.xlsx')
    await stubSaveDialog(app, target)
    const { caseId } = imported as { caseId: number }
    const exported = await page.evaluate((id) => window.api.export.variants(id, {}, 'multi'), caseId)
    expect(exported).toMatchObject({ success: true, filePath: target })
    expect(await page.evaluate(() => window.api.export.cohort({}))).toMatchObject({ success: true })
    await page.evaluate((path) => window.api.export.revealInFolder(path), target)
    expect(touched()).toEqual([])
  })
})

test('files that do not answer: every look at them ends, and nothing freezes', async () => {
  await withFilesOnDrive(async ({ app, page, paths, hang, comeBack }) => {
    const dropped = await drop(page, [paths.a])
    await stubOpenDialog(app, paths.folder)
    const longest = measureMain(app)
    hang()
    const answers = Promise.all([
      dropped(),
      ...[
        () => window.api.import.selectFile(),
        () => window.api.batchImport.selectFolder()
      ].map((call) => page.evaluate(call as () => Promise<unknown>)),
      ...(['a', 'b'] as const).map((name) =>
        page.evaluate((path) => window.api.import.vcfPreview(path), paths[name])
      ),
      page.evaluate((path) => window.api.import.vcfMultiPreview([path]), paths.a),
      page.evaluate((path) => window.api.import.jsonPreview(path), paths.json),
      page.evaluate((path) => window.api.batchImport.checkDuplicates([path]), paths.a),
      page.evaluate((path) => window.api.batchImport.testZipPassword(path, 'x'), paths.zip),
      page.evaluate((path) => window.api.batchImport.extractZip(path), paths.zip),
      page.evaluate((path) => window.api.regionFiles.importBed(1, path), paths.bed)
    ])
    let given: unknown[] | null = null
    void answers.then((all) => (given = all)).catch(() => undefined)
    await expect.poll(() => given?.length, GIVEN_UP).toBe(11)
    for (const answer of given!) {
      expect(JSON.stringify(answer)).toContain('does not answer')
    }
    // Everything else goes on: another file, on another drive, can be imported.
    expect(await importFile(page, paths.local, 'local')).toMatchObject({ variantCount: 50 })
    expect(longest()).toBeLessThan(FROZEN_MS)

    comeBack()
    await expect
      .poll(() => page.evaluate((path) => window.api.import.vcfPreview(path), paths.a), GIVEN_UP)
      .toMatchObject({ samples: ['S1'] })
  })
})

test('an import whose file does not answer can be cancelled, at each of its steps', async () => {
  await withFilesOnDrive(async ({ app, page, paths, hang, comeBack }) => {
    const longest = measureMain(app)
    const cancel = (): Promise<unknown> => page.evaluate(() => window.api.import.cancel())
    const atVariants = (count: number): Promise<void> =>
      page.evaluate(
        (least) =>
          new Promise<void>((resolve) => {
            window.api.import.onProgress(({ count }) => count >= least && resolve())
          }),
        count
      )

    // Each of these holds a thread for as long as the drive is away.
    for (let i = 0; i < 6; i++) {
      const progress = i === 0 ? atVariants(1_000) : page.waitForTimeout(500)
      const running = importFile(page, paths.large, 'large')
      await progress
      hang('reads')
      await page.waitForTimeout(300)
      await cancel()
      expect(await soon(running)).toMatchObject({ caseId: 0 })
    }
    expect(await importFile(page, paths.local, 'local')).toMatchObject({ variantCount: 50 })
    expect(await caseNames(page)).toEqual(['local'])
    comeBack()

    // The files after the first are added to a case that is there already.
    const added = begin(
      page,
      (files) => window.api.import.startMultiFile('several', files, { genomeBuild: 'GRCh38' }),
      [spec(paths.local), spec(paths.large)]
    )
    await atVariants(1_000)
    hang()
    await page.waitForTimeout(300)
    await cancel()
    expect(await soon(added)).toMatchObject({ files: [{ filePath: paths.local }] })
    comeBack()

    const progress = page.evaluate(
      () => new Promise<void>((resolve) => window.api.batchImport.onProgress((p) => {
        if ((p.fileProgress?.count ?? 0) >= 1_000) resolve()
      }))
    )
    const batch = begin(
      page,
      (files) => window.api.batchImport.start(files, 'skip', undefined, 'run', 'GRCh38'),
      [paths.a, paths.large, paths.b]
    )
    await progress
    hang()
    await page.waitForTimeout(300)
    await page.evaluate(() => window.api.batchImport.cancel())
    expect(await soon(batch)).toMatchObject({ succeeded: 1, cancelled: true })
    expect(await caseNames(page)).toEqual(['a', 'local', 'several'])
    expect(longest()).toBeLessThan(FROZEN_MS)

    comeBack()
    await page.waitForTimeout(1_000)
    expect(await caseNames(page)).toEqual(['a', 'local', 'several'])
    expect(await importFile(page, paths.b, 'b')).toMatchObject({ variantCount: 50 })
  })
})

test('an export to a drive that does not answer can be cancelled and leaves nothing', async () => {
  await withFilesOnDrive(async ({ app, page, paths, dir, hang, comeBack }) => {
    const { caseId } = (await importFile(page, paths.large, 'large')) as { caseId: number }
    const target = join(dir, 'drive', 'out.xlsx')
    const files = (): string[] =>
      readdirSync(join(dir, 'drive')).filter((name) => /out|export|part/.test(name))
    await stubSaveDialog(app, target)
    const longest = measureMain(app)
    const cancel = (): Promise<unknown> => page.evaluate(() => window.api.export.cancel())
    const start = (): Promise<unknown> =>
      begin(page, (id) => window.api.export.variants(id, {}, 'large'), caseId)

    // Before the file is there.
    hang()
    expect(JSON.stringify(await start())).toContain('does not answer')
    comeBack()
    await page.waitForTimeout(1_000)
    expect(files()).toEqual([])

    // While it is written.
    const late = start()
    await expect.poll(files, { intervals: [20] }).toHaveLength(1)
    hang()
    await page.waitForTimeout(500)
    await cancel()
    await soon(late)
    expect(longest()).toBeLessThan(FROZEN_MS)
    comeBack()
    await expect.poll(files, GIVEN_UP).toEqual([])

    expect(await start()).toMatchObject({ success: true, rowCount: 90_000 })
    expect(existsSync(target)).toBe(true)

    // "Show in folder", which looks whether the file is still the one that was written.
    hang()
    const shown = await page.evaluate((path) => window.api.export.revealInFolder(path), target)
    expect(JSON.stringify(shown)).toContain('does not answer')
    expect(longest()).toBeLessThan(FROZEN_MS)
  })
})

test('the app can be quit while an import and an export wait for the drive', async () => {
  await withFilesOnDrive(async ({ app, page, paths, dir, hang }) => {
    const { caseId } = (await importFile(page, paths.a, 'a')) as { caseId: number }
    await stubSaveDialog(app, join(dir, 'drive', 'out.xlsx'))
    hang()
    void importFile(page, paths.local, 'local')
    void begin(page, (id) => window.api.export.variants(id, {}, 'a'), caseId)
    void begin(
      page,
      (file) => window.api.batchImport.start([file], 'skip', undefined, 'run', 'GRCh38'),
      paths.b
    )
    await page.waitForTimeout(1_000)
    expect(await quit(app)).toBeLessThan(15_000)
  })
})

test('the file dialog opens although the drive with its last folder is gone', async () => {
  await withFilesOnDrive(async ({ app, page, paths, hang }) => {
    await stubOpenDialog(app, paths.a)
    await page.evaluate(() => window.api.import.selectFile())
    const opened = await app.evaluateHandle(({ dialog }) => {
      const calls: unknown[] = []
      dialog.showOpenDialog = (async (options: { defaultPath?: string }) => {
        calls.push(options.defaultPath ?? null)
        return { canceled: true, filePaths: [] }
      }) as unknown as typeof dialog.showOpenDialog
      return calls
    })
    await page.evaluate(() => window.api.import.selectFile())
    hang()
    await page.evaluate(() => window.api.import.selectFile())
    expect(await opened.jsonValue()).toEqual([join(paths.a, '..'), null])
  })
})
