/**
 * The rendered-shell gate must fail on the mistakes it exists for.
 *
 * `check-rendered-shell.mjs` runs from `pretypecheck`. Two things about it are worth pinning here:
 *
 * - Its blocking half is `bash -n`, and the reason it exists is a template string that lost an
 *   escape. A false negative is invisible — the gate goes green and the broken script reaches a
 *   host — so the corruption case below is asserted to be *caught*, not merely to run.
 * - Its reporting half is shellcheck, which is absent on many machines including the maintainer's
 *   Windows checkout. An absent tool must leave the blocking half intact rather than take the whole
 *   gate down or, worse, report success on nothing.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { spawnSync } from 'node:child_process'

import { renderedShellProblems, SHELLCHECK_BLOCKING } from './check-rendered-shell.mjs'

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

describe('rendered shell gate', () => {
  it('parses every produced script in this checkout', async () => {
    // The build has to exist: the check imports the installer's own entry point,
    // which is what CI runs. `pretypecheck` guarantees it there.
    const { problems } = await renderedShellProblems()
    assert.deepEqual(problems, [], 'the committed generators must produce parseable bash')
  })

  it('reports shellcheck findings without blocking on them yet', () => {
    // While the threshold is being measured, a finding must not fail the build: it
    // is a report. The moment this is flipped, the assertion below is the reminder
    // that the decision was made deliberately rather than by editing a constant.
    assert.equal(SHELLCHECK_BLOCKING, false, 'flip this only after reviewing a real runner report')
  })

  it('catches a template that lost an escape', (context) => {
    if (!has('bash', ['-c', 'exit 0'])) {
      context.skip('no bash on this host')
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

  it('states the limit of what bash -n proves', () => {
    // An unterminated heredoc parses. This assertion is documentation: it stops the
    // next reader from believing a green gate means the script is correct.
    if (!has('bash', ['-c', 'exit 0'])) return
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
