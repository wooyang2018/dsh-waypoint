/**
 * Run one acceptance scenario against one real SSH host.
 *
 * ```sh
 * node scripts/acceptance/run.mjs --target <ssh-alias>
 * node scripts/acceptance/run.mjs --target <ssh-alias> --scenario env-certify --json
 * node scripts/acceptance/run.mjs --target <ssh-alias> --driver host --scenario session-create
 * node scripts/acceptance/run.mjs --target <ssh-alias> --judge test-results/.../judgement.json
 * ```
 *
 * The shape is deliberately the one an agent driving this repository needs: one
 * command, a machine-readable JSON verdict on stdout, every human-readable detail
 * in artifacts beside it, and an exit code that says which *kind* of failure
 * happened. An agent that cannot tell "the build is broken" from "the host has no
 * systemd" will report the second as the first.
 *
 * Exit codes:
 *
 * | code | verdict |
 * |---|---|
 * | 0 | `pass` |
 * | 1 | `fail` — a check proved the product wrong |
 * | 2 | `environment-invalid` — the host, or the scenario's own preconditions |
 * | 3 | `inconclusive` — a judged check has no accepted answer |
 *
 * @module scripts/acceptance/run
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { applyExpect, applyJudgement, createChecks, exact, expandMarkers, fold, judged, tally } from './checks.mjs'
import { hostApi, startHost } from './drivers/host.mjs'
import { certify, probe, readAgentState } from './env.mjs'
import { redact, redactDeep } from './redact.mjs'
import { VERBS } from './verbs.mjs'

/**
 * @typedef {import('./checks.mjs').Check} Check
 * @typedef {import('./checks.mjs').Judgement} Judgement
 * @typedef {import('./env.mjs').AgentState} AgentState
 * @typedef {import('./env.mjs').EnvFacts} EnvFacts
 * @typedef {import('./env.mjs').Requirements} Requirements
 */

/**
 * Drivers the harness implements.
 *
 * `agent` speaks to the remote agent only; `host` adds a real `dsh web` with the
 * plugin mounted; `ui` adds a browser on top of `host`.
 *
 * @type {ReadonlySet<string>}
 */
const DRIVERS = new Set(['agent', 'host', 'ui'])

/**
 * One declarative assertion block.
 *
 * @typedef {object} ScenarioStep
 * @property {string} verb Verb name from the registry.
 * @property {Record<string, unknown>} [args] Per-step arguments the verb reads.
 * @property {Record<string, unknown>} [expect] Per-observation expectations.
 */

/**
 * @typedef {object} Scenario
 * @property {string} id
 * @property {string} title
 * @property {Requirements} [requires]
 * @property {ScenarioStep[]} steps
 * @property {{ id: string, assert: string, rubric: string }[]} [judged] Checks only a reader can decide.
 */

/**
 * The verdict document written beside the run.
 *
 * @typedef {object} VerdictDocument
 * @property {string} runId
 * @property {string} scenario
 * @property {string} target
 * @property {string} driver
 * @property {'pass' | 'fail' | 'inconclusive' | 'environment-invalid'} verdict
 * @property {{ total: number, pass: number, fail: number, inconclusive: number, skipped: number }} tally
 * @property {Check[]} checks
 * @property {{ manifest: string, dshTarget: string, agent?: { agentVersion: string, dshVersion: string, pid: number } }} identity
 * @property {{ status: string, problems: string[], warnings: string[] }} environment
 * @property {string[]} evidence
 */

/**
 * Read `--flag value` pairs.
 *
 * @param {readonly string[]} argv Arguments after the script name.
 * @returns {Record<string, string | boolean>} Parsed flags.
 */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined || !token.startsWith('--')) continue
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      parsed[name] = true
      continue
    }
    parsed[name] = next
    index += 1
  }
  return parsed
}

/**
 * @param {Record<string, string | boolean>} args
 * @param {string} name
 * @param {string} fallback
 * @returns {string}
 */
function stringArg(args, name, fallback) {
  const value = args[name]
  return typeof value === 'string' ? value : fallback
}

const args = parseArgs(process.argv.slice(2))
if (args.help === true) {
  process.stdout.write(
    'usage: run.mjs --target <ssh-destination> [--scenario <id>] [--driver agent|host|ui] [--profile web]\n'
    + '                     [--out <dir>] [--json] [--force] [--judge <file>] [--allow-model]\n',
  )
  process.exit(0)
}

const target = stringArg(args, 'target', '')
if (target === '') {
  process.stderr.write('run.mjs: --target is required (an ssh destination, e.g. the alias from ~/.ssh/config)\n')
  process.exit(2)
}
const scenarioId = stringArg(args, 'scenario', 'env-certify')
const profile = stringArg(args, 'profile', 'web')
const scenarioPath = join(repoRoot, 'scripts', 'acceptance', 'scenarios', `${scenarioId}.scenario.json`)

