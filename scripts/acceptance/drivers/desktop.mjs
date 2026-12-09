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
import { closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
 * How long the application may take to write its own profile manifest.
 *
 * Measured at a few seconds on a warm machine; the budget is generous because a
 * cold Electron start plus a disk that has just been asked for the app binary can
 * be much slower, and this step has no failure mode worth being impatient about.
 */
const PROFILE_INIT_TIMEOUT_MS = 120_000

/**
 * How long the application may take to boot its Host far enough to answer.
 *
 * A desktop start is an Electron launch plus a Host boot plus a profile install,
 * and the window is attachable well before any of that is finished.
 */
const ROUTE_READY_TIMEOUT_MS = 180_000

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
 * @property {ChildProcess} [child] The process this driver started; absent when the
 *   application belongs to a `keep-alive` gate that a resume re-attached to.
 * @property {() => Promise<Page>} reattach Attach a fresh window after the one this
 *   run was driving was replaced by a delivery the shell handed to the OS browser.
 * @property {() => Promise<void>} close Stop the application and remove the home.
 */

/**
 * Start the application once so it initializes its own profile, then stop it.
 *
 * `dsh plugin --profile desktop add` refuses to run until
 * `$DSH_HOME/profiles/desktop/package.json` exists, and nothing on the CLI side
 * creates it: `requireDesktopProfile` only checks for the file, and
 * `loadProfileDirectory` throws rather than initializing when it is missing. The
 * profile is the *application's* to create — its first launch writes the manifest,
 * an empty patch layer and the pnpm settings — which is why the CLI's own advice
 * is "open the Desktop app once, then fully quit it".
 *
 * So the driver does exactly that, against its throwaway home. Measured: the
 * manifest appears within a few seconds, holding `@deepseek-ai/dsh-base` and
 * `@deepseek-ai/dsh-web-app`, and the process can then be stopped.
 *
 * @param {string} executable The Electron binary.
 * @param {string} home Temporary DSH home the application should initialize.
 * @param {string} userData Isolated Electron user-data directory.
 * @param {string} logPath Where to append the launch output.
 * @returns {Promise<void>}
 */
async function initializeProfile(executable, home, userData, logPath) {
  const manifestPath = join(home, 'profiles', 'desktop', 'package.json')
  if (existsSync(manifestPath)) return
  const child = spawn(
    executable,
    [`--user-data-dir=${userData}`],
    {
      cwd: home,
      env: { ...withoutRunAsNode(process.env), DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  )
  const logStream = createWriteStream(logPath, { flags: 'a' })
  child.stdout?.pipe(logStream)
  child.stderr?.pipe(logStream)
  const deadline = Date.now() + PROFILE_INIT_TIMEOUT_MS
  try {
    while (Date.now() < deadline) {
      if (existsSync(manifestPath)) return
      if (child.exitCode !== null) break
      await new Promise(done => setTimeout(done, 500))
    }
    throw new Error(
      `desktop driver: the application did not initialize ${manifestPath} within `
      + `${String(PROFILE_INIT_TIMEOUT_MS)}ms\n${existsSync(logPath) ? redact(readLast(logPath)) : '<no log>'}`,
    )
  } finally {
    logStream.end()
    stopChild(child)
    await waitForExit(child)
  }
}

/**
 * Wait until the plugin's authenticated route answers on the attached page.
 *
 * This is the readiness bar that matters, and it is stricter than "the page
 * loaded" on purpose: a `dsh web` host prints its URL only once it is serving,
 * while the desktop window is created before its Host has a URL and answers 503
 * for a while. Both carriers therefore end up at the same starting point — a page
 * that can talk to this plugin — which is what every `ui.*` verb assumes.
 *
 * The probe asks for `state`, which the plugin answers without touching a host,
 * and accepts only a parsed JSON `ok`. Anything else (a 503, an empty body, a
 * rejected fetch) is a "not yet", not a failure, until the deadline.
 *
 * @param {Page} page
 * @param {string} logPath
 * @returns {Promise<void>}
 */
async function waitForPluginRoute(page, logPath) {
  const deadline = Date.now() + ROUTE_READY_TIMEOUT_MS
  /** @type {string} */
  let last = 'no attempt'
  while (Date.now() < deadline) {
    last = await page.evaluate(async () => {
      try {
        const response = await fetch('/api/dsh-waypoint', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: 'state' }),
        })
        if (!response.ok) return `HTTP ${String(response.status)}`
        const text = await response.text()
        if (text === '') return 'empty body'
        const parsed = JSON.parse(text)
        return parsed?.ok === true ? 'ok' : `answer not ok: ${text.slice(0, 120)}`
      } catch (error) {
        return String(error).slice(0, 200)
      }
    }).catch(error => String(error).slice(0, 200))
    if (last === 'ok') return
    await new Promise(done => setTimeout(done, 500))
  }
  throw new Error(
    `desktop driver: the plugin route did not answer within ${String(ROUTE_READY_TIMEOUT_MS)}ms `
    + `(last: ${last})\n--- ${logPath} ---\n${existsSync(logPath) ? redact(readLast(logPath)) : '<no log>'}`,
  )
}

