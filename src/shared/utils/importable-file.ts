/**
 * Which file names an import offers as variant files. One list for the desktop
 * file pickers, the folder scan and ZIP archives, so they can never disagree.
 *
 * The list is by final extension only. The import pipeline does not trust the
 * name: gzip is recognised by magic bytes (`isGzipped`) and VCF vs JSON by
 * content (`detectFormat`), so any `.gz` is accepted on purpose and covers
 * `.vcf.gz` and `.json.gz`. Index files (`.tbi`, `.csi`) end in none of these
 * and are therefore never picked up.
 */
export const IMPORTABLE_VARIANT_EXTENSIONS = ['vcf', 'json', 'gz'] as const

/** True when `fileName` (a base name, any letter case) is offered for import. */
export function isImportableVariantFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  return IMPORTABLE_VARIANT_EXTENSIONS.some((extension) => {
    const suffix = `.${extension}`
    return lower.length > suffix.length && lower.endsWith(suffix)
  })
}

/** Files of a ZIP archive or folder that are not variant files; `names` is a sample. */
export interface IgnoredFiles {
  count: number
  names: string[]
}

/** How many names {@link IgnoredFiles} carries, and how much of each. */
const NAMED_IGNORED_FILES = 10
const IGNORED_NAME_CHARS = 120

/** Resource forks and folder metadata the operating system added, not the user. */
function isSystemMetadata(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return (
    path.startsWith('__MACOSX/') || name.startsWith('._') || /^(\.DS_Store|Thumbs\.db)$/i.test(name)
  )
}

/**
 * Whether an archive entry is a variant file; any other one is added to
 * `ignored`, to tell the user. System metadata is neither: `._x.vcf` is no VCF,
 * and no news.
 */
export function isImportableArchiveEntry(path: string, ignored: IgnoredFiles): boolean {
  if (isSystemMetadata(path)) return false
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (isImportableVariantFileName(name)) return true
  ignored.count += 1
  if (ignored.names.length < NAMED_IGNORED_FILES) {
    ignored.names.push(name.slice(0, IGNORED_NAME_CHARS))
  }
  return false
}
