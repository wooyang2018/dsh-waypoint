/**
 * The alarm for the verdict rules.
 *
 * Two of them are load-bearing and invisible in a green run:
 *
 * - a judged `met` **without evidence** must not become a pass, and
 * - a failure must outrank an open question, so a broken build cannot hide
 *   behind a check nobody has answered yet.
 *
 * Both are the rules that keep a model's cooperation from turning into a green
 * suite on a broken product, which is why they are pinned here rather than
 * trusted to the caller.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyExpect, applyJudgement, createChecks, exact, fold, judged, tally, thrownError } from './checks.mjs'
import { redact } from './redact.mjs'

/**
 * A plugin-side failure, reproduced rather than imported.
 *
 * `scripts/` does not import the plugin's source, and the only property
 * {@link thrownError} reads is the stable `code`/`name` pair this class carries.
 */
class LocalError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'LocalError'
    this.code = code
  }
}

/** @type {import('./checks.mjs').Markers} */
const markers = { manifest: '1.1.4', build: '1.1.4-dev-test', buildBase: '1.1.4', dshTarget: '0.3.0-rc.2', target: 'acceptance-host', repoRoot: '/repo' }

test('one failure outranks an open question', () => {
  const checks = createChecks()
  exact(checks, 'a', 'holds', true)
  judged(checks, 'b', 'needs a reader', 'is it right?')
  exact(checks, 'c', 'breaks', false, 'observed')
  assert.equal(fold(checks), 'fail')
})

test('an unanswered judged check keeps a run open, and skipped checks do not', () => {
  const checks = createChecks()
  exact(checks, 'a', 'holds', true)
  judged(checks, 'b', 'needs a reader', 'is it right?')
  assert.equal(fold(checks), 'inconclusive')
  const onlySkipped = createChecks()
  exact(onlySkipped, 'a', 'holds', true)
  onlySkipped.push({ id: 'b', kind: 'exact', assert: 'unreachable', status: 'skipped' })
  assert.equal(fold(onlySkipped), 'pass')
  assert.equal(tally(onlySkipped).skipped, 1)
})

test('a judged "met" with no evidence is refused, not accepted', () => {
  const checks = createChecks()
  judged(checks, 'card', 'the card renders', 'does it?')
  const rejected = applyJudgement(checks, { card: { answer: 'met', evidence: [] } })
  assert.deepEqual(rejected, ['card'])
  assert.equal(checks[0]?.status, 'inconclusive')
  assert.match(String(checks[0]?.detail), /no evidence/u)
})

test('a cited judgement decides the check in both directions', () => {
  const met = createChecks()
  judged(met, 'card', 'the card renders', 'does it?')
  assert.deepEqual(applyJudgement(met, { card: { answer: 'met', evidence: ['screenshots/001.png'] } }), [])
  assert.equal(met[0]?.status, 'pass')
  assert.deepEqual(met[0]?.evidence, ['screenshots/001.png'])

  const failed = createChecks()
  judged(failed, 'card', 'the card renders', 'does it?')
  applyJudgement(failed, { card: { answer: 'not met', evidence: ['screenshots/002.png'] } })
  assert.equal(failed[0]?.status, 'fail')
})

test('an answer outside the fixed set is ignored rather than read as a verdict', () => {
  const checks = createChecks()
  judged(checks, 'card', 'the card renders', 'does it?')
  // The function is typed against the union; a model's output is not.
  const rejected = applyJudgement(checks, { card: /** @type {any} */ ({ answer: 'looks fine to me', evidence: ['x'] }) })
  assert.deepEqual(rejected, ['card'])
  assert.equal(checks[0]?.status, 'inconclusive')
})

test('a judgement without an evidence key decides the check instead of crashing the fold', () => {
  // `{"card": {"answer": "not met"}}` is what a reader writes when there is no
  // artefact to cite. Reading `.evidence.length` on it threw a TypeError out of
  // `--resume`, so the run reported a crash and no checks at all.
  const failed = createChecks()
  judged(failed, 'card', 'the card renders', 'does it?')
  assert.deepEqual(applyJudgement(failed, { card: /** @type {any} */ ({ answer: 'not met' }) }), [])
  assert.equal(failed[0]?.status, 'fail')
  assert.equal(failed[0]?.evidence, undefined)

  const unsure = createChecks()
  judged(unsure, 'card', 'the card renders', 'does it?')
  applyJudgement(unsure, { card: /** @type {any} */ ({ answer: 'cannot tell' }) })
  assert.equal(unsure[0]?.status, 'inconclusive')
  assert.equal(fold(unsure), 'inconclusive')
})

test('judgements never touch exact checks', () => {
  const checks = createChecks()
  exact(checks, 'status', 'GET /health answers 200', true)
  applyJudgement(checks, { status: { answer: 'not met', evidence: ['x'] } })
  assert.equal(checks[0]?.status, 'pass')
})