/** @type {Scenario} */
let scenario
try {
  scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'))
} catch (error) {
  process.stderr.write(`run.mjs: cannot read scenario ${scenarioId}: ${String(error)}\n`)
  process.exit(2)
}

const requirements = scenario.requires ?? {}
const driver = stringArg(args, 'driver', requirements.driver ?? 'agent')
if (!DRIVERS.has(driver)) {
  process.stderr.write(`run.mjs: unknown driver ${JSON.stringify(driver)} (known: ${[...DRIVERS].join(', ')})\n`)
  process.exit(2)
}
if (requirements.model === true && args['allow-model'] !== true) {
  process.stderr.write(
    `run.mjs: ${scenarioId} sends a prompt, so the remote spends its own model call. `
    + 'Re-run with --allow-model when that is intended.\n',
  )
  process.exit(2)
}

const manifest = readManifest(join(repoRoot, 'packages', 'local-plugin'))
const dshTarget = requirements.dshVersion
  ?? String(manifest.devDependencies?.['@deepseek-ai/dsh-session'] ?? '')
const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
const runId = `${stamp}-${scenarioId}`
const markers = { manifest: String(manifest.version), dshTarget, target }

const outDir = resolve(stringArg(args, 'out', join(repoRoot, 'test-results', 'acceptance', runId)))
mkdirSync(outDir, { recursive: true })
const logPath = join(outDir, 'run.log')

/**
 * Append one line to the run log, redacted.
 *
 * @param {string} line
 * @returns {void}
 */
function log(line) {
  appendFileSync(logPath, `${new Date().toISOString()} ${redact(line)}\n`)
}

/**
 * Write one JSON artifact, redacted.
 *
 * @param {string} name
 * @param {unknown} value
 * @returns {void}
 */
function writeArtifact(name, value) {
  writeFileSync(join(outDir, name), `${JSON.stringify(redactDeep(value), null, 2)}\n`)
}

log(`scenario=${scenarioId} driver=${driver} target=${target} profile=${profile}`)
log(`identity manifest=${markers.manifest} dshTarget=${markers.dshTarget}`)

/** @type {EnvFacts} */
let facts
try {
  facts = await probe(target, { profile })
} catch (error) {
  writeArtifact('verdict.json', {
    runId,
    scenario: scenarioId,
    target,
    driver,
    verdict: 'environment-invalid',
    tally: { total: 0, pass: 0, fail: 0, inconclusive: 0, skipped: 0 },
    checks: [],
    identity: markers,
    environment: { status: 'invalid', problems: [`ssh probe failed: ${String(error)}`], warnings: [] },
    evidence: [logPath],
  })
  process.stderr.write(`run.mjs: cannot reach ${target}: ${redact(String(error))}\n`)
  process.exit(2)
}
writeArtifact('env.json', facts)
log(`env os=${facts.os} arch=${facts.arch} node=${facts.nodeVersion} dsh=${facts.dshVersion} pnpm=${facts.pnpm}`)

const state = await readAgentState(target, {})
writeArtifact('agent-state.json', state)
log(`agent present=${String(state.present)} version=${state.agentVersion} dsh=${state.dshVersion} pid=${String(state.pid)}`)

const environment = certify(facts, state, requirements)
log(`environment status=${environment.status} problems=${environment.problems.join('; ') || 'none'}`)
for (const warning of environment.warnings) log(`environment warning: ${warning}`)

/** @type {Check[]} */
const checks = createChecks()

/**
 * Print the run: JSON when asked, a readable summary otherwise.
 *
 * @param {VerdictDocument} document
 * @returns {void}
 */
function report(document) {
  if (args.json === true) {
    process.stdout.write(`${JSON.stringify(redactDeep(document), null, 2)}\n`)
    return
  }
  const lines = [
    `scenario   ${document.scenario}  (driver ${document.driver})`,
    `target     ${document.target}`,
    `identity   plugin ${document.identity.manifest}, dsh ${document.identity.dshTarget}` +
      `${document.identity.agent === undefined ? '' : `, agent ${document.identity.agent.agentVersion} (pid ${String(document.identity.agent.pid)})`}`,
    `checks     ${String(document.tally.pass)} pass, ${String(document.tally.fail)} fail, ` +
      `${String(document.tally.inconclusive)} inconclusive, ${String(document.tally.skipped)} skipped`,
  ]
  for (const problem of document.environment.problems) lines.push(`env  ✗   ${problem}`)
  for (const warning of document.environment.warnings) lines.push(`env  !   ${warning}`)
  for (const check of document.checks) {
    const mark = check.status === 'pass' ? '✓' : check.status === 'fail' ? '✗' : check.status === 'skipped' ? '-' : '?'
    lines.push(`  ${mark} ${check.id}  ${check.assert}${check.detail === undefined ? '' : `  [${check.detail}]`}`)
  }
  lines.push(`verdict    ${document.verdict.toUpperCase()}`)
  lines.push(`artifacts  ${outDir}`)
  process.stdout.write(`${lines.join('\n')}\n`)
}

