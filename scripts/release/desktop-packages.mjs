// Which production packages the desktop installer needs, and which exist only
// for the web server. electron-builder ships every package reachable from
// `dependencies`, and the two runtimes share one package.json, so web-only
// packages have to be named in `build.files`. This derives that list from the
// lockfile and from what the desktop sources import; nobody has to keep it in
// step by hand (tests/scripts/desktop-packages.test.ts fails when it drifts).
//
// Usage: node scripts/release/desktop-packages.mjs --write   # update package.json
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

const ROOT = resolve(import.meta.dirname, '..', '..')
const DESKTOP_SOURCES = ['src/main', 'src/preload', 'src/shared']
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"./][^'"]*)['"]/g

const packageOf = (specifier) =>
  specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/')
const nameOf = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)

/** Production dependencies the desktop bundles leave as runtime `require`s. */
export function desktopRoots(dependencies, root = ROOT) {
  const imported = new Set()
  for (const directory of DESKTOP_SOURCES) {
    for (const entry of readdirSync(join(root, directory), { recursive: true })) {
      if (!/\.ts$/.test(entry)) continue
      const source = readFileSync(join(root, directory, entry), 'utf8')
      for (const match of source.matchAll(IMPORT)) imported.add(packageOf(match[1]))
    }
  }
  return dependencies.filter((name) => imported.has(name))
}

/** Lockfile paths reachable from `names`, following npm's nested resolution. */
export function dependencyClosure(packages, names) {
  const seen = new Set()
  const resolveFrom = (from, name) => {
    for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))) {
      const path = `${base ? `${base}/` : ''}node_modules/${name}`
      if (packages[path]) return path
      if (!base) return null
    }
  }
  const visit = (path) => {
    if (path === null || seen.has(path)) return
    seen.add(path)
    const { dependencies, optionalDependencies } = packages[path]
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) {
      visit(resolveFrom(path, name))
    }
  }
  for (const name of names) visit(resolveFrom('', name))
  return seen
}

/**
 * Package names by destination. electron-builder flattens the tree into
 * `node_modules/<name>`, so a name both runtimes use has to stay even when the
 * web server alone uses one of its versions.
 */
export function planDesktopPackages(packages, roots) {
  const names = (paths) => new Set([...paths].map(nameOf))
  const needed = names(dependencyClosure(packages, roots))
  const all = names(dependencyClosure(packages, Object.keys(packages[''].dependencies)))
  return { needed: [...needed].sort(), webOnly: [...all].filter((n) => !needed.has(n)).sort() }
}

/** `build.files` patterns for the web-only packages, whole scopes collapsed. */
export function exclusionPatterns({ needed, webOnly }) {
  const scopeOf = (name) => (name.startsWith('@') ? name.split('/')[0] : null)
  const neededScopes = new Set(needed.map(scopeOf))
  const targets = webOnly.map((name) => {
    const scope = scopeOf(name)
    return scope !== null && !neededScopes.has(scope) ? scope : name
  })
  return [...new Set(targets)].map((target) => `!node_modules/${target}/**`)
}

export function desktopPackagePlan(root = ROOT) {
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  return planDesktopPackages(packages, desktopRoots(Object.keys(packages[''].dependencies), root))
}

/** `files` with its web-only exclusions replaced; everything about SQLite is hand-written. */
export function withExclusions(files, patterns) {
  const handWritten = files.filter(
    (pattern) =>
      !pattern.startsWith('!node_modules/') || pattern.includes('better-sqlite3-multiple-ciphers')
  )
  return [...handWritten, ...patterns]
}

const isDirectRun =
  process.argv[1] &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === import.meta.filename
    } catch {
      return false
    }
  })()

if (isDirectRun) {
  if (process.argv[2] !== '--write') {
    process.stderr.write('usage: desktop-packages.mjs --write\n')
    process.exit(2)
  }
  const manifestPath = join(ROOT, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const patterns = exclusionPatterns(desktopPackagePlan())
  manifest.build.files = withExclusions(manifest.build.files, patterns)
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  process.stdout.write(`package.json excludes ${patterns.length} web-only packages\n`)
}
