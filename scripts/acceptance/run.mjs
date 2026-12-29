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
 * | 4 | `awaiting-judgement` — reserved; no scenario stops a run any more |
 *
 * @module scripts/acceptance/run
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { parseArgs, stringArg } from '../lib/args.mjs'
import { BuildPreparationError, prepareAcceptanceArtifact } from './build.mjs'
import { applyExpect, applyJudgement, createChecks, exact, expandMarkers, fold, judged, skipped, tally, thrownError } from './checks.mjs'
import { hostApi, startHost } from './drivers/host.mjs'
import { startDesktop } from './drivers/desktop.mjs'
import { certify, probe, readAgentState } from './env.mjs'
import { archiveFreshnessProblems, bundledAgentIn, inspectPluginTarball } from './package-contract.mjs'
import { validateCitation } from './evidence.mjs'
import { redact, redactDeep } from './redact.mjs'
import { cleanupThrowawayRemote, throwawayRemoteRoot } from './remote-cleanup.mjs'
import { VERBS } from './verbs/verbs.mjs'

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
 * `desktop` is `ui` rendered by the DSH Desktop shell instead of by Chrome. It
 * exists because the two hosts do not offer the same capabilities — the shell
 * refuses every `window.open` and turns an http(s) navigation into
 * `shell.openExternal` — so a fact that holds in one can be false in the other,
 * and only a real application can say which. `docs/contributing/adapting-to-dsh-releases.md` §7
 * tabulates the differences; `drivers/desktop.mjs` starts an isolated instance.
 *
 * @type {ReadonlySet<string>}
 */
const DRIVERS = new Set(['agent', 'host', 'ui', 'desktop'])

/**
 * One declarative assertion block.
 *
 * @typedef {object} ScenarioStep
 * @property {string} verb Verb name from the registry.
 * @property {Record<string, unknown>} [args] Per-step arguments the verb reads.
 * @property {Record<string, unknown>} [expect] Per-observation expectations.
 * @property {ExpectError} [expectError] Expectations about the error this step
 *   is expected to throw. Mutually exclusive with `expect`: a step either
 *   returns observations or throws, so declaring both would leave one of them
 *   with nothing to compare against.
 */

/**
 * The observations `expectError` compares, in the same dialect `expect` uses.
 *
 * The refusals this harness has to prove are the product's *rejections* — a
 * model the host will not serve, an archive the host declines — and there is no
 * observation for "it said no" other than the exception. Reading the refusal as
 * the ordinary `fail` a throw used to produce made those behaviours unwritable:
 * the only way to assert one was to let a red check mean success.
 *
 * The block is optional on purpose, and it is the only thing that changes a
 * throw from a failure into a subject. Every other step keeps the old reading,
 * so silence still cannot pass a run.
 *
 * @typedef {object} ExpectError
 * @property {string | Record<string, unknown>} [code] This side's classification,
 *   e.g. the plugin's `agent/error`.
 * @property {string | Record<string, unknown>} [remoteCode] The code the remote
 *   agent put on the wire, e.g. `session/model-unavailable`. It is the only part
 *   that is evidence about the *host*: `agent/error` covers every remote failure
 *   this side re-raises, transport faults included.
 * @property {string | Record<string, unknown>} [uiKey] The message key the
 *   browser renders, e.g. `error.modelSelectionFailed`.
 * @property {string | Record<string, unknown>} [message] The refusal sentence.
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
 * @property {'pass' | 'fail' | 'inconclusive' | 'environment-invalid' | 'awaiting-judgement'} verdict
 * @property {{ total: number, pass: number, fail: number, inconclusive: number, skipped: number }} tally
 * @property {Check[]} checks
 * @property {{ manifest: string, dshTarget: string, agentTarget?: string, agent?: { agentVersion: string, dshVersion: string, pid: number } }} identity
 * @property {{ status: string, problems: string[], warnings: string[] }} environment
 * @property {string[]} evidence
 */

const args = parseArgs(process.argv.slice(2))
if (args.help === true) {
  process.stdout.write(
    'usage: run.mjs --target <ssh-destination> [--scenario <id>] [--driver agent|host|ui] [--profile web]\n'
    + '                     [--out <dir>] [--json] [--force] [--judge <file>] [--allow-model]\n'
    + '                     [--no-build] [--plugin-spec <tgz>]\n',
  )
  process.exit(0)
}

