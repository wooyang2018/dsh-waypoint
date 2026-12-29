/**
 * Boot a real DSH Web host wired to a real SSH destination, and drive it.
 *
 * This is the third driver in the acceptance harness, and the one that answers
 * what neither of the others can:
 *
 * - the `agent` driver talks to the remote agent directly, which proves the
 *   remote half but never mounts this plugin;
 * - this `host` driver runs a real `dsh web` with the plugin installed and talks
 *   to the same authenticated `/api/dsh-waypoint` route the browser calls, so the
 *   mirror, the workspace registry and the session controller are the real
 *   objects;
 * - the `ui` driver is this one plus a page: `run.mjs` calls the same
 *   `startHost` for both, and a `ui` run additionally puts `page` in the verb
 *   context. Nothing else differs, which is why a `ui` scenario that never
 *   touches `context.page` is just a `host` scenario with a browser open.
 *
 * It replaces the fixture the Playwright suite used. The parts worth keeping are
 * the platform workarounds — a Windows `dsh.cmd` cannot be spawned, and the CLI
 * entry lives inside `app.asar`, which only Electron can read. The parts that
 * were fake are gone: the remote is a real machine, `ssh` is the real binary, and
 * the agent is the one this repository ships.
 *
 * Isolation has to be total, because the target is somebody's machine: a
 * temporary `DSH_HOME`, a one-host temporary SSH config, and
 * `autoProvision: false` so nothing is installed remotely. The driver adds the
 * host as remote-direct, so the remote service environment is left alone.
 *
 * @module scripts/acceptance/drivers/host
 */
import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { electronCliLaunch } from '../../lib/dsh-runtime.mjs'
import { readManifest, repoRoot } from '../../lib/paths.mjs'
import { newestPluginTarball } from '../package-contract.mjs'
import { LOCAL_SCRIPTED_MODELS, startLocalScriptedModel } from '../local-scripted-model.mjs'
import { redact } from '../redact.mjs'
import { connectPage } from './page.mjs'

/**
 * @typedef {import('node:child_process').ChildProcess} ChildProcess
 * @typedef {import('@playwright/test').Browser} Browser
 * @typedef {import('@playwright/test').Page} Page
 */

/**
 * One spawnable command plus the environment it needs.
 *
 * @typedef {object} Launch
 * @property {string} command
 * @property {string[]} prefixArgs
 * @property {Record<string, string>} env
 */

/** How long `dsh web` may take to print its tokenized URL. */
const START_TIMEOUT_MS = 120_000

/** How long a host may take to reach `connected` after `host/add`. */
const CONNECT_TIMEOUT_MS = 120_000

/**
 * How long a host that provisions the remote agent on first connect may take.
 *
 * The first connection runs the installer on the remote host: pnpm materialises
 * DSH and the agent into a throwaway home, which was measured to exceed the
 * ordinary two-minute cap while the phase was still `installing`. Scenarios that
 * declare `autoProvision: true` already allow their later `host.wait-connected`
 * steps ten minutes for the same work; the driver's initial connect now matches
 * that budget instead of failing before the first step could run.
 */
export const PROVISIONING_CONNECT_TIMEOUT_MS = 600_000

/**
 * How long `initialConnectTimeoutMs` allows for a configuration's first connect.
 *
 * @param {Record<string, unknown> | undefined} pluginConfig Config passed to the driver.
 * @returns {number} Milliseconds.
 */
export function initialConnectTimeoutMs(pluginConfig) {
  return pluginConfig?.autoProvision === true ? PROVISIONING_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS
}

/**
 * Ports Chromium refuses to navigate to (`ERR_UNSAFE_PORT`).
 *
 * The OS may hand `listen(0)` one of these — on Windows an excluded port range
 * made the host choose 5061 (SIP) — and then the host is running while the
 * browser rejects its URL. A driver asks for a port outside this set instead of
 * discovering the refusal at `page.goto`.
 */
export const CHROMIUM_UNSAFE_PORTS = /** @type {ReadonlySet<number>} */ (new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060,
  5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]))

/**
 * Whether Chromium's network stack refuses connections to this port.
 *
 * @param {number} port Candidate port.
 * @returns {boolean} True when the browser would report ERR_UNSAFE_PORT.
 */
export function isChromiumUnsafePort(port) {
  return !Number.isInteger(port) || port < 1024 || port > 65_535 || CHROMIUM_UNSAFE_PORTS.has(port)
}

/**
 * Pick a loopback port nothing is listening on and Chromium may navigate to.
 *
 * The window between closing the probe and binding by the child is the same
 * small race `desktop.mjs` already accepts; a lost race surfaces as a child that
 * exits before printing its URL, reported with the log.
 *
 * @param {number} [attempts] How many OS-chosen candidates to try.
 * @returns {Promise<number>} A safe loopback port.
 */
