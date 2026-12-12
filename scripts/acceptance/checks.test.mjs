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
import { applyExpect, applyJudgement, createChecks, exact, fold, judged, matchesExpectedError, tally } from './checks.mjs'

/** @type {import('./checks.mjs').Markers} */
const markers = { manifest: '1.1.4', build: '1.1.4-dev-test', buildBase: '1.1.4', dshTarget: '0.2.2-rc.5', target: 'acceptance-host' }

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
    { agentVersion: '1.1.4', dshVersion: '0.2.2-rc.5', port: 38775, capabilities: ['session.prompt', 'approval.answer'] },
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

test('an expected error is matched on the code it carries', () => {
  // The half worth asserting. A `LocalError` and a protocol error both carry a
  // code, and a reworded message is not a behaviour change — unlike a code, which
  // is what the client branches on.
  const refused = Object.assign(new Error('the host refused this model'), { code: 'llm/model-unavailable' })
  assert.equal(matchesExpectedError(refused, { code: 'llm/model-unavailable' }).ok, true)
  assert.equal(matchesExpectedError(refused, { code: 'session/not-live' }).ok, false)
  assert.match(matchesExpectedError(refused, { code: 'session/not-live' }).detail, /expected code session\/not-live/u)
})

test('a declared message is a substring, so wording can grow around it', () => {
  const refused = Object.assign(new Error('the host refused this model: not installed'), { code: 'llm/model-unavailable' })
  assert.equal(matchesExpectedError(refused, { message: 'not installed' }).ok, true)
  assert.equal(matchesExpectedError(refused, { message: 'no such provider' }).ok, false)
  // Both halves, when the scenario names both.
  assert.equal(matchesExpectedError(refused, { code: 'llm/model-unavailable', message: 'refused' }).ok, true)
})

test('an empty declaration asserts only that the step threw', () => {
  // Legal, and still a real assertion: the step succeeding is the failure. This is
  // the form a scenario uses when the point is "this is refused", not "refused for
  // this reason" — and pinning the wording there would make every copy edit a red.
  assert.equal(matchesExpectedError(new Error('anything'), {}).ok, true)
  assert.equal(matchesExpectedError('a thrown string', {}).ok, true, 'a non-Error throw still counts as a throw')
  // A throw with no `code` cannot satisfy a code assertion, rather than passing by
  // omission — that is the direction this has to fail in.
  assert.equal(matchesExpectedError(new Error('no code here'), { code: 'anything' }).ok, false)
})

test('the detail names what was thrown when the expectation does not match', () => {
  const refused = Object.assign(new Error('nope'), { code: 'request/invalid' })
  const { detail } = matchesExpectedError(refused, { code: 'mirror/unsupported' })
  assert.match(detail, /request\/invalid/u, 'the observed code is in the report')
  assert.match(detail, /nope/u, 'so is the message')
  assert.match(detail, /mirror\/unsupported/u, 'and the expectation it failed')
})