const target = stringArg(args, 'target', '')
const scenarioId = stringArg(args, 'scenario', 'env-certify')
const resumeDir = stringArg(args, 'resume', '')

// `--resume` folds a reader's judgement into a run that already finished. It never
// re-executes steps: the browser and the throwaway `DSH_HOME` are gone, and a run
// that reports a step it did not perform is worse than one that refuses.
if (resumeDir !== '') {
  const dir = resolve(resumeDir)
  /** @type {{ scenario?: string, target?: string, driver?: string, checks?: Check[] }} */
  let saved
  try {
    saved = JSON.parse(readFileSync(join(dir, 'resume.json'), 'utf8'))
  } catch {
    // Folding a judgement into a completed run is the ordinary path — the run ends
    // `inconclusive`, a reader looks, and the verdict is finished here — so the
    // saved checks are enough. An older run may also carry `resume.json` from when
    // a gate could stop one mid-scenario; only its `checks` are used.
    try {
      saved = { checks: JSON.parse(readFileSync(join(dir, 'checks.json'), 'utf8')) }
    } catch (error) {
      process.stderr.write(`run.mjs: no resumable run in ${dir}: ${String(error)}\n`)
      process.exit(2)
    }
  }
  /** @type {Check[]} */
  const restored = Array.isArray(saved.checks) ? saved.checks : []
  // The open questions come from the scenario, and `--resume` names a run rather
  // than a scenario: read the one the run actually used, so a resumed verdict
  // cannot be folded against a different file's rubric.
  /** @type {Scenario | undefined} */
  let savedScenario
  try {
    const savedScenarioId = saved.scenario ?? scenarioId
    savedScenario = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'acceptance', 'scenarios', `${savedScenarioId}.scenario.json`), 'utf8'))
  } catch {
    savedScenario = undefined
  }
  settleJudged(restored, savedScenario, stringArg(args, 'judge', ''), dir)
  const verdict = fold(restored)
  const document = {
    runId: `${saved.scenario ?? scenarioId} (resumed)`,
    scenario: saved.scenario ?? scenarioId,
    target: saved.target ?? target,
    driver: saved.driver ?? 'agent',
    verdict,
    tally: tally(restored),
    checks: restored,
    identity: {},
    environment: { status: 'ok', problems: [], warnings: [] },
    evidence: [join(dir, 'run.log')],
  }
  writeFileSync(join(dir, 'verdict.json'), `${JSON.stringify(redactDeep(document), null, 2)}\n`)
  writeFileSync(join(dir, 'checks.json'), `${JSON.stringify(redactDeep(restored), null, 2)}\n`)
  if (args.json === true) {
    process.stdout.write(`${JSON.stringify(redactDeep(document), null, 2)}\n`)
  } else {
    process.stdout.write(`scenario   ${document.scenario} (resumed)\n`)
    for (const check of restored) {
      const mark = check.status === 'pass' ? '✓' : check.status === 'fail' ? '✗' : check.status === 'skipped' ? '-' : '?'
      process.stdout.write(`  ${mark} ${check.id}  ${check.assert}${check.detail === undefined ? '' : `  [${check.detail}]`}\n`)
    }
    process.stdout.write(`verdict    ${String(verdict).toUpperCase()}\nartifacts  ${dir}\n`)
  }
  process.exit(exitCodeFor(verdict))
}

if (target === '') {
  process.stderr.write('run.mjs: --target is required (an ssh destination, e.g. the alias from ~/.ssh/config)\n')
  process.exit(2)
}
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
/**
 * The remote home this run talks to, when the scenario declares an isolated one.
 *
 * A scenario that provisions a throwaway home under `/tmp` reads its agent state
 * from *that* home: the identity checks have to describe the agent the run
 * actually reaches, not whatever the operator's `~/.dsh` holds. An absolute path
 * is the only usable form here, because the remote shell does not expand `~`
 * inside the state-path template.
 */
const configuredRemoteHome = String(
  /** @type {{ pluginConfig?: { remoteDshHome?: unknown } }} */ (requirements).pluginConfig?.remoteDshHome ?? '',
)
const remoteHome = configuredRemoteHome.startsWith('/') ? configuredRemoteHome : ''
/**
 * The `/tmp/waypoint-*` root this run provisioned and may remove at the end.
 *
 * Narrow on purpose: only an `autoProvision: true` run owns its remote home.
 * A home used with `autoProvision: false` was prepared by the operator and is
 * left alone. See `remote-cleanup.mjs` for the process-selection rule.
 */