test('expectations resolve markers, honour min, and report a missing observation', () => {
  const checks = createChecks()
  applyExpect(
    checks,
    'step2.agent.state',
    { agentVersion: '1.1.4', dshVersion: '0.3.0-rc.2', port: 38775, capabilities: ['session.prompt', 'approval.answer'] },
    { agentVersion: '$manifest', dshVersion: '$dshTarget', port: { min: 1024 }, capabilities: ['session.prompt'], absent: true },
    markers,
  )
  const byId = new Map(checks.map(check => [check.id, check]))
  assert.equal(byId.get('step2.agent.state.agentVersion')?.status, 'pass')
  assert.equal(byId.get('step2.agent.state.dshVersion')?.status, 'pass')
  assert.equal(byId.get('step2.agent.state.port')?.status, 'pass')
  // A plain array expectation is not the reserved `includes` key: it compares by
  // identity, which is how a mistyped scenario fails loudly instead of passing.
  assert.equal(byId.get('step2.agent.state.capabilities')?.status, 'fail')
  assert.equal(byId.get('step2.agent.state.absent')?.status, 'fail')
})

test('the includes form checks containment one entry at a time', () => {
  const checks = createChecks()
  applyExpect(
    checks,
    'step4.agent.info',
    { capabilities: ['session.prompt'] },
    { capabilities: { includes: ['session.prompt', 'session.follow', 'attachment.read'] } },
    markers,
  )
  assert.equal(checks[0]?.status, 'fail')
  assert.match(String(checks[0]?.detail), /missing session\.follow, attachment\.read/u)
})

test('a scenario written against the retired "includes" key fails loudly', () => {
  const checks = createChecks()
  applyExpect(checks, 'step4.agent.info', { includes: ['session.prompt'] }, { includes: ['session.prompt'] }, markers)
  assert.equal(checks[0]?.status, 'fail')
  assert.match(String(checks[0]?.detail), /capabilities: \{ includes/u)
})

test('an unsupported expectation shape cannot pass by falling through', () => {
  const checks = createChecks()
  applyExpect(checks, 'step2.agent.state', { port: 38775 }, { port: { roughly: 30000 } }, markers)
  assert.equal(checks[0]?.status, 'fail')
  assert.match(String(checks[0]?.detail), /unsupported expectation/u)
})

test('a refusal becomes an observation a scenario can assert on', () => {
  // The refusal is the behaviour under test, so what a step records is the
  // classification and the sentence — flat, because the expectation dialect has
  // no nested comparison.
  const local = thrownError(new LocalError('agent/error', 'the host refused sk-abcdef123456'), redact)
  assert.equal(local.code, 'agent/error')
  assert.equal(local.remoteCode, '', 'a local refusal has no wire code to report')
  assert.equal(local.name, 'LocalError')
  assert.equal(local.message, 'the host refused sk-<redacted>', 'a refusal sentence can quote a secret')
  assert.equal(thrownError(new Error('plain'), redact).code, '', 'an unclassified throw reports no code rather than a guess')
})

test('a remote refusal is reported by the code the host put on the wire', () => {
  // The plugin wraps nearly every remote failure as `agent/error`, so `code`
  // alone cannot tell "the host will not serve this model" from a transport
  // fault. The wire code is what the scenario asserts against.
  const wrapped = Object.assign(new LocalError('agent/error', 'remote agent: model x is not available'), {
    details: { remoteCode: 'session/model-unavailable' },
  })
  const observed = thrownError(wrapped, redact)
  assert.equal(observed.code, 'agent/error')
  assert.equal(observed.remoteCode, 'session/model-unavailable')
})

test('the message key the client renders survives the wrapper that carries it', () => {
  // A scenario asserting a refusal needs the key the browser actually shows for
  // it, not the host's sentence: that sentence is written in whatever language
  // the host runs in. The driver's own error type names the key `uiKey`, a
  // `LocalError` nests it under `ui`, and a re-wrap keeps it on the cause.
  const api = Object.assign(new Error('host API host/session/model failed: agent/error'), {
    name: 'HostApiError',
    code: 'agent/error',
    uiKey: 'error.modelSelectionFailed',
  })
  assert.equal(thrownError(api, redact).uiKey, 'error.modelSelectionFailed')

  const local = Object.assign(new LocalError('agent/error', 'nope'), { ui: { key: 'error.modelSelectionFailed' } })
  assert.equal(thrownError(local, redact).uiKey, 'error.modelSelectionFailed')

  const rewrapped = Object.assign(new LocalError('agent/error', 'outer'), { cause: local })
  assert.equal(thrownError(rewrapped, redact).uiKey, 'error.modelSelectionFailed', 'a re-wrap must not lose it')
})

test('an unclassified throw is not the refusal a scenario declared', () => {
  // A `TypeError` from a driver defect has no `code`. A scenario asserting
  // `code: { matches: ".+" }` must fail on it, rather than reading "something
  // threw" as the refusal it asked for.
  const checks = createChecks()
  const observed = thrownError(new TypeError('x is not a function'), redact)
  applyExpect(checks, 'step9.session.model', observed, { code: { matches: '^session/model-unavailable$' } }, markers)
  assert.equal(checks[0]?.status, 'fail')
})
