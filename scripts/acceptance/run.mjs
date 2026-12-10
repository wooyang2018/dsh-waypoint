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
 * | 4 | `awaiting-judgement` — a gated step stopped the run for a reader |
 *
 * @module scripts/acceptance/run
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { applyExpect, applyJudgement, createChecks, exact, expandMarkers, fold, judged, skipped, tally } from './checks.mjs'
import { hostApi, startHost } from './drivers/host.mjs'
import { startDesktop } from './drivers/desktop.mjs'
import { certify, probe, readAgentState } from './env.mjs'
import { archiveIsStale, inspectPluginTarball, newestSourceMtime } from './package-contract.mjs'
import { validateCitation } from './evidence.mjs'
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
 * @property {boolean | 'keep-alive'} [gate] Stop after this step and wait for a reader.
 *   `'keep-alive'` leaves the host running for them; `true` closes it first. The
 *   exception exists because a gate is normally the end of the run — evidence is
 *   folded into a verdict and the process exits — but the one check that needs a
 *   *person* (a native file dialog no automation can reach) needs the application
 *   they are about to click in. Closing it there would stop the very thing the
 *   reader was asked to drive.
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
const scenarioId = stringArg(args, 'scenario', 'env-certify')
const resumeDir = stringArg(args, 'resume', '')