const throwawayRoot = throwawayRemoteRoot(/** @type {import('./env.mjs').Requirements} */ (requirements))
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
const requestedOutDir = resolve(stringArg(args, 'out', join(repoRoot, 'test-results', 'acceptance', runId)))
const noBuild = args['no-build'] === true
const requestedPluginSpec = stringArg(args, 'plugin-spec', '')
/** @type {{ tarball: string, logPath: string, mode: 'built' | 'skipped' | 'provided' } | undefined} */
let prepared
if (noBuild && requestedPluginSpec !== '') {
  process.stderr.write('run.mjs: --no-build and --plugin-spec cannot be used together\n')
  process.exit(2)
}
try {
  prepared = await prepareAcceptanceArtifact({
    outDir: requestedOutDir,
    noBuild,
    pluginSpec: requestedPluginSpec === '' ? undefined : requestedPluginSpec,
  })
} catch (error) {
  const stage = error instanceof BuildPreparationError ? error.stage : 'artifact'
  const message = redact(error instanceof Error ? error.message : String(error))
  process.stderr.write(`run.mjs: acceptance ${stage} failed: ${message}\n`)
  if (args.json === true) {
    process.stdout.write(`${JSON.stringify({
      runId,
      scenario: scenarioId,
      target,
      driver,
      verdict: 'environment-invalid',
      tally: { total: 0, pass: 0, fail: 0, inconclusive: 0, skipped: 0 },
      checks: [],
      identity: {},
      environment: { status: 'invalid', problems: [`acceptance ${stage} failed: ${message}`], warnings: [] },
      evidence: [],
    }, null, 2)}\n`)
  }
  process.exit(2)
}
const artifactSnapshot = prepared.tarball
const buildLogPath = prepared.logPath
// The remote agent must match the build this run installs and measures, which a
// development build stamps differently from the manifest; the tarball name is the
// only place that version exists.
const tarball = inspectPluginTarball(artifactSnapshot)
const buildVersion = tarball.tarball === undefined
  ? String(manifest.version)
  : (/([0-9][^/\\]*)\.tgz$/u.exec(tarball.tarball)?.[1] ?? String(manifest.version))
// The remote agent is provisioned by the desktop app or the installer, so it can be a
// different build of the same release line; the base version is what a run can require.
const buildBase = buildVersion.replace(/-dev-.*$/u, '')
const markers = { manifest: String(manifest.version), build: buildVersion, buildBase, dshTarget, target, repoRoot }

// One build on both sides of the tunnel, enforced instead of remembered.
//
// `AGENTS.md` states the rule and `docs/contributing/acceptance.md` explains what
// it costs to break: the run measures this checkout's plugin against whatever agent
// another client last pushed, and a protocol drift between the halves then reads
// as a product defect in whichever half happens to report it. Nothing checked it,
// so it held only as long as an operator read the page before every run.
//
// The expected build comes from the **plugin archive**, not from `assets/`: the
// driver installs `tarball`, and the plugin pushes the agent that archive carries.
// `pnpm build` refills `assets/` and only `release-plugin.mjs` packs a plugin
// around it, so a checkout that rebuilt without repacking carries the previous
// agent — and an `assets/`-based comparison would call exactly that build clean.
const bundledAgent = tarball.tarball === undefined
  ? { ok: false, version: '', error: 'no plugin tarball to read' }
  : bundledAgentIn(tarball.tarball)
// A scenario may pin an older build, which is the one thing a scenario may
// legitimately want, and it stays a reviewable diff against `scenarios.lock.json`.
// `false` opts out for a scenario that measures the provisioning path itself.
const declaredAgent = 'agentVersion' in requirements ? requirements.agentVersion : undefined
const agentVersion = declaredAgent ?? (bundledAgent.ok ? bundledAgent.version : '')
if (agentVersion !== false) requirements.agentVersion = agentVersion
else delete requirements.agentVersion
const agentTarget = agentVersion === false ? '<opted out>' : String(agentVersion)

