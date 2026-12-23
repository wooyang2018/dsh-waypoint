/**
 * Everything that must be true before `pnpm release:publish` runs.
 *
 * Every check here exists because the corresponding mistake happened, and each
 * was caught late — in CI, or after npm had already accepted the publish, where
 * a version cannot be taken back:
 *
 * - `AGENT_VERSION` in `remote-agent/src/version.ts` disagreed with its manifest.
 *   `package-agent.mjs` refuses to stamp the bundle, so `pnpm build` failed after
 *   the version bump rather than shipping an agent that lies about itself.
 * - The CHANGELOG heading carried a date (`## 1.1.0 — 2026-11-21`).
 *   `scripts/release/release-notes.mjs` matches `^## <version>$`, so the Release workflow
 *   stopped at "Extract release notes" with build, typecheck and test green — a
 *   failure that cost a full tag round trip and one wasteful tag deletion.
 * - `publish-local.mjs` retried only the tarball download, not the metadata
 *   lookup, so a healthy publish was reported as broken within seconds.
 *
 * All three are cheap to check locally and expensive to discover remotely.
 *
 * @module scripts/release/release-preflight
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { npmInvocation } from '../lib/package-manager.mjs'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { readRegistryVersion, UNVERIFIED_EXIT } from '../lib/registry.mjs'
import { changelogBounds, changelogHeadings } from './release-notes.mjs'
import { isMain } from '../lib/entry.mjs'

/**
 * One check: a label, and a thunk that returns an error string or null.
 * @type {{ label: string, run: () => string | null }[]}
 */
const CHECKS = []

/**
 * Register a check.
 * @param {string} label - what is being verified.
 * @param {() => string | null} run - returns a message when the check fails.
 */
function check(label, run) {
  CHECKS.push({ label, run })
}

/** Read a text file, or '' when it is absent. */
function read(/** @type {string} */ path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const pluginDir = join(repoRoot, 'packages', 'local-plugin')
const agentDir = join(repoRoot, 'packages', 'remote-agent')

// `npm` on Windows is a `.cmd` shim that `execFileSync` cannot start directly, so
// this goes through the same resolver the publish script uses. Getting this wrong
// makes the registry check silently pass by never running.
const npm = npmInvocation()

const plugin = readManifest(pluginDir)
const agent = readManifest(agentDir)
const version = plugin.version

check('the plugin version is a plain release version', () => {
  if (/^\d+\.\d+\.\d+$/u.test(version)) return null
  return `version "${version}" is not X.Y.Z; a prerelease would publish under a non-latest tag`
})

check('the agent version matches the plugin version', () => {
  if (agent.version === version) return null
  return `agent is ${agent.version}, plugin is ${version}; a release moves them together`
})

check('AGENT_VERSION matches the agent manifest', () => {
  const source = read(join(agentDir, 'src', 'version.ts'))
  const found = /AGENT_VERSION = '([^']+)'/u.exec(source)
  if (found === null) return 'could not find `AGENT_VERSION` in remote-agent/src/version.ts'
  if (found[1] === agent.version) return null
  return `AGENT_VERSION is ${found[1]} but the manifest is ${agent.version}; \`pnpm build\` will refuse to pack the agent`
})

check('the CHANGELOG has a section for this version', () => {
  // One implementation of "where does a version's section start and stop":
  // `release-notes.mjs`. It is imported, not spawned, so this check and the
  // release body can never disagree about the heading format.
  if (changelogBounds(version) !== undefined) return null
  return `no "^## ${version}$" heading; a dated heading like "## ${version} — 2026-01-01" does not match, and the Release workflow will fail`
})

check('the CHANGELOG section is not empty', () => {
  const bounds = changelogBounds(version)
  if (bounds === undefined) return 'no section to inspect' // reported by the previous check
  if (bounds.body !== '') return null
  return `"## ${version}" is empty; the release body would be blank`
})

/**
 * Why the section carrying this version is not the newest section, if it is not.
 *
 * The rename at release time is "turn the top `## Unreleased` into `## <version>`".
 * An edit that lands on a *different* heading instead — the 1.3.0 release did
 * exactly this, renaming the 1.2.1 heading because the edit matched the version
 * rather than the place — leaves the real notes under `Unreleased` and the
 * previous version's text under the new heading. Every other check passes: the
 * heading exists, the section is not empty, the notes extractor produces output,
 * and the wrong body is published once the tag is pushed. Nothing in the file
 * says which section belongs to this version, but its *position* does.
 *
 * Pure, so `release-preflight.test.mjs` can drive the failing path without
 * leaving a broken CHANGELOG on disk.
 *
 * @param {string} version - exact version.
 * @param {string} text - CHANGELOG contents.
 * @returns {string | null} the problem, or null when the section is the newest.
 */
