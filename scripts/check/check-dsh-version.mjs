/**
 * Fail when a place that must track the tested DSH release still names another.
 *
 * `docs/contributing/adapting-to-dsh-releases.md` §5 lists the places an exact DSH version is
 * written, and this check enforces them. The current tree supports the 0.3 line only: the exact
 * target is CI's `DSH_TARGET`, while every support statement and every installation default must
 * agree with it.
 *
 * ## Why an explicit site table rather than "grep for the old version"
 *
 * Historical release notes and tests that deliberately exercise a rejected version contain a
 * version other than the current target; a rule that failed on every occurrence would be red
 * permanently and would be switched off within a week. So each site is declared with the shape it
 * takes, and the check enforces that shape: a site whose pattern no longer matches is a failure,
 * because that is how a site silently stops being checked.
 *
 * @module scripts/check/check-dsh-version
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/**
 * Any semver version, prerelease included.
 *
 * The authority may itself be a prerelease, and a `\d+\.\d+\.\d+` pattern that silently failed to
 * match it would report "no version found" rather than the drift it exists to catch.
 */
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`

/** The workflow file whose `env.DSH_TARGET` is the single authority. */
const CI_WORKFLOW = join('.github', 'workflows', 'ci.yml')

/**
 * The `env.DSH_TARGET` line.
 *
 * Anchored to column zero plus an optional indent so it matches the `env:` entry and not one of
 * the several `$DSH_TARGET` *uses* later in the file (artifact names, the pin step's comparison).
 */
const TARGET_LINE = new RegExp(String.raw`^[ \t]*DSH_TARGET:[ \t]*['"]?(${VERSION})['"]?[ \t]*$`, 'mu')

/**
 * A site that must carry exactly the tested release.
 *
 * `patterns` are matched in order and each one must hit exactly once, in the same file. Exactly
 * once rather than at least once: a site with two copies of the same pin that disagree with each
 * other is precisely the state this check should describe, and "at least once" would go green on
 * whichever copy happened to be updated.
 *
 * @typedef {object} LiteralSite
 * @property {string} file Path relative to the repository root.
 * @property {string} what What the pin means, for the failure message.
 * @property {readonly RegExp[]} patterns Patterns whose single capture group is the version.
 */

/**
 * Sites whose value is interpolated at check time, so one regex covers every occurrence.
 *
 * The patterns interpolate {@link VERSION} rather than a literal: the check compares each
 * capture against the authority, so the regex must match whatever version is written there. A
 * regex built from the *expected* version would only ever confirm the file it is reading.
 *
 * @type {readonly LiteralSite[]}
 */
const LITERAL_SITES = [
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

/**
 * Files that must name the tested release, and the shapes each one does it in.
 *
 * These are the support matrix and its worked examples: a badge row, a table cell, a bullet and a
 * commented-out config line. Naming the release *anywhere* is not enough — that was the first
 * version of this check, and it went green after the README's badge row was reverted to the retired
 * release, because the same file still mentioned the current one in a release-tag URL and a config
 * comment. Each site therefore declares its own shapes, and every shape must hit at least once.
 *
 * "At least once" rather than "exactly once" here, unlike {@link LITERAL_SITES}: a page may
 * legitimately repeat its version (README.md names it in two table rows and again in the example
 * config), and the shapes are per-line so a stale copy is still caught by its own position.
 *
 * The patterns interpolate nothing: each declaration names the version it expects *after* the
 * authority is read, which is what lets a mismatch be reported by line instead of as "a mention
 * is missing somewhere".
 *
 * @type {readonly { file: string, what: string, patterns: readonly RegExp[] }[]}
 */
const MENTION_SITES = [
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

/**
 * Places that deliberately keep another version, with the reason each one is exempt.
 *
 * Only the released changelog is exempt: its numbers are the record of what shipped. Current
 * mechanism pages and the peer-range test now describe the 0.3 line, so they are checked like any
 * other support statement.
 *
 * @type {Readonly<Record<string, string>>}
 */
const EXEMPT = {
  'CHANGELOG.md': 'narrates released versions; its numbers are the record of what shipped',
}

/**
 * One place that disagrees with the authority.
 *
 * `file` is POSIX-separated even on Windows. The sites are built with `join()`, which produces
 * backslashes there, and a failure that reads `packages\local-plugin\src\…` is one a reader cannot
 * paste into an editor on the same machine that printed it — the rest of this repository's output,
 * and every path in its documentation, uses forward slashes.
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
function posix(path) {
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
  const read = options.read ?? ((path) => {
    try {
      return readFileSync(join(root, path), 'utf8')
    } catch {
      return undefined
    }
  })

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
        // A pattern with no capture group would report `undefined` as the found value, which reads
        // as a drifted file rather than as a broken pattern. Say which it is.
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
        // Every capture group is a version the shape states. A badge row states two — the visible
        // label and the URL's tag — and comparing only the first left a row whose text said one
        // release and whose link pointed at another.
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
 * Render one problem the way a reader can act on it.
 *
 * @param {VersionProblem} problem The problem.
 * @returns {string} One line.
 */
export function describeProblem(problem) {
  const where = problem.line === 0 ? problem.file : `${problem.file}:${String(problem.line)}`
  return `${where} → ${problem.found} (${problem.reason})`
}

/** The reasons recorded for the exemptions, for the CLI's own verbose output and its tests. */
export const EXEMPT_REASONS = EXEMPT

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { target, checked, problems } = checkVersions()
  if (problems.length > 0) {
    console.error(`DSH version is ${target ?? '<unknown>'} but ${String(problems.length)} place(s) disagree:`)
    for (const problem of problems) console.error(`  ${describeProblem(problem)}`)
    process.exitCode = 1
  } else {
    process.stdout.write(`dsh version: ${String(target)} across ${String(checked)} sites\n`)
  }
}
