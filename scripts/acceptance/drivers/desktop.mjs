/**
 * Start an isolated DSH Desktop application and hand back its window.
 *
 * The harness could not drive the desktop shell, and the reason was structural:
 * `startHost` booted `dsh web` and navigated a browser at it, so the page's
 * carrier was decided by the host's launch line rather than by the scenario.
 * `drivers/page.mjs` fixes that half. This module supplies the other: a real
 * Electron window, from a real application, that a `desktop` scenario can click.
 *
 * ## Isolation, and why it is not optional
 *
 * The existing `desktop.mjs` attaches to whatever application is already running.
 * That is right for a hand-run check on the operator's own machine and wrong for
 * acceptance: it would install the test build into their profile, drive their
 * conversations, and the gate would close their app. So this driver starts its
 * own application instead, with two separate identities:
 *
 * - **`DSH_HOME`** decides which *profile* loads. `resolveDesktopPaths` puts it at
 *   `$DSH_HOME/profiles/desktop`, so a fresh home is a fresh profile — one the
 *   plugin can be installed into without touching the operator's.
 * - **`--user-data-dir`** decides which *application instance* this is.
 *   `claimDesktopSingleInstance` takes `requestSingleInstanceLock()`, which is
 *   keyed on the Electron user-data directory. Without this flag the new process
 *   would fail the lock and quit immediately; with it, both applications run
 *   side by side.
 *
 * Both facts were measured, not assumed: an isolated instance started beside a
 * running application reports `DevTools listening on ws://127.0.0.1:<port>`, prints
 * its own `dsh web:` URL, and leaves the other one untouched.
 *
 * ## The plugin reaches the profile through the supported path
 *
 * `dsh plugin --profile desktop add` is refused at argument parse
 * (`rejectElectronProfile`), and the switch that permits it is an in-process
 * parameter of the exported `runCli`, not a CLI option. `scripts/dev/install-local.mjs`
 * exists for exactly that reason and already imports the function. Rather than
 * reimplement it here, this driver runs that script with `DSH_HOME` pointed at the
 * throwaway home and `DSH_INSTALL_TARBALL` naming the build under test, which is
 * the script's own documented hand-over: the child installs what it is given and
 * stages nothing.
 *
 * @module scripts/acceptance/drivers/desktop
 */
import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appExecutable } from '../../lib/dsh-runtime.mjs'
import { repoRoot } from '../../lib/paths.mjs'
import { newestPluginTarball } from '../package-contract.mjs'
import { redact } from '../redact.mjs'
import { connectPage } from './page.mjs'
import { addAndWaitConnected, patchYaml, stopChild, waitForExit, writeSshConfig } from './host.mjs'

/**
 * @typedef {import('node:child_process').ChildProcess} ChildProcess
 * @typedef {import('@playwright/test').Page} Page
 * @typedef {import('@playwright/test').Browser} Browser
 */

/**
 * How long the application may take to answer on its DevTools port.
 *
 * A cold Electron start plus a Host boot is slower than `dsh web`, and this is
 * the same budget `connectDesktop` defaults to, which is what a hand-run check
 * already tolerates on this machine.
 */
const ATTACH_TIMEOUT_MS = 150_000

/**
 * Pick a loopback port nothing is listening on.
 *
 * `--remote-debugging-port=0` would let Chromium choose, but the chosen port is
 * then only discoverable from a file this driver would have to poll; asking the
 * OS for a free port and passing it is shorter and has one fewer failure mode.
 * The race between closing this server and the application binding is real but
 * negligible in a test run, and a lost race surfaces as a DevTools port that
 * never answers — reported with the log, not as a hang.
 *
 * @returns {Promise<number>}
 */
async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => { resolvePort(port) })
    })
  })
}

/**
 * Install this build's plugin into one throwaway home's desktop profile.
 *
 * @param {string} home Temporary DSH home.
 * @param {string} pluginSpec Tarball under test.
 * @returns {void}
 */
function installPlugin(home, pluginSpec) {
  const script = join(repoRoot, 'scripts', 'dev', 'install-local.mjs')
  if (!existsSync(script)) throw new Error(`desktop driver: ${script} is missing`)
  try {
    execFileSync(process.execPath, [script, '--profile', 'desktop'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DSH_HOME: home,
        // The script's own hand-over: the child installs this tarball and stages
        // nothing, which keeps the run measuring the build the caller named.
        DSH_INSTALL_TARBALL: pluginSpec,
        E2E_INSTALL_SKIP_BUILD: '1',
      },
      stdio: 'pipe',
      timeout: 600_000,
    })
  } catch (error) {
    const failure = /** @type {{ stdout?: unknown, stderr?: unknown }} */ (error)
    const stdout = String(failure.stdout ?? '')
    const stderr = String(failure.stderr ?? '')
    throw new Error(
      `desktop driver: installing the plugin into ${home} failed\n`
      + `${redact(`${stdout}\n${stderr}`).split('\n').slice(-25).join('\n')}`,
    )
  }
}

