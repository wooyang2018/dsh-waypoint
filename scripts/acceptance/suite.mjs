/**
 * Run every acceptance scenario and fold the verdicts into one answer.
 *
 * Running them one at a time is how the suite was built, and it is the wrong shape
 * for the job it exists for: an agent asked "is this build acceptable?" needs one
 * command, one exit code and one table, not eight invocations it might omit one of.
 *
 * Each scenario still runs in its own process, because each boots its own DSH host
 * and throwaway home — sharing them would make the scenarios depend on each other's
 * order, which is exactly how a suite starts passing for the wrong reason.
 *
 * Usage:
 *   node scripts/acceptance/suite.mjs --target <ssh-alias>
 *   node scripts/acceptance/suite.mjs --target <ssh-alias> --only env-certify,session-lazy
 *   node scripts/acceptance/suite.mjs --target <ssh-alias> --skip forward-publish --allow-model
 *
 * Exit codes follow `run.mjs` for 0/1/2, and merge the runner's two "nothing
 * conclusive" states into 3: `awaiting-judgement` (4) has no separate meaning here,
 * because the table already says which rows are open. The suite process itself
 * therefore never returns 4.
 *
 * A filter that names no scenario is a usage error (exit 2), not a pass: a
 * misspelled `--only` used to select nothing and print `0/0 pass`, which every
 * reader takes as "green". A suite in which every row came out `skipped` is the
 * same mistake with rows in it, so it returns 3 rather than 0.
 *
 * Each row's verdict is read back from the run's `verdict.json`, not derived from
 * the child's exit code: `run.mjs` is the one writer, and a gate plus a later
 * `--resume` fold can change the verdict after the process has exited.
 *
 * @module scripts/acceptance/suite
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { repoRoot } from '../lib/paths.mjs'
import { BuildPreparationError, prepareAcceptanceArtifact } from './build.mjs'
import { redact, redactDeep } from './redact.mjs'

/** Where the scenarios live. */
const SCENARIO_DIR = join(repoRoot, 'scripts', 'acceptance', 'scenarios')

/**
 * @typedef {object} ScenarioFile
 * @property {string} id
 * @property {string} title
 * @property {{ driver?: string, model?: boolean }} [requires]
 */

/**
 * One `--flag value` pair parser, same shape as the runner's.
 *
 * @param {readonly string[]} argv
 * @returns {Record<string, string | boolean>}
 */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined || !token.startsWith('--')) continue
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      parsed[token.slice(2)] = true
      continue
    }
    parsed[token.slice(2)] = next
    index += 1
  }
  return parsed
}

/**
 * Every scenario on disk, by id.
 *
 * @returns {ScenarioFile[]}
 */
function loadScenarios() {
  return readdirSync(SCENARIO_DIR)
    .filter(name => name.endsWith('.scenario.json'))
    .map(name => JSON.parse(readFileSync(join(SCENARIO_DIR, name), 'utf8')))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
}

/**
 * @param {string} value
 * @returns {Set<string>}
 */
function splitList(value) {
  return new Set(String(value).split(',').map(entry => entry.trim()).filter(entry => entry !== ''))
}

const args = parseArgs(process.argv.slice(2))
if (args.help === true) {
  process.stdout.write('usage: suite.mjs --target <ssh-alias> [--only a,b] [--skip c] [--allow-model] [--json] [--no-build] [--plugin-spec <tgz>]\n')
  process.exit(0)
}
const target = typeof args.target === 'string' ? args.target : ''
if (target === '') {
  process.stderr.write('suite.mjs: --target is required\n')
  process.exit(2)
}
const only = typeof args.only === 'string' ? splitList(args.only) : undefined
const skip = typeof args.skip === 'string' ? splitList(args.skip) : new Set()
const scenarios = loadScenarios()
// `--only`/`--skip` are typed by hand, so an id that does not exist is checked
// against the scenario directory rather than silently ignored: a filter that
// matches nothing produces an empty table whose summary reads "pass".
const unknownIds = [...only ?? [], ...skip].filter(id => !scenarios.some(scenario => String(scenario.id) === id))
if (unknownIds.length > 0) {
  process.stderr.write(
    `suite.mjs: unknown scenario id(s) ${unknownIds.join(', ')}; `
    + `known: ${scenarios.map(scenario => String(scenario.id)).join(', ')}\n`,
  )
  process.exit(2)
}
const allowModel = args['allow-model'] === true
// A judged check cannot be answered by the runner, so a suite would always end
// `inconclusive` without this: the reader writes `<scenario>.json` per scenario and
// the suite folds it with the same `--resume` path a person would use by hand.
const judgeDir = typeof args['judge-dir'] === 'string' ? resolve(args['judge-dir']) : ''