const outDir = requestedOutDir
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
log(`artifact mode=${prepared.mode} tarball=${artifactSnapshot}`)
log(`build log=${buildLogPath}`)
log(`identity manifest=${markers.manifest} dshTarget=${markers.dshTarget} agent=${agentTarget}`)

/** @type {EnvFacts} */
let facts
try {
  facts = await probe(target, { profile, remoteHome })
} catch (error) {
  writeArtifact('verdict.json', {
    runId,
    scenario: scenarioId,
    target,
    driver,
    verdict: 'environment-invalid',
    tally: { total: 0, pass: 0, fail: 0, inconclusive: 0, skipped: 0 },
    checks: [],
    identity: { ...markers, agentTarget },
    environment: { status: 'invalid', problems: [`ssh probe failed: ${String(error)}`], warnings: [] },
    evidence: [logPath],
  })
  process.stderr.write(`run.mjs: cannot reach ${target}: ${redact(String(error))}\n`)
  process.exit(2)
}
writeArtifact('env.json', facts)
log(`env os=${facts.os} arch=${facts.arch} node=${facts.nodeVersion} dsh=${facts.dshVersion} pnpm=${facts.pnpm}`)

const state = await readAgentState(target, { remoteHome })
writeArtifact('agent-state.json', state)
log(`agent present=${String(state.present)} version=${state.agentVersion} dsh=${state.dshVersion} pid=${String(state.pid)}`)

const environment = certify(facts, state, requirements)
log(`environment status=${environment.status} problems=${environment.problems.join('; ') || 'none'}`)
for (const warning of environment.warnings) log(`environment warning: ${warning}`)

/** @type {Check[]} */
const checks = createChecks()

// The artifact under test has to satisfy the packaging contract the deleted
// Playwright suite pinned: no nested `node_modules/`, and no bundled
// terminal-controller fork (a fork does not resolve from a profile). It needs no
// host, so every run checks it — a build that violates it should fail the nearest
// thing that claims to measure the build.
// `tarball` was inspected above for the identity marker; reuse it.
if (tarball.inspected) {
  exact(checks, 'package.clean-archive', 'the packed plugin carries no nested node_modules and no bundled fork', tarball.problems.length === 0, tarball.problems.join('; ') || `${String(tarball.entries)} entries`)
} else {
  skipped(checks, 'package.clean-archive', 'the packed plugin carries no nested node_modules and no bundled fork', 'no plugin tarball was present to inspect')
}

// The agent side of the same pair. `certify()` is what refuses a host carrying a
// different build; this records the comparison in every verdict, so a run that
// passed can be read back and answered for, and a checkout with no packed plugin
// says so instead of comparing nothing. It is a `skipped` check rather than a
// pass in that case: "no artifact" is not "the artifact matches".
//
// When a provisioning run replaces the deployed package on connect, the claim
// this check makes is about the package that run installed; `deferredAgentBuild`
// moves the comparison to the post-run probe below instead of reporting a skip.
let deferredAgentBuild = false
if (agentVersion === false) {
  skipped(checks, 'package.agent-build', 'the host carries the agent build the plugin archive installs', 'the scenario declares agentVersion: false')
} else if (!bundledAgent.ok) {
  skipped(checks, 'package.agent-build', 'the host carries the agent build the plugin archive installs', `${bundledAgent.error ?? 'no packed agent'}: run \`pnpm build\` and \`node scripts/release/release-plugin.mjs\``)
} else if (requirements.pluginConfig?.autoProvision === true
  && facts.agentPackageVersion !== bundledAgent.version) {
  // A run that provisions on connect replaces this package before it measures
  // anything, so whatever is there now is not what the run reads — `certify()`
  // already downgrades the same fact to a warning for this reason.
  //
  // The empty case is the one a throwaway remote home starts in, and an older
  // build is what a second run against the same home finds. Both are the state this
  // run is about to replace; the comparison is made against the package this run
  // installed once the run has provisioned it, not dropped.
  deferredAgentBuild = true
} else {
  exact(
    checks,
    'package.agent-build',
    'the host carries the agent build the plugin archive installs',
    facts.agentPackageVersion === bundledAgent.version,
    `${facts.agentPackageVersion || '<none>'} vs ${bundledAgent.version}`,
  )
}

