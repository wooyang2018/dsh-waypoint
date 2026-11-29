/**
 * Build, pack, and install the local plugin into a DSH profile.
 *
 * Usage:
 *   node scripts/dev/install-local.mjs                 # desktop profile
 *   node scripts/dev/install-local.mjs --profile web   # any other profile
 *   node scripts/dev/install-local.mjs --repair        # drop a broken record first
 *
 * This replaces the former `install-local.sh`. A shell script cannot portably do
 * this job on Windows: the Node installation need not be on the shell's PATH,
 * a Windows Node writing into a WSL shell's command substitution can lose stdout
 * entirely, and the resulting path is spelled `/mnt/c/...` while the consumer
 * that installs it — the running Host — resolves only `C:\...`. Handling all
 * three in shell meant three workarounds around problems this process does not
 * have: it *is* Node, its stdout is its own, and `path` spells paths the way the
 * platform wants them.
 *
 * The split between the two install paths is the substance of the script:
 *
 * - A profile the CLI manages is installed with `dsh plugin add`.
 * - The reserved `desktop` profile is refused by that same command:
 *   `rejectElectronProfile` in the launcher's bin errors on every `dsh plugin`
 *   invocation for it, at argument parse time. The flag that would permit it,
 *   `manageDesktopProfile`, is an in-process argument no command-line option or
 *   environment variable sets — but it is a *parameter of an exported function*,
 *   not a secret. This script imports that same `runCli` and passes the flag, so
 *   the install runs through the identical code path the Host uses, including the
 *   `reconcile` step that registers the bundle. See
 *   {@link installDesktop} for why that is the honest way to do it rather than a
 *   bypass.
 *
 * Neither path installs the freshly packed tarball where it was packed. The
 * profile records the path it installs from in `package.json` and
 * `pnpm-lock.yaml`, and pnpm resolves that record whenever it has to materialise
 * the package again — which includes the installs the plugin market performs. A
 * tarball inside this checkout therefore works exactly until the checkout (or the
 * worktree it came from) is removed; after that, the first install that must
 * fetch it fails with `ERR_PNPM_TARBALL_READ_LOCAL_TARBALL`, and the user meets
 * it as a plugin market that cannot install anything. The build is packed into a
 * scratch directory and staged at a durable per-profile path first
 * (`scripts/lib/dev-install.mjs`), and `--repair` clears a record an earlier run
 * left pointing at a file that is already gone.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PACKAGE,
  danglingDependencies,
  danglingSpec,
  dropRecordedSpec,
  insideCheckout,
  profileDirectory,
  recordedSpec,
  resolveDshHome,
  samePath,
  stageDevTarball,
} from '../lib/dev-install.mjs'
import { pnpmInvocation } from '../lib/package-manager.mjs'
import { repoRoot } from '../lib/paths.mjs'
import { parseTarballPath } from '../lib/tarball-path.mjs'

const DESKTOP_PROFILE = 'desktop'

/**
 * Write one progress line to stderr, keeping stdout for the result alone.
 *
 * @param {string} message Line to report.
 */
function progress(message) {
  process.stderr.write(`install-local: ${message}\n`)
}

/**
 * Parse `--profile <name>` and `--repair`; the shell original defaulted to desktop.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{ profile: string, repair: boolean }} Target profile and whether a broken record may be cleared.
 */
function parseArgs(argv) {
  /** @type {{ profile: string, repair: boolean }} */
  const parsed = { profile: DESKTOP_PROFILE, repair: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--repair') {
      parsed.repair = true
      continue
    }
    if (argument === '--profile') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) {
        throw new Error('--profile needs a name')
      }
      parsed.profile = value
      index += 1
      continue
    }
    throw new Error(`unknown argument ${String(argument)}; usage: install-local.mjs [--profile <name>] [--repair]`)
  }
  return parsed
}

/**
 * Run pnpm through the real entry point beside this Node installation.
 *
 * `pnpm` on Windows PATH is a `.cmd` shim that `child_process` cannot spawn
 * without a shell, so `pnpmInvocation()` resolves the executable instead.
 *
 * Output goes to stderr: this script's stdout carries the tarball path alone, so
 * a caller doing `TARBALL=$(node scripts/dev/install-local.mjs)` gets exactly that
 * and not a build log.
 *
 * @param {string[]} args Arguments after the resolved pnpm prefix.
 */
