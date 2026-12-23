/**
 * Start an isolated DSH Web host for integration and UI tests.
 *
 * This never touches `~/.dsh` or the `desktop` profile. The temporary home is
 * kept after the script exits so test results and mirrors can be inspected
 * afterwards.
 *
 * Usage:
 *   node scripts/test/test-sandbox.mjs
 *
 * With overrides, in a POSIX shell, then the two Windows shells — `cmd.exe` has
 * no inline `NAME=value` prefix, and pasting one into it fails with
 * "'PORT' is not recognized as an internal or external command":
 *   PORT=9123 TEST_DSH_HOME=/tmp/foo node scripts/test/test-sandbox.mjs
 *   set PORT=9123 && set TEST_DSH_HOME=C:\tmp\foo && node scripts/test/test-sandbox.mjs
 *   $env:PORT=9123; $env:TEST_DSH_HOME='C:\tmp\foo'; node scripts/test/test-sandbox.mjs
 *
 * `PROFILE` names the DSH profile the plugin is installed into, and defaults to
 * `web`. The reserved `desktop` profile is refused by the CLI, which is one of
 * the reasons this script's own home is safe to point the CLI at:
 *   PROFILE=headless node scripts/test/test-sandbox.mjs
 *
 * This replaces `test-sandbox.sh`. The shell version did four things that do not
 * translate to Windows and were each a separate failure there: `mktemp -d`,
 * backgrounding with `&` plus `kill`, polling a log with `grep -o`, and writing a
 * heredoc. Everything below is the same sequence in Node, so it runs from a
 * plain `node` on either platform.
 *
 * The host is started and then this process waits: it is the parent, so Ctrl-C
 * stopping it also stops the host. Nothing is left running if the caller aborts.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stageDevTarball } from '../lib/dev-install.mjs'
import { pnpmInvocation } from '../lib/package-manager.mjs'
import { dshInvocation } from '../lib/dsh-runtime.mjs'
import { repoRoot } from '../lib/paths.mjs'
import { parseTarballPath } from '../lib/tarball-path.mjs'

/** How long to wait for the host to print its URL. */
const START_TIMEOUT_MS = 60_000

/** Matches the tokenized URL `dsh web` prints on startup. */
const URL_PATTERN = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/u

/**
 * Write one progress line to stderr.
 *
 * @param {string} message Line to report.
 */
function progress(message) {
  process.stderr.write(`test-sandbox: ${message}\n`)
}

/**
 * Refuse a home that is, or sits inside, the real installation.
 *
 * The point is isolation, so this compares resolved paths rather than trusting
 * the caller's spelling: `~/.dsh/../.dsh` and a case difference both defeat a
 * plain string comparison on Windows.
 * @param {string} home Candidate DSH_HOME.
 */
function assertIsolated(home) {
  const primary = resolve(join(homedir(), '.dsh'))
  const candidate = resolve(home)
  const samePath = process.platform === 'win32'
    ? candidate.toLowerCase() === primary.toLowerCase()
    : candidate === primary
  const insidePrimary = process.platform === 'win32'
    ? candidate.toLowerCase().startsWith(`${primary.toLowerCase()}\\`)
    : candidate.startsWith(`${primary}/`)

  if (samePath || insidePrimary) {
    throw new Error(`refusing to use the primary DSH_HOME (${candidate})`)
  }
}

/**
 * Resolve how to invoke the DSH CLI on this machine.
 *
 * Returns the executable plus any arguments that must precede the CLI's own, so
 * a caller can spawn it without a shell. That matters on Windows: the packaged
 * application is an Electron binary that behaves as Node when `ELECTRON_RUN_AS_NODE`
 * is set, and its CLI entry lives inside `app.asar`. Spawning it through a shell
 * splits a path containing spaces — `D:\...\DeepSeek Harness.exe` became
 * `'D:\deepseek-harness\DeepSeek'` — so the resolved pair is spawned directly
 * instead.
 *
 * @returns {{ command: string, prefixArgs: string[], env: Record<string, string> }}
 */
function resolveDshInvocation() {
  return dshInvocation()
}

/**
 * Run a command to completion, keeping its output off stdout.
 *
 * No shell: every argument here is already a separate string, and a shell would
 * re-split the ones containing spaces (a Windows application path, most of all).
 *
 * @param {{ command: string, prefixArgs: string[], env?: Record<string, string> }} invocation
 * @param {string[]} args Arguments after the resolved prefix.
 * @param {Record<string, string>} [extraEnv]
 */
function run(invocation, args, extraEnv) {
  const result = spawnSync(invocation.command, [...invocation.prefixArgs, ...args], {
    cwd: repoRoot,
    stdio: ['ignore', process.stderr, process.stderr],
    // `invocation.env` is what the application binary needs to behave as Node;
    // without it the binary starts the desktop app instead of the CLI.
    env: { ...process.env, ...invocation.env, ...extraEnv },
  })
  if (result.status !== 0) {
    const label = [invocation.command, ...invocation.prefixArgs, ...args].join(' ')
    throw new Error(`${label} exited with ${String(result.status)}`)
  }
}

const profile = process.env.PROFILE ?? 'web'
const requestedHome = process.env.TEST_DSH_HOME
const testHome = requestedHome !== undefined && requestedHome !== ''
  ? requestedHome
  : mkdtempSync(join(tmpdir(), 'dsh-waypoint-test-'))
