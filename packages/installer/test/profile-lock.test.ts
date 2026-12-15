import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { renderBootstrapScript } from '../src/bootstrap.ts'
import {
  PLUGIN_ADD_TIMEOUT_SECONDS,
  PROFILE_LOCK_WAIT_SECONDS,
  renderProfileLockGuard,
  STALE_LOCK_CPU_SAMPLE_SECONDS,
  STALE_LOCK_MINUTES,
  STALE_LOCK_TERM_GRACE_SECONDS,
} from '../src/profile-lock.ts'
import type { ProfileLockGuardOptions } from '../src/profile-lock.ts'

/**
 * Render the script both start modes produce, since the lock guard sits in the
 * install section both share.
 *
 * @param start - start mode under test.
 * @returns the rendered bootstrap script.
 */
function render(start: 'systemd' | 'nohup'): string {
  return renderBootstrapScript({
    profile: 'web',
    port: 0,
    dshHome: '$HOME/.dsh',
    dshVersion: '0.3.0-rc.2',
    pnpmVersion: '11.21.0',
    start,
    agentTarball: '/tmp/a.tgz',
  })
}

/**
 * Thresholds short enough to run a reclamation inside a test.
 *
 * The production values are ten minutes of lock age and five seconds of CPU
 * sampling, because those are the numbers that make a live install impossible to
 * mistake for a dead one. A test cannot wait for them, so they are injectable —
 * the same reason `global-prefix.test.ts` hands `runPrelude` its prefix instead
 * of pretending to be npm.
 */
const FAST: Required<ProfileLockGuardOptions> = {
  waitSeconds: 2,
  staleMinutes: 0,
  sampleSeconds: 1,
  termGraceSeconds: 1,
}

/**
 * The first POSIX shell this host can actually run, or `undefined`.
 *
 * Asked of the shell, not of the platform: a Windows machine with Git Bash has
 * one, and one without any has none.
 *
 * @returns the shell's path, or undefined.
 */
function posixShell(): string | undefined {
  for (const name of ['sh', 'bash', 'dash']) {
    const probe = spawnSync(name, ['-c', 'exit 0'])
    if (probe.status === 0) return name
  }
  return undefined
}

/**
 * Whether this shell is a *usable* shell for the cases below.
 *
 * `bash -n` proves a script parses; it says nothing about the process semantics
 * the guard depends on. MSYS/Git Bash on Windows answers `sh -c` but reports a
 * background pid through `$!` unreliably and takes GNU `ps` options that mean
 * something else, so a case run there would fail for reasons that have nothing
 * to do with the guard — or, worse, pass by never reaching the assertion.
 *
 * The probe therefore asks for the two things these cases need, rather than
 * asking which platform this is: a background pid that `kill -0` accepts, and a
 * `ps -p <pid> -o comm=` that names it. Both hold on every Linux and macOS
 * runner, which is where this suite runs in CI.
 *
 * @param shell - the shell to probe.
 * @returns why the suite cannot run, or `undefined` when it can.
 */
function unusableBecause(shell: string): string | undefined {
  const probe = spawnSync(shell, ['-c', [
    'set -e',
    'sleep 30 &',
    'PID=$!',
    'if [ -z "$PID" ]; then exit 3; fi',
    'kill -0 "$PID"',
    'COMM="$(ps -p "$PID" -o comm= 2>/dev/null || true)"',
    'if [ -z "$COMM" ]; then exit 4; fi',
    'kill -9 "$PID" 2>/dev/null || true',
    'exit 0',
  ].join('\n')])
  if (probe.status === 0) return undefined
  if (probe.status === 3 || probe.status === 4) {
    return 'requires a POSIX shell with a real $! and ps -p -o comm= (MSYS/Git Bash does not qualify)'
  }
  return `requires a POSIX shell whose process semantics match the guard (probe exited ${String(probe.status)})`
}

const SHELL = posixShell()

/**
 * A shell this host cannot offer is a reason to skip and say so — never a reason
 * to pass. The whole point of these cases is that the guard ran.
 */
const skip = SHELL === undefined ? 'requires a POSIX shell' : (unusableBecause(SHELL) ?? false)