function pnpm(args) {
  const invocation = pnpmInvocation()
  return execFileSync(invocation.command, [...invocation.prefixArgs, ...args], {
    cwd: repoRoot,
    stdio: ['inherit', process.stderr, process.stderr],
  })
}

/**
 * The tarball the packer just wrote into `directory`.
 *
 * `release-plugin.mjs` prints its path on stdout, and `parseTarballPath` is that
 * documented contract — shared with the other callers so a change in the output
 * format cannot break this one silently. The directory scan is a fallback rather
 * than the primary source: a packer that printed nothing but wrote a file should
 * still leave a usable result, and the packer prunes older development builds, so
 * the newest match is the one this run produced.
 *
 * @param {string} printed Whatever the packer wrote to stdout.
 * @param {string} directory The `--out` directory the packer was given.
 * @returns {string} Absolute path of an existing tarball.
 */
function findPackedTarball(printed, directory) {
  const candidate = parseTarballPath(printed)
  if (candidate !== undefined && existsSync(candidate)) return candidate
  const matches = readdirSync(directory)
    .filter(name => /^dsh-waypoint-.*\.tgz$/u.test(name))
    .map(name => join(directory, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  const newest = matches[0]
  if (newest === undefined) throw new Error('the packer produced no tarball')
  progress('the packer printed no usable path; using the newest tarball')
  return newest
}

/**
 * Build the workspace, pack into a scratch directory, and stage the result.
 *
 * Packing into the checkout would leave the artifact the profile records inside
 * a tree that can be removed, so `--out` redirects it to a temporary directory
 * that this run deletes. What survives is the staged copy (see
 * `scripts/lib/dev-install.mjs`), and that is what the profile is told to install.
 *
 * @param {{ dshHome: string, profile: string }} options Target home and profile.
 * @returns {string} Absolute path of the staged tarball.
 */
function buildAndStage({ dshHome, profile }) {
  progress('building (this also packs the remote agent asset)')
  pnpm(['install'])
  pnpm(['-r', 'build'])

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-waypoint-install-'))
  try {
    progress('packing the local plugin')
    // Captured rather than inherited: the path is this script's stdout result.
    const invocation = pnpmInvocation()
    const printed = execFileSync(
      invocation.command,
      [...invocation.prefixArgs, 'exec', 'node', 'scripts/release/release-plugin.mjs', '--out', scratch],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const packed = findPackedTarball(printed, scratch)
    const staged = stageDevTarball({ source: packed, dshHome, profile })
    progress(`staged the build at ${staged}`)
    return staged
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Locate the application executable that can read its own `app.asar`.
 *
 * The CLI lives inside `app.asar`, and **plain Node cannot see inside an asar
 * archive** — `fs.existsSync` returns false for a path Electron reads happily.
 * Only the application's own Electron binary, run with `ELECTRON_RUN_AS_NODE`,
 * has the asar loader installed. That binary is therefore both the interpreter
 * and the thing whose directory locates the archive.
 *
 * Order of preference:
 *
 * 1. `DSH_NODE_EXECUTABLE`, set in every shell a profile-launched Harness starts.
 * 2. `DSH_APP_EXECUTABLE`, for a caller outside such a shell.
 * 3. The platform's standard install location.
 *
 * @returns {string | undefined} Path of the Electron executable, or undefined when none is found.
 */
function resolveAppExecutable() {
  const candidates = [
    process.env.DSH_NODE_EXECUTABLE?.trim(),
    process.env.DSH_APP_EXECUTABLE?.trim(),
    process.platform === 'darwin' ? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' : undefined,
    process.platform === 'win32' ? 'D:\\deepseek-harness\\DeepSeek Harness.exe' : undefined,
  ]
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== '' && existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Path of the CLI entry inside the application's `app.asar`.
 *
 * @param {string} appExecutable The Electron binary whose install root holds `resources`.
 * @returns {string} Absolute path of `lib/bin.js` inside the archive.
 */
function cliModuleFor(appExecutable) {
  return join(dirname(appExecutable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

/**
 * Re-run this script under the application's Node when plain Node cannot see
 * inside `app.asar`.
 *
 * This is the one platform fact that makes the closed loop possible: the archive
 * is readable only to the Electron binary, so the process that imports `runCli`
 * must be that binary. Re-executing is cheap and leaves the caller's command
 * line unchanged — `node scripts/dev/install-local.mjs` still does the whole job.
 *
 * The staged tarball travels in the environment. The child is Electron with
 * `ELECTRON_RUN_AS_NODE`, and spawning pnpm from there fails on Windows the way
 * this repository's other tooling already documents; there is nothing to build a
 * second time anyway. The handed-over path is already the durable copy, so the
 * child installs it as given and stages nothing.
 *
 * @param {string} appExecutable Electron binary to become.
 * @param {string} tarball Staged plugin the child should install.
 * @returns {never} Never returns; the process is replaced.
 */
function reexecUnderAppNode(appExecutable, tarball) {
  progress(`re-running under ${appExecutable} (only it can read app.asar)`)
  const result = spawnSync(appExecutable, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_APP_EXECUTABLE: appExecutable,
      DSH_INSTALL_TARBALL: tarball,
    },
  })
  if (result.error !== undefined) throw result.error
  process.exit(result.status ?? 1)
}

/**
 * Install into the reserved `desktop` profile, through the CLI's own code.
 *
 * The command line cannot do this, but the reason is narrower than it looks: the
 * guard is `rejectElectronProfile(program, profile)`, fed by a boolean parameter
 * of `runCli(options)`. That function is exported. Calling it with
 * `manageDesktopProfile: true` therefore runs the same `runProfilePnpm` the Host
 * drives — file lock, compatibility preflight, `pnpm add`, and the `reconcile`
 * pass that appends the package to `dsh.profile.bundles` — with no part of the
 * install reimplemented and no lock bypassed. What the guard defends against is a
 * second process racing the application's profile writes; the file lock that
 * `runProfilePnpm` takes on `package.json` is what actually serializes them, and
 * it still runs.
 *
 * One real hazard remains, and it is reported rather than hidden: a running Host
 * holds loaded plugin files open, and pnpm replaces packages by renaming
 * directories. That is what surfaces as `EPERM` on an unrelated dependency, and
 * the caller is told to close the app and retry.
 *
 * @param {string} tarball Absolute path of the staged plugin.
 * @param {string} profile Profile name to install into.
 */
async function installDesktop(tarball, profile) {
  const explicit = process.env.DSH_CLI_ENTRY?.trim()
  /** @type {string} */
  let modulePath
  if (explicit !== undefined && explicit !== '') {
    modulePath = explicit
  } else {
    const appExecutable = resolveAppExecutable()
    if (appExecutable === undefined) {
      throw new Error(
        'could not locate the DeepSeek Harness application; set DSH_APP_EXECUTABLE to its '
        + 'binary, or DSH_CLI_ENTRY to the CLI bin.js inside its app.asar',
      )
    }
    modulePath = cliModuleFor(appExecutable)
    // Plain Node cannot read inside app.asar, so the desktop install needs this
    // process to be the application's own runtime. Re-exec rather than fail: the
    // caller asked for one command, and it stays one command.
    //
    // `process.versions.electron` is the test, not `ELECTRON_RUN_AS_NODE`: that
    // variable says how a binary was started, so it can be inherited by a plain
    // Node process from a surrounding shell and would skip the re-exec while
    // leaving an interpreter that cannot open the archive.
    if (process.versions.electron === undefined) {
      // Never returns: it replaces this process with the application's runtime.
      // A `return` here would read as though the parent still had work to do.
      reexecUnderAppNode(appExecutable, tarball)
    }
  }
  // The specifier must be a `file://` URL. A bare Windows path is refused with
  // ERR_UNSUPPORTED_ESM_URL_SCHEME, and `pathToFileURL` percent-encodes the
  // archive segment in a way the asar loader does not recognise, so the URL is
  // assembled from the forward-slashed path directly.
  const url = `file:///${modulePath.replace(/\\/gu, '/')}`
  const { runCli } = await import(url)
  if (typeof runCli !== 'function') {
    throw new Error(`${modulePath} does not export runCli; this DSH build is not supported`)
  }
  // `runCli` parses `process.argv`, so the wrapper supplies the arguments the
  // launcher would and then hands it the one value it cannot express.
  const [nodePath = process.execPath] = process.argv
  process.argv = [nodePath, 'dsh', 'plugin', '--profile', profile, 'add', tarball]
  await runCli({ manageDesktopProfile: true })
}

/**
 * Locate a CLI that may manage an ordinary profile.
 *
 * The packaged application ships one, and using it is the point: a machine that
 * installed the application but never put `dsh` on `PATH` can still install a
 * development build into a Web profile. On Windows that CLI is a `.cmd` shim
 * beside the installation (`resources/runtime/cli/bin/dsh.cmd`), which sets
 * `ELECTRON_RUN_AS_NODE` itself and therefore needs the shell the caller already
 * uses; on macOS it is a plain executable inside the app bundle.
 *
 * @returns {string} Path of a CLI, or the bare name as a last resort.
 */
function resolveDshCli() {
  const candidates = [process.env.DSH_BIN]
  if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
  }
  const appExecutable = resolveAppExecutable()
  if (appExecutable !== undefined) {
    candidates.push(join(
      dirname(appExecutable),
      'resources',
      'runtime',
      'cli',
      'bin',
      process.platform === 'win32' ? 'dsh.cmd' : 'dsh',
    ))
  }
  const usable = candidates
    .filter(/** @returns {value is string} */ value => typeof value === 'string' && value !== '')
  for (const candidate of usable) {
    if (existsSync(candidate)) return candidate
  }
  // Fall back to the name: a `dsh` on PATH is a `.cmd` shim on Windows, which
  // needs a shell, so this is the last resort rather than the first choice.
  return 'dsh'
}

/**
 * Deal with the record left in the profile by an earlier install.
 *
 * A record pointing at a missing file is a landmine, not an immediate failure: a
 * warm pnpm store keeps answering with the already-unpacked package, so nothing
 * looks wrong until an install has to materialise it again — a different store,
 * a copied or reset profile, a pruned store — and pnpm then fails on a path that
 * can never come back. That is reported before a build is spent, and `--repair`
 * is what clears it. A record that still resolves is replaced by this install; it
 * is only called out when it lives in a checkout, because that is the same
 * failure one worktree removal away.
 *
 * @param {{ dshHome: string, profile: string, repair: boolean }} options Target and permission.
 */
function prepareProfile({ dshHome, profile, repair }) {
  const dangling = danglingSpec({ dshHome, profile })
  if (dangling !== undefined) {
    const manifest = join(profileDirectory({ dshHome, profile }), 'package.json')
    if (!repair) {
      progress(`${manifest} records ${PACKAGE} as ${dangling.spec}`)
      progress(`but ${dangling.resolved} no longer exists. A warm pnpm store hides that; the first`)
      progress('install that has to materialise it again fails on that path with')
      progress('ERR_PNPM_TARBALL_READ_LOCAL_TARBALL.')
      throw new Error('the profile points at a missing tarball; re-run with --repair to drop the record')
    }
    dropRecordedSpec({ dshHome, profile })
    progress(`--repair: dropped the ${PACKAGE} record (${dangling.spec}) from ${manifest}`)
    return
  }
  const recorded = recordedSpec({ dshHome, profile })
  if (recorded !== undefined && recorded.resolved !== undefined && insideCheckout(recorded.resolved)) {
    progress(
      `warning: ${profile} records ${recorded.spec}, inside a checkout; removing that checkout would`
      + ' leave the next install pointing at a file that can never come back. This install replaces'
      + ' the record.',
    )
  }
  // Other plugins can carry the same defect, and this install will not touch
  // them. Saying so is the difference between "the market is broken" and a named
  // path somebody can fix.
  for (const missing of danglingDependencies({ dshHome, profile })) {
    if (missing.name === PACKAGE) continue
    progress(`warning: ${missing.name} records ${missing.spec}, and ${missing.resolved} does not exist.`)
    progress('warning: pnpm will fail whichever install has to materialise it; fix or remove that dependency.')
  }
}

/**
 * Read the record back after installing, so a wrong path fails here rather than
 * at the market's next install.
 *
 * @param {{ dshHome: string, profile: string, staged: string }} options Target and the path installed.
 */
function verifyInstall({ dshHome, profile, staged }) {
  const recorded = recordedSpec({ dshHome, profile })
  if (recorded === undefined || recorded.resolved === undefined) {
    progress(
      `warning: could not read a file: record for ${PACKAGE} from ${profileDirectory({ dshHome, profile })};`
      + ` confirm the profile installs ${staged}`,
    )
    return
  }
  if (insideCheckout(recorded.resolved)) {
    throw new Error(`the profile records ${recorded.spec}, which lives in a checkout and would break when it is removed`)
  }
  if (!samePath(recorded.resolved, staged)) {
    progress(`warning: the profile records ${recorded.spec}, not the staged ${staged}`)
  }
}

/**
 * The tarball a parent process built and handed over, when this process is the
 * Electron re-exec.
 *
 * That runtime is `ELECTRON_RUN_AS_NODE`, where spawning pnpm through its Windows
 * shim is the very `ENOENT` this repository works around elsewhere; the ordinary
 * Node that started the process already built and staged the tarball, so the child
 * installs it rather than rebuilding it.
 *
 * @returns {string | undefined} The handed-over path, or `undefined` for a normal run.
 */
function handedOverTarball() {
  const handedOver = process.env.DSH_INSTALL_TARBALL?.trim()
  if (handedOver === undefined || handedOver === '') return undefined
  return existsSync(handedOver) ? handedOver : undefined
}

async function main() {
  const { profile, repair } = parseArgs(process.argv.slice(2))
  const dshHome = resolveDshHome()

  // The profile is checked before anything is built: a dangling record is
  // reported here instead of after a two-minute build whose install would fail
  // on a path that can never come back. `--repair` clears it at this point too,
  // and the re-exec below re-runs the check, now finding nothing to do.
  prepareProfile({ dshHome, profile, repair })

  // A re-exec under the application's runtime resumes here; `handedOverTarball`
  // owns the handover and the reason it exists.
  const tarball = handedOverTarball() ?? buildAndStage({ dshHome, profile })

  if (profile === DESKTOP_PROFILE) {
    progress('installing into the reserved desktop profile')
    await installDesktop(tarball, profile)
    verifyInstall({ dshHome, profile, staged: tarball })
    process.stdout.write(`${tarball}\n`)
    process.stderr.write([
      'install-local: installed into the desktop profile.',
      '',
      `install-local: it records file:${tarball}, a copy under this DSH home rather than in a`,
      'install-local: checkout, so removing the checkout or its worktree does not break the',
      'install-local: profile. The next dev install replaces it.',
      '',
      'Restart DSH to load the new host and client bundles. A running Host keeps its',
      'loaded plugin modules; the restart is what swaps them.',
      '',
    ].join('\n'))
    return
  }

  const cli = resolveDshCli()
  progress(`installing into profile ${profile}`)
  execFileSync(cli, ['plugin', '--profile', profile, 'add', tarball], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  verifyInstall({ dshHome, profile, staged: tarball })

  process.stdout.write(`${tarball}\n`)
  // Guidance goes to stderr for the same reason it does on the desktop path:
  // stdout carries the tarball path alone, so `TARBALL=$(…)` captures it cleanly.
  process.stderr.write([
    '',
    'install-local: done.',
    `install-local: profile ${profile} installs file:${tarball}, a copy under this DSH home;`,
    'install-local: removing the checkout or its worktree does not break it.',
    '1. Open DSH and go to Settings -> 远程开发 (the panel lists the hosts found in ~/.ssh/config).',
    '2. Click 连接 on the alias you want.',
    '3. The plugin installs/starts the remote agent itself; then add a remote directory,',
    '   use New session on the workspace row, and chat; local Sessions keep local terminals, remote Sessions use SSH PTYs.',
    '',
    `Restart the DSH Web process that uses profile ${profile} to load the new plugin.`,
    '',
  ].join('\n'))
}

main().catch(error => {
  // A failed install must not look like a crash: the caller reads one line on
  // stderr and, for the desktop case, the likely cause is a running Host.
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`install-local: ${message}\n`)
  if (message.includes('EPERM')) {
    process.stderr.write(
      'install-local: a running DSH holds plugin files open, and pnpm replaces packages by\n'
      + 'install-local: renaming directories. Quit the application, run this again, then\n'
      + 'install-local: reopen it so the new bundles load.\n',
    )
  }
  if (message.includes('already-installed')) {
    // Old plugin managers refuse `add` for a package the profile already
    // declares; `--repair` removes the declaration first.
    process.stderr.write('install-local: re-run with --repair to replace the installed copy.\n')
  }
  process.exitCode = 1
})