/**
 * What a started desktop application exposes to a scenario.
 *
 * Shaped like {@link import('./host.mjs').StartedHost} so `run.mjs` can hold
 * either carrier in one variable: the fields a scenario and the runner read are
 * the same, and only their origin differs.
 *
 * @typedef {object} StartedDesktop
 * @property {string} home Temporary DSH home; safe to delete.
 * @property {string} url The application's own page URL (`dsh-app://app/…`).
 * @property {string} endpoint DevTools endpoint this instance listens on.
 * @property {string} logPath Concatenated application stdout/stderr.
 * @property {Page} page The application window.
 * @property {Browser} browser
 * @property {'desktop'} carrier
 * @property {ChildProcess} child
 * @property {() => Promise<void>} close Stop the application and remove the home.
 */

/**
 * Start an isolated desktop application wired to a real host.
 *
 * @param {object} options
 * @param {string} options.target SSH destination the application will connect to.
 * @param {string} [options.pluginSpec] Tarball under test; defaults to the built one.
 * @param {boolean} [options.addHost] Add and connect the host (default true).
 * @param {Record<string, unknown>} [options.pluginConfig] Extra plugin config keys,
 *   merged over the same defaults the web carrier uses.
 * @returns {Promise<StartedDesktop>} The started application.
 */
export async function startDesktop(options) {
  const destination = options.target
  if (destination === '') throw new Error('startDesktop: a target destination is required')
  const executable = appExecutable()
  if (executable === undefined) {
    throw new Error('desktop driver: no DSH Desktop application found; set DSH_APP_EXECUTABLE')
  }
  const pluginSpec = options.pluginSpec ?? newestPluginTarball()
  if (pluginSpec === undefined || !existsSync(pluginSpec)) {
    throw new Error('desktop driver: no plugin tarball; run `node scripts/release/release-plugin.mjs`')
  }

  const home = mkdtempSync(join(tmpdir(), 'dsh-waypoint-desktop-'))
  const userData = join(home, 'userdata')
  mkdirSync(userData, { recursive: true })
  mkdirSync(join(home, 'waypoint'), { recursive: true })
  // The same patch layer the web carrier writes, for the same reasons: discovery
  // must read this run's own SSH config (`ssh` would otherwise fall back to the
  // operator's `~/.ssh/config` and every alias they own would leak into the run),
  // and nothing may be installed on the remote.
  const sshConfigPath = writeSshConfig(home, destination)
  installPlugin(home, pluginSpec)
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(
    join(home, 'profiles', 'desktop', 'cordis.patch.yml'),
    `${patchYaml(sshConfigPath, options.pluginConfig ?? {})}\n`,
  )

  const port = await freePort()
  const endpoint = `http://127.0.0.1:${String(port)}`
  const logPath = join(home, 'app.log')
  const logStream = createWriteStream(logPath)

  const child = spawn(
    executable,
    [
      `--remote-debugging-port=${String(port)}`,
      `--user-data-dir=${userData}`,
    ],
    {
      cwd: home,
      env: {
        ...withoutRunAsNode(process.env),
        DSH_HOME: home,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  )
  child.stdout?.pipe(logStream)
  child.stderr?.pipe(logStream)

  try {
    const attached = await connectPage('desktop', { endpoint, timeoutMs: ATTACH_TIMEOUT_MS })
    if (options.addHost !== false) await addAndWaitConnected(attached.page, destination)
    return {
      home,
      url: attached.url,
      endpoint,
      logPath,
      get page() { return attached.page },
      browser: attached.browser,
      carrier: 'desktop',
      child,
      async close() {
        await attached.close().catch(() => {})
        stopChild(child)
        await waitForExit(child)
        logStream.end()
        if (process.env.DSH_WAYPOINT_E2E_KEEP_HOME === '1') return
        for (let attempt = 0; attempt < 10; attempt += 1) {
          try {
            rmSync(home, { recursive: true, force: true })
            return
          } catch (error) {
            if (attempt === 9) {
              process.stderr.write(`acceptance: could not remove ${home}: ${redact(String(error))}\n`)
              return
            }
            await new Promise(done => setTimeout(done, 300))
          }
        }
      },
    }
  } catch (error) {
    stopChild(child)
    await waitForExit(child)
    logStream.end()
    const log = existsSync(logPath) ? redact(readLast(logPath)) : '<no log>'
    throw new Error(`${String(error)}\n--- ${logPath} ---\n${log}`)
  }
}

/**
 * An environment with `ELECTRON_RUN_AS_NODE` removed.
 *
 * The application binary is a plain Node process while that variable is set, and
 * this repository's own tooling sets it: the CLI launcher exports it so the binary
 * can read `app.asar`, and a shell that ran any of that inherits it. A child
 * spawned with it set starts no window at all and exits quietly — the failure
 * looks like a DevTools port that never answers, which is a long way from the
 * cause. Deleting the key is not enough: `spawn` treats `undefined` as "inherit".
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
function withoutRunAsNode(env) {
  const copy = { ...env }
  delete copy.ELECTRON_RUN_AS_NODE
  return copy
}

/**
 * The tail of a log file, for a failure report.
 *
 * @param {string} path
 * @returns {string}
 */
function readLast(path) {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(-25).join('\n')
  } catch {
    return '<unreadable>'
  }
}