export async function selectLoopbackPort(attempts = 32) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = await new Promise((resolvePort, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        const candidate = typeof address === 'object' && address !== null ? address.port : 0
        server.close(() => resolvePort(candidate))
      })
    })
    if (!isChromiumUnsafePort(port)) return port
  }
  throw new Error('could not allocate a loopback port Chromium will open')
}

/** Paths inside a Windows app install, relative to `<app>/resources/runtime/cli/bin`. */
const WIN_APP_ROOT = ['..', '..', '..', '..']
const WIN_CLI_ENTRY = ['..', '..', '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js']

/**
 * Turn a discovered launcher into something `spawn` can start here.
 *
 * On Windows the launcher is `dsh.cmd`, and `child_process` cannot start a
 * `.cmd`: it reports `EFTYPE` before the process exists. Wrapping it in a shell
 * is the obvious workaround and the wrong one — a shell re-parses the argv and
 * changes how stdio is inherited. `dsh.cmd` is a two-line forwarder, so the
 * honest fix is to start what it forwards to.
 *
 * What it forwards to is `electronCliLaunch()` in `scripts/lib/dsh-runtime.mjs`;
 * only the CLI entry differs (this driver starts the desktop-host CLI, not the
 * tarball's `bin.js`), and that entry is a parameter rather than a second copy of
 * the launch shape.
 *
 * @param {string} dshPath Launcher path.
 * @param {NodeJS.Platform} [platform] Injectable for tests.
 * @returns {Launch} A spawnable command.
 */
export function toLaunch(dshPath, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/iu.test(dshPath)) {
    const binDir = join(dshPath, '..')
    return electronCliLaunch(join(binDir, ...WIN_APP_ROOT, 'DeepSeek Harness.exe'), join(binDir, ...WIN_CLI_ENTRY))
  }
  return { command: dshPath, prefixArgs: [], env: {} }
}

/**
 * Locate the DSH CLI on this machine.
 *
 * The list is what the official installers actually produce. A machine that
 * matches none of them is an error naming the override, because a silent skip
 * reads as "the tests passed".
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} Path to a launcher.
 */