/**
 * Start an isolated desktop application wired to a real host.
 *
 * @param {object} options
 * @param {string} options.target SSH destination the application will connect to.
 * @param {string} [options.pluginSpec] Tarball under test; defaults to the built one.
 * @param {boolean} [options.addHost] Add and connect the host (default true).
 * @param {Record<string, unknown>} [options.pluginConfig] Extra plugin config keys,
 *   merged over the same defaults the web carrier uses.
 * @param {string} [options.endpoint] Re-attach to an application a `keep-alive`
 *   gate left running, instead of booting another one. Nothing is installed,
 *   provisioned or patched on that path.
 * @param {string} [options.home] The gate's throwaway home, for the log path it carries.
 * @param {string} [options.logPath] The gate's log, so a resumed failure has the
 *   first process's output in it.
 * @returns {Promise<StartedDesktop>} The started application.
 */
export async function startDesktop(options) {
  const destination = options.target
  if (destination === '') throw new Error('startDesktop: a target destination is required')

  // A `keep-alive` resume re-attaches to the application the gate left running
  // instead of booting another one: the reader has just clicked inside that
  // window, so its state *is* the evidence. Nothing is provisioned, installed or
  // patched on this path — the home, the profile and the SSH config are the ones
  // the first process already made.
  if (typeof options.endpoint === 'string' && options.endpoint !== '') {
    const attached = await connectPage('desktop', { endpoint: options.endpoint, timeoutMs: ATTACH_TIMEOUT_MS })
    return {
      home: String(options.home ?? ''),
      url: attached.url,
      endpoint: options.endpoint,
      logPath: String(options.logPath ?? ''),
      get page() { return attached.page },
      browser: attached.browser,
      carrier: 'desktop',
      /**
       * Re-attach again after a delivery destroyed the window this run drove.
       *
       * Detach only: the application belongs to the gate that started it, and a
       * resume that quit it would delete the evidence a reader came back to see.
       */
      async reattach() {
        const next = await connectPage('desktop', { endpoint: options.endpoint, timeoutMs: ATTACH_TIMEOUT_MS })
        return next.page
      },
      async close() {
        await attached.close().catch(() => {})
      },
    }
  }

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
  const logPath = join(home, 'app.log')
  // The application must create its profile before the CLI will install into it.
  await initializeProfile(executable, home, userData, logPath)
  installPlugin(home, pluginSpec)
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(
    join(home, 'profiles', 'desktop', 'cordis.patch.yml'),
    `${patchYaml(sshConfigPath, options.pluginConfig ?? {})}\n`,
  )

  const port = await freePort()
  const endpoint = `http://127.0.0.1:${String(port)}`
  const logFd = openSync(logPath, 'a')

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
      // The application's output goes straight to the log **file descriptor**, not
      // through a pipe this process owns. A `keep-alive` gate ends this process with
      // `process.exit` while the reader still needs the window, and a piped child
      // whose reader has gone gets EPIPE on its next write and quits.
      stdio: ['ignore', logFd, logFd],
      // Detached on Windows too, for the same reason and measured the same way:
      // without it the Electron process is suspended and killed with its parent, so
      // the gate's window was gone by the time the resume ran (`fetch` to the
      // DevTools endpoint refused while the application had logged nothing wrong).
      // With it, a probe that spawns and immediately `process.exit`s leaves a live
      // app answering `/json/version` eight seconds later. `stopChild` already knows
      // how to end the tree on Windows (`taskkill /T`), so the lifecycle is intact.
      detached: true,
    },
  )
  // The child owns the descriptor now; this process's copy would keep the file open
  // after the application exits and the driver has already closed the log.
  closeSync(logFd)
  // A gate ends this process while the application must keep running, so the parent
  // must not wait on it. `stopChild` still ends the tree when the driver owns it.
  child.unref()

  try {
    const attached = await connectPage('desktop', { endpoint, timeoutMs: ATTACH_TIMEOUT_MS })
    // The window exists before the application has finished booting its Host: the
    // DevTools target is created by Chromium, and `dsh-app://app` answers 503 until
    // the backend and its Host URL are ready (`lib/main.js`'s protocol handler).
    // Loading a page in that window therefore succeeds while `fetch('/api/...')`
    // gets an empty body — the failure surfaces as `Unexpected end of JSON input`,
    // which names nothing useful. So the driver waits for the plugin's own route to
    // answer before handing the page to anything that calls it.
    await waitForPluginRoute(attached.page, logPath)
    if (options.addHost !== false) await addAndWaitConnected(attached.page, destination)

    /**
     * The window this driver currently drives.
     *
     * A successful **Open remote Web UI** in this shell hands an address to the OS
     * browser, and the run's own page is what notices: measured on a real host, the
     * CDP session reported "Target page, context or browser has been closed" about
     * three seconds after the click. The application is still running — only the
     * window the delivery replaced is gone — so a scenario with a second step needs
     * a live page again, and re-attaching is the honest way to get one.
     *
     * `attach` re-runs the whole readiness handshake, because the replacement
     * window boots a Host the same way the first one did.
     */
    let live = attached
    const current = () => live.page
    const attach = async () => {
      const next = await connectPage('desktop', { endpoint, timeoutMs: ATTACH_TIMEOUT_MS })
      await waitForPluginRoute(next.page, logPath)
      live = next
      return next.page
    }
    return {
      home,
      url: attached.url,
      endpoint,
      logPath,
      get page() { return current() },
      /**
       * Re-attach after the delivery destroyed the window this run was driving.
       *
       * A verb cannot do this itself: it has no endpoint and no readiness bar, and
       * letting it retry `connectDesktop` would duplicate both. So the driver
       * exposes the one recovery it knows how to perform.
       */
      async reattach() { return await attach() },
      browser: attached.browser,
      carrier: 'desktop',
      child,
      async close() {
        await attached.close().catch(() => {})
        stopChild(child)
        await waitForExit(child)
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
