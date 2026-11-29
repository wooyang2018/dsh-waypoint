/**
 * Where a locally packed plugin lives between "packed" and "installed".
 *
 * `dsh plugin add <tarball>` records the spec it was given in the profile's
 * `package.json` and `pnpm-lock.yaml`, and pnpm resolves that record whenever it
 * has to materialise the package again — including the installs the plugin market
 * performs. A path inside a checkout therefore has a lifetime the profile does
 * not control:
 *
 * - removing the checkout (or the worktree the build came from) deletes the file;
 * - the next dev pack deletes it too, because `release-plugin.mjs` prunes older
 *   `-dev-` tarballs beside the one it just wrote.
 *
 * Either way the profile is left holding a `file:` spec whose target can never
 * come back. A warm pnpm store hides it, because an already-unpacked package is
 * reused without reading the tarball; the first install that has to fetch it
 * again — a different store, a profile copied or reset, a pruned store — fails
 * with `ERR_PNPM_TARBALL_READ_LOCAL_TARBALL`, and nothing in that message points
 * at the development install that caused it. The plugin that is already loaded
 * keeps working, which is what makes the report look like a broken market rather
 * than a broken path. The remote agent had the same defect and was fixed the same
 * way: one fixed file name at a durable location
 * (`packages/installer/src/provision.ts`, `AGENT_PACKAGE_NAME`). This module is
 * the local equivalent.
 *
 * The location is `<DSH_HOME>/waypoint-dev/<profile>/dsh-waypoint.tgz`:
 *
 * - per profile, so one profile's recorded spec can never be re-pointed at
 *   another profile's build;
 * - a fixed name, so the recorded spec stays resolvable across rebuilds. The
 *   `-dev-<stamp>` version inside the tarball still changes every build, and
 *   version plus tarball integrity is what makes pnpm replace the unpacked
 *   files (see `dev-version.mjs`).
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** Package name recorded in a profile's manifest. */
export const PACKAGE = 'dsh-waypoint'

/** File name of the staged build. Fixed on purpose; see the module comment. */
export const PACKAGE_FILE = 'dsh-waypoint.tgz'

/** Directory under `DSH_HOME` that holds staged development builds. */
export const STAGING_DIRECTORY = 'waypoint-dev'

/**
 * The DSH home a profile belongs to.
 *
 * `DSH_HOME` wins when set, which is the rule the CLI, the Host and
 * `test-sandbox.mjs` follow; otherwise the user's `~/.dsh`.
 *
 * @param {Record<string, string | undefined>} [env] Environment to read.
 * @returns {string} Absolute home directory, not yet created.
 */
export function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim()
  return configured !== undefined && configured !== ''
    ? resolve(configured)
    : join(homedir(), '.dsh')
}

/**
 * Reject a profile name that cannot be one path segment.
 *
 * The name reaches a directory here, and a separator or `..` would put the build
 * somewhere other than the profile it is installed into.
 *
 * @param {string} profile Profile name as given on the command line.
 * @returns {string} The same name, when it is usable.
 */
export function assertProfileName(profile) {
  if (profile === '' || profile === '.' || profile === '..' || /[\\/]/u.test(profile)) {
    throw new Error(`invalid profile name ${JSON.stringify(profile)}`)
  }
  return profile
}

/**
 * The directory the DSH CLI installs one profile into.
 *
 * @param {object} options
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @returns {string} `<dshHome>/profiles/<profile>`; it may not exist yet.
 */
export function profileDirectory({ dshHome, profile }) {
  return join(resolve(dshHome), 'profiles', assertProfileName(profile))
}

/**
 * The staged tarball path for one profile.
 *
 * @param {object} options
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @returns {string} Absolute path of `dsh-waypoint.tgz` under the staging directory.
 */
export function devPackageFile({ dshHome, profile }) {
  return join(resolve(dshHome), STAGING_DIRECTORY, assertProfileName(profile), PACKAGE_FILE)
}

/**
 * Whether two paths spell the same file on this platform.
 *
 * Windows compares case-insensitively, because a recorded spec may say `C:/…`
 * while `resolve()` answers `C:\…`.
 *
 * @param {string} left First path.
 * @param {string} right Second path.
 * @param {NodeJS.Platform} [platform] Platform to compare for.
 * @returns {boolean} True when both resolve to the same file name.
 */
