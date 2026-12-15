/**
 * The identity of a packaged build, and whether an install really landed it.
 *
 * A version recorded in a profile is a claim, not an observation. The desktop
 * profile here once recorded a freshly packed plugin whose embedded remote agent
 * tarball was an older build: the plugin had been repacked after a rebuild that
 * did not rebuild the agent, and every check that compared versions passed. The
 * remote host then kept answering `/web-url` without a launch token — a
 * behaviour difference no version comparison could see, because the bundled
 * version was correct and the behaviour was not.
 *
 * These helpers read the artifact instead of trusting it: the plugin tarball's
 * own manifest and its embedded agent tarball file name, then the installed
 * package the profile actually resolves.
 *
 * @module scripts/lib/build-verification
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { profileDirectory } from './dev-install.mjs'

/**
 * The newest modification time under a list of files and directories.
 *
 * `assets/` is excluded by callers because it is output, not source; counting
 * it compares an artifact against a newer artifact and declares every build
 * stale.
 *
 * @param {readonly string[]} inputs Files or directory roots.
 * @returns {number} Epoch milliseconds, 0 when nothing exists.
 */
export function newestMtime(inputs) {
  let newest = 0
  /** @type {string[]} */
  const stack = [...inputs]
  while (stack.length > 0) {
    const path = stack.pop()
    if (path === undefined || !existsSync(path)) continue
    const stat = statSync(path)
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) stack.push(join(path, name))
      continue
    }
    newest = Math.max(newest, stat.mtimeMs)
  }
  return newest
}

/**
 * Whether the bundled agent bundle predates its sources.
 *
 * @param {object} options
 * @param {string} options.agentDir Agent package directory.
 * @param {string} options.built Built bundle path the packer is about to ship.
 * @returns {{ stale: boolean, sourceMtime: number, builtMtime: number }}
 */
export function agentBundleFreshness({ agentDir, built }) {
  const sourceMtime = newestMtime([join(agentDir, 'src'), join(agentDir, 'package.json')])
  const builtMtime = existsSync(built) ? statSync(built).mtimeMs : 0
  return { stale: existsSync(built) && builtMtime < sourceMtime, sourceMtime, builtMtime }
}

/**
 * List one archive's entries.
 *
 * @param {string} tarball Path to a gzip tar archive.
 * @returns {string[]} Entry names without the trailing CR Windows tar writes.
 */
export function tarEntries(tarball) {
  const listed = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  return listed.split('\n').map(line => line.replace(/\r$/u, '')).filter(line => line !== '')
}

/**
 * Read one file out of a gzipped tar archive.
 *
 * @param {string} tarball Archive path.
 * @param {string} entry Exact entry name, e.g. `package/package.json`.
 * @returns {string} UTF-8 content.
 */
export function readTarFile(tarball, entry) {
  return execFileSync('tar', ['-xOzf', tarball, entry], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

/**
 * The version and embedded agent file name a plugin tarball really carries.
 *
 * @param {string} tarball Plugin package tarball.
 * @returns {{ version: string, agentFile: string }} What the archive says.
 */
export function pluginBuildIdentity(tarball) {
  const manifest = JSON.parse(readTarFile(tarball, 'package/package.json'))
  const agents = tarEntries(tarball)
    .filter(entry => /^package\/assets\/dsh-waypoint-agent-[^/]+\.tgz$/u.test(entry))
  if (agents.length !== 1) {
    throw new Error(`plugin archive ${tarball} carries ${String(agents.length)} agent tarballs; expected exactly one`)
  }
  const version = manifest?.version
  if (typeof version !== 'string' || version === '') {
    throw new Error(`plugin archive ${tarball} has no readable version`)
  }
  return { version, agentFile: /** @type {string} */ (agents[0]).slice('package/assets/'.length) }
}

/**
 * The installed plugin's version and embedded agent file under one profile.
 *
 * @param {object} options
 * @param {string} options.dshHome DSH home directory.
 * @param {string} options.profile Profile name.
 * @returns {{ version: string | undefined, agentFile: string | undefined }} What is on disk.
 */
export function installedBuildIdentity({ dshHome, profile }) {
  const directory = join(profileDirectory({ dshHome, profile }), 'node_modules', 'dsh-waypoint')
  const manifestPath = join(directory, 'package.json')
  const version = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))?.version
    : undefined
  const assets = join(directory, 'assets')
  const agentFile = existsSync(assets)
    ? readdirSync(assets).find(name => /^dsh-waypoint-agent-.+\.tgz$/u.test(name))
    : undefined
  return {
    version: typeof version === 'string' ? version : undefined,
    agentFile,
  }
}

/**
 * Prove that the staged plugin actually became the installed plugin.
 *
 * @param {object} options
 * @param {string} options.dshHome DSH home directory.
 * @param {string} options.profile Profile name.
 * @param {string} options.tarball Staged plugin tarball that was installed.
 * @returns {{ version: string, agentFile: string }} The identity both sides agree on.
 */
export function verifyInstalledBuild({ dshHome, profile, tarball }) {
  const expected = pluginBuildIdentity(tarball)
  const actual = installedBuildIdentity({ dshHome, profile })
  if (actual.version !== expected.version) {
    throw new Error(
      `profile ${profile} installed dsh-waypoint ${actual.version ?? '(missing)'}, expected ${expected.version} from ${tarball}`,
    )
  }
  if (actual.agentFile !== expected.agentFile) {
    throw new Error(
      `profile ${profile} installed agent ${actual.agentFile ?? '(missing)'}, expected ${expected.agentFile} from ${tarball}`,
    )
  }
  return expected
}
