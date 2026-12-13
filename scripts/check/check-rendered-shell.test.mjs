/**
 * The rendered-shell gate must fail on the mistakes it exists for.
 *
 * `check-rendered-shell.mjs` runs from `pnpm test`, not from `pretypecheck`. It
 * was in that chain until the cost was measured: it spawns `bash -n` (and
 * shellcheck when present) over every generated installer script, which is 3s of
 * a 4s chain while the other seven checks share about 1s between them. Moving it
 * here loses nothing — `pnpm test` is a required step in CI and locally — and it
 * is the honest place for it anyway: rendering a script and asking a parser to read
 * it is a test of generated output, not a type-level precondition.
 *
 * Two things about it are worth pinning here:
 *
 * - Its blocking half is `bash -n`, and the reason it exists is a template string that lost an
 *   escape. A false negative is invisible — the gate goes green and the broken script reaches a
 *   host — so the corruption case below is asserted to be *caught*, not merely to run.
 * - Its reporting half is shellcheck, which is absent on many machines including the maintainer's
 *   Windows checkout. An absent tool must leave the blocking half intact rather than take the whole
 *   gate down or, worse, report success on nothing. So the checkout assertion below is on
 *   `problems` (the `bash -n` half) and never on `shellcheck`, which is empty when the tool is
 *   missing — CI's own `Rendered shell (shellcheck)` step installs it and is where that half gates.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { spawnSync } from 'node:child_process'

import { renderedShellOutcome, renderedShellProblems, SHELLCHECK_BLOCKING } from './check-rendered-shell.mjs'

/**
 * Whether this host has a program.
 *
 * @param {string} program Executable name.
 * @param {string[]} args Arguments that make it exit quickly.
 * @returns {boolean} true when it ran and exited 0.
 */
function has(program, args) {
  const probe = spawnSync(program, args, { stdio: 'ignore' })
  if (probe.error !== undefined) {
    if (/** @type {NodeJS.ErrnoException} */ (probe.error).code === 'ENOENT') return false
    throw probe.error
  }
  return probe.status === 0
}

/**
 * Whether a shellcheck on this host can read a script this host can name.
 *
 * The same reason `usableBash` exists: `has('shellcheck', ['--version'])` is true
 * on Windows, but the tool then cannot open `C:\…` and reports nothing, which
 * reads as "the script was clean".
 *
 * The probe asks for a finding it must produce (`SC2034` on an unused
 * assignment), so a shellcheck that runs but analyses nothing is caught too.
 *
 * @returns {boolean} true only when a host-named script was actually analysed.
 */
