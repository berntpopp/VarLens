import type { VariantType, ImportFilters } from './import-filters'

export interface CallerInfo {
  name: string
  version: string | null
  defaultVariantType: VariantType
  defaultFilters: Partial<ImportFilters>
}

interface CallerPattern {
  pattern: RegExp
  name: string
  defaultVariantType: VariantType
  defaultFilters: Partial<ImportFilters>
}

const CALLER_PATTERNS: CallerPattern[] = [
  {
    pattern: /[Ss]niffles2?[_ ]?([\d.]+)?/,
    name: 'Sniffles2',
    defaultVariantType: 'sv',
    defaultFilters: { passOnly: true }
  },
  {
    pattern: /Spectre/i,
    name: 'Spectre',
    defaultVariantType: 'cnv',
    defaultFilters: { passOnly: false }
  },
  {
    pattern: /CNVkit[_ ]?v?([\d.]+)?/i,
    name: 'CNVkit',
    defaultVariantType: 'cnv',
    defaultFilters: { passOnly: false }
  },
  {
    pattern: /ExomeDepth[_ ]?v?([\d.]+)?/i,
    name: 'ExomeDepth',
    defaultVariantType: 'cnv',
    defaultFilters: { passOnly: false }
  },
  {
    // The GATK tool that writes the gCNV call files names itself in `##source`.
    pattern: /PostprocessGermlineCNVCalls|GermlineCNVCaller|gCNV/i,
    name: 'GATK_gCNV',
    defaultVariantType: 'cnv',
    defaultFilters: { passOnly: false }
  },
  {
    pattern: /stra?glr[_ -]?v?([\d.]+)?/i,
    name: 'Straglr',
    defaultVariantType: 'str',
    defaultFilters: { passOnly: true }
  },
  {
    pattern: /Clair3[_ ]?([\d.]+)?/i,
    name: 'Clair3',
    defaultVariantType: 'snv',
    defaultFilters: { passOnly: true, minQual: 2 }
  },
  {
    pattern: /DeepVariant[_ ]?([\d.]+)?/i,
    name: 'DeepVariant',
    defaultVariantType: 'snv',
    defaultFilters: { passOnly: true }
  },
  {
    pattern: /DRAGEN[_ ]?([\d.]+)?/i,
    name: 'DRAGEN',
    defaultVariantType: 'snv',
    defaultFilters: { passOnly: true }
  },
  {
    // GenerateSVCandidates is the Manta tool that names itself in `##source`.
    pattern: /(?:Manta|GenerateSVCandidates)[_ ]?([\d.]+)?/i,
    name: 'Manta',
    defaultVariantType: 'sv',
    defaultFilters: { passOnly: true }
  },
  {
    pattern: /ExpansionHunter[_ ]?([\d.]+)?/i,
    name: 'ExpansionHunter',
    defaultVariantType: 'str',
    defaultFilters: { passOnly: false }
  }
]

const UNKNOWN_CALLER: CallerInfo = {
  name: 'unknown',
  version: null,
  defaultVariantType: 'snv',
  defaultFilters: { passOnly: false }
}

/** Programs that run the caller named after them. */
const RUNNERS =
  /^(?:python[\d.]*|java|perl|rscript|bash|sh|env|time|gatk[\d.]*|docker|singularity|apptainer|run|exec)$/i
/** What a container runtime runs the program in. */
const CONTAINER_IMAGE = /\.(?:sif|simg)$/i
/** An argument that names a file, not a program. */
const FILE_ARGUMENT = /\/|\.[a-z]\w*$/i

/**
 * The places in a header value where a program can name itself: its words up to
 * the first option, each as the text from its file name on. Paths among the
 * arguments are left out: `run_deepvariant --regions /proj/cnvkit_panel/a.bed` was
 * not written by CNVkit.
 */
function programNames(value: string): Array<{ name: string; text: string }> {
  const words = value.replace(/["']/g, '').trim().split(/\s+/)
  const names: Array<{ name: string; text: string }> = []
  let hasProgram = false
  for (const [index, word] of words.entries()) {
    if (word.startsWith('-')) {
      if (hasProgram) break
      continue
    }
    const name = word.slice(word.lastIndexOf('/') + 1)
    if (hasProgram && FILE_ARGUMENT.test(word)) continue
    if (CONTAINER_IMAGE.test(name)) continue
    names.push({ name, text: [name, ...words.slice(index + 1)].join(' ') })
    hasProgram ||= !RUNNERS.test(name)
  }
  return names
}

/** The match of a caller's name at the start of a word part (`run_deepvariant`). */
function matchCaller(pattern: RegExp, name: string, text: string): RegExpMatchArray | null {
  const match = text.match(pattern)
  if (match?.index === undefined || match.index >= name.length) return null
  return match.index === 0 || /[^a-z0-9]/i.test(text[match.index - 1]) ? match : null
}

/**
 * Detect variant caller from VCF header lines.
 * Checks ##source= first, then ##command= as fallback.
 */
export function detectCaller(headerLines: string[]): CallerInfo {
  for (const line of headerLines) {
    if (line.startsWith('##source=') || line.startsWith('##command=')) {
      for (const { name, text } of programNames(line.slice(line.indexOf('=') + 1))) {
        for (const cp of CALLER_PATTERNS) {
          const match = matchCaller(cp.pattern, name, text)
          if (match) {
            return {
              name: cp.name,
              version: match[1]?.match(/\d[\d.]*/)?.[0] ?? null,
              defaultVariantType: cp.defaultVariantType,
              defaultFilters: cp.defaultFilters
            }
          }
        }
      }
    }
  }

  return UNKNOWN_CALLER
}