// The artifact has to be *this checkout's* build. The default preparation builds
// and packs first; a run that explicitly skips it is allowed to check an older
// archive for diagnosis, but the verdict still names it stale. Timestamps alone
// are not enough: the workspace libs and the packed agent are compared too.
const freshness = archiveFreshnessProblems({ tarball: artifactSnapshot })
exact(
  checks,
  'package.fresh-archive',
  'the packed plugin is this checkout\'s current build',
  freshness.length === 0,
  freshness.length === 0 ? `fresh (${prepared.mode})` : freshness.join('; '),
)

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
 * Exit code for one verdict.
 *
 * Five states, all of which `suite.mjs` reads back out of `verdict.json`. The
 * `--resume` path used to map everything that was not pass/fail onto 3, so a
 * resumed `environment-invalid` run reported "inconclusive" instead.
 *
 * @param {'pass' | 'fail' | 'inconclusive' | 'environment-invalid' | 'awaiting-judgement'} verdict
 * @returns {number}
 */
function exitCodeFor(verdict) {
  return verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : verdict === 'environment-invalid' ? 2 : verdict === 'awaiting-judgement' ? 4 : 3
}

/**
 * Re-derive the checks a fold reads.
 *
 * Three things must happen before folding, on the normal path and on `--resume`
 * alike: seed the scenario's open questions, apply a reader's judgements, and
 * re-verify every citation against the artefacts on disk. They were two copies of
 * the same block, which is how the resume side lost the refusal log and why a fix
 * to one would have to be made twice.
 *
 * @param {Check[]} checks Folded in place; the array is the run's only list.
 * @param {Scenario | undefined} scenario Owner of the open questions.
 * @param {string} judgeFile Reader's judgement file, or '' for none.
 * @param {string} dir Run directory citations resolve against.
 * @param {(message: string) => void} [note] Where a refused citation is reported.
 * @returns {string[]} ids whose judgement or citation was refused.
 */
function settleJudged(checks, scenario, judgeFile, dir, note) {
  for (const item of scenario?.judged ?? []) {
    if (!checks.some(check => check.id === item.id)) judged(checks, item.id, item.assert, item.rubric)
  }
  /** @type {string[]} */
  const rejected = []
  if (judgeFile !== '') {
    try {
      /** @type {Record<string, Judgement>} */
      const judgements = JSON.parse(readFileSync(resolve(judgeFile), 'utf8'))
      rejected.push(...applyJudgement(checks, judgements))
    } catch (error) {
      process.stderr.write(`run.mjs: cannot read ${judgeFile}: ${String(error)}\n`)
      process.exit(3)
    }
  }
  // A citation has to exist. `applyJudgement` refuses an answer with no evidence;
  // this refuses an answer whose evidence names a screenshot the run never took or
  // a sequence number the log never reached — the shape of a confident invention.
  for (const check of checks) {
    if (check.kind !== 'judged' || check.evidence === undefined) continue
    for (const entry of check.evidence) {
      const citation = validateCitation(entry, dir)
      if (citation.ok) continue
      check.status = 'inconclusive'
      check.detail = `cited evidence does not hold: ${citation.reason ?? entry}`
      rejected.push(check.id)
      note?.(`refused citation on ${check.id}: ${citation.reason ?? entry}`)
      break
    }
  }
  return rejected
}

