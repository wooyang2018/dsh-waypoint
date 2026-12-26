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
import { scenarioDigest, scenarioDrift } from './scenarios.lock.mjs'
import { VERBS } from './verbs/verbs.mjs'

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

/**
 * Scenarios whose first `ui.*` step is not `ui.dismiss-overlays`.
 *
 * Every profile is a fresh `DSH_HOME`, so the first-run surfaces are on screen on
 * **every** run: a welcome card, a preview notice, and sometimes a "get started"
 * panel. They intercept pointer events, so a step written before the dismissal
 * finds nothing behind them and reports it as "the control does not exist" — a
 * symptom that reads as a product defect rather than as an ordering mistake.
 *
 * Keyed on the presence of a `ui.*` step rather than on `requires.driver`: the
 * scenario that drives the page is what is at risk, and reading the requirement
 * would let a scenario with `ui` steps and no declared driver slip through.
 *
 * @param {readonly { name: string, steps: readonly { verb?: unknown }[] }[]} scenarios
 * @returns {{ name: string, first: string }[]} One entry per violating scenario.
 */
function overlayFirstViolations(scenarios) {
  /** @type {{ name: string, first: string }[]} */
  const found = []
  for (const { name, steps } of scenarios) {
    const first = steps.find(step => typeof step.verb === 'string' && step.verb.startsWith('ui.'))
    if (first === undefined || first.verb === 'ui.dismiss-overlays') continue
    found.push({ name, first: String(first.verb) })
  }
  return found
}

test('a scenario that drives the page dismisses the first-run overlays first', () => {
  // The rule used to live only in prose, in two places on the acceptance page and
  // nowhere a run could see it. It is the same shape as the lock: a fact that is
  // cheap to state and expensive to remember, so it belongs in a check CI runs.
  const scenarios = scenarioFiles().map((path) => {
    /** @type {{ steps?: { verb?: unknown }[] }} */
    const scenario = JSON.parse(readFileSync(path, 'utf8'))
    return { name: path.split(/[\\/]/u).at(-1) ?? path, steps: scenario.steps ?? [] }
  })
  assert.deepEqual(
    overlayFirstViolations(scenarios).map(entry => `${entry.name} starts with ${entry.first}`),
    [],
    'a scenario that drives the page must dismiss the first-run overlays before any '
    + 'other ui step, or the step behind them fails as "the control does not exist"',
  )
})