// `--resume` finishes a run a gate stopped. It never re-executes steps: the
// browser and the throwaway `DSH_HOME` are gone, and a run that reports a step it
// did not perform is worse than one that refuses.
if (resumeDir !== '') {
  const dir = resolve(resumeDir)
  /** @type {{ scenario?: string, target?: string, driver?: string, nextStep?: number, checks?: Check[], keptAlive?: { home?: string, logPath?: string, endpoint?: string } }} */
  let saved
  try {
    saved = JSON.parse(readFileSync(join(dir, 'resume.json'), 'utf8'))
  } catch {
    // A run that reached its end has no `resume.json`: it finished. Folding a
    // judgement into a *completed* run is the ordinary path — the run ends
    // `inconclusive`, a reader looks, and the verdict is finished here — so the
    // saved checks are enough.
    try {
      saved = { checks: JSON.parse(readFileSync(join(dir, 'checks.json'), 'utf8')) }
    } catch (error) {
      process.stderr.write(`run.mjs: no resumable run in ${dir}: ${String(error)}\n`)
      process.exit(2)
    }
  }
  const stepsRun = typeof saved.nextStep === 'number' ? saved.nextStep : 0
  /** @type {Check[]} */
  const restored = Array.isArray(saved.checks) ? saved.checks : []
  // The open questions come from the scenario, and `--resume` names a run rather
  // than a scenario: read the one the run actually used, so a resumed verdict
  // cannot be folded against a different file's rubric.
  const savedScenarioId = saved.scenario ?? scenarioId
  /** @type {Scenario | undefined} */
  let savedScenario
  try {
    savedScenario = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'acceptance', 'scenarios', `${savedScenarioId}.scenario.json`), 'utf8'))
  } catch {
    savedScenario = undefined
  }

  // A `keep-alive` gate is the one case where resuming does more than fold: the
  // reader was asked to act inside the application, the steps after the gate
  // assert what they did, and those assertions can only run against the window
  // that is still open. `keptAlive.endpoint` is how it is found. Everything else
  // — a run that reached its end, or a plain gate that closed the host — is a
  // fold, and re-executing steps against a host that is gone would be the lie
  // `--resume` exists to prevent.
  const kept = /** @type {{ home?: string, logPath?: string, endpoint?: string }} */ (saved.keptAlive ?? {})
  if (kept.endpoint !== undefined && kept.endpoint !== '' && savedScenario !== undefined && saved.nextStep !== undefined) {
    process.stdout.write(`resuming ${savedScenario.id} against the application the gate left running\n`)
    const app = await startDesktop({
      target: saved.target ?? target,
      pluginConfig: savedScenario.requires?.pluginConfig,
      addHost: true,
      endpoint: kept.endpoint,
      home: kept.home ?? '',
      logPath: kept.logPath ?? '',
    })
    try {
      // The first process wrote the checks it made before stopping; this process
      // appends to them, so both halves land in one verdict and a reader cannot
      // fold a run that only half happened.
      const resumedChecks = restored
      await runSteps(savedScenario.steps, saved.nextStep, { host: app, checks: resumedChecks })
      settleJudged(resumedChecks, savedScenario, stringArg(args, 'judge', ''), dir)
      const next = fold(resumedChecks)
      const document = {
        runId: `${savedScenario.id} (resumed)`,
        scenario: savedScenario.id,
        target: saved.target ?? target,
        driver: saved.driver ?? 'desktop',
        verdict: next,
        tally: tally(resumedChecks),
        checks: resumedChecks,
        identity: {},
        environment: { status: 'ok', problems: [], warnings: [] },
        evidence: [join(dir, 'run.log')],
      }
      writeFileSync(join(dir, 'verdict.json'), `${JSON.stringify(redactDeep(document), null, 2)}\n`)
      writeFileSync(join(dir, 'checks.json'), `${JSON.stringify(redactDeep(resumedChecks), null, 2)}\n`)
      process.stdout.write(`scenario   ${document.scenario} (resumed after step ${String(stepsRun)})\n`)
      for (const check of resumedChecks) {
        const mark = check.status === 'pass' ? '✓' : check.status === 'fail' ? '✗' : check.status === 'skipped' ? '-' : '?'
        process.stdout.write(`  ${mark} ${check.id}  ${check.assert}${check.detail === undefined ? '' : `  [${check.detail}]`}\n`)
      }
      process.stdout.write(`verdict    ${String(next).toUpperCase()}\nartifacts  ${dir}\n`)
    } finally {
      // The application is the gate's leftover, not this process's: closing it is
      // what a reader does when they are done, and doing it here is what keeps a
      // resumed run from leaving a third window behind.
      await app.close()
    }
    process.exit(0)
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
    process.stdout.write(`scenario   ${document.scenario} (resumed after step ${String(stepsRun)})\n`)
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
// The remote agent must match the build this run installs and measures, which a
// development build stamps differently from the manifest; the tarball name is the
// only place that version exists.
const tarball = inspectPluginTarball()
const buildVersion = tarball.tarball === undefined
  ? String(manifest.version)
  : (/([0-9][^/\\]*)\.tgz$/u.exec(tarball.tarball)?.[1] ?? String(manifest.version))
// The remote agent is provisioned by the desktop app or the installer, so it can be a
// different build of the same release line; the base version is what a run can require.
const buildBase = buildVersion.replace(/-dev-.*$/u, '')
const markers = { manifest: String(manifest.version), build: buildVersion, buildBase, dshTarget, target }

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
    identity: markers,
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

// The artifact has to be *this checkout's* build. The driver installs the newest
// tarball in `packages/local-plugin`, so a run that skipped `pnpm build` measures
// an older plugin — and the agent it provisions is the one that tarball carries,
// which is how a scenario can silently pass against a feature that is not there.
const pluginDir = join(repoRoot, 'packages', 'local-plugin')
if (tarball.tarball === undefined) {
  skipped(checks, 'package.fresh-archive', 'the packed plugin is newer than this checkout', 'no plugin tarball was present to inspect')
} else {
  const stale = archiveIsStale(tarball.tarball, newestSourceMtime(pluginDir))
  exact(
    checks,
    'package.fresh-archive',
    'the packed plugin is newer than this checkout',
    !stale,
    stale
      ? 'the newest tarball predates packages/local-plugin/src; run pnpm build then node scripts/release/release-plugin.mjs'
      : 'fresh',
  )
}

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
    identity: { ...markers, agent: { agentVersion: state.agentVersion, dshVersion: state.dshVersion, pid: state.pid } },
    environment,
    evidence: [logPath, join(outDir, 'env.json'), join(outDir, 'agent-state.json')],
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
const host = driver === 'agent'
  ? undefined
  : driver === 'desktop'
    ? await startDesktop({ target, pluginConfig: requirements.pluginConfig, addHost })
    : await startHost({ target, pluginConfig: requirements.pluginConfig, addHost })
const api = host === undefined ? undefined : await hostApi(host.page)
/** @type {Record<string, unknown>} */
const scratch = {}

// Declared before the steps, not after: a gate stops the run, and a resume can
// only fold the checks it was given. Declaring them here is what makes
// `resume.json` carry the open questions a reader is being asked.
for (const item of scenario.judged ?? []) judged(checks, item.id, item.assert, item.rubric)

try {
  await runSteps(scenario.steps, 0)
} finally {
  // The gate closes the host itself when the reader does not need it; this is the
  // ordinary path's cleanup, and it is a no-op after a `finish` that already did.
  await host?.close()
}

/**
 * Run a scenario's steps, from `from` to the end.
 *
 * Shared by the ordinary path and by a `keep-alive` resume, which is why it takes
 * its starting index: a resume must not re-execute the steps the first process
 * already ran (they would re-open dialogs and re-send prompts), and it *must*
 * execute the ones after the gate, because those are the assertions about what
 * the reader did inside the still-running application. A plain gate ends the
 * process where it stands; the `keep-alive` variant leaves the host running for
 * whoever is about to use it, and records the endpoint a resume needs to reach it.
 *
 * @param {readonly ScenarioStep[]} steps
 * @param {number} from Index of the first step to run.
 * @param {object} [overrides] What a resume must substitute.
 * @param {unknown} [overrides.host] The re-attached driver facade.
 * @param {Check[]} [overrides.checks] The saved checks to append to.
 * @returns {Promise<void>}
 */
async function runSteps(steps, from, overrides = {}) {
  const target$ = /** @type {any} */ (overrides.host ?? host)
  const checks$ = overrides.checks ?? checks
  for (let index = from; index < steps.length; index += 1) {
    const step = /** @type {ScenarioStep} */ (steps[index])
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
        checks: checks$,
        ...remoteHome === '' ? {} : { remoteHome },
        args: /** @type {Record<string, unknown>} */ (expandMarkers(step.args ?? {}, markers)),
        scratch,
        api,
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
        hostLogPath: target$?.logPath,
        outDir,
      })
    } catch (error) {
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
    if (step.expect !== undefined) {
      // The verb's own `exact(...)` checks and the scenario's `expect` end up in
      // the same `checks` array, which is why a scenario may assert a fact the verb
      // already recorded. They are distinguishable by id: the verb writes
      // `${label}.core.*`, this writes `${label}.${verb}.*`.
      applyExpect(checks$, `${label}.${step.verb}`, observations, step.expect, markers)
    }
    if (step.gate === true || step.gate === 'keep-alive') {
      const keepAlive = step.gate === 'keep-alive'
      // Close the host *before* finishing, because `finish` ends the process and a
      // `process.exit` skips the `finally` below — a gated run would otherwise
      // leave a DSH host and its tunnel alive behind it.
      //
      // `keep-alive` is the deliberate exception: the reader has been asked to do
      // something *in* this host, so closing it would stop the check. The home and
      // the process are then this process's leftovers on purpose, and the resume
      // instructions below say where they are.
      if (!keepAlive) await target$?.close()
      // Stop while the evidence is fresh, so a reader can look before the verdict
      // is folded. Resuming re-folds and never re-runs: the browser and the
      // throwaway home are gone by then, and pretending otherwise would let a
      // resumed run report a step it never executed.
      finish('awaiting-judgement', {
        'resume.json': {
          scenario: scenarioId,
          target,
          driver,
          nextStep: index + 1,
          checks: checks$,
          scratch,
          ...keepAlive && target$ !== undefined
            ? {
                keptAlive: {
                  home: target$.home,
                  logPath: target$.logPath,
                  // The DevTools endpoint is what lets a resume reach the *same*
                  // application instead of booting a third one: the reader has
                  // just clicked inside that window, and its state is the evidence.
                  // Empty for the web carrier, whose home is enough to restart.
                  endpoint: /** @type {{ endpoint?: string }} */ (target$).endpoint ?? '',
                },
              }
            : {},
        },
      })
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
  // `autoProvision: true` (that is what `docs/contributing/testing.md` calls the
  // ping-pong). Reporting it as a failure blames the scenario for a neighbour's
  // reconnect; reporting it as `skipped` keeps the fact visible without pretending
  // the build under test changed.
  const replacedVersion = afterState.agentVersion !== state.agentVersion
  const restartedOnly = !replacedVersion && afterState.pid !== state.pid
  if (restartedOnly) {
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
exact(
  checks,
  'run.process-hygiene',
  'the run left no extra dsh web process on the host',
  afterFacts.processes.length <= facts.processes.length,
  `${String(facts.processes.length)} -> ${String(afterFacts.processes.length)}`,
)

// Judged checks the scenario declares. They stay open until a judgement file
// answers them, which is why an unjudged run is `inconclusive`, never `pass`.
// `settleJudged` also re-verifies the citations a reader cited; see its comment.
const rejected = settleJudged(checks, scenario, stringArg(args, 'judge', ''), outDir, log)
if (rejected.length > 0) log(`rejected judgements or citations: ${rejected.join(', ')}`)

finish(fold(checks), { 'scratch.json': scratch })