/**
 * Write the verdict and exit.
 *
 * @param {'pass' | 'fail' | 'inconclusive' | 'environment-invalid' | 'awaiting-judgement'} verdict
 * @param {Record<string, unknown>} [extra] Extra artifacts, keyed by file name *with* its extension.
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
    identity: { ...markers, agentTarget, agent: { agentVersion: state.agentVersion, dshVersion: state.dshVersion, pid: state.pid } },
    environment,
    evidence: [logPath, buildLogPath, join(outDir, 'env.json'), join(outDir, 'agent-state.json')],
  }
  writeArtifact('verdict.json', document)
  writeFileSync(join(outDir, 'checks.json'), `${JSON.stringify(redactDeep(checks), null, 2)}\n`)
  log(`verdict=${verdict}`)
  report(document)
  process.exit(exitCodeFor(verdict))
}

if (environment.status === 'invalid' && args.force !== true) finish('environment-invalid')

// A `host`, `ui` or `desktop` scenario mounts the plugin in a throwaway DSH home
// wired to the same real host, and tears it down however the steps end. The two
// carriers differ only in what renders the page, which `startHost` decides.
//
// `requires.noHost` is the one shape that boots the same host **without**
// registering anything on it. The plugin has states that only exist before a host
// is added — the create-workspace dialog ending in "Connect a remote host…", the
// empty discovery list, a home with no mirror records at all — and a run that
// quietly adds the host first can never reach them. It is a requirement rather
// than a step so the driver decides, once, instead of a scenario trying to undo
// an add it did not ask for.
const hasPage = driver === 'ui' || driver === 'desktop'
const addHost = requirements.noHost !== true

/** @type {Record<string, unknown>} */
const scratch = {}
let cleaned = false
/** Stop the remote agent this run provisioned and delete its throwaway root. */
async function cleanupThrowaway() {
  if (throwawayRoot === undefined || cleaned) return
  cleaned = true
  try {
    const result = await cleanupThrowawayRemote(target, throwawayRoot)
    log(`throwaway remote cleanup ${throwawayRoot}: stopped=${String(result.stopped)} remaining=${String(result.remaining)} removed=${String(result.removed)}`)
  } catch (error) {
    // Cleanup is best effort: it must not replace a scenario's own verdict.
    log(`throwaway remote cleanup ${throwawayRoot} failed: ${redact(String(error))}`)
  }
}

/** @type {Awaited<ReturnType<typeof startHost>> | Awaited<ReturnType<typeof startDesktop>> | undefined} */
let host
if (driver === 'desktop' && (requirements.officialBundles?.length ?? 0) > 0) {
  throw new Error('officialBundles is supported only by the web host driver')
}
try {
  host = driver === 'agent'
    ? undefined
    : driver === 'desktop'
      ? await startDesktop({
          target,
          pluginSpec: artifactSnapshot,
          pluginConfig: requirements.pluginConfig,
          addHost,
          hostModelSource: requirements.localScriptedModel === true ? 'proxy' : 'direct',
        })
      : await startHost({
          target,
          pluginSpec: artifactSnapshot,
          pluginConfig: requirements.pluginConfig,
          officialBundles: requirements.officialBundles,
          ...requirements.localModelConfig === undefined ? {} : { localModelConfig: requirements.localModelConfig },
          addHost,
          hostModelSource: requirements.localScriptedModel === true ? 'proxy' : 'direct',
          fixtureModel: requirements.scriptedModel === true || requirements.localScriptedModel === true,
          ...requirements.localScriptedModel === true ? { localScriptedModel: true } : {},
        })
} catch (error) {
  await cleanupThrowaway()
  throw error
}

// A resolver, not the page: `session.restart-host` replaces the driver's page, and
// a facade holding the old one fails every later call against a closed target.
const api = host === undefined ? undefined : await hostApi(() => host.page)

// Declared before the steps, not after: the checks a scenario asks a reader to
// answer have to exist in the list a resume folds, or the fold would drop them.
for (const item of scenario.judged ?? []) judged(checks, item.id, item.assert, item.rubric)

try {
  await runSteps()
} catch (error) {
  await cleanupThrowaway()
  throw error
} finally {
  // What the page said about itself, written beside the verdict whether the run
  // passed or not. A client-side throw happens before any route the driver calls,
  // so without this the only evidence a scenario failure leaves is what the DOM
  // ended up looking like — which is exactly how "the attachment is in the
  // composer, and the prompt never arrived" survived several rounds of looking.
  // Written whenever a page existed, including when it reported nothing: an absent
  // file cannot be told apart from a run that never collected any, and "the page
  // was silent" is a finding worth reading rather than inferring.
  if (host !== undefined && Array.isArray(host.consoleMessages)) {
    writeArtifact('browser-console.json', host.consoleMessages)
    const errors = host.consoleMessages.filter(item => item.kind !== 'console.warning')
    log(`browser reported ${String(host.consoleMessages.length)} message(s), ${String(errors.length)} of them errors`)
  }
  await host?.close()
}

/**
 * Run a scenario's steps, from `from` to the end.
 *
 * @returns {Promise<void>}
 */