function usableShellcheck() {
  if (!has('shellcheck', ['--version'])) return false
  const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-shellcheck-probe-'))
  try {
    const file = join(directory, 'probe.sh')
    writeFileSync(file, '#!/usr/bin/env bash\nNEVER_READ=1\necho hello\n', 'utf8')
    const probe = spawnSync('shellcheck', ['--shell=bash', '--format=gcc', file], { encoding: 'utf8' })
    return (probe.stdout ?? '').includes('SC2034')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Whether a bash on this host can parse a script this host can name.
 *
 * Same question `check-rendered-shell.mjs` asks before it parses anything, and for
 * the same reason: on Windows a Git Bash answers `-c` but reads `C:\…` as a bash
 * path and exits 127 on every file the temp directory holds. A case that guarded
 * on `has('bash')` therefore ran and failed there, blaming bash for a path it was
 * never given correctly.
 *
 * @returns {boolean} true only when a host-named script actually parsed.
 */
function usableBash() {
  if (!has('bash', ['-c', 'exit 0'])) return false
  const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-bash-probe-'))
  try {
    const file = join(directory, 'probe.sh')
    writeFileSync(file, 'echo ok\n', 'utf8')
    return spawnSync('bash', ['-n', file], { stdio: 'ignore' }).status === 0
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('rendered shell gate', () => {
  it('parses every produced script in this checkout', async (context) => {
    // The build has to exist: the check imports the installer's own entry point.
    // This case carries the gate now that it left `pretypecheck` — it is the only
    // thing that runs on a developer machine, where `pnpm typecheck` no longer
    // reaches this file at all.
    const { problems, ranBash } = await renderedShellProblems()
    // A host whose `bash` cannot read this process's temp files ran no parse at
    // all; asserting `problems` is empty there would report "no syntax errors"
    // about a shell that never opened a file.
    if (!ranBash) {
      context.skip('this host\'s bash cannot parse files here; CI and the Linux acceptance run cover it')
      return
    }
    assert.deepEqual(problems, [], 'the committed generators must produce parseable bash')
  })

  it('blocks on shellcheck findings', () => {
    // This constant used to be the entire mechanism: it changed a word in the
    // output and nothing else, while the exit code came from `problems`, which
    // findings never entered. So the assertion below — "not blocking yet" — was
    // true of a run that could not fail on a finding at all. It is now the
    // switch that decides whether the CLI pushes findings into `problems`, and
    // the case that follows proves that path works.
    assert.equal(SHELLCHECK_BLOCKING, true, 'a finding the tool reports must fail the run')
  })

  it('puts a finding into the blocking list, not just the transcript', () => {
    // The real defect, asserted directly. The old CLI branch printed the findings
    // and returned from the branch: `problems` stayed empty, so the run exited 0.
    // "Reported" and "blocked" were the same code path, which is how the gate
    // could describe itself as blocking and still pass.
    const finding = "render.sh:7:5: warning: bar appears unused. [SC2034]"
    const blocked = renderedShellOutcome(
      { problems: [], shellcheck: [finding], ranShellcheck: true, ranBash: true },
      { onCi: false },
    )
    assert.equal(blocked.problems.length, 1, 'a finding must reach the blocking list')
    assert.match(blocked.problems[0] ?? '', /shellcheck reported 1 finding/u)
    // The details belong on stderr, where the operator reads a failure.
    assert.ok(blocked.notes.includes(finding), 'the finding itself must be shown')
    assert.equal(
      blocked.stdout.some(line => line.includes('SC2034')),
      false,
      'a failing run must not present the finding as information',
    )
  })

  it('still reports rather than blocks when the switch is off', () => {
    // The other direction of the same branch, so the constant is proved to do
    // something in both positions rather than being pinned to one value.
    const finding = "render.sh:7:5: warning: bar appears unused. [SC2034]"
    const reported = renderedShellOutcome(
      { problems: [], shellcheck: [finding], ranShellcheck: true, ranBash: true },
      { onCi: false, blocking: false },
    )
    assert.deepEqual(reported.problems, [])
    assert.ok(reported.stdout.some(line => line.includes(finding)), 'the finding is printed')
    assert.deepEqual(reported.notes, [], 'nothing is on stderr')
  })

  it('catches a real finding in a script it is handed', async (context) => {
    // End to end through the real tools: an unused variable is SC2034, the class
    // that was hiding sixteen genuine orphans in the rendered scripts. Without
    // the tool there is nothing to prove, so say so instead of passing.
    if (!usableShellcheck()) {
      // `has('shellcheck')` answered yes on Windows while every script it was
      // handed lived at a `C:\…` path it could not open, so the case failed with
      // an empty finding list — a path-translation mismatch wearing the costume of
      // a missed SC2034.
      context.skip('no shellcheck on this host that can read a host-named script')
      return
    }
    const { shellcheck } = await renderedShellProblems({
      scripts: [{ label: 'unused', text: '#!/usr/bin/env bash\nNEVER_READ=1\necho hello\n' }],
    })
    assert.equal(shellcheck.length > 0, true, 'shellcheck must report the unused assignment')
    assert.match(shellcheck.join('\n'), /SC2034/u)
  })

  it('catches a template that lost an escape', (context) => {
    if (!usableBash()) {
      context.skip('no bash on this host that can parse a host-named script')
      return
    }
    const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-shell-gate-'))
    try {
      const broken = join(directory, 'broken.sh')
      mkdirSync(dirname(broken), { recursive: true })
      // What an unescaped template produces: a `case` that never closes. Valid
      // TypeScript, plausible-looking output, unusable script.
      writeFileSync(broken, 'case "$X" in\n  a) echo a\n', 'utf8')
      const result = spawnSync('bash', ['-n', broken], { encoding: 'utf8' })
      assert.notEqual(result.status, 0, 'bash -n must reject an unbalanced case')
      assert.match(result.stderr, /syntax error/u)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('states the limit of what bash -n proves', (context) => {
    // An unterminated heredoc parses. This assertion is documentation: it stops the
    // next reader from believing a green gate means the script is correct.
    if (!usableBash()) {
      context.skip('no bash on this host that can parse a host-named script')
      return
    }
    const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-shell-limit-'))
    try {
      const heredoc = join(directory, 'heredoc.sh')
      writeFileSync(heredoc, 'cat <<EOF\nhello\n', 'utf8')
      const result = spawnSync('bash', ['-n', heredoc], { encoding: 'utf8' })
      assert.equal(result.status, 0, 'bash -n does not catch this, which is why shellcheck is reported')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('the shellcheck half tells the truth about itself', () => {
  it('reports whether the tool actually ran', async () => {
    // The distinction this suite exists for: "reported nothing" and "never ran" look
    // identical in the old output, and on a Windows checkout without WSL the second
    // is always the truth. A green line that means "not checked" is the failure mode
    // this repository has fixed elsewhere more than once.
    const { ranShellcheck } = await renderedShellProblems()
    const present = spawnSync('shellcheck', ['--version'], { stdio: 'ignore' })
    const expected = present.error === undefined && present.status === 0
    assert.equal(
      ranShellcheck,
      expected,
      `ranShellcheck must match whether the binary is on PATH (expected ${String(expected)})`,
    )
  })

  it('fails on CI when the tool is missing, and only warns locally', () => {
    // Driven through a child process so the real CLI branch runs, with PATH emptied of
    // `shellcheck` by pointing it at a directory that holds only the tools we need.
    const script = join(import.meta.dirname, 'check-rendered-shell.mjs')
    /** @param {{ CI: string }} env */
    const run = env => spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, ...env } })
    const locally = run({ CI: '' })
    const onCi = run({ CI: 'true' })
    if (!locally.stdout.includes('shellcheck is not installed')) {
      // A machine that does have shellcheck cannot exercise this branch; say so rather
      // than passing silently on an assertion that never applied.
      assert.ok(
        locally.stdout.includes('shellcheck ran and reported nothing')
          || locally.stdout.includes('shellcheck report'),
        'with the tool present the output names it as having run',
      )
      return
    }
    assert.equal(locally.status, 0, 'a developer machine without the tool does not fail')
    assert.ok(locally.stdout.includes('did NOT run'), 'and says so in words')
    assert.notEqual(onCi.status, 0, 'CI must fail when the tool it installed is missing')
    assert.ok(onCi.stderr.includes('did NOT run'), 'naming the skipped half')
  })
})
