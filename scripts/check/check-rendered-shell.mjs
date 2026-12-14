/**
 * Run the installer's own shell generators through a parser, and report what shellcheck says.
 *
 * `packages/installer` is a template-string generator: it builds ~500 lines of bash out of
 * TypeScript literals, and until `script-syntax.test.ts` existed nothing ever executed or even
 * parsed the result. Six test files asserted on the rendered *text* with regular expressions,
 * which proves a line was written and says nothing about whether the script is a script.
 *
 * Two gates, on purpose, because they catch different classes of mistake:
 *
 * - `bash -n` blocks. It parses without executing, so it sees a template that lost an escape — an
 *   unbalanced `case`, an unterminated quote, a `$(…)` TypeScript interpolated away. Those render
 *   as plausible prose and then fail on the host after the operator has waited through SSH and an
 *   upload. It does *not* see an unterminated heredoc, and it does not see anything whose problem
 *   is behaviour: the `&&` list that aborted a `set -e` script was syntactically perfect.
 * - `shellcheck` blocks too. It finds the behavioural class `bash -n` cannot: an `&&` list that
 *   aborts a `set -e` script, an unquoted expansion, a variable assigned and never read. Both
 *   halves feed the same `problems` array, so a finding fails the run exactly like a syntax error
 *   does — a finding that is only *printed* is a finding nobody fixes, which is what the first
 *   version of this file did while calling itself a gate.
 *
 * `systemd` units are excluded deliberately: `renderSystemdUnit` produces a unit file, not shell,
 * and `Description=… (…)` is not a bash statement. Feeding it to either tool would fail for a
 * reason that has nothing to do with the installer.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/**
 * Whether shellcheck findings block the build.
 *
 * On, now that the report has been read on a real runner and driven to zero. The constant
 * used to be the whole mechanism, which was the defect: it only changed the word printed in
 * front of the findings, and the exit code came from the `problems` array that findings never
 * entered. So "not blocking yet" and "blocking" were the same run, and a template that broke a
 * `set -e` script reached a host while this gate printed a tidy list and exited 0.
 */
export const SHELLCHECK_BLOCKING = true

/** Options every renderer accepts, spelled once. */
const BOOTSTRAP_OPTIONS = {
  profile: 'web',
  port: 0,
  dshHome: '/srv/dsh',
  dshVersion: '0.3.0-rc.2',
  pnpmVersion: '11.21.0',
  start: 'systemd',
  agentTarball: '/tmp/agent.tgz',
}

/**
 * Whether a program can be spawned at all.
 *
 * A missing binary is `ENOENT` with no status; anything else is a real failure and is rethrown, so
 * an environment problem cannot masquerade as "not applicable here".
 *
 * @param {string} program Executable to look for.
 * @param {string[]} args Arguments that make it answer quickly.
 * @returns {boolean} true when it ran and exited 0.
 */
function available(program, args) {
  const probe = spawnSync(program, args, { stdio: 'ignore' })
  if (probe.error !== undefined) {
    if (/** @type {NodeJS.ErrnoException} */ (probe.error).code === 'ENOENT') return false
    throw probe.error
  }
  return probe.status === 0
}

/**
 * Whether a bash on this host can parse a script this host can name.
 *
 * The distinction matters on Windows: `bash` answers `-c 'exit 0'` from a Git
 * Bash install, yet reads `C:\…` as a bash path and exits 127 on every script
 * this gate writes into a temp directory. Reporting those as "not valid bash"
 * would blame the installer's templates for a path-translation mismatch, so the
 * probe is a real script rather than a bare invocation.
 *
 * @param {string} directory Scratch directory the probe writes into.
 * @returns {boolean} true only when bash actually parsed a host-named file.
 */