async function runSteps() {
  const target$ = host
  const checks$ = checks
  const steps = scenario.steps
  for (let index = 0; index < steps.length; index += 1) {
    const step = /** @type {ScenarioStep} */ (steps[index])
    const label = `step${String(index + 1)}`
    const verb = VERBS[step.verb]
    log(`step ${label} verb=${step.verb}`)
    if (verb === undefined) {
      process.stderr.write(`run.mjs: unknown verb ${JSON.stringify(step.verb)} in ${scenarioId}\n`)
      process.exit(2)
    }
    // Both blocks on one step is a scenario mistake, not a combination: a step
    // either returns observations or throws, so the second block could never be
    // compared against anything. Reading the surviving one as the whole step is
    // how an assertion quietly stops being asserted.
    if (step.expect !== undefined && step.expectError !== undefined) {
      checks$.push({
        id: `${label}.${step.verb}.expect-shape`,
        kind: 'exact',
        assert: 'a step declares at most one of expect and expectError',
        status: 'fail',
        detail: 'both are present; remove the one that cannot apply',
      })
      break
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
        checks: checks$,
        ...remoteHome === '' ? {} : { remoteHome },
        // A step whose subject was provisioned by the driver's connect re-reads
        // the host rather than comparing against the pre-run probe.
        reprobe: () => probe(target, { profile, ...remoteHome === '' ? {} : { remoteHome } }),
        args: /** @type {Record<string, unknown>} */ (expandMarkers(step.args ?? {}, markers)),
        scratch,
        api,
        localModel: target$ !== undefined && 'localModel' in target$ ? target$.localModel : undefined,
        page: hasPage ? target$?.page : undefined,
        // A `ui.popup` step has to arm `waitForEvent('popup')` and later look for a
        // page the click opened into, and both are facts about the browser rather
        // than about the page. Handed over as a value, never re-derived from `page`,
        // because a claimed window is a sibling page and not a child of it.
        browser: hasPage ? target$?.browser : undefined,
        carrier: target$?.carrier,
        // A delivery may have replaced the window this run was driving, so a step
        // that needs a live page again asks for one instead of asserting on a
        // closed target.
        reattach: target$ !== undefined && 'reattach' in target$ ? target$.reattach : undefined,
        // Only the web carrier's host is the driver's own child; a desktop run gets
        // `undefined` and the verb refuses with a message naming the reason.
        restart: target$ !== undefined && 'restart' in target$ ? target$.restart : undefined,
        hostLogPath: target$?.logPath,
        outDir,
      })
    } catch (error) {
      // A step that declares `expectError` is asserting a *refusal*: the throw is
      // the behaviour under test, so it is folded through the same expectation
      // machinery the success path uses instead of becoming a failure. Every
      // other step keeps the old reading — an uncaught throw is a scenario
      // failure, which is what stops a driver defect from reading as a pass.
      //
      // The step does not stop the loop either way: a scenario asserting a
      // refusal needs to inspect the state the refusal left behind (the picker
      // still on the old model), and `break` would make that unwritable.
      if (step.expectError !== undefined) {
        observations = thrownError(error, redact)
        writeArtifact(`${label}-${step.verb.replace(/\./gu, '-')}.json`, observations)
        log(`step ${label} refused as expected=${JSON.stringify(observations).slice(0, 400)}`)
        applyExpect(checks$, `${label}.${step.verb}`, observations, step.expectError, markers)
        continue
      }
      checks$.push({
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
    // The step was expected to refuse and did not. Without this the block would
    // simply never be compared against anything, and a scenario whose product
    // defect is "it stopped refusing" would pass by doing nothing.
    if (step.expectError !== undefined) {
      exact(
        checks$,
        `${label}.${step.verb}.refused`,
        'the step refused as the scenario declares',
        false,
        'the step completed, so there was no refusal to compare with expectError',
      )
      log(`step ${label} was expected to refuse and did not`)
    }
    if (step.expect !== undefined) {
      // The verb's own `exact(...)` checks and the scenario's `expect` end up in
      // the same `checks` array, which is why a scenario may assert a fact the verb
      // already recorded. They are distinguishable by id: the verb writes
      // `${label}.core.*`, this writes `${label}.${verb}.*`.
      applyExpect(checks$, `${label}.${step.verb}`, observations, step.expect, markers)
    }

  }
}

// ── after the scenario ───────────────────────────────────────────────────────
// The remote must still be the build this run measured. A connection can reinstall
// the agent when versions disagree, and the desktop app pushes its own build on
// every connect, so a changed pid means the next run would measure something else.
const afterState = await readAgentState(target, { remoteHome })
if (requirements.fault === true) {
  // A fault scenario restarts the agent deliberately. Reporting `skipped` rather
  // than dropping the check keeps it visible: the scenario itself asserts the new
  // identity, and a run that restarted nothing would fail its own fault step.
  skipped(checks, 'run.identity-stable', 'the remote agent was not replaced during the run', 'the scenario replaces it on purpose (requires.fault)')
} else {
  // A pid change with the **same** version is not this run's doing and not a
  // product defect: another DSH client connected to the host mid-run and
  // reconciled it to its own bundle, which restarts the agent. The operator's own
  // desktop application does exactly this whenever a host is registered there with
  // `autoProvision: true`. Reporting it as a failure blames the scenario for a
  // neighbour's reconnect; reporting it as `skipped` keeps the fact visible without pretending
  // the build under test changed.
  const replacedVersion = afterState.agentVersion !== state.agentVersion
  const restartedOnly = !replacedVersion && afterState.pid !== state.pid
  // A run that provisions on connect replaces the agent by design, so "the version
  // before differs from the version after" is not this check's subject: the build under
  // test is the one the run installed, and that is what the scenario then measured.
  //
  // Without this, a scenario with its own `remoteDshHome` could never pass twice: the
  // first run leaves an agent there, the second run's provisioning replaces it, and the
  // comparison reads every such run as sabotage of itself. The empty-before case is the
  // same fact with nothing to replace.
  const provisionedHere = requirements.pluginConfig?.autoProvision === true
    && afterState.agentVersion !== ''
  if (provisionedHere) {
    exact(
      checks,
      'run.identity-stable',
      'the remote agent was not replaced during the run',
      true,
      `provisioned by this run into ${String(remoteHome ?? '$HOME/.dsh')} (${String(afterState.agentVersion)})`,
    )
  } else if (restartedOnly) {
    skipped(
      checks,
      'run.identity-stable',
      'the remote agent was not replaced during the run',
      `another client restarted it mid-run (${String(state.pid)} -> ${String(afterState.pid)}, same version `
      + `${state.agentVersion}); the scenario did not ask for that`,
    )
  } else {
    exact(
      checks,
      'run.identity-stable',
      'the remote agent was not replaced during the run',
      !replacedVersion,
      `${state.agentVersion}/${String(state.pid)} -> ${afterState.agentVersion}/${String(afterState.pid)}`,
    )
  }
}
const afterFacts = await probe(target, { profile, remoteHome })
if (deferredAgentBuild) {
  exact(
    checks,
    'package.agent-build',
    'the host carries the agent build the plugin archive installs',
    afterFacts.agentPackageVersion !== '' && afterFacts.agentPackageVersion === bundledAgent.version,
    `${facts.agentPackageVersion || '<none>'} -> ${afterFacts.agentPackageVersion || '<none>'} after provisioning vs ${bundledAgent.version}`,
  )
}
// One process per `DSH_HOME`, counted against the process that home actually has
// now. The old rule compared the host's *total* before and after, which was wrong
// in the one case a scenario provisions for the first time: a throwaway home that
// starts with no agent legitimately gains one process, and that was reported as
// this run having leaked a second `dsh web`.
//
// What the check is for is the collision — two processes on one home — so it
// counts the run's own home when it declared one, and the host total otherwise.
/** @param {string} home @returns {number} */
const homeCount = home => afterFacts.processes.filter(process => process.home === home).length
const hygieneDetail = remoteHome === ''
  ? `${String(facts.processes.length)} -> ${String(afterFacts.processes.length)}`
  : `${String(homeCount(remoteHome))} process(es) on ${remoteHome}`
exact(
  checks,
  'run.process-hygiene',
  'the run left no extra dsh web process on the host',
  remoteHome === ''
    ? afterFacts.processes.length <= facts.processes.length
    : homeCount(remoteHome) <= 1,
  hygieneDetail,
)
await cleanupThrowaway()

// Judged checks the scenario declares. They stay open until a judgement file
// answers them, which is why an unjudged run is `inconclusive`, never `pass`.
// `settleJudged` also re-verifies the citations a reader cited; see its comment.
const rejected = settleJudged(checks, scenario, stringArg(args, 'judge', ''), outDir, log)
if (rejected.length > 0) log(`rejected judgements or citations: ${rejected.join(', ')}`)

finish(fold(checks), { 'scratch.json': scratch })
