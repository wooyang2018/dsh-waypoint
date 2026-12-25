import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { renderBootstrapScript } from '../src/bootstrap.ts'
import { PLUGIN_ADD_TIMEOUT_SECONDS, renderProfileLockGuard } from '../src/profile-lock.ts'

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

function posixShell(): string | undefined {
  for (const name of ['sh', 'bash', 'dash']) {
    const probe = spawnSync(name, ['-c', 'exit 0'])
    if (probe.status === 0) return name
  }
  return undefined
}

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
const skip = SHELL === undefined ? 'requires a POSIX shell' : (unusableBecause(SHELL) ?? false)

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
  readonly runRecordExists: boolean
  readonly holderAlive: boolean
}

function runGuard(options: {
  readonly lockPid?: number | string
  readonly runPid?: number
  readonly runName?: string
}): GuardRun & { root: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-lock-'))
  const profile = join(root, 'profiles', 'web')
  mkdirSync(join(profile, '.plugin-manager'), { recursive: true })
  const lockPath = join(profile, 'package.json.lock')
  const runPath = join(profile, '.plugin-manager', 'run.json')
  if (options.lockPid !== undefined) writeFileSync(lockPath, String(options.lockPid))
  if (options.runPid !== undefined) writeFileSync(runPath, String(options.runPid))

  const script = [
    'set -euo pipefail',
    'PROFILE_DIR="$1"',
    renderProfileLockGuard(),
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
  let runRecordExists = false
  try {
    readFileSync(runPath)
    runRecordExists = true
  } catch {
    runRecordExists = false
  }
  const holderPid = typeof options.lockPid === 'number' ? options.lockPid : undefined
  const holderAlive = holderPid !== undefined
    && spawnSync(SHELL ?? 'sh', ['-c', `kill -0 ${String(holderPid)}`]).status === 0
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    lockExists,
    runRecordExists,
    holderAlive,
    root,
  }
}

function startPackageRun(): number {
  const child = spawnSync(
    SHELL ?? 'sh',
    ['-c', `"${process.execPath}" -e 'setInterval(function () {}, 1000)' >/dev/null 2>&1 & echo $!`],
    { encoding: 'utf8' },
  )
  const pid = Number(child.stdout.trim())
  assert.ok(pid > 0, 'could not start a package-run stand-in')
  return pid
}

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
    assert.match(script, /the profile is locked by pid \$LOCK_PID/u)
    assert.match(script, /exit 29/u)
    assert.doesNotMatch(script, /LOCK_WAIT" -lt/u, 'a live lock is reported immediately, never awaited')
  })

  it('bounds `dsh plugin add` and reports its own timeout, not the SSH session\'s', () => {
    const script = render('systemd')
    assert.match(script, /timeout "\$PLUGIN_ADD_TIMEOUT" "\$DSH_BIN" plugin --profile "\$PROFILE" add/u)
    assert.match(script, new RegExp(`PLUGIN_ADD_TIMEOUT=${String(PLUGIN_ADD_TIMEOUT_SECONDS)}`, 'u'))
    assert.match(script, /"\$ADD_STATUS" -eq 124/u)
    assert.doesNotMatch(script, /exit 32/u)
  })

  it('keeps the add bound below the bootstrap ceiling, so this script times out first', () => {
    assert.ok(
      PLUGIN_ADD_TIMEOUT_SECONDS < 600,
      `the add bound (${String(PLUGIN_ADD_TIMEOUT_SECONDS)}s) must expire before the 600s bootstrap ceiling`,
    )
  })

  it('never tries to reclaim or signal a lock holder', () => {
    const script = renderProfileLockGuard()
    assert.doesNotMatch(script, /kill -TERM|kill -KILL|stop_package_run/u)
    assert.doesNotMatch(script, /find "\$PROFILE_LOCK" -mmin/u, 'lock age no longer decides anything')
    assert.doesNotMatch(script, /ps -p "\$1" -o time=,stat=|lock_pid_is_wedged|lock_pid_is_package_run/u)
    assert.equal(script.split('\n').filter(line => /\bkill\s/.test(line) && !/kill -0\s/.test(line)).length, 0, 'the guard only probes liveness, never signals')
  })

  it('clears a stale run record before `dsh plugin add` judges it by pid alone', () => {
    for (const start of ['systemd', 'nohup'] as const) {
      const script = render(start)
      const guard = script.indexOf('RUN_RECORD=')
      const add = script.indexOf('"$DSH_BIN" plugin --profile "$PROFILE" add')
      assert.ok(guard >= 0, `${start}: the script never looks at .plugin-manager/run.json`)
      assert.ok(add > guard, `${start}: the stale run record must be cleared before the add that reads it`)
      assert.match(script, /ps -p "\$RUN_PID" -o comm=/u)
      assert.match(script, /\*node\*\|\*pnpm\*\|\*dsh\*\)/u)
      assert.match(script, /rm -f "\$RUN_RECORD"/u)
    }
  })
})

