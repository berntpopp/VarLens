/** One simulated sample: its seed, its variants and its files in every requested format. */
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import type { GeneCatalog } from './catalog'
import { generateSampleVariants } from './generator'
import { deriveSeed, DeterministicRandom } from './random'
import type {
  CanonicalVariant,
  GeneratedSampleResult,
  SampleMetadata,
  SimulatorOptions
} from './types'
import { writeColumnarJson } from './writers/columnar-json-writer'
import { writeSimpleJson } from './writers/simple-json-writer'
import { writeVcf } from './writers/vcf-writer'
import { writeXlsx } from './writers/xlsx-writer'

export async function generateSample(
  idx: number,
  masterSeed: number,
  options: SimulatorOptions,
  catalog: GeneCatalog,
  sharedPool: CanonicalVariant[]
): Promise<GeneratedSampleResult> {
  const startTime = Date.now()
  const sampleSeed = deriveSeed(masterSeed, idx, 'sample')
  const rng = new DeterministicRandom(sampleSeed)

  let variantCount: number
  if (options.variantsPerSample !== undefined) {
    variantCount = options.variantsPerSample
  } else if (options.variantsMin !== undefined && options.variantsMax !== undefined) {
    variantCount = rng.intBetween(options.variantsMin, options.variantsMax)
  } else if (options.preset === 'panel') {
    variantCount = rng.intBetween(3550, 3900)
  } else if (options.preset === 'exome') {
    variantCount = rng.intBetween(25000, 35000)
  } else if (options.preset === 'smoke') {
    variantCount = rng.intBetween(80, 120)
  } else {
    variantCount = 3700
  }

  const paddedId = String(idx + 1).padStart(4, '0')
  const limsId = `SIM-${paddedId}`
  const sample: SampleMetadata = {
    lims_id: limsId,
    person_id: 1000 + idx + 1,
    analysis_id: 5000 + idx + 1,
    case_name: `Simulated Case ${limsId}`
  }

  const variants = generateSampleVariants(sample, variantCount, sampleSeed, catalog, sharedPool)
  const generatedFiles: string[] = []
  const gzip = options.gzip ?? true

  for (const fmt of options.formats) {
    let finalPath: string
    let tmpPath: string

    switch (fmt) {
      case 'simple-json': {
        const ext = gzip ? '.json.gz' : '.json'
        finalPath = join(options.outDir, `${limsId}${ext}`)
        tmpPath = `${finalPath}.tmp-${process.pid}-${idx}`
        await writeSimpleJson(sample, variants, { outputPath: tmpPath, gzip })
        renameSync(tmpPath, finalPath)
        generatedFiles.push(finalPath)
        break
      }

      case 'columnar-json': {
        const ext = gzip ? '.columnar.json.gz' : '.columnar.json'
        finalPath = join(options.outDir, `${limsId}${ext}`)
        tmpPath = `${finalPath}.tmp-${process.pid}-${idx}`
        await writeColumnarJson(sample, variants, { outputPath: tmpPath, gzip, wrapped: true })
        renameSync(tmpPath, finalPath)
        generatedFiles.push(finalPath)
        break
      }

      case 'vcf': {
        const ext = gzip ? '.vcf.gz' : '.vcf'
        finalPath = join(options.outDir, `${limsId}${ext}`)
        tmpPath = `${finalPath}.tmp-${process.pid}-${idx}`
        await writeVcf(sample, variants, { outputPath: tmpPath, gzip })
        renameSync(tmpPath, finalPath)
        generatedFiles.push(finalPath)
        break
      }

      case 'xlsx': {
        finalPath = join(options.outDir, `${limsId}.xlsx`)
        tmpPath = `${finalPath}.tmp-${process.pid}-${idx}`
        writeXlsx(sample, variants, { outputPath: tmpPath })
        renameSync(tmpPath, finalPath)
        generatedFiles.push(finalPath)
        break
      }
    }
  }

  return {
    sample,
    variantCount,
    seed: sampleSeed,
    generatedFiles,
    elapsedMs: Date.now() - startTime
  }
}