const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
const suiteDir = resolve(typeof args.out === 'string' ? args.out : join(repoRoot, 'test-results', 'acceptance', `suite-${stamp}`))
mkdirSync(suiteDir, { recursive: true })
const selected = scenarios.filter(scenario =>
  (only === undefined || only.has(String(scenario.id)))
  && !skip.has(String(scenario.id))
  && (scenario.requires?.model !== true || allowModel))

/** @type {{ tarball: string, logPath: string, mode: 'built' | 'skipped' | 'provided' } | undefined} */
let prepared
if (selected.length > 0) {
  try {
    prepared = await prepareAcceptanceArtifact({
      outDir: suiteDir,
      noBuild: args['no-build'] === true,
      pluginSpec: typeof args['plugin-spec'] === 'string' ? args['plugin-spec'] : undefined,
    })
  } catch (error) {
    const stage = error instanceof BuildPreparationError ? error.stage : 'artifact'
    process.stderr.write(`suite.mjs: acceptance ${stage} failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}

/**
 * @typedef {object} Row
 * @property {string} id
 * @property {'pass' | 'fail' | 'inconclusive' | 'environment-invalid' | 'awaiting-judgement' | 'skipped' | 'error'} verdict
 * @property {number} code Process exit code.
 * @property {string} [detail]
 * @property {string} [runDir]
 */

/** @type {Row[]} */
const rows = []

for (const scenario of scenarios) {
  const id = String(scenario.id)
  if (only !== undefined && !only.has(id)) continue
  if (skip.has(id)) {
    rows.push({ id, verdict: 'skipped', code: 0, detail: 'excluded by --skip' })
    continue
  }
  if (scenario.requires?.model === true && !allowModel) {
    rows.push({ id, verdict: 'skipped', code: 0, detail: 'needs --allow-model (it spends a model call on the host)' })
    continue
  }

  const runDir = join(suiteDir, id)
  const argv = [
    join(repoRoot, 'scripts', 'acceptance', 'run.mjs'),
    '--target', target,
    '--scenario', id,
    '--out', runDir,
    '--plugin-spec', /** @type {{ tarball: string }} */ (prepared).tarball,
  ]
  if (allowModel && scenario.requires?.model === true) argv.push('--allow-model')
  process.stdout.write(`\n=== ${id} ===\n`)
  const code = await new Promise((resolveCode) => {
    const child = spawn(process.execPath, argv, { cwd: repoRoot, stdio: 'inherit' })
    child.once('error', () => resolveCode(1))
    child.once('close', exitCode => resolveCode(exitCode ?? 1))
  })

  // A reader's answers for this scenario, if one was written. A gated run stops
  // before folding, so its exit code is 3 or 4 and the answers still have to be
  // applied — by `run.mjs --resume`, which writes the verdict. This branch
  // produces that file; it does not decide the verdict.
  const judgement = judgeDir === '' ? '' : join(judgeDir, `${id}.json`)
  if ((code === 3 || code === 4) && judgement !== '' && existsSync(judgement)) {
    process.stdout.write(`--- ${id}: folding ${judgement} ---\n`)
    await new Promise((resolveCode) => {
      const child = spawn(process.execPath, [join(repoRoot, 'scripts', 'acceptance', 'run.mjs'), '--resume', runDir, '--judge', judgement], {
        cwd: repoRoot,
        stdio: 'inherit',
      })
      child.once('error', () => resolveCode(1))
      child.once('close', exitCode => resolveCode(exitCode ?? 1))
    })
  }

  // The document is authoritative. The exit code only stands in for a run that
  // died before writing one, which is why it is read here rather than tracked
  // through the two processes above.
  /** @type {Row['verdict']} */
  let verdict = code === 0 ? 'pass' : code === 1 ? 'fail' : code === 2 ? 'environment-invalid' : code === 3 ? 'inconclusive' : code === 4 ? 'awaiting-judgement' : 'error'
  /** @type {string} */
  let detail = ''
  try {
    const document = JSON.parse(readFileSync(join(runDir, 'verdict.json'), 'utf8'))
    verdict = document.verdict
    detail = Array.isArray(document.environment?.problems) ? document.environment.problems.join('; ') : ''
  } catch {
    detail = 'no verdict.json was written'
  }
  rows.push({ id, verdict, code, detail, runDir })
}

if (rows.length === 0) {
  process.stderr.write('suite.mjs: the filter selected no scenario, so nothing was run\n')
  process.exit(2)
}

const failures = rows.filter(row => row.verdict === 'fail' || row.verdict === 'error')
const invalid = rows.filter(row => row.verdict === 'environment-invalid')
const open = rows.filter(row => row.verdict === 'inconclusive' || row.verdict === 'awaiting-judgement')
// A suite whose every row was skipped certified nothing, so it is not a pass:
// `--skip` of the whole list, or a run without `--allow-model` when every
// scenario needs one, printed `0/8 pass` and exited 0 — the same "green" the
// empty-filter guard above exists to refuse, one row further out. The verdict
// `skipped` is not in the runner's code table, and the run is not broken (1) nor
// unanswerable because of the machine (2): it is inconclusive (3), which is what
// `run.mjs` returns for a run that settled nothing.
const certified = rows.some(row => row.verdict !== 'skipped')
const exitCode = failures.length > 0 ? 1 : invalid.length > 0 ? 2 : open.length > 0 || !certified ? 3 : 0

/** @type {{ target: string, generated: string, verdict: string, exitCode: number, rows: Row[] }} */
const summary = {
  target,
  generated: new Date().toISOString(),
  verdict: exitCode === 0 ? 'pass' : exitCode === 1 ? 'fail' : exitCode === 2 ? 'environment-invalid' : 'inconclusive',
  exitCode,
  rows,
}
// Both destinations are redacted, and they have to be: the table below has always
// passed each `detail` through `redact`, while the document written to
// `suite.json` and printed by `--json` carried the raw versions of the same
// strings. A row's detail is the child's `environment.problems`, which includes
// the probe's own error text — `ssh … exited 255: <stderr>` echoes a command line,
// and this harness's history has a `?token=` and a `DEEPSEEK_API_KEY=…` in exactly
// that shape. `redactDeep` is the same net `run.mjs` uses for `verdict.json`, and
// it also masks by key name, so a field added later cannot slip through.
writeFileSync(join(suiteDir, 'suite.json'), `${JSON.stringify(redactDeep(summary), null, 2)}\n`)

if (args.json === true) {
  process.stdout.write(`${JSON.stringify(redactDeep(summary), null, 2)}\n`)
} else {
  const width = Math.max(...rows.map(row => row.id.length), 8)
  process.stdout.write(`\n${'scenario'.padEnd(width)}  verdict              detail\n`)
  process.stdout.write(`${'-'.repeat(width)}  -------------------  ------\n`)
  for (const row of rows) {
    const mark = row.verdict === 'pass' ? '✓' : row.verdict === 'skipped' ? '-' : '✗'
    process.stdout.write(`${mark} ${row.id.padEnd(width - 2)}  ${row.verdict.padEnd(19)}  ${redact(row.detail ?? '').slice(0, 70)}\n`)
  }
  const passed = rows.filter(row => row.verdict === 'pass').length
  process.stdout.write(
    `\n${String(passed)}/${String(rows.length)} pass, ${String(failures.length)} fail, `
    + `${String(invalid.length)} environment-invalid, ${String(open.length)} awaiting judgement\n`
    + `suite      ${summary.verdict.toUpperCase()}\nartifacts  ${suiteDir}\n`,
  )
}
if (!certified) {
  process.stderr.write('suite.mjs: every scenario was skipped, so nothing was certified\n')
}
process.exit(exitCode)
