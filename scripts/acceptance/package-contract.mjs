/**
 * The packaging contract the deleted Playwright suite used to pin.
 *
 * `install.spec.ts` asserted two things about the artifact rather than about a
 * running app: the packed plugin carries no nested `node_modules/`, and it does not
 * bundle a terminal-controller fork. Both were failing modes with a real cost — a
 * bundled fork does not resolve from a profile, and a nested tree is what made the
 * old check report pnpm's cleanup as this build bundling a fork.
 *
 * A tarball needs no host to inspect, so this runs on **every** acceptance run rather
 * than in one scenario: a build that violates it should fail the nearest thing that
 * claims to measure the build, and that is the run itself.
 *
 * @module scripts/acceptance/package-contract
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { repoRoot } from '../lib/paths.mjs'

/** The plugin package whose tarball is under test. */
const PLUGIN_DIR = join(repoRoot, 'packages', 'local-plugin')

/**
 * What the artifact contains that it should not.
 *
 * @typedef {object} PackageInspection
 * @property {boolean} inspected False when there is no tarball to look at.
 * @property {string} [tarball] Path inspected.
 * @property {string[]} problems Human-readable violations, empty when clean.
 * @property {number} entries How many paths the archive lists.
 */

/**
 * The most recently packed plugin tarball, if any.
 *
 * A development build carries a `-dev-<stamp>` version, so the manifest cannot name
 * it; modification time is the only ordering that survives that.
 *
 * @returns {string | undefined}
 */
export function newestPluginTarball() {
  if (!existsSync(PLUGIN_DIR)) return undefined
  const candidates = readdirSync(PLUGIN_DIR)
    .filter(name => /^dsh-waypoint-.*\.tgz$/u.test(name))
    .map(name => join(PLUGIN_DIR, name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
  return candidates[0]
}

/**
 * The newest modification time under one package's sources.
 *
 * `src` and `package.json` are what a pack turns into the artifact, so the newest of
 * them is the instant the tarball has to postdate.
 *
 * **Not `assets`.** That directory holds the *output* — `package-agent.mjs` writes the
 * packed agent tarball there, and it is gitignored for that reason. Counting it made
 * the check compare an artifact against a newer artifact: `pnpm build` refreshes
 * `assets/…agent….tgz`, so every plugin tarball packed before that looked stale, and
 * every `host`/`ui` scenario refused to run with "the newest tarball predates
 * packages/local-plugin/src" while `src` had not changed for half an hour.
 *
 * @param {string} pluginDir The plugin package directory.
 * @returns {number} Epoch milliseconds, 0 when the directory does not exist.
 */
export function newestSourceMtime(pluginDir) {
  /** @type {string[]} */
  const stack = [join(pluginDir, 'src'), join(pluginDir, 'package.json')]
  let newest = 0
  while (stack.length > 0) {
    const path = stack.pop()
    if (path === undefined || !existsSync(path)) continue
    const stat = statSync(path)
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) stack.push(join(path, name))
      continue
    }
    // Only file contents decide freshness: a directory's mtime changes when an
    // entry is created, not when a file is edited, and counting it made every
    // archive look stale against the checkout it was packed from.
    newest = Math.max(newest, stat.mtimeMs)
  }
  return newest
}

/**
 * Whether the tarball predates the sources it claims to be built from.
 *
 * The driver installs the newest tarball in the package directory, so a checkout
 * that forgot `pnpm build && node scripts/release/release-plugin.mjs` makes the
 * run measure **an older build**, silently: the agent it provisions is the one
 * that tarball carries, which is exactly how a scenario passed against a plugin
 * whose feature did not exist yet. Nothing but this comparison can notice.
 * @param {string | undefined} tarball The artifact under test, if any.
 * @param {number} sourceMtime Epoch milliseconds of the newest source file.
 * @returns {boolean} True when the sources are newer than the artifact.
 */
export function archiveIsStale(tarball, sourceMtime) {
  if (tarball === undefined || !existsSync(tarball)) return false
  return statSync(tarball).mtimeMs < sourceMtime
}

/**
 * List a tarball's paths.
 *
 * `tar` is what Windows ships as `tar.exe` and what macOS and Linux have; the deleted
 * spec used it for the same reason. A missing `tar` is reported rather than assumed
 * clean — "could not look" must not read as "fine".
 *
 * @param {string} tarball
 * @returns {{ ok: true, entries: string[] } | { ok: false, error: string }}
 */
function listEntries(tarball) {
  const result = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.error !== undefined && result.error !== null) return { ok: false, error: String(result.error.message) }
  if (result.status !== 0) return { ok: false, error: `tar exited ${String(result.status)}: ${String(result.stderr ?? '').slice(0, 200)}` }
  return { ok: true, entries: String(result.stdout ?? '').split('\n').filter(line => line !== '') }
}

/**
 * Inspect the artifact under test.
 *
 * @param {string} [tarball] Explicit tarball; defaults to the newest one.
 * @returns {PackageInspection} What is wrong with it, if anything.
 */
export function inspectPluginTarball(tarball = newestPluginTarball()) {
  if (tarball === undefined || !existsSync(tarball)) return { inspected: false, problems: [], entries: 0 }
  const listed = listEntries(tarball)
  if (!listed.ok) return { inspected: true, tarball, entries: 0, problems: [`could not list the archive: ${listed.error}`] }
  const entries = listed.entries
  /** @type {string[]} */
  const problems = []
  const nested = entries.filter(entry => entry.includes('/node_modules/'))
  if (nested.length > 0) {
    problems.push(`${String(nested.length)} nested node_modules entr(ies), e.g. ${nested[0] ?? ''}`)
  }
  const fork = entries.filter(entry => entry.includes('dsh-waypoint-terminal-controller'))
  if (fork.length > 0) {
    problems.push(`bundles a terminal-controller fork, e.g. ${fork[0] ?? ''}`)
  }
  return { inspected: true, tarball, entries: entries.length, problems }
}