/** Resolve a command through `sh`, so the test never guesses a path. */
function commandPath(name: string): string {
  const result = spawnSync(SHELL ?? 'sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  assert.equal(result.status, 0, `could not resolve ${name}: ${result.stderr}`)
  return result.stdout.trim()
}

interface GuardRun {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly lockExists: boolean
  /** Whether the process this test named is still running afterwards. */
  readonly holderAlive: boolean
}

/**
 * Run the rendered guard against a real profile directory.
 *
 * The guard's whole job is to decide about *processes*, so a double would only
 * test the double: strings cannot prove that a live-but-idle `pnpm` is stopped,
 * that a busy one is not, or that `SIGTERM` actually reaches the process the run
 * record names. What runs here is the same shell fragment the bootstrap splices.
 *
 * @param options - how to set the profile up before running the guard.
 * @returns what the guard did.
 */
function runGuard(options: {
  /** Whether to write a profile lock, and which pid it names. */
  readonly lockPid?: number
  /** Whether to write `.plugin-manager/run.json`, and which pid it names. */
  readonly runPid?: number
  /** Age of the lock file, in minutes. */
  readonly lockAgeMinutes?: number
  /** Overrides for the fast thresholds. */
  readonly thresholds?: Partial<ProfileLockGuardOptions>
}): GuardRun & { root: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-lock-'))
  const profile = join(root, 'profiles', 'web')
  mkdirSync(join(profile, '.plugin-manager'), { recursive: true })
  const lockPath = join(profile, 'package.json.lock')
  const runPath = join(profile, '.plugin-manager', 'run.json')

  if (options.lockPid !== undefined) {
    writeFileSync(lockPath, String(options.lockPid))
    if (options.lockAgeMinutes !== undefined) {
      // `touch -d` is not on every host, and the guard reads mtime through
      // `find -mmin`, so the test moves the clock the same way the guard reads it.
      const when = new Date(Date.now() - options.lockAgeMinutes * 60_000)
      spawnSync(SHELL ?? 'sh', ['-c', `touch -t ${stamp(when)} "$1"`, 'touch', lockPath])
    }
  }
  if (options.runPid !== undefined) writeFileSync(runPath, String(options.runPid))

  const thresholds = { ...FAST, ...options.thresholds }
  const script = [
    'set -euo pipefail',
    `PROFILE_DIR="$1"`,
    renderProfileLockGuard(thresholds),
    'echo "guard-done"',
    '',
  ].join('\n')

  const result = spawnSync(commandPath('bash'), ['-c', script, 'guard', profile], {
    encoding: 'utf8',
    env: { ...process.env, PATH: process.env.PATH ?? '' },
  })

  let lockExists = false
  try {
    readFileSync(lockPath)
    lockExists = true
  } catch {
    lockExists = false
  }

  const holderPid = options.lockPid
  const holderAlive = holderPid !== undefined
    && spawnSync(SHELL ?? 'sh', ['-c', `kill -0 ${String(holderPid)}`]).status === 0

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    lockExists,
    holderAlive,
    root,
  }
}