export function changelogNewestProblem(version, text) {
  const bounds = changelogBounds(version, text)
  if (bounds === undefined) return 'no section to inspect'
  // The headings the bounds above came from, not a second scan: a `## ` line inside
  // a fenced example is not a section, and the fence-blind scan that found one first
  // refused a correctly ordered file, naming text from an example as "the first
  // section".
  const [first] = changelogHeadings(text)
  if (first === undefined) return 'no section to inspect' // the bounds proved one exists
  if (bounds.start === first.index) return null
  return `"## ${version}" sits at line ${bounds.start + 1}, but "${first.line}" is the first section. The release section must be the newest one — an earlier version's text under this heading would be published as the release body`
}

/**
 * Whether an `## Unreleased` heading is still holding entries above this version.
 *
 * The other half of the same mistake: the rename has to happen, and a section
 * still titled `Unreleased` above the release's own means it did not.
 *
 * @param {string} version - exact version.
 * @param {string} text - CHANGELOG contents.
 * @returns {string | null} the problem, or null when nothing is left unreleased.
 */
export function unreleasedAbove(version, text) {
  const bounds = changelogBounds(version, text)
  if (bounds === undefined) return 'no section to inspect'
  const unreleased = changelogBounds('Unreleased', text)
  if (unreleased === undefined) return null
  if (unreleased.start > bounds.start) return null // history: an old release, not this one
  return 'an "## Unreleased" section sits above this version\'s section; those entries are in no release — rename that heading instead of adding a new one'
}

check('the CHANGELOG section is the newest one', () => (
  changelogNewestProblem(version, read(join(repoRoot, 'CHANGELOG.md')))
))

check('no Unreleased section is left at tag time', () => (
  unreleasedAbove(version, read(join(repoRoot, 'CHANGELOG.md')))
))