assertIsolated(testHome)
progress(`TEST_DSH_HOME=${testHome}`)

const dsh = resolveDshInvocation()

progress('building (this also packs the remote agent asset)')
const pnpm = pnpmInvocation()
run({ command: pnpm.command, prefixArgs: pnpm.prefixArgs }, ['install'])
run({ command: pnpm.command, prefixArgs: pnpm.prefixArgs }, ['-r', 'build'])

progress('packing the local plugin')
// Packed into a scratch directory, never into the checkout: the profile records
// the path it installs from in `package.json` and `pnpm-lock.yaml`, and that
// record outlives this run. The staged copy under TEST_DSH_HOME is what the
// profile is given (see `scripts/lib/dev-install.mjs`).
const scratch = mkdtempSync(join(tmpdir(), 'dsh-waypoint-pack-'))
const tarball = (() => {
  try {
    const packed = spawnSync(
      process.execPath,
      [join(repoRoot, 'scripts', 'release', 'release-plugin.mjs'), '--out', scratch],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const printed = parseTarballPath(packed.stdout ?? '')
    if (printed === undefined || !existsSync(printed)) {
      throw new Error(`the plugin tarball was not produced (got ${JSON.stringify(printed)})`)
    }
    return stageDevTarball({ source: printed, dshHome: testHome, profile })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})()

progress(`installing into profile ${profile}`)
// The isolated home must reach the CLI itself, not only the host this script
// later starts. Without it `plugin add` resolves `~/.dsh` and installs the
// development build into the operator's real profile — silently replacing
// whatever version was there, in the one profile they did not mean to touch.
// `assertIsolated` cannot catch that: the guard checks the home this script
// hands over, while the CLI was free to pick its own.
run(dsh, ['plugin', '--profile', profile, 'add', tarball], { DSH_HOME: testHome })

// Hide this run's test workspaces from the sidebar rather than deleting them:
// the data stays available for review. See docs/contributing/acceptance.md and
// docs/internals/workspaces.md (test-visibility manifest).
const waypointDir = join(testHome, 'waypoint')
mkdirSync(waypointDir, { recursive: true })
const manifestPath = join(waypointDir, 'test-visibility.json')
writeFileSync(
  manifestPath,
  `${JSON.stringify({ hiddenPaths: ['/tmp/dsh-waypoint-tests'], hiddenWorkspaceIds: [] }, null, 2)}\n`,
)

const logPath = join(testHome, 'test-sandbox.log')
const log = createWriteStream(logPath)
const child = spawn(
  dsh.command,
  [...dsh.prefixArgs, 'web', '--host', '127.0.0.1', '--port', process.env.PORT ?? '0', '--no-open'],
  {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    // No shell here either: it would re-split a Windows application path.
    env: {
      ...process.env,
      ...dsh.env,
      DSH_HOME: testHome,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? 'test-sandbox-key',
    },
  },
)

let url = ''
let buffered = ''
/** @param {Buffer | string} chunk Output from the host. */
const watch = (chunk) => {
  const text = String(chunk)
  log.write(text)
  buffered += text
  if (url === '') {
    const match = URL_PATTERN.exec(buffered)
    if (match !== null) {
      url = match[0]
      progress(`URL=${url}`)
    }
  }
}
child.stdout?.on('data', watch)
child.stderr?.on('data', watch)
child.once('error', error => progress(`could not start the host: ${String(error)}`))

/**
 * Stop the host when this process ends.
 *
 * A `dsh web` started here is this process's child, so it must not outlive it:
 * an abandoned host keeps the profile's ports and state files, which is the
 * "two `dsh web` processes writing one agent.json" condition the docs warn about.
 */
let stopping = false
function stopChild() {
  if (stopping) return
  stopping = true
  if (child.exitCode === null && child.signalCode === null) {
    // `taskkill` is needed on Windows because the shim spawns a grandchild that
    // a plain kill would leave behind.
    if (process.platform === 'win32' && child.pid !== undefined) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill()
    }
  }
}
process.on('exit', stopChild)
process.on('SIGINT', () => { stopChild(); process.exit(130) })
process.on('SIGTERM', () => { stopChild(); process.exit(143) })

const deadline = Date.now() + START_TIMEOUT_MS
while (url === '' && Date.now() < deadline && child.exitCode === null) {
  await new Promise(done => setTimeout(done, 250))
}

if (url === '') {
  stopChild()
  throw new Error(`the host did not print a URL within ${String(START_TIMEOUT_MS / 1000)}s; see ${logPath}`)
}

process.stdout.write([
  `test-sandbox: TEST_DSH_HOME=${testHome}`,
  `test-sandbox: PID=${String(child.pid)} LOG=${logPath}`,
  `test-sandbox: URL=${url}`,
  `test-sandbox: manifest=${manifestPath}`,
  'test-sandbox: this profile is isolated; do not use the production remote home.',
  '',
].join('\n'))
process.stdout.write('test-sandbox: press Ctrl-C to stop the host and exit.\n')

// Wait for the host to exit or for a signal handler above to end the process.
await new Promise(done => child.once('exit', done))
log.end()