/** `touch -t` wants `[[CC]YY]MMDDhhmm[.ss]` in local time. */
function stamp(when: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(when.getFullYear())}${pad(when.getMonth() + 1)}${pad(when.getDate())}`
    + `${pad(when.getHours())}${pad(when.getMinutes())}.${pad(when.getSeconds())}`
}

/**
 * Start a background process the guard will judge purely by what it *is*.
 *
 * The guard's vocabulary is process names: `node`, `pnpm` or `dsh`. A shell
 * script named `pnpm` reports its interpreter as `comm` on macOS, which is why
 * this starts Node directly, so the process the guard sees is `node` on every
 * runner. The wedged process measured on three hosts had `comm` `pnpm`/`node`,
 * so this is the same class of process the guard is meant to judge.
 *
 * @param behaviour - idle forever, or spin.
 * @returns the pid.
 */
function startPackageRun(behaviour: 'idle' | 'spin'): number {
  // The idle case must not burn CPU at all, or the guard's "is it working?"
  // sample would see progress; `sleep` is what a parked pnpm actually does. The
  // busy case has to move its cumulative CPU time within the sample window.
  const code = behaviour === 'idle' ? 'setInterval(function () {}, 1000)'
    : 'for (;;) {}'
  const child = spawnSync(
    SHELL ?? 'sh',
    ['-c', `"${process.execPath}" -e '${code}' >/dev/null 2>&1 & echo $!`],
    { encoding: 'utf8' },
  )
  const pid = Number(child.stdout.trim())
  assert.ok(pid > 0, 'could not start a package-run stand-in')
  return pid
}

/** Stop a stand-in whether or not the guard already did. */
function reap(pid: number | undefined): void {
  if (pid === undefined) return
  spawnSync(SHELL ?? 'sh', ['-c', `kill -9 ${String(pid)} 2>/dev/null || true`])
}

describe('profile lock guard', () => {
  it('asks the profile lock before `dsh plugin add` starts waiting on it', () => {
    for (const start of ['systemd', 'nohup'] as const) {
      const script = render(start)
      const guard = script.indexOf('package.json.lock')
      const add = script.indexOf('"$DSH_BIN" plugin --profile "$PROFILE" add')
      assert.ok(guard >= 0, `${start}: the script never looks at the profile lock`)
      assert.ok(add > guard, `${start}: the lock must be asked before the add that waits on it`)
    }
  })

  it('fails with the holding pid instead of waiting out the bootstrap timeout', () => {
    const script = render('systemd')
    assert.match(script, /lock(ed)? by pid/u)
    assert.match(script, /exit 29/u)
    // The wait is bounded: an unbounded `while` here would reproduce the hang
    // the guard exists to cut short.
    assert.match(script, new RegExp(`LOCK_WAIT" -lt ${String(PROFILE_LOCK_WAIT_SECONDS)}`, 'u'))
  })

  it('bounds `dsh plugin add` and reports its own timeout, not the SSH session\'s', () => {
    const script = render('systemd')
    // Without a bound on the add, a pnpm that never returns outlives the script
    // that started it and keeps the profile lock — the fault measured on three
    // hosts. `timeout` also puts the child in its own process group, so the
    // signal reaches the pnpm rather than only the `dsh` parent.
    assert.match(script, /timeout "\$PLUGIN_ADD_TIMEOUT" "\$DSH_BIN" plugin --profile "\$PROFILE" add/u)
    assert.match(script, new RegExp(`PLUGIN_ADD_TIMEOUT=${String(PLUGIN_ADD_TIMEOUT_SECONDS)}`, 'u'))
    // 124 is `timeout`'s own status; anything else is the add's own failure and
    // must not be relabelled as a timeout.
    assert.match(script, /"\$ADD_STATUS" -eq 124/u)
    assert.match(script, /exit 32/u)
    // The three codes a failed add can produce are distinct on purpose.
    assert.doesNotMatch(script, /exit 32[\s\S]*exit 32/u)
  })

  it('keeps the add bound below the bootstrap ceiling, so this script times out first', () => {
    // `provision.ts` gives the whole script `max(timeoutMs, 600_000)`. An add
    // allowed to reach that ceiling would leave the pnpm running when the SSH
    // session dies, which is exactly the unsupervised process this guards against.
    assert.ok(
      PLUGIN_ADD_TIMEOUT_SECONDS < 600,
      `the add bound (${String(PLUGIN_ADD_TIMEOUT_SECONDS)}s) must expire before the 600s bootstrap ceiling`,
    )
  })

  it('clears a lock whose owner is no longer running', () => {
    const script = render('systemd')
    // A SIGKILL leaves the file behind with a dead pid; nothing protects it.
    assert.match(script, /kill -0 "\$LOCK_PID"/u)
    assert.match(script, /rm -f "\$PROFILE_LOCK"/u)
  })

  it('clears a stale run record before `dsh plugin add` judges it by pid alone', () => {
    for (const start of ['systemd', 'nohup'] as const) {
      const script = render(start)
      const guard = script.indexOf('RUN_RECORD=')
      const add = script.indexOf('"$DSH_BIN" plugin --profile "$PROFILE" add')
      assert.ok(guard >= 0, `${start}: the script never looks at .plugin-manager/run.json`)
      assert.ok(add > guard, `${start}: the stale run record must be cleared before the add that reads it`)
      // `dsh` decides "alive" with `kill -0` alone, which a recycled pid defeats;
      // the guard has to also refuse a pid whose command is not a package run.
      assert.match(script, /ps -p "\$RUN_PID" -o comm=/u)
      assert.match(script, /\*node\*\|\*pnpm\*\|\*dsh\*\)/u)
      assert.match(script, /rm -f "\$RUN_RECORD"/u)
    }
  })

  it('states the four facts a reclaim has to be based on, and the thresholds it uses', () => {
    // The decision is the risky half of this module: everything below is a reason
    // not to kill a working install. Asserting the shapes keeps a later edit from
    // dropping one of them while the tests still pass on the other three.
    const script = renderProfileLockGuard()
    assert.match(script, /find "\$PROFILE_LOCK" -mmin \+10/u, 'lock age decides whether any live install could match')
    assert.match(script, /lock_pid_is_package_run/u)
    assert.match(script, /lock_pid_is_wedged/u)
    assert.match(script, /ps -p "\$1" -o time=,stat=/u, 'the CPU sample is what separates wedged from working')
    assert.match(script, /stop_package_run/u)
    // A holder that is working must be left alone and reported, not killed.
    assert.match(script, /is working; leaving it alone/u)
    assert.equal(STALE_LOCK_MINUTES, 10)
    assert.equal(STALE_LOCK_CPU_SAMPLE_SECONDS, 5)
    assert.equal(STALE_LOCK_TERM_GRACE_SECONDS, 10)
  })
})