export function samePath(left, right, platform = process.platform) {
  const a = resolve(left)
  const b = resolve(right)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Copy a freshly packed tarball to its durable per-profile location.
 *
 * The copy goes to a sibling partial file and is renamed into place, because a
 * profile install may read the previous build at any moment and must never see a
 * half-written tarball. Same directory means same volume, so the rename is
 * atomic (and replaces the previous file on Windows too). A build that is
 * already at the target path is left alone, which is what the re-exec under the
 * application runtime hands over.
 *
 * @param {object} options
 * @param {string} options.source Tarball the packer just wrote.
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @param {number} [options.pid] Suffix source for the partial file name.
 * @returns {string} Absolute path the profile should install.
 */
export function stageDevTarball({ source, dshHome, profile, pid = process.pid }) {
  const target = devPackageFile({ dshHome, profile })
  if (samePath(source, target)) return target

  mkdirSync(dirname(target), { recursive: true })
  const partial = `${target}.partial-${String(pid)}`
  try {
    const expected = statSync(source).size
    copyFileSync(source, partial)
    const written = statSync(partial).size
    if (written !== expected) {
      throw new Error(`staged ${String(written)} of ${String(expected)} bytes into ${partial}`)
    }
    renameSync(partial, target)
  } catch (error) {
    // A failed copy must not leave a partial file where the next run looks.
    try {
      unlinkSync(partial)
    } catch {
      // Nothing to remove, or Windows still holds it; the error below matters more.
    }
    throw error
  }
  return target
}

/**
 * Read the profile manifest when it exists.
 *
 * @param {string} directory Profile directory.
 * @returns {Record<string, any> | undefined} Parsed manifest, or undefined when absent.
 */
function readProfileManifest(directory) {
  const file = join(directory, 'package.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Resolve a `file:` spec against the profile directory.
 *
 * @param {string} spec Recorded dependency spec.
 * @param {string} directory Profile directory a relative spec is relative to.
 * @returns {string | undefined} Absolute path, or undefined for a registry spec.
 */
export function resolveSpec(spec, directory) {
  if (!spec.startsWith('file:')) return undefined
  const raw = spec.slice('file:'.length)
  if (raw === '') return undefined
  return isAbsolute(raw) ? resolve(raw) : resolve(directory, raw)
}

/**
 * What the profile currently records for this package.
 *
 * @param {object} options
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @returns {{ spec: string, resolved: string | undefined } | undefined} The spec, and
 *   its absolute path for a `file:` spec.
 */
export function recordedSpec({ dshHome, profile }) {
  const directory = profileDirectory({ dshHome, profile })
  const manifest = readProfileManifest(directory)
  const dependencies = manifest?.dependencies
  if (dependencies === null || typeof dependencies !== 'object') return undefined
  const spec = /** @type {Record<string, unknown>} */ (dependencies)[PACKAGE]
  if (typeof spec !== 'string' || spec === '') return undefined
  return { spec, resolved: resolveSpec(spec, directory) }
}

/**
 * The recorded `file:` spec whose file is gone, if there is one.
 *
 * This is the state pnpm cannot recover from on its own: the spec is recorded,
 * the target can never come back, and the next install that has to materialise
 * the package fails on it. A warm store hides it until then.
 *
 * @param {object} options
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @returns {{ spec: string, resolved: string } | undefined} The dangling record.
 */
export function danglingSpec({ dshHome, profile }) {
  const recorded = recordedSpec({ dshHome, profile })
  if (recorded === undefined || recorded.resolved === undefined) return undefined
  if (existsSync(recorded.resolved)) return undefined
  return { spec: recorded.spec, resolved: recorded.resolved }
}

/**
 * Remove this package from the profile manifest, leaving the lockfile alone.
 *
 * Dropping the declaration is what lets the next install re-add the dependency
 * from the staged path; pnpm prunes the importer entry for a dependency the
 * manifest no longer declares, so the profile does not need a full re-resolve
 * (which the remote-agent recipe prescribes only as a last resort).
 *
 * @param {object} options
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @returns {boolean} True when a declaration was removed.
 */
export function dropRecordedSpec({ dshHome, profile }) {
  const directory = profileDirectory({ dshHome, profile })
  const manifest = readProfileManifest(directory)
  const dependencies = manifest?.dependencies
  if (manifest === undefined || dependencies === null || typeof dependencies !== 'object') return false
  const record = /** @type {Record<string, unknown>} */ (dependencies)
  if (!Object.prototype.hasOwnProperty.call(record, PACKAGE)) return false
  delete record[PACKAGE]
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return true
}

/**
 * Every dependency in the profile whose local target is missing.
 *
 * Only `file:` and `link:` specs name something local; a registry spec is
 * resolved by version and cannot be checked from here. The list matters because
 * this failure is not specific to this plugin: any missing local spec makes pnpm
 * fail the install that has to materialise it, and the error names the path
 * rather than the tool that recorded it.
 *
 * @param {object} options
 * @param {string} options.dshHome Absolute DSH home.
 * @param {string} options.profile Profile name.
 * @returns {{ name: string, spec: string, resolved: string }[]} Missing local dependencies.
 */
export function danglingDependencies({ dshHome, profile }) {
  const directory = profileDirectory({ dshHome, profile })
  const manifest = readProfileManifest(directory)
  const dependencies = manifest?.dependencies
  if (dependencies === null || typeof dependencies !== 'object') return []
  /** @type {{ name: string, spec: string, resolved: string }[]} */
  const missing = []
  for (const [name, value] of Object.entries(/** @type {Record<string, unknown>} */ (dependencies))) {
    if (typeof value !== 'string') continue
    const prefix = value.startsWith('file:') ? 'file:' : value.startsWith('link:') ? 'link:' : undefined
    if (prefix === undefined) continue
    const raw = value.slice(prefix.length)
    if (raw === '') continue
    const resolved = isAbsolute(raw) ? resolve(raw) : resolve(directory, raw)
    if (!existsSync(resolved)) missing.push({ name, spec: value, resolved })
  }
  return missing
}

/**
 * Whether a path sits inside a git checkout.
 *
 * The walk looks for `.git` in each ancestor, as a directory for an ordinary
 * checkout and as a file for a worktree. A staged build must never be answered
 * from such a location: whatever the file's name, removing the checkout removes
 * it.
 *
 * @param {string} target Path to test; it need not exist.
 * @param {object} [options]
 * @param {(path: string) => boolean} [options.exists] Existence probe, injectable for tests.
 * @returns {boolean} True when some ancestor is a checkout root.
 */
export function insideCheckout(target, { exists = existsSync } = {}) {
  let current = resolve(target)
  for (;;) {
    if (exists(join(current, '.git'))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}