test('the overlay-first check names the scenario that clicks before dismissing', () => {
  // A gate whose own failure path was never exercised is indistinguishable from one
  // that always passes — the same reason `assertNoVerbCollisions` is proven with a
  // synthetic collision. Both directions are here: a scenario that clicks first is
  // reported, and one that dismisses first (or never drives the page) is not.
  const violations = overlayFirstViolations([
    { name: 'clicks-first', steps: [{ verb: 'ui.click' }, { verb: 'ui.dismiss-overlays' }] },
    { name: 'dismisses-first', steps: [{ verb: 'ui.dismiss-overlays' }, { verb: 'ui.click' }] },
    { name: 'never-drives-the-page', steps: [{ verb: 'env.certify' }, { verb: 'agent.state' }] },
  ])
  assert.deepEqual(violations, [{ name: 'clicks-first', first: 'ui.click' }])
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

test('the scenario lock hashes text, not checkout line endings', () => {
  // The lock was once written from a Windows working tree whose edited files
  // carried CRLF while the committed blobs were LF. The local suite passed and
  // Linux CI failed on four unchanged scenarios. The digest must be the same
  // for both spellings, and still change when the scenario does.
  const lf = '{\n  "id": "line-endings"\n}\n'
  assert.equal(scenarioDigest(lf.replaceAll('\n', '\r\n')), scenarioDigest(lf))
  assert.notEqual(scenarioDigest(lf.replace('line-endings', 'changed')), scenarioDigest(lf))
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

test('scenarios do not hard-code a DSH release they were written against', () => {
  // `env.certify` compares the host against `requires.dshVersion` when a
  // scenario declares it. Pinning a literal rc there made every baseline move
  // fail certification on about fifty unchanged scenarios; the manifest's own
  // DSH devDependency is the one baseline. `$dshTarget` stays allowed for a
  // scenario that wants the marker explicitly expanded.
  const pinned = scenarioFiles().flatMap((path) => {
    /** @type {{ requires?: { dshVersion?: unknown } }} */
    const scenario = JSON.parse(readFileSync(path, 'utf8'))
    const dshVersion = scenario.requires?.dshVersion
    if (dshVersion === undefined || dshVersion === '$dshTarget') return []
    return [`${path.split(/[\\/]/u).at(-1) ?? path}: ${JSON.stringify(dshVersion)}`]
  })
  assert.deepEqual(
    pinned,
    [],
    'a scenario may omit requires.dshVersion or use $dshTarget, never a literal release: '
      + pinned.join('; '),
  )
})

/**
 * Scenario rows of the `已有的场景` table in `acceptance.md`, keyed by id.
 *
 * Only that `##` section is read: other tables in the page mention scenario names
 * in prose, and `open-items.md` keeps the coverage ledger separately. Each row is
 * ``| `id` | `driver` | ... |``; the driver is what a reader is told will run it.
 *
 * @returns {{ rows: Map<string, string>, duplicates: string[] }} Documented driver by id.
 */
function documentedScenarioDrivers() {
  const path = resolve(import.meta.dirname, '..', '..', 'docs', 'contributing', 'acceptance.md')
  const text = readFileSync(path, 'utf8')
  const opening = text.indexOf('## 已有的场景')
  assert.notEqual(opening, -1, 'acceptance.md no longer has the `## 已有的场景` section')
  const nextSection = text.indexOf('\n## ', opening + 1)
  const section = nextSection === -1 ? text.slice(opening) : text.slice(opening, nextSection)
  /** @type {Map<string, string>} */
  const rows = new Map()
  /** @type {string[]} */
  const duplicates = []
  for (const match of section.matchAll(/^\|\s*`([a-z0-9-]+)`\s*\|\s*`([a-z]+)`\s*\|/gmu)) {
    const id = /** @type {string} */ (match[1])
    const driver = /** @type {string} */ (match[2])
    if (rows.has(id)) duplicates.push(id)
    rows.set(id, driver)
  }
  return { rows, duplicates }
}

test('every scenario on disk has one row in the acceptance.md scenario table, with its real driver', () => {
  // The table is what a reader trusts when deciding which behaviours a run proves.
  // It drifted silently before: `web-carriers` ran but had no row, and three
  // scenarios declared `host` while the table claimed `ui`.
  const { rows, duplicates } = documentedScenarioDrivers()
  /** @type {Record<string, string>} */
  const actual = {}
  for (const path of scenarioFiles()) {
    const name = path.split(/[\\/]/u).at(-1) ?? path
    /** @type {{ id?: unknown, requires?: { driver?: unknown } }} */
    const scenario = JSON.parse(readFileSync(path, 'utf8'))
    const id = String(scenario.id ?? name)
    const driver = typeof scenario.requires?.driver === 'string' ? scenario.requires.driver : 'agent'
    actual[id] = driver
  }
  /** @type {string[]} */
  const problems = []
  for (const duplicate of duplicates) problems.push(`duplicate row: ${duplicate}`)
  for (const [id, driver] of Object.entries(actual)) {
    const documented = rows.get(id)
    if (documented === undefined) problems.push(`missing row: ${id} (${driver})`)
    else if (documented !== driver) problems.push(`driver mismatch: ${id} is ${driver}, the table says ${documented}`)
  }
  for (const id of rows.keys()) {
    if (actual[id] === undefined) problems.push(`row names no scenario file: ${id}`)
  }
  assert.deepEqual(
    problems,
    [],
    `docs/contributing/acceptance.md#已有的场景 disagrees with scripts/acceptance/scenarios: ${problems.join('; ')}. `
      + 'Update the table row (or the scenario and its lock) in the same change.',
  )
})
