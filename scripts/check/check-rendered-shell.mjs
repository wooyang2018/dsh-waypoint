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
 * - `shellcheck` reports. It finds the behavioural class `bash -n` cannot, but it is not installed
 *   everywhere and its rules are opinionated, so it does not block yet. The first runs are meant
 *   to measure how much it would say; `SHELLCHECK_BLOCKING` is flipped once that number is known
 *   and the output has been reviewed, not before.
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
 * Off until the report has been read on a real runner. Flipping it without that is how a gate
 * becomes something people learn to bypass.
 */
export const SHELLCHECK_BLOCKING = false

/** Options every renderer accepts, spelled once. */
const BOOTSTRAP_OPTIONS = {
  profile: 'web',
  port: 0,
  dshHome: '/srv/dsh',
  dshVersion: '0.2.2-rc.5',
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
        dshVersion: '0.2.2-rc.5',
        start: 'systemd',
      }),
    },
    { label: 'node-probe', text: installer.renderNodeProbeScript() },
    { label: 'node-install', text: installer.renderNodeInstallScript() },
  ]
  return out
}

/**
 * Parse one script with `bash -n`.
 *
 * @param {string} label What the artifact is, for the message.
 * @param {string} text The rendered script.
 * @param {string} directory Where to write it.
 * @returns {string | undefined} A problem description, or undefined when it parses.
 */
function syntaxProblem(label, text, directory) {
  const file = join(directory, `${label.replace(/[^a-z0-9]+/gi, '-')}.sh`)
  writeFileSync(file, text, 'utf8')
  const result = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
  if (result.status === 0) return undefined
  const detail = [result.stdout, result.stderr].filter(part => part.length > 0).join('\n').trim()
  return `${label} is not valid bash:\n${detail}`
}

/**
 * Every reason a produced script would not survive the host.
 *
 * @returns {Promise<{ problems: string[], shellcheck: string[], ranShellcheck: boolean }>} Blocking
 *   problems, the non-blocking shellcheck report, and whether that tool actually ran.
 */
export async function renderedShellProblems() {
  const scripts = await renderAll()
  const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-shell-'))
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const shellcheck = []
  /** Whether `shellcheck` was present, which decides if the report means anything. */
  let ranShellcheck = false
  try {
    const haveBash = available('bash', ['-c', 'exit 0'])
    const haveShellcheck = available('shellcheck', ['--version'])
    ranShellcheck = haveShellcheck
    for (const { label, text } of scripts) {
      if (haveBash) {
        const problem = syntaxProblem(label, text, directory)
        if (problem !== undefined) problems.push(problem)
      }
      if (haveShellcheck) {
        const file = join(directory, `${label.replace(/[^a-z0-9]+/gi, '-')}.sh`)
        const result = spawnSync('shellcheck', ['--shell=bash', '--format=gcc', file], { encoding: 'utf8' })
        for (const line of result.stdout.split('\n')) {
          if (line.trim() !== '') shellcheck.push(`${label}: ${line}`)
        }
      }
    }
    if (!haveBash) problems.push('bash is not installed, so no rendered script could be parsed')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  return { problems, shellcheck, ranShellcheck }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { problems, shellcheck, ranShellcheck } = await renderedShellProblems()
  // "reported nothing" and "never ran" are different facts, and saying the first
  // when the second is true is the green check this repository keeps being bitten
  // by. The tool is absent on the maintainer's Windows machine (no WSL), so on a
  // developer machine the semantic half simply does not happen — say so. On CI it
  // must not happen, because the workflow installs the tool and a missing one means
  // that install step broke.
  const onCi = (process.env['CI'] ?? '') !== ''
  if (!ranShellcheck) {
    const message = 'rendered shell: shellcheck is not installed; the semantic half did NOT run'
    if (onCi) {
      problems.push(message)
    } else {
      process.stdout.write(`${message} (local run: only bash -n is checked here)\n`)
    }
  } else if (shellcheck.length > 0) {
    const verb = SHELLCHECK_BLOCKING ? 'shellcheck findings' : 'shellcheck report (not blocking yet)'
    process.stdout.write(`rendered shell: ${String(shellcheck.length)} ${verb}:\n`)
    for (const line of shellcheck) process.stdout.write(`  ${line}\n`)
  } else {
    process.stdout.write('rendered shell: shellcheck ran and reported nothing\n')
  }
  if (problems.length > 0) {
    console.error(`Rendered shell has ${String(problems.length)} problem(s):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write('rendered shell: every produced script parses as bash\n')
  }
}