function usableBash(directory) {
  if (!available('bash', ['-c', 'exit 0'])) return false
  const probeFile = join(directory, 'probe.sh')
  try {
    writeFileSync(probeFile, 'echo ok\n', 'utf8')
    return spawnSync('bash', ['-n', probeFile], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
}

/**
 * Render every script the installer can produce.
 *
 * Imports the built package through its own entry point rather than a deep source path, so this
 * runs under `node` in CI without `tsx` — the same way every other check script does.
 *
 * @returns {Promise<Array<{ label: string, text: string }>>} One entry per artifact.
 */
async function renderAll() {
  // `pathToFileURL`, not the bare path: a Windows absolute path (`E:\…`) is not a
  // valid ESM specifier and the loader rejects the drive letter as a scheme.
  const entry = pathToFileURL(join(repoRoot, 'packages', 'installer', 'lib', 'index.js'))
  const installer = await import(entry.href)
  const out = [
    { label: 'bootstrap', text: installer.renderBootstrapScript(BOOTSTRAP_OPTIONS) },
    ...['systemd', 'nohup', 'none'].map(start => ({
      label: `bootstrap(start: ${start})`,
      text: installer.renderBootstrapScript({ ...BOOTSTRAP_OPTIONS, start }),
    })),
    {
      label: 'restart',
      text: installer.renderRestartScript({
        profile: 'web',
        port: 0,
        dshHome: '/srv/dsh',
        dshVersion: '0.3.0-rc.2',
        start: 'systemd',
      }),
    },
    { label: 'node-probe', text: installer.renderNodeProbeScript() },
    { label: 'node-install', text: installer.renderNodeInstallScript() },
  ]
  return out
}

/**
 * Write one rendered script to the scratch directory.
 *
 * Both tools read the same path, so the write cannot live in either branch: it has
 * to happen before either is asked anything.
 *
 * @param {string} label What the artifact is; the file name is derived from it.
 * @param {string} text The rendered script.
 * @param {string} directory Where to write it.
 * @returns {string} The file that was written.
 */
function writeScript(label, text, directory) {
  const file = join(directory, `${label.replace(/[^a-z0-9]+/gi, '-')}.sh`)
  writeFileSync(file, text, 'utf8')
  return file
}

/**
 * Parse one script with `bash -n`.
 *
 * @param {string} file Path the caller wrote the script to.
 * @param {string} label What the artifact is, for the message.
 * @param {string} file The script, already written.
 * @returns {string | undefined} A problem description, or undefined when it parses.
 */
function syntaxProblem(label, file) {
  const result = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
  if (result.status === 0) return undefined
  const detail = [result.stdout, result.stderr].filter(part => part.length > 0).join('\n').trim()
  return `${label} is not valid bash:\n${detail}`
}

/**
 * Every reason a produced script would not survive the host.
 *
 * @param {{ scripts?: Array<{ label: string, text: string }> }} [options] Injectable artifacts, so
 *   the gate's own failure mode can be exercised: a test supplies a script with a deliberate
 *   finding and asserts the run fails. Omitted, it renders what the installer produces.
 * @returns {Promise<{ problems: string[], shellcheck: string[], ranShellcheck: boolean, ranBash: boolean }>}
 *   Blocking problems, the shellcheck findings, and whether each tool actually ran — a tool that
 *   is not installed makes its half of the run silent, and "an empty report" must be
 *   distinguishable from "no report".
 */
export async function renderedShellProblems(options = {}) {
  const scripts = options.scripts ?? await renderAll()
  const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-shell-'))
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const shellcheck = []
  /** Whether `shellcheck` was present, which decides if the report means anything. */
  let ranShellcheck = false
  /** Whether `bash -n` actually parsed a file here, as opposed to being absent or blind. */
  let ranBash = false
  try {
    // `available('bash', …)` is not the right question on every host. On Windows
    // a Git Bash is on PATH and answers `-c`, but reads its argument as a *bash*
    // path, so `bash -n C:\…\script.sh` exits 127 with "No such file or
    // directory" — every script would be reported invalid for a reason that has
    // nothing to do with the template. The usable question is whether this bash
    // can parse a script this host can name, so the probe writes one and asks.
    const haveBash = usableBash(directory)
    const haveShellcheck = available('shellcheck', ['--version'])
    ranShellcheck = haveShellcheck
    for (const { label, text } of scripts) {
      // The artifact is written once, before either tool is consulted. Writing it
      // inside the bash branch (as this used to) meant a host without a usable
      // bash still ran shellcheck — against a file that branch never created — and
      // reported an empty finding list, which reads as "the script was clean".
      const file = writeScript(label, text, directory)
      if (haveBash) {
        const problem = syntaxProblem(label, file)
        if (problem !== undefined) problems.push(problem)
      }
      if (haveShellcheck) {
        const result = spawnSync('shellcheck', ['--shell=bash', '--format=gcc', file], { encoding: 'utf8' })
        for (const line of result.stdout.split('\n')) {
          if (line.trim() !== '') shellcheck.push(`${label}: ${line}`)
        }
      }
    }
    // Withholding this line is the point of `usableBash`: a host whose bash cannot
    // read a Windows path is not a host that shipped broken scripts, and reporting
    // it as a problem would fail the gate for the developer's shell rather than
    // for the installer. The absence is surfaced through `renderedShellOutcome`
    // instead, where it reads as "not verified here" rather than "invalid".
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  return { problems, shellcheck, ranShellcheck, ranBash }
}

/**
 * Decide what the run reports, and what fails it.
 *
 * Split out of the CLI branch so the decision can be asserted instead of only observed through a
 * child process: the defect this replaced was entirely in the decision — findings were printed
 * and never reached `problems` — and a test that watched stdout could not tell a blocking run
 * from a reporting one.
 *
 * @param {{ problems: string[], shellcheck: string[], ranShellcheck: boolean, ranBash: boolean }} outcome
 *   What the tools reported.
 * @param {{ onCi: boolean, blocking?: boolean }} context Whether this is CI and whether findings
 *   block (defaults to {@link SHELLCHECK_BLOCKING}).
 * @returns {{ problems: string[], stdout: string[], notes: string[] }} The blocking list, the lines
 *   for stdout, and anything that belongs on stderr.
 */
export function renderedShellOutcome(outcome, context) {
  const blocking = context.blocking ?? SHELLCHECK_BLOCKING
  /** @type {string[]} */
  const problems = [...outcome.problems]
  /** @type {string[]} */
  const stdout = []
  /** @type {string[]} */
  const notes = []
  if (!outcome.ranShellcheck) {
    const message = 'rendered shell: shellcheck is not installed; the semantic half did NOT run'
    if (context.onCi) {
      // CI installs the tool, so a missing one means that install broke — not that
      // there was nothing to check.
      problems.push(message)
      notes.push(message)
    } else {
      stdout.push(`${message} (local run: only bash -n is checked here)`)
    }
    return { problems, stdout, notes }
  }
  if (outcome.shellcheck.length > 0) {
    if (blocking) {
      // The one line that makes this a gate rather than a report. Without it the
      // constant changed nothing but the wording.
      problems.push(`shellcheck reported ${String(outcome.shellcheck.length)} finding(s)`)
      notes.push(...outcome.shellcheck)
    } else {
      stdout.push(`rendered shell: ${String(outcome.shellcheck.length)} shellcheck report (not blocking yet):`)
      for (const line of outcome.shellcheck) stdout.push(`  ${line}`)
    }
    return { problems, stdout, notes }
  }
  stdout.push('rendered shell: shellcheck ran and reported nothing')
  return { problems, stdout, notes }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const outcome = await renderedShellProblems()
  // "reported nothing" and "never ran" are different facts, and saying the first
  // when the second is true is the green check this repository keeps being bitten
  // by. The tool is absent on the maintainer's Windows machine (no WSL), so on a
  // developer machine the semantic half simply does not happen — say so. On CI it
  // must not happen, because the workflow installs the tool and a missing one means
  // that install step broke.
  const { problems, stdout, notes } = renderedShellOutcome(outcome, {
    onCi: (process.env['CI'] ?? '') !== '',
  })
  for (const line of stdout) process.stdout.write(`${line}\n`)
  for (const line of notes) process.stderr.write(`${line}\n`)
  if (problems.length > 0) {
    console.error(`Rendered shell has ${String(problems.length)} problem(s):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write('rendered shell: every produced script parses as bash\n')
  }
}
