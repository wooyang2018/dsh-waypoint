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
import { workspaceLibProblems } from '../check/check-workspace-libs.mjs'

/** The plugin package whose tarball is under test. */
const PLUGIN_DIR = join(repoRoot, 'packages', 'local-plugin')

/**
 * What the packed agent's file name says its version is.
 *
 * The name is the record, exactly as it is for the plugin tarball above and for
 * `bundledAgentVersion` in `packages/local-plugin/src/remote/provisioner.ts`:
 * `scripts/build/package-agent.mjs` verifies the packed manifest and the packed
 * `AGENT_VERSION` against the version it is about to name the file, and only then
 * replaces `assets/`. Reading the name keeps this check independent of whether an
 * inner `tar` can be spawned, which is a different failure from a wrong build.
 *
 * @param {string} path A file name or an archive entry.
 * @returns {string} The version, or `''` when the name is not an agent tarball.
 */
export function agentTarballVersion(path) {
  return /dsh-waypoint-agent-(.+)\.tgz$/u.exec(path)?.[1] ?? ''
}

/**
 * The agent version a packed plugin carries, from the entry name inside it.
 *
 * This, not `assets/`, is what a run measures: the driver installs the plugin
 * tarball and the plugin pushes the agent that tarball bundles. The two are not
 * the same file — `pnpm build` refills `assets/`, and only
 * `release-plugin.mjs` packs a plugin around it — so a checkout that rebuilt
 * without repacking ships the *previous* agent, and every `assets/`-based
 * comparison would call that build clean. The archive's own entry list answers
 * without unpacking anything, and `tar -tzf` is already how this module reads
 * the plugin's contents.
 *
 * @param {string} tarball The packed plugin under test.
 * @returns {{ ok: boolean, version: string, error?: string }} The bundled agent version.
 */
export function bundledAgentIn(tarball) {
  const listed = listEntries(tarball)
  if (!listed.ok) return { ok: false, version: '', error: listed.error }
  const entry = listed.entries.find(path => /\/assets\/dsh-waypoint-agent-[^/]+\.tgz$/u.test(path))
  if (entry === undefined) return { ok: false, version: '', error: 'the plugin archive carries no agent tarball' }
  const version = agentTarballVersion(entry)
  if (version === '') return { ok: false, version: '', error: `unreadable agent entry ${entry}` }
  return { ok: true, version }
}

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
 * @param {string} [pluginDir] Directory holding the plugin archives.
 * @returns {string | undefined}
 */
export function newestPluginTarball(pluginDir = PLUGIN_DIR) {
  if (!existsSync(pluginDir)) return undefined
  const candidates = readdirSync(pluginDir)
    .filter(name => /^dsh-waypoint-.*\.tgz$/u.test(name))
    .map(name => join(pluginDir, name))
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
 * @param {string | readonly string[]} pluginDir Or several inputs whose newest file counts.
 * @returns {number} Epoch milliseconds, 0 when the directory does not exist.
 */
export function newestSourceMtime(pluginDir) {
  /** @type {string[]} */
  const inputs = typeof pluginDir === 'string'
    ? [join(pluginDir, 'src'), join(pluginDir, 'package.json')]
    : [...pluginDir]
  const stack = [...inputs]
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
 * The newest source input of any workspace package, not just the plugin's own.
 *
 * The plugin bundles `protocol` and the installer, and its build packs the
 * `remote-agent`. A change in one of those packages makes the old plugin archive
 * stale even when nothing under `packages/local-plugin/src` moved.
 *
 * @param {string} root Repository root.
 * @returns {number} Epoch milliseconds, 0 when no sources exist.
 */
export function workspaceSourceMtime(root = repoRoot) {
  const packagesDir = join(root, 'packages')
  if (!existsSync(packagesDir)) return 0
  const inputs = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(packagesDir, entry.name)
    inputs.push(join(dir, 'src'), join(dir, 'package.json'))
  }
  return newestSourceMtime(inputs)
}

/**
 * The version of the newest agent archive the checkout build produced.
 *
 * `package-agent.mjs` refreshes `assets/` on every build. The packed plugin must
 * carry that exact agent; otherwise a rebuild followed by a stale repack (or a
 * hand-supplied plugin archive) installs a different remote half.
 *
 * @param {string} [assetsDir] The plugin's `assets/` directory.
 * @returns {string | undefined} Agent version, or undefined when no build exists.
 */
export function builtAgentVersion(assetsDir = join(PLUGIN_DIR, 'assets')) {
  if (!existsSync(assetsDir)) return undefined
  const newest = readdirSync(assetsDir)
    .filter(name => /^dsh-waypoint-agent-.+\.tgz$/u.test(name))
    .map(name => ({ name, mtime: statSync(join(assetsDir, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)[0]
  return newest === undefined ? undefined : agentTarballVersion(newest.name)
}

/**
 * Why an archive is not this checkout's current build, if it is not.
 *
 * Timestamps alone miss the exact failure that motivated automatic preparation:
 * `pnpm build` refreshes `lib/` and `assets/`, then repacking an older archive or
 * skipping the pack leaves a tarball that looks newer than the plugin's own
 * sources while its contents and the workspace builds disagree. Both facts are
 * checked here so `--no-build` and `--plugin-spec` cannot silently measure a
 * mixed build.
 *
 * @param {object} options
 * @param {string} options.tarball Plugin archive to inspect.
 * @param {string} [options.root] Repository root.
 * @param {{ name: string, relative: string, reason: string }[]} [options.workspaceProblems] Precomputed lib check.
 * @param {{ ok: boolean, version: string, error?: string }} [options.bundledAgent] Precomputed archive agent.
 * @returns {string[]} Human-readable problems; empty means fresh.
 */
export function archiveFreshnessProblems(options) {
  const root = options.root ?? repoRoot
  const problems = []
  if (!existsSync(options.tarball)) {
    problems.push(`plugin archive does not exist: ${options.tarball}`)
    return problems
  }
  if (archiveIsStale(options.tarball, workspaceSourceMtime(root))) {
    problems.push('the plugin archive predates workspace sources')
  }
  const workspaceProblems = options.workspaceProblems ?? workspaceLibProblems({ root })
  for (const problem of workspaceProblems) {
    problems.push(`${problem.name} ${problem.relative} is ${problem.reason}`)
  }
  const bundled = options.bundledAgent ?? bundledAgentIn(options.tarball)
  const built = builtAgentVersion(join(root, 'packages', 'local-plugin', 'assets'))
  if (built === undefined) {
    problems.push('no built agent archive exists in packages/local-plugin/assets')
  } else if (!bundled.ok) {
    problems.push(bundled.error ?? 'the plugin archive carries no usable agent')
  } else if (bundled.version !== built) {
    problems.push(`the plugin archive carries agent ${bundled.version}, the checkout build produced ${built}`)
  }
  return problems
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
  // `tar.exe` on Windows ends every line with CRLF, and an entry that keeps its
  // `\r` is a different string: `…agent-1.5.1.tgz\r` matches no `$`-anchored
  // pattern, which read as "the archive carries no agent tarball" on a Windows
  // checkout and would have refused every run there.
  return {
    ok: true,
    entries: String(result.stdout ?? '').split('\n').map(line => line.replace(/\r$/u, '')).filter(line => line !== ''),
  }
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