check('the release notes render', () => {
  try {
    const out = execFileSync(process.execPath, [join(repoRoot, 'scripts', 'release', 'release-notes.mjs')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (out.trim() === '') return 'release-notes.mjs produced no output'
    return null
  } catch (error) {
    const stderr = typeof error === 'object' && error !== null && 'stderr' in error
      ? String(error.stderr).trim()
      : String(error)
    return `release-notes.mjs failed: ${stderr || 'unknown error'}`
  }
})

/**
 * Why a README does not name this version, or null when it does.
 *
 * This check used to be `text.includes(version)`, which is a substring test
 * dressed as a version test. `1.4.1` is a prefix of `1.4.10`, so a README left on
 * the previous patch release passes while the install command it tells readers to
 * run installs the wrong version — and the failure is silent, at the one moment
 * npm has already accepted the publish and cannot take it back.
 *
 * Two anchors are required instead, because the READMEs carry a version in two
 * places with two different jobs: the badge that says what is current, and the
 * command that says what to install. A release that updated one and forgot the
 * other is exactly the half-applied bump this is for, and `includes` cannot see
 * it: both spellings contain the same substring.
 *
 * The match is bounded on the right so a longer version cannot satisfy it, and
 * the badge is matched inside its own link so that a prose mention of the version
 * in the same file does not stand in for the badge.
 *
 * @param {string} version - exact version being released.
 * @param {string} text - README contents.
 * @returns {string | null} the problem, or null when both anchors name it.
 */
export function readmeVersionProblem(version, text) {
  const escaped = version.replaceAll('.', '\\.')
  // `dsh-waypoint@1.4.1` — the install command. The lookahead is what rejects
  // `1.4.10`: a version character after the one we want makes this a different
  // version, not a match.
  const install = new RegExp(`dsh-waypoint@${escaped}(?![\\w.+-])`, 'u')
  // The badge: `**1.4.1**` in the two root READMEs, `` `1.4.1` `` in the package
  // one. Both are emphasis wrappers around the bare version, so both are accepted
  // while a bare mention elsewhere in the file is not.
  const badge = new RegExp('(?:\\*\\*|`)' + escaped + '(?:\\*\\*|`)(?![\\w.+-])', 'u')
  const missing = []
  if (!install.test(text)) missing.push('the install command')
  if (!badge.test(text)) missing.push('the version badge')
  if (missing.length === 0) return null
  return `${missing.join(' and ')} does not name ${version}`
}

check('the READMEs quote this version', () => {
  const files = ['README.md', 'README.zh.md', join('packages', 'local-plugin', 'README.md')]
  const missing = []
  for (const file of files) {
    const problem = readmeVersionProblem(version, read(join(repoRoot, file)))
    if (problem !== null) missing.push(`${file}: ${problem}`)
  }
  if (missing.length === 0) return null
  return `these do not name ${version}: ${missing.join('; ')}`
})

check('the build output exists', () => {
  const missing = [
    join(pluginDir, 'lib', 'index.js'),
    join(pluginDir, 'assets'),
  ].filter(path => !existsSync(path))
  if (missing.length === 0) return null
  return `missing ${missing.join(', ')}; run \`pnpm build\` first`
})

check('the working tree is clean', () => {
  const status = execFileSync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (status.trim() === '') return null
  return `uncommitted changes; a publish from a dirty tree cannot be reproduced from the tag:\n${status.trim()}`
})

check('the tag is not already used', () => {
  const tag = `v${version}`
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    return `tag ${tag} already exists; either it is a re-run of a failed release, or the version was not bumped`
  } catch {
    return null
  }
})

/**
 * The registry half of the preflight, as a pure function of the lookups.
 *
 * Split out so a case can drive both answers without a registry: the value of the
 * check is entirely in telling "absent" from "could not ask".
 *
 * @param {readonly string[]} specs `name@version` specs to look up.
 * @param {(spec: string) => import('../lib/registry.mjs').RegistryVersionAnswer} lookup
 *   One three-state registry answer per spec.
 * @returns {string | null} The problem, or null when every version is free.
 */
export function registryProblem(specs, lookup) {
  const taken = []
  const unreadable = []
  for (const spec of specs) {
    const answer = lookup(spec)
    if (answer.state === 'published') taken.push(spec)
    else if (answer.state === 'unknown') unreadable.push(`${spec}: ${answer.failure}`)
  }
  if (unreadable.length > 0) {
    return `could not read the registry for ${unreadable.join('; ')}. A version nobody could`
      + ' look up is not a version nobody published; fix the connection or the credentials'
      + ' and run the preflight again'
  }
  if (taken.length === 0) return null
  return `already published: ${taken.join(', ')}. A version cannot be republished — bump it.`
}

/**
 * How a completed run should report itself.
 *
 * An unverifiable registry answer is not a retryable failure: exit 1 tells an
 * operator (or `set -e` wrapper) to run the same thing again, while
 * `UNVERIFIED_EXIT` says the state is unknown and a person has to look. When both
 * kinds of failure are present, the unknown one wins — printing fewer failures
 * would hide the reasons, and reporting exit 1 would invite a retry that cannot
 * tell whether the version already exists.
 *
 * @param {{ label: string, problem: string | null, unverified?: boolean }[]} results
 * @returns {number} 0 for all clear, UNVERIFIED_EXIT if any lookup was unknown, else 1.
 */
export function preflightExitCode(results) {
  if (results.every(result => result.problem === null)) return 0
  return results.some(result => result.unverified === true) ? UNVERIFIED_EXIT : 1
}

/**
 * Run every registered check, collecting its problem and whether it was caused
 * by a question the registry never answered.
 *
 * @returns {{ label: string, problem: string | null, unverified?: boolean }[]}
 */
export function runPreflightChecks() {
  return CHECKS.map(({ label, run }) => {
    try {
      return { label, problem: run() }
    } catch (error) {
      return { label, problem: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * The registry answer for one spec, in three states.
 *
 * A successful `npm view` that prints nothing is `unknown`, not "absent": npm exits
 * 0 for an unmatched field, so an empty stdout says the question was not answered.
 *
 * @param {string} spec `name@version`.
 * @returns {import('../lib/registry.mjs').RegistryVersionAnswer}
 */
function lookupRegistryVersion(spec) {
  return readRegistryVersion(args => execFileSync(npm.command, [...npm.prefixArgs, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }), spec)
}

// `unverified` is set when any spec got an `unknown` answer, so the CLI can exit
// with UNVERIFIED_EXIT instead of the retryable 1 even though the check's public
// shape is still just `string | null`.
let registryUnknown = false
check('the registry does not already have this version', () => {
  const specs = [`${plugin.name}@${version}`, `${agent.name}@${agent.version}`]
  const result = registryCheck(specs, lookupRegistryVersion)
  registryUnknown = result.unverified
  return result.problem
})

/**
 * The registry check as a result carrying whether any lookup went unanswered,
 * so the CLI can tell a retryable failure (exit 1) from an unknown state
 * (UNVERIFIED_EXIT) while `registryProblem` keeps its simple string shape.
 *
 * @param {readonly string[]} specs `name@version` specs to look up.
 * @param {(spec: string) => import('../lib/registry.mjs').RegistryVersionAnswer} lookup
 * @returns {{ problem: string | null, unverified: boolean }}
 */
export function registryCheck(specs, lookup) {
  let unverified = false
  const problem = registryProblem(specs, spec => {
    const answer = lookup(spec)
    if (answer.state === 'unknown') unverified = true
    return answer
  })
  return { problem, unverified }
}

if (isMain(import.meta.url)) {
  registryUnknown = false
  const inputs = runPreflightChecks()
  for (const result of inputs) {
    if (result.label === 'the registry does not already have this version' && registryUnknown) {
      result.unverified = true
    }
  }
  const results = inputs
  let failures = 0
  for (const { label, problem } of results) {
    if (problem === null) {
      process.stdout.write(`ok    ${label}\n`)
    } else {
      failures += 1
      process.stdout.write(`FAIL  ${label}\n        ${problem.replaceAll('\n', '\n        ')}\n`)
    }
  }
  process.stdout.write(
    failures === 0
      ? `\npreflight passed for ${version}; safe to run \`pnpm release:publish\`\n`
      : `\n${failures} check(s) failed; fix them before publishing\n`,
  )
  process.exitCode = preflightExitCode(results)
}

export { CHECKS }

// Re-exported for the preflight's own suite, which still pins the classifier it
// shares with the publisher; the production check reads three states directly.
export { classifyViewFailure, UNVERIFIED_EXIT } from '../lib/registry.mjs'