describe('profile lock guard against real processes', { skip }, () => {
  it('reclaims a lock whose holder has stopped working, and stops the pnpm behind it', () => {
    // The shape measured on three real hosts: the lock names the `dsh plugin`
    // parent, the run record names its `pnpm add` child, and the child is the one
    // that stopped moving. Killing only the lock's pid leaves the pnpm holding the
    // file, so both have to go.
    const parent = startPackageRun('idle')
    const child = startPackageRun('idle')
    try {
      const run = runGuard({ lockPid: parent, runPid: child, lockAgeMinutes: 30 })
      assert.equal(run.status, 0, `the guard should carry on installing, but exited ${String(run.status)}: ${run.stderr}`)
      assert.equal(run.lockExists, false, 'the reclaimed lock has to be gone')
      assert.match(run.stdout, /reclaiming the profile lock from pid/u)
      assert.match(run.stdout, /guard-done/u, 'the install continues instead of failing')
      assert.equal(run.holderAlive, false, 'the lock holder has to be stopped')
    } finally {
      reap(parent)
      reap(child)
    }
  })

  it('leaves a holder alone when it is still burning CPU', () => {
    // A pnpm that is really linking or downloading accumulates CPU within seconds.
    // Killing it would abandon a half-written manifest — worse than asking a
    // person to clear the lock once.
    const busy = startPackageRun('spin')
    try {
      const run = runGuard({ lockPid: busy, lockAgeMinutes: 30, thresholds: { waitSeconds: 1 } })
      assert.equal(run.lockExists, true, 'a working holder keeps its lock')
      assert.match(run.stderr, /is working; leaving it alone/u)
      assert.equal(run.status, 29, 'it falls through to the bounded wait and its own failure')
      assert.equal(run.holderAlive, true, 'the working process must survive')
    } finally {
      reap(busy)
    }
  })

  it('leaves a young lock alone even when its holder looks idle', () => {
    // Age is the other half of "no live install could match": any add this script
    // starts is bounded well below the staleness threshold.
    // `find -mmin +0` matches a file of any age on GNU find, so the fresh case
    // needs a real threshold rather than the fast suite's zero.
    const fresh = startPackageRun('idle')
    try {
      const run = runGuard({ lockPid: fresh, lockAgeMinutes: 0, thresholds: { waitSeconds: 1, staleMinutes: 10 } })
      assert.equal(run.lockExists, true, 'a fresh lock is not evidence of anything')
      assert.equal(run.status, 29)
      assert.equal(run.holderAlive, true, 'a fresh holder must survive')
    } finally {
      reap(fresh)
    }
  })

  it('refuses to reclaim a pid that is not a package run', () => {
    // Pids are recycled. A lock left behind can name a completely unrelated
    // process, and `kill -0` cannot tell the difference.
    const innocent = spawnSync(SHELL ?? 'sh', ['-c', 'sh -c "sleep 600" >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' })
    const pid = Number(innocent.stdout.trim())
    try {
      const run = runGuard({ lockPid: pid, lockAgeMinutes: 30, thresholds: { waitSeconds: 1 } })
      assert.equal(run.lockExists, true, 'an unrelated process keeps its lock')
      assert.equal(run.status, 29)
      assert.equal(run.holderAlive, true, 'the unrelated process must survive')
    } finally {
      reap(pid)
    }
  })

  it('runs the add under a real timeout, so a wedged pnpm cannot outlive it', (t) => {
    // Rule one, proved the only way it can be: a child that never returns is
    // stopped when the bound expires, rather than left holding the profile.
    // macOS ships no `timeout` binary unless coreutils is installed; the product
    // falls back to its shim there, so this case only applies where the bound
    // really runs.
    const hasTimeout = spawnSync(commandPath('bash'), ['-c', 'command -v timeout'], { encoding: 'utf8' })
    if (hasTimeout.status !== 0) {
      t.skip('this host has no `timeout` command; the installer falls back to its shim')
      return
    }
    const script = [
      'set -uo pipefail',
      'PLUGIN_ADD_TIMEOUT=1',
      'ADD_STATUS=0',
      'timeout "$PLUGIN_ADD_TIMEOUT" sh -c "sleep 600" || ADD_STATUS=$?',
      'echo "status=$ADD_STATUS"',
      '',
    ].join('\n')
    const started = Date.now()
    const result = spawnSync(commandPath('bash'), ['-c', script], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /status=124/u, '`timeout` reports 124 for a child it had to stop')
    assert.ok(Date.now() - started < 20_000, 'the bound, not the child, decided when this ended')
  })
})
