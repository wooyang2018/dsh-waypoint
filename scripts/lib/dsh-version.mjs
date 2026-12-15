/**
 * Where the tested DSH release is written, and how to move those pins together.
 *
 * The gate (`scripts/check/check-dsh-version.mjs`) and the adaptation tool
 * (`scripts/release/adapt-dsh.mjs`) must agree about every place a DSH version
 * is written. This module owns the site table, the comparison against CI's
 * `DSH_TARGET`, and the in-place rewrite used by a baseline bump. A rewrite
 * changes only the version text inside a matched shape; formatting, prose and
 * membership are preserved.
 *
 * @module scripts/lib/dsh-version
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { repoRoot } from './paths.mjs'

/**
 * Any semver version, prerelease included.
 *
 * The authority may itself be a prerelease, and a `\d+\.\d+\.\d+` pattern that silently failed to
 * match it would report "no version found" rather than the drift it exists to catch.
 */
export const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`

/** The workflow file whose `env.DSH_TARGET` is the single authority. */
export const CI_WORKFLOW = '.github/workflows/ci.yml'

/**
 * The `env.DSH_TARGET` line.
 *
 * Anchored to column zero plus an optional indent so it matches the `env:` entry and not one of
 * the several `$DSH_TARGET` *uses* later in the file (artifact names, the pin step's comparison).
 */
export const TARGET_LINE = new RegExp(String.raw`^[ \t]*DSH_TARGET:[ \t]*['"]?(${VERSION})['"]?[ \t]*$`, 'mu')

/**
 * @typedef {object} LiteralSite
 * @property {string} file Path relative to the repository root.
 * @property {string} what What the pin means, for the failure message.
 * @property {readonly RegExp[]} patterns Patterns whose single capture group is the version.
 */

/**
 * @typedef {object} MentionSite
 * @property {string} file Path relative to the repository root.
 * @property {string} what What the pin means, for the failure message.
 * @property {readonly RegExp[]} patterns Patterns whose capture groups are versions.
 */

/** @type {readonly LiteralSite[]} */
export const LITERAL_SITES = [
  {
    file: join('packages', 'installer', 'src', 'options.ts'),
    what: 'the `--dsh-version` default',
    patterns: [/\blet dshVersion = '([^']+)'/u],
  },
  {
    file: join('packages', 'installer', 'src', 'options.ts'),
    what: 'the `--dsh-version` HELP text',
    patterns: [/@deepseek-ai\/dsh version \(default: ([^)]+)\)/u],
  },
  {
    file: join('packages', 'local-plugin', 'src', 'remote', 'provisioner.ts'),
    what: '`FALLBACK_REMOTE_DSH_VERSION`, used when the local version cannot be read',
    patterns: [/FALLBACK_REMOTE_DSH_VERSION = '([^']+)'/u],
  },
  {
    file: join('scripts', 'dev', 'capture-stock-shapes.mjs'),
    what: 'the release whose method shapes are captured',
    patterns: [/DEFAULT_VERSION = '([^']+)'/u],
  },
  {
    file: join('scripts', 'test', 'provision-host-agent.mjs'),
    what: 'the version the host-provisioning helper installs by default',
    patterns: [/WP_PROVISION_DSH \?\? '([^']+)'/u],
  },
  {
    file: join('packages', 'local-plugin', 'src', 'remote', 'namespace-policy.ts'),
    what: 'the prose pin above `HOST_REMOTE_NAMESPACES`',
    patterns: [/namespaces a DSH `([^`]+)` host exposes/u],
  },
]

/** @type {readonly MentionSite[]} */
export const MENTION_SITES = [
  {
    file: 'README.md',
    what: 'the support-matrix badge rows',
    patterns: [/\|\s*\[\*\*([^*\]]+)\*\*\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\/releases\/tag\/dsh-v([^)]+)\)/u],
  },
  {
    file: 'README.md',
    what: 'the `remoteDshVersion` example',
    patterns: [/# remoteDshVersion: ([^\s#]+)/u],
  },
  {
    file: 'README.zh.md',
    what: 'the support-matrix badge rows',
    patterns: [/\|\s*\[\*\*([^*\]]+)\*\*\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\/releases\/tag\/dsh-v([^)]+)\)/u],
  },
  {
    file: 'README.zh.md',
    what: 'the `remoteDshVersion` example',
    patterns: [/# remoteDshVersion: ([^\s#]+)/u],
  },
  {
    file: join('packages', 'local-plugin', 'README.md'),
    what: 'the tested-release bullets',
    patterns: [/\[`([^`]+)`\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\/releases\/tag\/dsh-v([^)]+)\)/u],
  },
  {
    file: join('packages', 'local-plugin', 'README.md'),
    what: 'the tested-release prose',
    patterns: [/\(`([^`]+)` tested, range /u],
  },
  {
    file: 'SECURITY.md',
    what: 'the supported client version',
    patterns: [/\[`([^`]+)`\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\/releases\/tag\/dsh-v([^)]+)\)/u],
  },
  {
    file: 'CONTRIBUTING.md',
    what: 'the supported compatibility target',
    patterns: [/\[`([^`]+)`\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\/releases\/tag\/dsh-v([^)]+)\)/u],
  },
  {
    file: 'CONTRIBUTING.md',
    what: 'the sentence naming which DSH version CI tests',
    patterns: [/`DSH_TARGET` \(`([^`]+)`\)/u],
  },
  {
    file: 'RELEASING.md',
    what: 'the supported release link',
    patterns: [/\[`([^`]+)`\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\/releases\/tag\/dsh-v([^)]+)\)/u],
  },
  {
    file: join('examples', 'local-plugin.patch.yml'),
    what: 'the `remoteDshVersion` example',
    patterns: [/# remoteDshVersion: ([^\s#]+)/u],
  },
]

/** @type {Readonly<Record<string, string>>} */
export const EXEMPT = {
  'CHANGELOG.md': 'narrates released versions; its numbers are the record of what shipped',
}

/**
 * One place that disagrees with the authority.
 *
 * `file` is POSIX-separated even on Windows, so its text can be pasted into an
 * editor on any machine.
 *
 * @typedef {object} VersionProblem
 * @property {string} file Path relative to the repository root, POSIX-separated.
 * @property {number} line 1-based line number, or 0 when the problem is the file itself.
 * @property {string} found What the site holds now.
 * @property {string} reason What a reader should do about it.
 */

/**
 * Normalise a site path for display.
 *
 * @param {string} path Path as declared (possibly Windows-separated).
 * @returns {string} The same path with forward slashes.
 */
export function posix(path) {
  return path.replaceAll('\\', '/')
}

/**
 * Read the tested release from the CI workflow.
 *
 * @param {string} text The workflow file's contents.
 * @returns {string | undefined} The version, or undefined when the line is not there.
 */
export function readTarget(text) {
  return TARGET_LINE.exec(text)?.[1]
}

/**
 * The 1-based line number of a match inside a document.
 *
 * @param {string} text The whole file.
 * @param {number} index Offset of the match start.
 * @returns {number} Line number.
 */
function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1
  return line
}

/**
 * A reader over a directory tree, returning undefined for an unreadable file.
 *
 * @param {string} root Repository root.
 * @returns {(path: string) => string | undefined} Reader.
 */
export function fileReader(root = repoRoot) {
  return (path) => {
    try {
      return readFileSync(join(root, path), 'utf8')
    } catch {
      return undefined
    }
  }
}

/**
 * Check every declared site against the authority.
 *
 * @param {object} [options] Injectable inputs, so the rules can be exercised without this tree.
 * @param {string} [options.root] Repository root.
 * @param {string} [options.ciText] Override for the workflow file's contents.
 * @param {(path: string) => string | undefined} [options.read] File reader returning text or undefined.
 * @returns {{ target: string | undefined, checked: number, problems: VersionProblem[] }} The verdict.
 */
export function checkVersions(options = {}) {
  const root = options.root ?? repoRoot
  const read = options.read ?? fileReader(root)

  /** @type {VersionProblem[]} */
  const problems = []
  const ciText = options.ciText ?? read(CI_WORKFLOW)
  if (ciText === undefined) {
    problems.push({
      file: CI_WORKFLOW,
      line: 0,
      found: '<missing>',
      reason: 'the workflow that defines the tested release is not readable, so nothing can be compared',
    })
    return { target: undefined, checked: 0, problems }
  }
  const target = readTarget(ciText)
  if (target === undefined) {
    problems.push({
      file: CI_WORKFLOW,
      line: 0,
      found: '<no DSH_TARGET>',
      reason: 'no `DSH_TARGET:` line; a gate with no authority must not pass',
    })
    return { target: undefined, checked: 0, problems }
  }

  let checked = 0

  for (const site of LITERAL_SITES) {
    const text = read(site.file)
    checked += 1
    if (text === undefined) {
      problems.push({
        file: posix(site.file),
        line: 0,
        found: '<missing>',
        reason: `declared as ${site.what}, but the file is not there — update this check's site table`,
      })
      continue
    }
    for (const pattern of site.patterns) {
      const matches = [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))]
      if (matches.length === 0) {
        problems.push({
          file: posix(site.file),
          line: 0,
          found: '<no match>',
          reason: `${site.what} is declared as a site but does not match ${pattern.source} any more; `
            + 'the text moved, so this pin stopped being checked — fix the pattern',
        })
        continue
      }
      for (const match of matches) {
        const found = match[1]
        if (found === undefined) {
          problems.push({
            file: posix(site.file),
            line: lineOf(text, match.index),
            found: '<no capture>',
            reason: `${site.what} is declared with a pattern that captures no version: ${pattern.source}`,
          })
          continue
        }
        if (found !== target) {
          problems.push({
            file: posix(site.file),
            line: lineOf(text, match.index),
            found,
            reason: `${site.what} must equal ${target}`,
          })
        }
      }
    }
  }

  for (const site of MENTION_SITES) {
    const text = read(site.file)
    checked += 1
    if (text === undefined) {
      problems.push({
        file: posix(site.file),
        line: 0,
        found: '<missing>',
        reason: 'listed in the support matrix, but the file is not there',
      })
      continue
    }
    for (const pattern of site.patterns) {
      const matches = [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))]
      if (matches.length === 0) {
        problems.push({
          file: posix(site.file),
          line: 0,
          found: '<no match>',
          reason: `${site.what} is declared as a site but does not match ${pattern.source} any more; `
            + 'the page was reworded, so this pin stopped being checked — fix the pattern',
        })
        continue
      }
      for (const match of matches) {
        for (const captured of match.slice(1)) {
          if (captured === undefined || captured === target) continue
          problems.push({
            file: posix(site.file),
            line: lineOf(text, match.index),
            found: captured,
            reason: `${site.what} must equal ${target}`,
          })
        }
      }
    }
  }

  return { target, checked, problems }
}

