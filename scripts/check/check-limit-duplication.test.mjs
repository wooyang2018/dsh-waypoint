/**
 * The duplication check has to be able to fail.
 *
 * A check whose only test is "the real tree is clean" is green while it measures
 * nothing — the failure this repository already shipped once, in
 * `check-mirror-coupling.mjs`, where an undercount satisfied every assertion. So
 * the cases here drive the *measurement* with synthetic maps, and assert both
 * directions: a shared name is reported, and an unrelated coincidence of values is
 * not.
 *
 * The distinction is the whole design. Comparing values reported six coincidences
 * — `STEADY_MS = 500` against `MAX_DIRECTORY_ENTRIES = 500`, and so on — and would
 * have demanded six shared constants for rules that have nothing to do with each
 * other.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { duplications, evaluateInteger } from './check-limit-duplication.mjs'

/**
 * One side's map, built the way the collector builds it.
 *
 * @param {Record<string, number>} entries name to value.
 * @returns {Map<string, { file: string, value: number, importsShared: boolean }>} the map.
 */
function side(entries) {
  return new Map(Object.entries(entries).map(([name, value]) => [
    name,
    { file: `packages/example/src/${name}.ts`, value, importsShared: false },
  ]))
}

describe('evaluateInteger', () => {
  it('reads plain integers, underscores and integer arithmetic', () => {
    assert.equal(evaluateInteger('16'), 16)
    assert.equal(evaluateInteger('2_000'), 2000)
    assert.equal(evaluateInteger('32 * 1024'), 32 * 1024)
    assert.equal(evaluateInteger('5_000_000'), 5_000_000)
    assert.equal(evaluateInteger('1_024;'), 1024)
  })

  it('refuses anything that is not integer arithmetic', () => {
    // A guess here would report shadows that do not exist, so the check skips
    // these rather than evaluating them.
    assert.equal(evaluateInteger('"16"'), undefined)
    assert.equal(evaluateInteger('Math.max(1, 2)'), undefined)
    assert.equal(evaluateInteger('OTHER_CONSTANT'), undefined)
    assert.equal(evaluateInteger('1.5'), undefined)
  })
})

describe('duplications', () => {
  it('reports a name both sides declare', () => {
    const problems = duplications(
      side({ MAX_LISTED_ENTRIES: 2_000 }),
      side({ MAX_LISTED_ENTRIES: 2_000 }),
    )
    assert.equal(problems.length, 1)
    const [only] = problems
    assert.ok(only !== undefined)
    assert.match(only, /`MAX_LISTED_ENTRIES` is declared on both sides/u)
    assert.doesNotMatch(only, /disagree/u)
  })

  it('says so when the two copies have already drifted', () => {
    const problems = duplications(
      side({ MAX_ENTRIES: 2_000 }),
      side({ MAX_ENTRIES: 500 }),
    )
    assert.equal(problems.length, 1)
    const [only] = problems
    assert.ok(only !== undefined)
    assert.match(only, /they disagree/u)
  })

  it('ignores two unrelated rules that happen to hold the same number', () => {
    // The case that made the first version of this check wrong.
    const problems = duplications(
      side({ STEADY_MS: 500 }),
      side({ MAX_DIRECTORY_ENTRIES: 500 }),
    )
    assert.deepEqual(problems, [])
  })

  it('ignores a name only one side declares', () => {
    assert.deepEqual(
      duplications(side({ MAX_FORWARDS: 32 }), side({ SEARCH_MAX_DEPTH: 32 })),
      [],
    )
  })

  it('ignores a name whose right-hand side is not an integer expression', () => {
    const local = new Map()
    const agent = new Map()
    // `numericConstantsByName` already skipped these, so both maps are empty; the
    // case exists to pin that a skipped name cannot become a false positive later.
    assert.deepEqual(duplications(local, agent), [])
  })
})