export function findDshCli(env = process.env) {
  const candidates = [
    env.DSH_WAYPOINT_E2E_DSH_CLI,
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    'D:\\deepseek-harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
    'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
    join(env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    ...(env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
      .filter(entry => entry.trim() !== '')
      .flatMap(entry => [join(entry, 'dsh'), join(entry, 'dsh.cmd'), join(entry, 'dsh.exe')]),
  ]
  const found = candidates.find(candidate => typeof candidate === 'string' && candidate !== '' && existsSync(candidate))
  if (found === undefined) {
    throw new Error('no DSH CLI found: install the desktop app, or set DSH_WAYPOINT_E2E_DSH_CLI')
  }
  return found
}

/**
 * Locate a Chromium-family browser.
 *
 * The system browser rather than a downloaded one, so a checkout that never ran
 * `playwright install` still works.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} Executable path.
 */
export function findChromium(env = process.env) {
  const candidates = [
    env.DSH_WAYPOINT_E2E_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  const found = candidates.find(candidate => typeof candidate === 'string' && candidate !== '' && existsSync(candidate))
  if (found === undefined) {
    throw new Error('no Chrome or Edge found: install one, or set DSH_WAYPOINT_E2E_CHROME')
  }
  return found
}

/**
 * Stop a child this driver started, together with everything it spawned.
 *
 * `SIGTERM` is a POSIX signal. On Windows node maps it to a TerminateProcess,
 * but the target is the Electron-based DSH launcher: it runs no shutdown
 * handler, and the pnpm/node processes under it are not part of the kill, which
 * leaves the temporary home held open and unremovable. `taskkill /T` walks the
 * tree, which is what this is actually about. On POSIX the launcher is an
 * Electron app too, so the signal targets the process group.
 *
 * @param {ChildProcess} child
 * @returns {void}
 */
export function stopChild(child) {
  if (child.exitCode !== null || child.pid === undefined) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // Already gone, or not ours any more.
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
}

/**
 * What `ssh -G` says an alias expands to.
 *
 * `-G` answers without connecting, so this is safe before any tunnel exists.
 *
 * @typedef {object} SshFacts
 * @property {string} hostname
 * @property {string} user
 * @property {string} port
 */

/**
 * Resolve one destination through the operator's own SSH configuration.
 *
 * The split tolerates CRLF: on Windows `ssh.exe` answers with `\r\n`, and a
 * pattern ending in `$` does not match a line that still carries its `\r`,
 * because `.` excludes that character. The symptom is a silent "no hostname".
 *
 * @param {string} destination Alias or `user@host`.
 * @returns {SshFacts} Resolved fields.
 */
export function sshFacts(destination) {
  const output = execFileSync('ssh', ['-G', destination], { encoding: 'utf8', timeout: 20_000 })
  /** @type {Record<string, string>} */
  const fields = {}
  for (const line of output.split(/\r?\n/u)) {
    const match = /^([a-z]+)\s+(.+)$/u.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) continue
    if (!(match[1] in fields)) fields[match[1]] = match[2].trim()
  }
  return { hostname: fields.hostname ?? '', user: fields.user ?? '', port: fields.port ?? '22' }
}

/**
 * Write a one-host SSH config for the run.
 *
 * Not a privacy measure — hostnames are not secrets here. It is about the
 * picture: discovery renders every alias it reads, so pointing at the operator's
 * real config would publish their whole host list in a screenshot of one host.
 *
 * @param {string} home Temporary DSH home.
 * @param {string} destination Alias to keep.
 * @returns {string} Path of the written config.
 */
export function writeSshConfig(home, destination) {
  const facts = sshFacts(destination)
  if (facts.hostname === '') throw new Error(`ssh -G ${destination} reported no hostname`)
  const path = join(home, 'ssh-config')
  writeFileSync(path, [
    `Host ${destination}`,
    `  HostName ${facts.hostname}`,
    `  User ${facts.user}`,
    `  Port ${facts.port}`,
    '  StrictHostKeyChecking accept-new',
    '',
  ].join('\n'))
  return path
}

/**
 * Run the DSH CLI inside one isolated home.
 *
 * `stdio: 'pipe'` rather than `inherit`: the CLI prints an install log, and a
 * caller capturing stdout would otherwise receive it ahead of what it wanted.
 *
 * @param {Launch} launch
 * @param {string[]} args
 * @param {string} home
 * @returns {void}
 */
function runCli(launch, args, home) {
  execFileSync(launch.command, [...launch.prefixArgs, ...args], {
    env: { ...process.env, ...launch.env, DSH_HOME: home },
    stdio: 'pipe',
    timeout: 300_000,
  })
}

/**
 * The DSH version this build targets.
 *
 * Read from the committed manifest rather than duplicated, so moving the
 * baseline cannot leave the driver installing a runtime CI never tested.
 *
 * @returns {string}
 */
export function dshTargetVersion() {
  const manifest = readManifest(repoRoot)
  const version = manifest.devDependencies?.['@deepseek-ai/dsh-session']
  if (typeof version !== 'string') throw new Error('root package.json no longer pins @deepseek-ai/dsh-session')
  return version
}

/**
 * The plugin config every scenario shares.
 *
 * @param {string} sshConfigPath
 * @param {Record<string, unknown>} extra
 * @returns {string} YAML patch text.
 */
export function patchYaml(sshConfigPath, extra) {
  /** @type {Record<string, unknown>} */
  const config = {
    sshBinary: 'ssh',
    sshConfigPath,
    // Nothing may be installed on the remote. This repository's own docs record
    // what a test that re-provisions actually measures: a build nobody chose.
    autoProvision: false,
    reconnect: false,
    ...extra,
  }
  return [
    '- id: dsh-waypoint',
    '  config:',
    ...Object.entries(config).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`),
  ].join('\n')
}

/**
 * The provider environment a started host inherits.
 *
 * A scripted-model run must never use the operator's real key, so the
 * placeholder replaces any inherited DEEPSEEK_API_KEY for the local scripted
 * model. Every other run leaves the inherited environment untouched.
 *
 * @param {boolean} fixtureModel
 * @returns {Record<string, string>}
 */
export function fixtureModelEnv(fixtureModel) {
  return fixtureModel
    ? {
        DEEPSEEK_API_KEY: 'wp-acceptance-scripted-key',
        ACCEPTANCE_SCRIPTED_MODEL_KEY: 'wp-acceptance-scripted-key',
      }
    : {}
}

/** Provider id the driver adds for a local scripted-model run. */
export const LOCAL_SCRIPTED_PROVIDER_ID = 'acceptance-scripted'

/** Model id the driver adds for a local scripted-model run. */
export const LOCAL_SCRIPTED_MODEL_ID = 'acceptance-scripted'

/** A second valid model id used for child or post-switch scripted turns. */
export const LOCAL_SCRIPTED_SECOND_MODEL_ID = 'acceptance-scripted-alt'

/** Environment variable naming the placeholder key for the local scripted provider. */
export const LOCAL_SCRIPTED_KEY_ENV = 'ACCEPTANCE_SCRIPTED_MODEL_KEY'

/**
 * The provider profile a local scripted-model run adds to the throwaway profile.
 *
 * The endpoint is bound to `127.0.0.1` by the driver, so no credential or
 * network route is involved. `apiKeyEnv` still has to name a variable the Host
 * can resolve; the child environment carries a non-secret placeholder under it.
 *
 * @param {number} port Loopback port the scripted endpoint listens on.
 * @returns {Record<string, unknown>} One `llm-pi-ai.providers` entry.
 */
export function localScriptedProvider(port) {
  return {
    [LOCAL_SCRIPTED_PROVIDER_ID]: {
      displayName: 'Acceptance Scripted',
      apiKeyEnv: LOCAL_SCRIPTED_KEY_ENV,
      api: 'anthropic-messages',
      baseURL: `http://127.0.0.1:${String(port)}`,
      models: LOCAL_SCRIPTED_MODELS.map(model => ({ ...model })),
      // 0.4.0-rc.1 enables dsh-llm-retry and classifies a Messages stream that
      // ends before message_stop as TRANSPORT, which its default normal policy
      // retries. That is right for a provider and wrong for a fixture whose
      // scripted failure models the terminal "Continue generating" state: the
      // second request gets a plain reply instead. Opt out only for this
      // acceptance provider; it still uses the default retryable code list.
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    },
  }
}

/**
 * What a started host exposes to a scenario.
 *
 * @typedef {object} StartedHost
 * @property {string} home Temporary DSH home; safe to delete.
 * @property {string} url Tokenized Web UI URL.
 * @property {string} logPath Concatenated host stdout/stderr.
 * @property {string} sshConfigPath The config discovery must have read.
 * @property {Page} page Authenticated browser page.
 * @property {'web' | 'desktop'} carrier Which host rendered that page.
 * @property {Browser} browser
 * @property {{ kind: string, text: string }[]} consoleMessages What the currently
 *   attached page reported: errors, warnings, page errors and failed requests. A
 *   client-side throw leaves nothing in the DOM or in either side's log, so a run
 *   that only reads the DOM reports it as silence.
 * @property {ChildProcess} child
 * @property {import('../local-scripted-model.mjs').LocalScriptedModel | undefined} localModel
 *   In-process scripted model endpoint for this run, when the scenario declares
 *   `localScriptedModel: true`. Closed with the host.
 * @property {() => Promise<string>} restart Stop and start the same home again.
 * @property {() => Promise<void>} close Stop everything and remove the home.
 */

/**
 * What a caller may ask for.
 *
 * @typedef {object} StartHostOptions
 * @property {string} target SSH destination under test.
 * @property {string} [pluginSpec] Tarball or registry spec; defaults to the built tarball.
 * @property {Record<string, unknown>} [pluginConfig] Extra plugin config keys.
 * @property {Record<string, unknown>} [localModelConfig] Provider profiles to
 *   compose into the throwaway local DSH profile's `llm-pi-ai` row. This is
 *   test setup, not plugin config: it gives the proxy path a local catalog that
 *   differs from the remote host's own catalog.
 * @property {boolean} [localScriptedModel] Start the in-process scripted model
 *   endpoint, add its provider, and make it the throwaway local Host's default
 *   model. Used by scenarios that prove a local-Host model tool call.
 * @property {boolean} [fixtureModel] Replace any inherited provider key with a
 *   non-secret placeholder for the local scripted model.
 * @property {'direct' | 'proxy'} [hostModelSource] Credential source written on
 *   the added host (default `direct`; local-scripted-model scenarios use `proxy`).
 * @property {(home: string) => void} [prepareHome] Runs before the plugin is installed.
 * @property {readonly string[]} [officialBundles] Official optional bundle
 *   packages to install and select in the throwaway profile. Only these names
 *   from the pinned release are accepted; no package is added to another
 *   profile or to the remote installation.
 * @property {boolean} [addHost] Add and connect the host (default true).
 * @property {'web' | 'desktop'} [carrier] Which host renders the page (default `web`).
 */

/**
 * Start an isolated DSH Web host connected to a real SSH destination.
 *
 * @param {StartHostOptions} options
 * @returns {Promise<StartedHost>} The started host.
 */
export async function startHost(options) {
  const destination = options.target
  if (destination === '') throw new Error('startHost: a target destination is required')
  const launch = toLaunch(findDshCli())
  /** @type {import('./page.mjs').CarrierKind} */
  const carrier = options.carrier ?? 'web'

  const home = mkdtempSync(join(tmpdir(), 'dsh-waypoint-acceptance-'))
  options.prepareHome?.(home)
  const sshConfigPath = writeSshConfig(home, destination)
  const pluginSpec = options.pluginSpec ?? newestPluginTarball()
  if (pluginSpec === undefined || !existsSync(pluginSpec)) {
    throw new Error('startHost: no plugin tarball: run `node scripts/release/release-plugin.mjs`, or pass pluginSpec')
  }

  runCli(launch, ['plugin', '--profile', 'web', 'add', pluginSpec], home)
  // The plugin imports these as peers, and a `web` profile's own closure does
  // not necessarily carry them.
  const dshVersion = dshTargetVersion()
  runCli(launch, ['plugin', '--profile', 'web', 'add', `@deepseek-ai/dsh-workspace@${dshVersion}`], home)
  runCli(launch, ['plugin', '--profile', 'web', 'add', `@deepseek-ai/dsh-api-terminal-controller@${dshVersion}`], home)
  // The question card's UI. `@deepseek-ai/dsh-user-questions` is the service the
  // mirror's question bridge rebuilds the waterfall against, and it is already in
  // the closure — but nothing *renders* a question unless this client plugin is
  // composed. Without it a remote `ask_user_question` blocks in `tool/call` with no
  // card anywhere on the page, which reads as a broken bridge rather than a
  // profile missing one UI entry.
  runCli(launch, ['plugin', '--profile', 'web', 'add', `@deepseek-ai/dsh-client-ui-user-questions@${dshVersion}`], home)
  // The same argument one layer over, and it cost a whole scenario to learn: the
  // approval *service* (`dsh-user-approval`) is in the closure, and the mirror's
  // approval bridge claims the waterfall, but nothing draws a card unless this
  // client plugin is composed. Without it a remote tool call that needs approval
  // blocks with no card anywhere on the page — which reads as "the bridge is
  // broken", the same misdiagnosis the line above exists to prevent. A scenario
  // that waits for a card then fails on a timeout that says nothing about why.
  runCli(launch, ['plugin', '--profile', 'web', 'add', `@deepseek-ai/dsh-client-ui-approval@${dshVersion}`], home)
  for (const bundle of options.officialBundles ?? []) {
    if (bundle !== '@deepseek-ai/dsh-experimental-forge-bundle') {
      throw new Error(`startHost: unsupported official optional bundle ${JSON.stringify(bundle)}`)
    }
    runCli(launch, ['plugin', '--profile', 'web', 'add', `${bundle}@${dshVersion}`], home)
  }
  // The native subagent activity switcher is its own client UI plugin. Without
  // it a mirrored parent renders no child entry even when the child mirror is
  // mounted, so a real-browser continuation scenario would wait forever for a
  // control this throwaway profile never installed.
  runCli(launch, ['plugin', '--profile', 'web', 'add', `@deepseek-ai/dsh-client-ui-subagent@${dshVersion}`], home)

  mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
  if ((options.officialBundles ?? []).length > 0) {
    // `plugin add` installs the official optional bundle and saves the profile
    // dependency. Native plugin-manager selection, not a hand-written profile
    // edit, switches its patch layer on; the model comes from the real service.
    const raw = readFileSync(join(home, 'profiles', 'web', 'package.json'), 'utf8')
    const manifest = JSON.parse(raw)
    manifest.dsh ??= {}
    manifest.dsh.profile ??= {}
    manifest.dsh.profile.bundles = [
      ...(manifest.dsh.profile.bundles ?? []),
      ...(options.officialBundles ?? []).filter(bundle => !(manifest.dsh.profile.bundles ?? []).includes(bundle)),
    ]
    writeFileSync(join(home, 'profiles', 'web', 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }
  /** @type {import('../local-scripted-model.mjs').LocalScriptedModel | undefined} */
  let localModel
  let localProviders = ''
  try {
    if (options.localScriptedModel === true) localModel = await startLocalScriptedModel()
    /** @type {Record<string, unknown> | undefined} */
    let providers = options.localModelConfig === undefined ? undefined : { ...options.localModelConfig }
    if (localModel !== undefined) {
      providers = { ...(providers ?? {}), ...localScriptedProvider(localModel.port) }
    }
    if (providers !== undefined) {
      localProviders = `- id: llm-pi-ai\n  config:\n    providers: ${JSON.stringify(providers)}\n`
    }
    if (localModel !== undefined) {
      localProviders += `- id: agent-default-model\n  config:\n    provider: ${LOCAL_SCRIPTED_PROVIDER_ID}\n    model: ${LOCAL_SCRIPTED_MODEL_ID}\n`
    }
    writeFileSync(
      join(home, 'profiles', 'web', 'cordis.patch.yml'),
      `${patchYaml(sshConfigPath, options.pluginConfig ?? {})}\n${localProviders}`,
    )
  } catch (error) {
    await localModel?.close().catch(() => {})
    throw error
  }
  mkdirSync(join(home, 'waypoint'), { recursive: true })

  const logPath = join(home, 'host.log')
  const logStream = createWriteStream(logPath)
  /** @type {Record<string, string>} */
  const modelEnv = fixtureModelEnv(options.fixtureModel === true)
  const startChild = async () => {
    const port = await selectLoopbackPort()
    const spawned = spawn(
      launch.command,
      // An explicit Chromium-safe loopback port rather than `--port 0`: letting
      // DSH pick once bound 5061 and the browser refused the URL with
      // ERR_UNSAFE_PORT after the host had started.
      [...launch.prefixArgs, '--profile', 'web', '--host', '127.0.0.1', '--port', String(port), '--no-open'],
      {
        cwd: home,
        env: { ...process.env, ...launch.env, ...modelEnv, DSH_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Windows rejects `detached` for a piped child and uses taskkill /T.
        detached: process.platform !== 'win32',
      },
    )
    spawned.stdout?.pipe(logStream)
    spawned.stderr?.pipe(logStream)
    return spawned
  }

  let child = await startChild()
  try {
    const url = await waitForUrl(child, logPath)
    // Mutable on purpose: `restart()` replaces this, and every accessor below reads
    // through it so a caller that restarted does not keep a closed browser handle.
    let attached = await connectPage(carrier, { url })
    let page = attached.page
    if (options.addHost !== false) {
      await addAndWaitConnected(
        page,
        destination,
        initialConnectTimeoutMs(options.pluginConfig),
        options.hostModelSource ?? 'direct',
      )
    }
    return {
      home,
      url,
      logPath,
      sshConfigPath,
      get page() { return page },
      get browser() { return attached.browser },
      /**
       * What the page reported, so a run can write it beside the verdict.
       *
       * A getter rather than a copy: `restart` re-attaches a new page, and the
       * messages worth having are the ones from the page that failed, which is
       * whichever `attached` currently holds.
       */
      get consoleMessages() { return attached.consoleMessages ?? [] },
      carrier,
      child,
      localModel,
      /**
       * Stop and start the same home again, re-attaching a page.
       *
       * `web` only, and the caller is expected to know: restarting the web host
       * is a supported scenario, while the desktop carrier's Host is the
       * application's own child process. Restarting *that* means stopping the
       * application, which the caller started and therefore owns — a driver must
       * not reach into it.
       */
      async restart() {
        if (carrier !== 'web') {
          throw new Error('startHost.restart: only the web carrier can restart its own host')
        }
        const previous = child
        stopChild(previous)
        await waitForExit(previous)
        child = await startChild()
        const next = await waitForUrl(child, logPath)
        await attached.close()
        attached = await connectPage(carrier, { url: next })
        page = attached.page
        return next
      },
      async close() {
        await localModel?.close().catch(() => {})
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
    await localModel?.close().catch(() => {})
    stopChild(child)
    await waitForExit(child)
    throw new Error(`${String(error)}\n--- ${logPath} ---\n${tail(logPath)}`)
  }
}

/**
 * Wait for the host to print its tokenized URL.
 *
 * @param {ChildProcess} child
 * @param {string} logPath
 * @returns {Promise<string>}
 */
function waitForUrl(child, logPath) {
  return new Promise((resolveUrl, reject) => {
    let output = ''
    const timer = setTimeout(
      () => reject(new Error(`dsh web did not print a URL within ${String(START_TIMEOUT_MS)}ms\n${tail(logPath)}`)),
      START_TIMEOUT_MS,
    )
    const onData = (/** @type {Buffer | string} */ chunk) => {
      output += String(chunk)
      const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/u.exec(output)
      if (match?.[0] !== undefined) {
        clearTimeout(timer)
        resolveUrl(match[0])
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`dsh web could not start: ${error.message}\n${tail(logPath)}`))
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`dsh web exited ${String(code)} before printing a URL\n${tail(logPath)}`))
    })
  })
}

/**
 * Resolve once the child has exited, or after a short grace period.
 *
 * @param {ChildProcess} child
 * @returns {Promise<void>}
 */
export async function waitForExit(child) {
  if (child.exitCode !== null) return
  /** @type {Promise<void>} */
  const exited = new Promise((resolveExit) => {
    child.once('exit', () => resolveExit())
    setTimeout(() => resolveExit(), 3_000)
  })
  await exited
}

/**
 * Last lines of a log, redacted.
 *
 * The host log carries the Web UI's `?token=`, which is why nothing here is
 * printed without passing through redaction.
 *
 * @param {string} path
 * @returns {string}
 */
function tail(path) {
  if (!existsSync(path)) return '<no log>'
  return redact(readFileSync(path, 'utf8').split('\n').slice(-25).join('\n'))
}

/**
 * A failure the plugin's own route answered with.
 *
 * `apiCall` used to flatten every refusal into one string, which was enough for
 * a failure and useless for an assertion: "the host declined this pick" is a
 * fact about *which* refusal it was, and a sentence is not a classification. The
 * step that asserts a refusal (`expectError` in `run.mjs`) therefore needs the
 * envelope's own `code` to reach it, and so does the observation it records.
 *
 * The message keeps the sentence a reader diagnoses with; `uiKey` travels too,
 * because that is the key the browser renders and the one a scenario can pin
 * without depending on a host's language.
 */
export class HostApiError extends Error {
  /**
   * @param {string} endpoint The endpoint that refused.
   * @param {{ code?: string, message?: string, details?: unknown, ui?: unknown }} error The envelope's `error`.
   */
  constructor(endpoint, error) {
    super(`host API ${endpoint} failed: ${error.code ?? 'unknown'} ${error.message ?? ''}`.trim())
    this.name = 'HostApiError'
    this.endpoint = endpoint
    this.code = typeof error.code === 'string' ? error.code : ''
    this.detail = typeof error.message === 'string' ? error.message : ''
    // Carried, not interpreted: `run.mjs` reads `details.remoteCode` to tell a
    // host refusal from this side's wrapper, and dropping the envelope's details
    // here would leave every remote refusal looking like `agent/error`.
    this.details = error.details !== null && typeof error.details === 'object' ? error.details : {}
    // `ui.key` rather than `ui`: the rendering contract is the key, and the
    // placeholders it carries are a parameter map a scenario would have to pin
    // to the host's own wording.
    const ui = error.ui !== null && typeof error.ui === 'object' ? /** @type {{ key?: unknown }} */ (error.ui) : {}
    this.uiKey = typeof ui.key === 'string' ? ui.key : ''
  }
}

/**
 * One authenticated request against the plugin's own route.
 *
 * Issued from the page so it carries the session cookie the tokenized URL
 * established: the route sits inside DSH Connection's `/api` fence, and a
 * Node-side fetch would need its own authentication scheme.
 *
 * @param {Page} page
 * @param {string} endpoint
 * @param {Record<string, unknown>} [payload]
 * @returns {Promise<Record<string, unknown>>} The endpoint's `value`.
 */
export async function apiCall(page, endpoint, payload = {}) {
  // `evaluate` is typed as returning `unknown`, so the shape is stated by cast
  // rather than by annotation: an annotation would be an assignment target and
  // `unknown` is not assignable to it.
  const answer = /** @type {{ ok?: boolean, value?: unknown, error?: { code?: string, message?: string, ui?: unknown } }} */ (
    await page.evaluate(async (request) => {
      const response = await fetch('/api/dsh-waypoint', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: request.endpoint, payload: request.payload }),
      })
      return response.json()
    }, { endpoint, payload })
  )
  if (answer.ok !== true) {
    throw new HostApiError(endpoint, answer.error ?? {})
  }
  return /** @type {Record<string, unknown>} */ (answer.value ?? {})
}