describe('profile lock guard against real processes', { skip }, () => {
  it('removes a dead lock and carries on', () => {
    const dead = spawnSync(SHELL ?? 'sh', ['-c', 'echo $$'], { encoding: 'utf8' })
    const deadPid = Number(dead.stdout.trim())
    const run = runGuard({ lockPid: deadPid })
    try {
      assert.equal(run.status, 0, `a dead holder protects nothing: ${run.stderr}`)
      assert.equal(run.lockExists, false)
      assert.match(run.stdout, /removing .*package\.json\.lock/u)
      assert.match(run.stdout, /guard-done/u)
    } finally {
      reap(deadPid)
    }
  })

  it('fails fast on a live lock, names its pid and leaves the holder alone', () => {
    const holder = startPackageRun()
    try {
      const started = Date.now()
      const run = runGuard({ lockPid: holder })
      assert.equal(run.status, 29)
      assert.equal(run.lockExists, true, 'a live lock is not deleted')
      assert.match(run.stderr, new RegExp(`the profile is locked by pid ${String(holder)}`, 'u'))
      assert.equal(run.holderAlive, true, 'the live process must survive')
      assert.ok(Date.now() - started < 10_000, 'no waiting or sampling happens')
    } finally {
      reap(holder)
    }
  })

  it('treats an unparseable lock as held and does not guess', () => {
    const run = runGuard({ lockPid: 'not-a-pid' })
    assert.equal(run.status, 29)
    assert.equal(run.lockExists, true)
    assert.match(run.stderr, /locked by pid/u)
  })

  it('clears a run record whose pid is gone, and one whose pid names another program', () => {
    const deadPid = 2_147_483_000
    const noPid = runGuard({ runPid: deadPid })
    assert.equal(noPid.status, 0, noPid.stderr)
    assert.equal(noPid.runRecordExists, false)
    // A live process that is clearly a shell rather than node/pnpm/dsh.
    const shellPid = spawnSync(SHELL ?? 'sh', ['-c', 'sh -c "sleep 30" >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' })
    const pid = Number(shellPid.stdout.trim())
    if (!Number.isFinite(pid) || pid <= 0) return
    try {
      const run = runGuard({ runPid: pid })
      // On hosts where ps names the process "sleep" or "sh", the record is stale.
      const comm = spawnSync(SHELL ?? 'sh', ['-c', `ps -p ${String(pid)} -o comm= 2>/dev/null || true`], { encoding: 'utf8' }).stdout.trim()
      if (!/node|pnpm|dsh/u.test(comm)) {
        assert.equal(run.status, 0, run.stderr)
        assert.equal(run.runRecordExists, false, `run record with ${comm} pid should be dropped`)
      }
    } finally {
      reap(pid)
    }
  })

  it('keeps a run record whose pid names a package run', () => {
    const holder = startPackageRun()
    try {
      const run = runGuard({ runPid: holder })
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.runRecordExists, true, 'a live node package run must keep its record')
    } finally {
      reap(holder)
    }
  })

  it('runs the add under a real timeout, so a wedged pnpm cannot outlive it', (t) => {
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