/**
 * Write the verdict and exit.
 *
 * @param {'pass' | 'fail' | 'inconclusive' | 'environment-invalid'} verdict
 * @param {Record<string, unknown>} [extra] Extra artifacts to flush first.
 * @returns {never}
 */
function finish(verdict, extra = {}) {
  for (const [name, value] of Object.entries(extra)) writeArtifact(name, value)
  /** @type {VerdictDocument} */
  const document = {
    runId,
    scenario: scenarioId,
    target,
    driver,
    verdict,
    tally: tally(checks),
    checks,
    identity: { ...markers, agent: { agentVersion: state.agentVersion, dshVersion: state.dshVersion, pid: state.pid } },
    environment,
    evidence: [logPath, join(outDir, 'env.json'), join(outDir, 'agent-state.json')],
  }
  writeArtifact('verdict.json', document)
  writeFileSync(join(outDir, 'checks.json'), `${JSON.stringify(redactDeep(checks), null, 2)}\n`)
  log(`verdict=${verdict}`)
  report(document)
  process.exit(verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : verdict === 'environment-invalid' ? 2 : 3)
}

if (environment.status === 'invalid' && args.force !== true) finish('environment-invalid')

// A `host` or `ui` scenario mounts the plugin in a throwaway DSH home wired to the
// same real host, and tears it down however the steps end.
const host = driver === 'agent' ? undefined : await startHost({ target, pluginConfig: requirements.pluginConfig })
const api = host === undefined ? undefined : await hostApi(host.page)
/** @type {Record<string, unknown>} */
const scratch = {}

try {
  for (const [index, step] of scenario.steps.entries()) {
    const label = `step${String(index + 1)}`
    const verb = VERBS[step.verb]
    log(`step ${label} verb=${step.verb}`)
    if (verb === undefined) {
      process.stderr.write(`run.mjs: unknown verb ${JSON.stringify(step.verb)} in ${scenarioId}\n`)
      process.exit(2)
    }
    /** @type {Record<string, unknown>} */
    let observations
    try {
      observations = await verb({
        step: `${label}.${step.verb}`,
        destination: target,
        facts,
        state,
        requirements,
        checks,
        args: /** @type {Record<string, unknown>} */ (expandMarkers(step.args ?? {}, markers)),
        scratch,
        api,
        page: driver === 'ui' ? host?.page : undefined,
        outDir,
      })
    } catch (error) {
      checks.push({
        id: `${label}.${step.verb}.threw`,
        kind: 'exact',
        assert: `${step.verb} completes`,
        status: 'fail',
        detail: redact(String(error)),
      })
      log(`step ${label} threw: ${redact(String(error))}`)
      break
    }
    writeArtifact(`${label}-${step.verb.replace(/\./gu, '-')}.json`, observations)
    log(`step ${label} observations=${JSON.stringify(redactDeep(observations)).slice(0, 400)}`)
    if (step.expect !== undefined) applyExpect(checks, `${label}.${step.verb}`, observations, step.expect, markers)
  }
} finally {
  await host?.close()
}

// ── after the scenario ───────────────────────────────────────────────────────
// The remote must still be the build this run measured. A connection can reinstall
// the agent when versions disagree, and the desktop app pushes its own build on
// every connect, so a changed pid means the next run would measure something else.
const afterState = await readAgentState(target, {})
exact(
  checks,
  'run.identity-stable',
  'the remote agent was not replaced during the run',
  afterState.agentVersion === state.agentVersion && afterState.pid === state.pid,
  `${state.agentVersion}/${String(state.pid)} -> ${afterState.agentVersion}/${String(afterState.pid)}`,
)
const afterFacts = await probe(target, { profile })
exact(
  checks,
  'run.process-hygiene',
  'the run left no extra dsh web process on the host',
  afterFacts.processes.length <= facts.processes.length,
  `${String(facts.processes.length)} -> ${String(afterFacts.processes.length)}`,
)

// Judged checks the scenario declares. They stay open until a judgement file
// answers them, which is why an unjudged run is `inconclusive`, never `pass`.
for (const item of scenario.judged ?? []) judged(checks, item.id, item.assert, item.rubric)

/** @type {string[]} */
const rejected = []
const judgePath = stringArg(args, 'judge', '')
if (judgePath !== '') {
  try {
    /** @type {Record<string, Judgement>} */
    const judgements = JSON.parse(readFileSync(resolve(judgePath), 'utf8'))
    rejected.push(...applyJudgement(checks, judgements))
    log(`applied ${String(Object.keys(judgements).length)} judgement(s); rejected ${rejected.join(', ') || 'none'}`)
  } catch (error) {
    process.stderr.write(`run.mjs: cannot read ${judgePath}: ${String(error)}\n`)
    process.exit(3)
  }
}

if (rejected.length > 0) log(`rejected judgements (no evidence or bad answer): ${rejected.join(', ')}`)
finish(fold(checks), { scratch })