/**
 * A host row as the plugin reports it.
 *
 * @typedef {object} HostRow
 * @property {string} id
 * @property {string} phase
 * @property {unknown} [detail] Why a phase is what it is; present on failures.
 */

/**
 * Read the plugin's state through the route the Settings page uses.
 *
 * The return type is `Record<string, any>` on purpose. A typed shape here would
 * have to grow in lockstep with `RemoteHostsState` for the harness to read one new
 * field, and the harness is not a consumer of that contract: it is a probe of it.
 * The panel is the real consumer, and it is typechecked by the package.
 *
 * @param {Page} page
 * @returns {Promise<Record<string, any>>}
 */
export async function readState(page) {
  return await apiCall(page, 'state')
}

/**
 * The plugin's own API, bound to the one host this run added.
 *
 * Every method is the route the Settings page or the composer calls, so a scenario
 * that uses them exercises the same plugin code a user does — not a test-only
 * path. Session operations take **remote** ids; `mirrorFor` takes the local one,
 * because that is how the two identities are used in the product.
 *
 * @typedef {object} HostApi
 * @property {Page} page
 * @property {string} hostId
 * @property {() => Promise<Record<string, any>>} state The plugin's own `state` document.
 *   Deliberately wide: the acceptance harness reads the fields the panel reads, and a
 *   narrow typedef here would have to grow in lockstep with the contract for no gain.
 * @property {() => Promise<Record<string, unknown>[]>} workspaces
 * @property {(path: string, title?: string) => Promise<Record<string, unknown>>} createWorkspace
 * @property {(request: Record<string, unknown>) => Promise<Record<string, unknown>>} createSession
 * @property {(workspaceId?: string) => Promise<Record<string, unknown>[]>} sessions
 * @property {(sessionId: string, limit?: number) => Promise<Record<string, unknown>>} snapshot
 * @property {(sessionId: string, text: string) => Promise<Record<string, unknown>>} prompt
 * @property {(localSessionId: string, line: string) => Promise<Record<string, unknown>>} command
 *   One slash command through the mirror's own bridge. It is part of this typedef
 *   because the verbs drive it: a command has to execute where the Session log
 *   lives, so a "run this line" verb cannot go through `prompt`.
 * @property {(localSessionId: string) => Promise<Record<string, unknown> | null>} mirrorFor
 * @property {(endpoint: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>} call
 */