/**
 * Every position where a site spells the old version, with its replacement.
 *
 * `checkVersions` has to be green before this is useful: every captured version
 * equals `oldVersion`. The rewrite still checks that condition and refuses to
 * touch a site holding anything else.
 *
 * @typedef {object} VersionEdit
 * @property {number} start
 * @property {number} end
 * @property {string} from
 * @property {string} to
 */

/**
 * @param {string} text File contents.
 * @param {readonly RegExp[]} patterns Site shapes.
 * @param {string} oldVersion Version the tree currently pins.
 * @param {string} newVersion Version to write.
 * @returns {{ edits: VersionEdit[], problems: string[] }} Edits in match order.
 */
function siteEdits(text, patterns, oldVersion, newVersion) {
  /** @type {VersionEdit[]} */
  const edits = []
  /** @type {string[]} */
  const problems = []
  for (const pattern of patterns) {
    const matches = [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}gd`))]
    if (matches.length === 0) {
      problems.push(`pattern no longer matches: ${pattern.source}`)
      continue
    }
    for (const match of matches) {
      const indices = match.indices ?? []
      for (let group = 1; group < match.length; group += 1) {
        const captured = match[group]
        const span = indices[group]
        if (captured === undefined || span === undefined) continue
        if (!new RegExp(`^${VERSION}$`, 'u').test(captured)) continue
        if (captured !== oldVersion) {
          problems.push(`holds ${captured}, expected ${oldVersion}`)
          continue
        }
        edits.push({ start: span[0], end: span[1], from: captured, to: newVersion })
      }
    }
  }
  return { edits, problems }
}

/**
 * The new contents of every declared site after moving `oldVersion` to `newVersion`.
 *
 * Only version text inside a declared shape is replaced. Files with no matching
 * declaration, historical CHANGELOG text, tests and peer ranges are untouched.
 *
 * @param {object} options
 * @param {string} options.oldVersion Version the tree currently pins.
 * @param {string} options.newVersion Version to write.
 * @param {(path: string) => string | undefined} [options.read] File reader.
 * @param {string} [options.root] Repository root.
 * @returns {{ files: Record<string, string>, problems: string[] }} Rewritten files by POSIX path.
 */
export function planSiteRewrites({ oldVersion, newVersion, read, root = repoRoot }) {
  const reader = read ?? fileReader(root)
  /** @type {Record<string, string>} */
  const files = {}
  /** @type {string[]} */
  const problems = []

  const ciText = reader(CI_WORKFLOW)
  if (ciText === undefined) {
    problems.push(`${CI_WORKFLOW} is not readable`)
  } else {
    const match = new RegExp(TARGET_LINE.source, `${TARGET_LINE.flags}d`).exec(ciText)
    const span = match?.indices?.[1]
    if (match === null || span === undefined) {
      problems.push(`${CI_WORKFLOW} has no DSH_TARGET line to rewrite`)
    } else if (match[1] !== oldVersion) {
      problems.push(`${CI_WORKFLOW} holds ${match[1]}, expected ${oldVersion}`)
    } else {
      files[CI_WORKFLOW] = `${ciText.slice(0, span[0])}${newVersion}${ciText.slice(span[1])}`
    }
  }

  /** @type {Map<string, VersionEdit[]>} */
  const editsByFile = new Map()
  for (const site of [...LITERAL_SITES, ...MENTION_SITES]) {
    const path = posix(site.file)
    const text = reader(site.file)
    if (text === undefined) {
      problems.push(`${path} (${site.what}) is not readable`)
      continue
    }
    const { edits, problems: siteProblems } = siteEdits(text, site.patterns, oldVersion, newVersion)
    for (const problem of siteProblems) problems.push(`${path} (${site.what}) ${problem}`)
    if (edits.length === 0) continue
    editsByFile.set(path, [...(editsByFile.get(path) ?? []), ...edits])
    // The source text is read once more below; record it so the rewrite is applied
    // against the same bytes the edits were measured in.
    if (!(path in files)) files[path] = text
  }
  for (const [path, edits] of editsByFile) {
    const original = reader(path) ?? ''
    const sorted = [...edits].sort((left, right) => right.start - left.start)
    let text = original
    for (const edit of sorted) text = `${text.slice(0, edit.start)}${edit.to}${text.slice(edit.end)}`
    files[path] = text
  }
  return { files, problems }
}

/**
 * Render one problem the way a reader can act on it.
 *
 * @param {VersionProblem} problem The problem.
 * @returns {string} One line.
 */
export function describeProblem(problem) {
  const where = problem.line === 0 ? problem.file : `${problem.file}:${String(problem.line)}`
  return `${where} → ${problem.found} (${problem.reason})`
}
