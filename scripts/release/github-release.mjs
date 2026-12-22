// The two decisions around the GitHub Release object that must survive a
// re-run of release.yml: which release this tag owns, and whether that release
// is complete enough to go public.
//
// GitHub lets any number of drafts carry the same tag. Creating one blindly on
// "Re-run all jobs" left two, and because uploads resolve by tag while
// publishing goes by ID, an empty draft could have been published as latest —
// which breaks auto-update for everyone.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { expectedArtifacts } from './artifact-manifest.mjs'
import { publishedWindowsArtifacts } from './windows-signing/signing-plan.mjs'

/** Every asset a published release carries: no more, no fewer. */
export function expectedReleaseAssets(version) {
  return [
    ...expectedArtifacts('linux', version),
    ...expectedArtifacts('mac', version),
    ...publishedWindowsArtifacts(version)
  ].sort()
}

/**
 * The draft this tag owns, or null when it has none yet. Throws when the tag is
 * already public (its assets must never be replaced) or owns several drafts
 * (nothing here can tell which one uploads would land on).
 */
export function selectDraft(releases, tag) {
  const owned = releases.filter((release) => release.tag_name === tag)
  const published = owned.find((release) => !release.draft)
  if (published) {
    throw new Error(
      `${tag} is already published (release ${published.id}); refusing to change a public release`
    )
  }
  if (owned.length > 1) {
    throw new Error(
      `${tag} has ${owned.length} draft releases (${owned.map((release) => release.id).join(', ')}); ` +
        'delete all but one and re-run'
    )
  }
  return owned[0] ?? null
}

/** The draft uploads by tag will reach must be the one publishing by ID will flip. */
export function assertUploadTarget(releases, tag, releaseId) {
  const draft = selectDraft(releases, tag)
  if (String(draft?.id) !== String(releaseId)) {
    throw new Error(
      `${tag} resolves to draft ${draft?.id ?? 'none'}, but this run would publish ${releaseId}`
    )
  }
}

/** Local files as `{ name, size, digest }`, the shape GitHub reports for assets. */
export function describeLocalAssets(directory) {
  return readdirSync(directory).map((name) => {
    const path = join(directory, name)
    return {
      name,
      size: statSync(path).size,
      digest: `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`
    }
  })
}

/** Everything that makes `remote` differ from the complete, expected asset set. */
export function findAssetProblems({ version, local, remote }) {
  const expected = expectedReleaseAssets(version)
  const problems = []
  for (const [side, assets] of [
    ['downloaded', local],
    ['release', remote]
  ]) {
    const names = assets.map((asset) => asset.name)
    for (const name of expected) {
      if (!names.includes(name)) problems.push(`${side} assets are missing ${name}`)
    }
    for (const name of names) {
      if (!expected.includes(name)) problems.push(`${side} assets contain unexpected ${name}`)
    }
  }
  for (const asset of remote) {
    const source = local.find((candidate) => candidate.name === asset.name)
    if (!source) continue
    if (asset.state !== 'uploaded') problems.push(`${asset.name} is in state ${asset.state}`)
    if (asset.size !== source.size) {
      problems.push(`${asset.name} is ${asset.size} bytes on the release, ${source.size} locally`)
    }
    // GitHub fills `digest` for new uploads; an absent one is not a mismatch.
    if (asset.digest && asset.digest !== source.digest) {
      problems.push(`${asset.name} has a different sha256 on the release`)
    }
  }
  return problems
}

function gh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) {
    throw new Error(`gh ${args[0]} ${args[1]} failed: ${result.stderr || result.error?.message}`)
  }
  return result.stdout
}

// `--slurp` keeps one JSON document across pages: an array of page arrays.
const ghPages = (path) => JSON.parse(gh(['api', '--paginate', '--slurp', path])).flat()

function ensureDraft({ repo, tag, notes }) {
  const existing = selectDraft(ghPages(`repos/${repo}/releases?per_page=100`), tag)
  if (existing) {
    // A tag moved to a fixed commit since the failed run has other notes.
    gh(['api', '-X', 'PATCH', `repos/${repo}/releases/${existing.id}`, '-F', `body=@${notes}`])
    process.stdout.write(`reusing draft release ${existing.id} for ${tag} with its current notes\n`)
    return existing.id
  }
  const created = JSON.parse(
    gh([
      'api',
      `repos/${repo}/releases`,
      ...['-f', `tag_name=${tag}`, '-f', `name=${tag}`, '-F', `body=@${notes}`],
      ...['-F', 'draft=true', '-F', 'prerelease=false']
    ])
  )
  process.stdout.write(`created draft release ${created.id} for ${tag}\n`)
  return created.id
}

function required(values, ...names) {
  for (const name of names) if (!values[name]) throw new Error(`--${name} is required`)
  return values
}

const COMMANDS = {
  'ensure-draft'(values) {
    const id = ensureDraft(required(values, 'repo', 'tag', 'notes'))
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `release_id=${id}\n`)
  },
  'assert-target'(values) {
    const { repo, tag, id } = required(values, 'repo', 'tag', 'id')
    assertUploadTarget(ghPages(`repos/${repo}/releases?per_page=100`), tag, id)
    process.stdout.write(`uploads for ${tag} reach draft ${id}\n`)
  },
  'assert-complete'(values) {
    const { repo, tag, id, version, dir } = required(values, 'repo', 'tag', 'id', 'version', 'dir')
    assertUploadTarget(ghPages(`repos/${repo}/releases?per_page=100`), tag, id)
    const problems = findAssetProblems({
      version,
      local: describeLocalAssets(dir),
      remote: ghPages(`repos/${repo}/releases/${id}/assets?per_page=100`)
    })
    if (problems.length) throw new Error(`release ${id} is not complete:\n${problems.join('\n')}`)
    process.stdout.write(`release ${id} carries every expected asset of ${tag}\n`)
  }
}

// CLI: node github-release.mjs <ensure-draft|assert-target|assert-complete> --repo … --tag …
function main() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: Object.fromEntries(
        ['repo', 'tag', 'notes', 'id', 'version', 'dir'].map((name) => [name, { type: 'string' }])
      )
    })
    const command = Object.hasOwn(COMMANDS, positionals[0] ?? '') && COMMANDS[positionals[0]]
    if (!command) throw new Error(`usage: github-release.mjs <${Object.keys(COMMANDS).join('|')}>`)
    command(values)
  } catch (error) {
    // Workflow commands are single-line; %0A keeps a multi-line reason together.
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`::error::${message.trim().replaceAll('\n', '%0A')}\n`)
    process.exit(1)
  }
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

if (isDirectRun) main()