/**
 * Bind the plugin API to the run's host.
 *
 * A run started with `requires.noHost` has no registered host on purpose, and the
 * states it exists to reach are exactly the ones that happen before one is added.
 * Throwing here would make those scenarios impossible to write, so `hostId` is
 * `''` instead and the verbs that need a host fail with their own message — which
 * names the verb, not the driver.
 *
 * @param {Page | (() => Page)} pageOrResolver The page to bind, or a resolver that
 *   follows a restarted host's replacement page. A facade bound to one page keeps
 *   calling a closed target, which is why the verbs that restart the host need the
 *   resolver form.
 * @returns {Promise<HostApi>}
 */
export async function hostApi(pageOrResolver) {
  // A driver that can restart its host replaces its page, and a facade bound to the
  // old one keeps calling a closed target. A resolver lets every call follow it.
  const resolvePage = typeof pageOrResolver === 'function' ? pageOrResolver : () => pageOrResolver
  const state = await readState(resolvePage())
  const host = state.hosts[0]
  const hostId = host === undefined ? '' : host.id
  /** @param {string} endpoint @param {Record<string, unknown>} [payload] */
  const call = (endpoint, payload = {}) => apiCall(resolvePage(), endpoint, payload)
  return {
    get page() { return resolvePage() },
    hostId,
    state: () => readState(resolvePage()),
    workspaces: async () => {
      const value = await call('host/workspaces', { hostId })
      return Array.isArray(value.workspaces) ? /** @type {Record<string, unknown>[]} */ (value.workspaces) : []
    },
    createWorkspace: (path, title) =>
      call('host/workspace/create', { hostId, path, ...title === undefined ? {} : { title } }),
    createSession: (request) => call('host/session/create', { hostId, ...request }),
    sessions: async (workspaceId) => {
      const value = await call('host/sessions', { hostId, ...workspaceId === undefined ? {} : { workspaceId } })
      return Array.isArray(value.sessions) ? /** @type {Record<string, unknown>[]} */ (value.sessions) : []
    },
    snapshot: (sessionId, limit) => call('host/session', { hostId, sessionId, ...limit === undefined ? {} : { limit } }),
    prompt: (sessionId, text) => call('host/session/prompt', { hostId, sessionId, text }),
    // A slash command has to execute where the Session log lives, so it goes
    // through the mirror's own bridge rather than being forwarded as prompt text.
    command: (localSessionId, line) => call('host/session/command', { localSessionId, line }),
    mirrorFor: async (localSessionId) => {
      const value = await call('host/session/mirror', { localSessionId })
      return value === null || typeof value !== 'object' ? null : value
    },
    // Escape hatch for an endpoint a verb needs and the facade has not grown a
    // method for yet. Verbs still name the endpoint, so nothing is smuggled.
    call: (endpoint, payload = {}) => call(endpoint, payload),
  }
}

