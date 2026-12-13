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
    /** @type {{ id?: unknown, title?: unknown, steps?: { verb?: unknown, expect?: unknown, expectError?: unknown }[], judged?: unknown }} */
    let scenario = {}
    assert.doesNotThrow(() => { scenario = JSON.parse(readFileSync(path, 'utf8')) }, `${name} is not valid JSON`)

    assert.equal(typeof scenario.id, 'string')
    assert.equal(`${String(scenario.id)}.scenario.json`, name, 'the id must match the file name, or --scenario cannot find it')
    assert.equal(typeof scenario.title, 'string')
    const steps = scenario.steps ?? []
    assert.ok(steps.length > 0, 'a scenario with no steps proves nothing')

    for (const step of steps) {
      assert.ok(typeof step.verb === 'string' && step.verb in VERBS, `unknown verb ${JSON.stringify(step.verb)} (known: ${Object.keys(VERBS).join(', ')})`)
      // `expectError` means "this step must throw". An empty object is legal — the
      // throw itself is the assertion — but a misspelt key would otherwise be an
      // expectation nobody reads, and the step would pass on *any* error at all.
      if (step.expectError !== undefined) {
        assert.equal(typeof step.expectError, 'object', `${step.verb}: expectError must be an object`)
        assert.notEqual(step.expectError, null, `${step.verb}: expectError must not be null`)
        // Narrowed once, so the loop below reads a record rather than `unknown`.
        const declared = /** @type {Record<string, unknown>} */ (step.expectError)
        // The four observations `thrownError` produces, and nothing else. A misspelt
        // key is an expectation nobody reads — `applyExpect` would simply not find
        // that observation and the step would pass on any error at all, which is the
        // opposite of declaring which refusal was expected.
        const OBSERVATIONS = ['code', 'remoteCode', 'uiKey', 'message']
        for (const [key, value] of Object.entries(declared)) {
          assert.ok(
            OBSERVATIONS.includes(key),
            `${step.verb}: expectError.${key} is not a recognised field (${OBSERVATIONS.join(', ')})`,
          )
          // A value is either a literal or one of the same comparison forms
          // `expect` accepts (`{ matches: … }` and friends), so only the literal
          // case is type-checked here.
          assert.ok(
            typeof value === 'string' || (typeof value === 'object' && value !== null),
            `${step.verb}: expectError.${key} must be a string or a comparison object`,
          )
        }
        // A step asserting a throw and asserting observations at once is ambiguous:
        // there are no observations when the verb throws, so `expect` could only
        // ever fail. Refused here rather than read as "both".
        assert.equal(
          step.expect,
          undefined,
          `${step.verb}: expectError and expect cannot both appear — a throwing step observes nothing`,
        )
      }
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

/**
 * Every `.dshwp-*` class a scenario names, with the scenarios that name it.
 *
 * The plugin's own classes are the only ones a selector here may depend on: they
 * are ours to rename, and renaming one is invisible to every other check. The
 * `dshwp-` prefix is the marker for "this repository renders it", so `.xterm-*`
 * and `[role=…]` selectors are somebody else's contract and are not checked.
 *
 * @returns {Map<string, string[]>} Class name (without the dot) to scenario names.
 */
function selectorClasses() {
  /** @type {Map<string, string[]>} */
  const found = new Map()
  for (const path of scenarioFiles()) {
    const name = path.split(/[\\/]/u).at(-1) ?? path
    const text = readFileSync(path, 'utf8')
    for (const match of text.matchAll(/"(?:selector|that)":\s*"((?:[^"\\]|\\.)*)"/gu)) {
      for (const [, cls] of (match[1] ?? '').matchAll(/\.([A-Za-z][A-Za-z0-9-]*)/gu)) {
        if (cls === undefined || !cls.startsWith('dshwp-')) continue
        const owners = found.get(cls) ?? []
        if (!owners.includes(name)) owners.push(name)
        found.set(cls, owners)
      }
    }
  }
  return found
}

test('every class a scenario selects is still built by the plugin', () => {
  // The gap this closes: a scenario waits on `.dshwp-workspace-state-active`, so
  // the class is an acceptance hook rather than styling. Rename the class or the
  // string it is built from and nothing in CI notices — the scenario has no host
  // to run against here, so the failure would surface as a 60-second timeout on
  // whoever next ran it against a real one, in a file they were not editing.
  //
  // A class may be spelled as a literal or assembled from a constant, so this
  // looks for the *name* anywhere under `src/client`, not for a quoted literal.
  //
  // Comments are removed first, for the same reason `definedClasses` in
  // `panel-class-coverage.test.ts` removes CSS comments: the modules here name
  // these classes in prose ("the scenario selects `.dshwp-workspace-state-active`"),
  // so a rename would otherwise pass on its own obituary. Line comments and block
  // comments are both stripped; `//` inside a string is rare enough in this
  // directory that the simpler rule is the honest one.
  const clientDir = resolve(import.meta.dirname, '..', '..', 'packages', 'local-plugin', 'src', 'client')
  const sources = readdirSync(clientDir)
    .filter(entry => entry.endsWith('.ts') || entry.endsWith('.tsx') || entry.endsWith('.css'))
    .map(entry => readFileSync(join(clientDir, entry), 'utf8'))
    .map(source => source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, ''))
    .join('\n')

  const missing = [...selectorClasses()]
    .filter(([cls]) => !sources.includes(cls))
    .map(([cls, owners]) => `${cls} (${owners.join(', ')})`)

  assert.deepEqual(
    missing,
    [],
    `these scenarios select a class the plugin no longer builds: ${missing.join('; ')}. `
      + 'Update the scenario (and its lock) or restore the class.',
  )
})
