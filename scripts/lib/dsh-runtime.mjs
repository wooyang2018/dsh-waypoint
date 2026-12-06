/**
 * Where the DeepSeek Harness application lives on this machine, and how to run it.
 *
 * Three scripts need the same four facts — the install root, the Electron binary, the
 * CLI entry inside `app.asar`, and the launcher beside it — and each had assembled
 * them differently: `install-local.mjs` from environment variables plus a hard-coded
 * path with `shell: true` for non-desktop profiles, `test-sandbox.mjs` as an
 * executable-plus-prefix-args pair with no shell, and `extract-dsh-modules.mjs` as a
 * third copy that also needed `ELECTRON_RUN_AS_NODE`. The differences were real
 * (a `.exe` path with a space must not go through a shell; an asar entry is not a
 * real file to `existsSync`), so they belong here once, with the reason attached,
 * instead of three times with the reason attached to whichever copy a reader opened.
 *
 * No shell, anywhere: every argument is already a separate string, and `cmd.exe`
 * would split `D:\...\DeepSeek Harness.exe` at its space — the failure this module
 * exists to prevent.
 *
 * @module scripts/lib/dsh-runtime
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** The packaged application's default install root, per platform. */
function defaultAppRoot() {
  if (process.platform === 'win32') return 'D:\\deepseek-harness'
  // The bundle *is* the root on macOS; `Contents/...` hangs off it.
  if (process.platform === 'darwin') return '/Applications/DeepSeek Harness.app'
  return ''
}

/**
 * The application's install root.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment override, for tests.
 * @returns {string} The root, or `''` on a platform with no packaged application.
 */
export function appRoot(env = process.env) {
  const configured = env.DSH_APP_ROOT?.trim()
  if (configured !== undefined && configured !== '') return configured
  return defaultAppRoot()
}

/**
 * The Electron binary that ships with the application, when this machine has one.
 *
 * `DSH_NODE_EXECUTABLE` and `DSH_APP_EXECUTABLE` are checked first because an
 * operator who moved the install should not have to edit a script. The apple-silicon
 * and Windows defaults are the same paths the installer documents.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment override, for tests.
 * @returns {string | undefined} Absolute path, or nothing when there is no app.
 */
export function appExecutable(env = process.env) {
  const configured = [env.DSH_NODE_EXECUTABLE, env.DSH_APP_EXECUTABLE]
    .map(value => value?.trim())
    .find(value => value !== undefined && value !== '' && existsSync(value))
  if (configured !== undefined) return configured
  if (process.platform === 'win32') {
    const exe = join(appRoot(env), 'DeepSeek Harness.exe')
    return existsSync(exe) ? exe : undefined
  }
  if (process.platform === 'darwin') {
    const exe = join(appRoot(env), 'Contents', 'MacOS', 'DeepSeek Harness')
    return existsSync(exe) ? exe : undefined
  }
  return undefined
}

/**
 * The CLI entry inside the application's `app.asar`.
 *
 * Not a real directory entry: only the Electron binary resolves it, which is why a
 * caller that must `import` it has to be that binary (see `ELECTRON_RUN_AS_NODE`
 * below) and why probing this path with `existsSync` answers false on a host where
 * it works.
 *
 * @param {string} executable The Electron binary whose install root holds `resources`.
 * @returns {string} Absolute path of `lib/bin.js` inside the archive.
 */
export function asarCliEntry(executable) {
  return join(dirname(executable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

/**
 * Candidate `node_modules` roots inside the application, best first.
 *
 * `app.asar` is the packaged form; `resources/app` is what an unpacked build has.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment override, for tests.
 * @returns {string[]} Candidates to probe.
 */
export function asarModulesRoots(env = process.env) {
  const root = appRoot(env)
  if (root === '') return []
  return [
    join(root, 'resources', 'app.asar', 'dsh', 'node_modules'),
    join(root, 'resources', 'app', 'dsh', 'node_modules'),
  ]
}

/**
 * The CLI *launcher* beside the application, for an ordinary profile.
 *
 * A launcher, not the asar entry: it is a real file on disk and can be executed as
 * given, which is what the non-desktop install needs. `.cmd` on Windows is a shim
 * that requires a shell, so it is returned as a path for the caller to decide.
 *
 * @param {string} executable The Electron binary.
 * @returns {string} Absolute path of the launcher beside it.
 */
export function launcherCli(executable) {
  return join(
    dirname(executable),
    'resources',
    'runtime',
    'cli',
    'bin',
    process.platform === 'win32' ? 'dsh.cmd' : 'dsh',
  )
}

/**
 * How to start a CLI entry that lives inside `app.asar`, on Windows.
 *
 * The packaged launcher (`resources/runtime/cli/bin/dsh.cmd`) is a two-line
 * forwarder to exactly this, and it is the shape the CLI needs: the application
 * binary behaves as Node only while `ELECTRON_RUN_AS_NODE` is set, and
 * `--expose-internals` is what the CLI's own launcher passes because parts of the
 * runtime read internals a plain Node start does not expose. Getting either
 * wrong is not a loud failure — without the variable the binary starts the
 * desktop application and opens a window — so the shape is stated once here and
 * every caller asks for it.
 *
 * @param {string} executable The Electron binary.
 * @param {string} entry CLI entry inside the archive, as an argument.
 * @returns {{ command: string, prefixArgs: string[], env: Record<string, string> }}
 */
export function electronCliLaunch(executable, entry) {
  return { command: executable, prefixArgs: ['--expose-internals', entry], env: { ELECTRON_RUN_AS_NODE: '1' } }
}

/**
 * How to run the DSH CLI on this machine, without a shell.
 *
 * The order is what each caller needs: an explicit `DSH_BIN` wins; on macOS the
 * unpacked launcher inside the bundle is a plain executable; on Windows the packaged
 * CLI is only reachable through the Electron binary plus the asar entry as a
 * prefix argument (`ELECTRON_RUN_AS_NODE` makes that binary behave as Node).
 * `env` carries whatever the command needs beyond its argv — empty for a real
 * launcher, `ELECTRON_RUN_AS_NODE` for the application binary — so a caller can
 * spawn the result without knowing which case it got.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment override, for tests.
 * @returns {{ command: string, prefixArgs: string[], env: Record<string, string> }}
 */
export function dshInvocation(env = process.env) {
  const configured = env.DSH_BIN
  if (typeof configured === 'string' && configured !== '' && existsSync(configured)) {
    return { command: configured, prefixArgs: [], env: {} }
  }
  if (process.platform === 'darwin') {
    // The bundle puts its runtime under `Contents/Resources`, capitalised, and the
    // launcher there is a real file rather than an asar entry.
    const macCli = join(appRoot(env), 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
    if (existsSync(macCli)) return { command: macCli, prefixArgs: [], env: {} }
  }
  const executable = appExecutable(env)
  if (process.platform === 'win32' && executable !== undefined) {
    return electronCliLaunch(executable, asarCliEntry(executable))
  }
  return { command: 'dsh', prefixArgs: [], env: {} }
}