/**
 * Add the host under test and wait until the plugin reports it connected.
 *
 * Going through the route rather than hand-writing `hosts.json` matters: the
 * store's shape is an implementation detail, while `host/add` is the path the
 * Settings page uses, so the driver exercises the same code a person does.
 *
 * @param {Page} page
 * @param {string} target
 * @param {number} timeoutMs How long to wait; a provisioning connect gets longer.
 * @returns {Promise<void>}
 */
export async function addAndWaitConnected(page, target, timeoutMs = CONNECT_TIMEOUT_MS, modelSource = 'direct') {
  await apiCall(page, 'host/add', { sshTarget: target, autoConnect: true, modelSource })
  const deadline = Date.now() + timeoutMs
  /** @type {string} */
  let last = 'no host rows'
  while (Date.now() < deadline) {
    const state = await readState(page)
    const host = state.hosts[0]
    if (host !== undefined && host.phase === 'connected') return
    // `detail` is what a failed phase was for. Reporting the phase alone turns every
    // failure into "it said error", which is the one fact the reader already had — the
    // entry is documented as "why a phase is what it is; present on failures".
    last = state.hosts.map((/** @type {HostRow} */ row) => {
      const detail = row.detail === undefined || row.detail === ''
        ? ''
        : ` (${typeof row.detail === 'string' ? row.detail : JSON.stringify(row.detail)})`
      return `${row.id}:${row.phase}${detail}`
    }).join(', ') || 'no host rows'
    await new Promise(done => setTimeout(done, 500))
  }
  throw new Error(`host ${target} did not reach "connected" within ${String(timeoutMs)}ms (last: ${last})`)
}

/**
 * Refuse to continue unless discovery read only the run's own SSH config.
 *
 * The Settings page renders every alias discovery returns, so a change that
 * dropped the override would publish the operator's whole host list in an image
 * of one host — and nothing about the picture would look wrong.
 *
 * The only caller is `scripts/release/screenshots.mjs`; `suite.mjs` and
 * `run.mjs` never call it, because they are not publishing a picture.
 *
 * @param {Page} page
 * @param {string} expectedPath
 * @returns {Promise<void>}
 */
export async function assertDiscoveryConfig(page, expectedPath) {
  const scanned = await apiCall(page, 'host/discover', { refresh: true })
  const files = Array.isArray(scanned.configFiles) ? scanned.configFiles.map(String) : []
  if (files.length === 0) {
    throw new Error(`acceptance guard: discovery reported no config file; expected ${expectedPath}`)
  }
  const outside = files.filter(file => resolve(file) !== resolve(expectedPath))
  if (outside.length > 0) {
    throw new Error(
      `acceptance guard: discovery read ${outside.join(', ')} instead of the run's own ${expectedPath}. `
      + 'Those aliases would be rendered in the Settings page.',
    )
  }
}
