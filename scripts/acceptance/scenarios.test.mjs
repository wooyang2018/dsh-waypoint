/**
 * CI guard for the scenario files.
 *
 * Acceptance scenarios cannot run in CI — they need a reachable host — but they
 * can rot in CI's absence. A mistyped verb name is the cheapest possible
 * version of that rot: the file still parses, the "suite" still exists, and the
 * failure only appears on the machine of whoever next runs it against a host,
 * as `unknown verb`.
 *
 * So this test checks the things that are knowable without a host: the shape,
 * that every step names a verb the registry implements, that the id matches the
 * file name, and that every marker is one the runner substitutes.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { MARKER_NAMES } from './checks.mjs'
import { scenarioDrift } from './scenarios.lock.mjs'
import { VERBS } from './verbs.mjs'

const SCENARIO_DIR = resolve(import.meta.dirname, 'scenarios')

/** @returns {string[]} Absolute paths of every scenario file. */
function scenarioFiles() {
  return readdirSync(SCENARIO_DIR)
    .filter(name => name.endsWith('.scenario.json'))
    .map(name => join(SCENARIO_DIR, name))
}

/**
 * Walk a value for every `$marker` it mentions.
 *
 * Markers are substituted as substrings (`"^$buildBase"` is a regex), so this
 * looks inside strings rather than only at values that *are* a marker; the known
 * names come from `checks.mjs`, which owns the substitution. Any other `$word` is
 * collected too: `expandMarkers` leaves it alone and the runner would pass it to
 * the verb verbatim, which is never what a scenario means.
 *
 * @param {unknown} value
 * @param {string[]} found
 * @returns {string[]}
 */
function markers(value, found = []) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\$[A-Za-z][A-Za-z0-9]*/gu)) found.push(match[0])
  }
  else if (Array.isArray(value)) for (const entry of value) markers(entry, found)
  else if (value !== null && typeof value === 'object') for (const entry of Object.values(value)) markers(entry, found)
  return found
}

test('there is at least one scenario to run', () => {
  assert.ok(scenarioFiles().length > 0, `no *.scenario.json under ${SCENARIO_DIR}`)
})

for (const path of scenarioFiles()) {
  const name = path.split(/[\\/]/u).at(-1) ?? path

  test(`${name} is a scenario the runner can execute`, () => {
    /** @type {{ id?: unknown, title?: unknown, steps?: { verb?: unknown }[], judged?: unknown }} */
    let scenario = {}
    assert.doesNotThrow(() => { scenario = JSON.parse(readFileSync(path, 'utf8')) }, `${name} is not valid JSON`)

    assert.equal(typeof scenario.id, 'string')
    assert.equal(`${String(scenario.id)}.scenario.json`, name, 'the id must match the file name, or --scenario cannot find it')
    assert.equal(typeof scenario.title, 'string')
    const steps = scenario.steps ?? []
    assert.ok(steps.length > 0, 'a scenario with no steps proves nothing')

    for (const step of steps) {
      assert.ok(typeof step.verb === 'string' && step.verb in VERBS, `unknown verb ${JSON.stringify(step.verb)} (known: ${Object.keys(VERBS).join(', ')})`)
    }

    const used = markers([steps, scenario.judged ?? []])
    const known = Object.keys(MARKER_NAMES)
    for (const marker of used) assert.ok(known.includes(marker), `unknown marker ${marker} (known: ${known.join(', ')})`)
  })
}

test('every verb the registry implements is reachable from a scenario written in the documented dialect', () => {
  // A verb with no scenario is not a failure — the vocabulary grows with the
  // drivers — but it must at least be a function of the documented shape.
  for (const [name, verb] of Object.entries(VERBS)) {
    assert.equal(typeof verb, 'function', `${name} is not callable`)
    assert.ok(name.includes('.'), `${name} should be namespaced, e.g. agent.state`)
  }
})

test('no scenario changed what it asserts without the lock changing too', () => {
  // The cheapest way to turn a red run green is to edit the expectation, and an
  // agent asked to make a suite pass will find it. A hash per file turns that
  // edit into a reviewable diff and, if forgotten, into this failure.
  const drift = scenarioDrift()
  const detail = [
    ...drift.changed.map(name => `changed: ${name}`),
    ...drift.added.map(name => `new: ${name}`),
    ...drift.removed.map(name => `deleted: ${name}`),
  ]
  assert.deepEqual(
    detail,
    [],
    `scripts/acceptance/scenarios.lock.json is out of date (${detail.join('; ')}). `
    + 'Review each change with the scenario it belongs to, then run '
    + '`node scripts/acceptance/scenarios.lock.mjs --update`.',
  )
})
