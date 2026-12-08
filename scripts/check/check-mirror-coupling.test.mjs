/**
 * The coupling check has to bite in both directions.
 *
 * One direction proves the measurement works: a synthetic class whose method
 * reaches past the budget must be reported, and one whose method stays inside it
 * must not. The other proves the guard is a guard: the real `service.ts` must pass
 * today, so a failure means someone changed the class rather than the budget.
 *
 * The second direction is the one that matters. A check whose only test is a
 * hand-written fixture can stay green while the file it watches drifts, which is
 * the exact failure mode this repository keeps finding.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { couplingProblems, fieldReach } from './check-mirror-coupling.mjs'
import { repoRoot } from '../lib/paths.mjs'

/**
 * A class body with `count` fields and a method that touches them all.
 *
 * @param {number} count How many fields to emit.
 * @returns {string} A class declaration.
 */
function classTouching(count) {
  const fields = Array.from({ length: count }, (_, index) => `  #f${String(index)}: number = 0`).join('\n')
  const reads = Array.from({ length: count }, (_, index) => `    return this.#f${String(index)}`).join('\n')
  return `export class Wide {\n${fields}\n  wide(): number {\n${reads}\n  }\n}\n`
}

describe('mirror coupling', () => {
  it('reports a method that reaches past the budget', () => {
    // 80 fields is past the 72 the check allows, and the method touches every one.
    const { problems } = couplingProblems(classTouching(80))
    assert.equal(problems.length, 1, 'exactly one problem: the reach')
    assert.match(/** @type {string} */ (problems[0]), /wide reaches 80 private fields/u)
  })

  it('passes a method that stays inside the budget', () => {
    const { problems, reach } = couplingProblems(classTouching(5))
    assert.deepEqual(problems, [])
    assert.deepEqual(reach, [{ name: 'wide', count: 5 }])
  })

  it('counts a field reached through a call, not only directly', () => {
    // The point of the measurement: a split that moves the body but keeps calling
    // back has not reduced what the method depends on.
    const source = [
      'export class Indirect {',
      '  #a: number = 0',
      '  #b: number = 0',
      '  #c: number = 0',
      '  #d: number = 0',
      '  #e: number = 0',
      '  #f: number = 0',
      '  #g: number = 0',
      '  #h: number = 0',
      '  outer(): number {',
      '    return this.inner()',
      '  }',
      '  inner(): number {',
      '    return this.#a + this.#b + this.#c + this.#d + this.#e + this.#f + this.#g + this.#h',
      '  }',
      '}',
      '',
    ].join('\n')
    const lines = source.split('\n')
    const fields = [...source.matchAll(/^ {2}#([A-Za-z]+)/gmu)].map(match => ({ name: `#${match[1]}`, line: 1 }))
    // Rebuild the map the way the check does, then measure the caller.
    const byName = new Map()
    for (const name of ['outer', 'inner']) {
      const index = lines.findIndex(line => line.startsWith(`  ${name}(`))
      const end = lines.findIndex((line, at) => at > index && /^ {2}\}$/u.test(line))
      const body = lines.slice(index, end + 1).join('\n')
      byName.set(name, {
        uses: new Set(fields.filter(field => body.includes(`this.${field.name}`)).map(field => field.name)),
        calls: new Set([...body.matchAll(/this\.([A-Za-z]+)\(/gu)].map(match => match[1]).filter(call => call !== name)),
      })
    }
    assert.equal(fieldReach('inner', byName).size, 8, 'the callee touches eight')
    assert.equal(fieldReach('outer', byName).size, 8, 'and so does its caller, through the call')
  })

  it('breaks a cycle between two methods instead of recursing forever', () => {
    const byName = new Map([
      ['a', { uses: new Set(['#one']), calls: new Set(['#b']) }],
      ['#b', { uses: new Set(['#two']), calls: new Set(['#a']) }],
    ])
    assert.deepEqual([...fieldReach('a', byName)].sort(), ['#one', '#two'])
  })

  it('passes on the real service, so a failure means the class changed', () => {
    // The direction that matters: a hand-written fixture cannot notice drift in
    // the file this check exists for.
    const text = readFileSync(join(repoRoot, 'packages', 'local-plugin', 'src', 'mirror', 'service.ts'), 'utf8')
    const { problems } = couplingProblems(text)
    assert.deepEqual(problems, [], `service.ts drifted out of budget:\n${problems.join('\n')}`)
  })

  it('measures the real service rather than measuring nothing', () => {
    // The check's first version split the source on `\n` and anchored every
    // pattern with `$`. A Windows checkout of this file carries CRLF even though
    // the repository stores LF, so no method body ever terminated, every method
    // measured zero fields, and this suite — including the case above — was green
    // while the check could not have failed for any real input. A green check that
    // cannot fail is the exact defect this repository keeps finding, so the
    // measurement itself gets an assertion.
    const text = readFileSync(join(repoRoot, 'packages', 'local-plugin', 'src', 'mirror', 'service.ts'), 'utf8')
    const { reach } = couplingProblems(text)
    assert.ok(reach.length > 100, `expected the whole class, measured ${String(reach.length)} methods`)
    const widest = reach[0]
    assert.ok(widest !== undefined)
    assert.ok(
      widest.count > 30,
      `the widest method reaches ${String(widest.count)} fields; the measurement is not reading the source`,
    )
  })
})
