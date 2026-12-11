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
 *
 * Two of the cases here exist because the check shipped wrong twice over, and
 * neither mistake was visible from a green run — see *measures fields rather than
 * method names* and *counts readonly collaborators* below.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { couplingProblems, danglingCitations, fieldReach } from './check-mirror-coupling.mjs'
import { repoRoot } from '../lib/paths.mjs'

/** The file every measurement case below reads. */
const SERVICE = join(repoRoot, 'packages', 'local-plugin', 'src', 'mirror', 'service.ts')

/**
 * A class body with `count` fields and a method that touches them all.
 *
 * @param {number} count How many fields to emit.
 * @returns {string} A class declaration.
 */
function classTouching(count) {
  const fields = Array.from({ length: count }, (_, index) => `  #f${String(index)}: number = 0`).join('\n')
  const reads = Array.from({ length: count }, (_, index) => `    return this.#f${String(index)}`).join('\n')
  return `export class RemoteMirrorService {\n${fields}\n  wide(): number {\n${reads}\n  }\n}\n`
}

describe('mirror coupling', () => {

  it('passes a method that stays inside the budget', () => {
    const { problems, reach } = couplingProblems(classTouching(5))
    assert.deepEqual(problems, [])
    assert.deepEqual(reach, [{ name: 'wide', count: 5 }])
  })

  it('counts a field reached through a call, not only directly', () => {
    // The point of the measurement: a split that moves the body but keeps calling
    // back has not reduced what the method depends on.
    const source = [
      'export class RemoteMirrorService {',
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

  it('measures fields rather than counting method names among them', () => {
    // The check's first version matched `#name[:=(]`, which also matches a private
    // METHOD declaration. On the real file it counted 62 method names as fields, so
    // `MAX_FIELD_REACH` compared against a quantity that was two-thirds noise —
    // and, worse, one that no refactor of a field could move. This case is the
    // alarm: a private method must not appear in the field list.
    const source = [
      'export class RemoteMirrorService {',
      '  #real: number = 0',
      '  #helper(): number {',
      '    return this.#real',
      '  }',
      '  use(): number {',
      '    return this.#helper()',
      '  }',
      '}',
      '',
    ].join('\n')
    const { fields, methodCount } = couplingProblems(source)
    assert.deepEqual(fields.map(field => field.name), ['#real'], 'only the field, not the method')
    assert.equal(methodCount, 2, 'and both methods are methods')
  })

  it('counts readonly collaborators as fields', () => {
    // Eight of this class's fields are `readonly #x: Type`. The first version's
    // pattern required `#` at column two, so every one of them was invisible: the
    // denominator was wrong in the other direction, and a hub held only in readonly
    // state could never be reported.
    const source = [
      'export class RemoteMirrorService {',
      '  readonly #collaborator: object',
      '  #plain: object',
      '  constructor() { this.#collaborator = {}; this.#plain = {} }',
      '  use(): object { return this.#collaborator }',
      '}',
      '',
    ].join('\n')
    const { fields, holders } = couplingProblems(source)
    assert.deepEqual(fields.map(field => field.name), ['#collaborator', '#plain'])
    assert.equal(holders.get('#collaborator'), 2, 'named by the constructor and by `use`')
  })

  it('reports a field that too many methods name directly', () => {
    // The hub table. A field held by every method is the shape seven topic-based
    // splits left untouched, and this is the number that makes it fail.
    const fields = Array.from({ length: 3 }, (_, index) => `  #f${String(index)}: number = 0`).join('\n')
    const readers = Array.from({ length: 80 }, (_, index) => `  m${String(index)}(): number { return this.#ctx }`).join('\n')
    const source = `export class RemoteMirrorService {\n  #ctx: object = {}\n${fields}\n${readers}\n}\n`
    const { problems } = couplingProblems(source)
    const hub = problems.filter(problem => problem.includes('methods reach #ctx'))
    assert.equal(hub.length, 1, 'one problem per hub field, not one per method')
    assert.match(/** @type {string} */ (hub[0]), /^80 methods reach #ctx; the budget is \d+/u)
  })

  it('does not count an accessor as a holder of the hub it wraps', () => {
    // The distinction the refactor turns on. A method that names the composition
    // root to reach one service is coupled to the root; a getter whose body is
    // that lookup exists precisely so other methods stop naming it. Counting both
    // makes the metric blind to the change — which it demonstrably was: it stayed
    // flat at 28 through the commit that removed six couplings, because six
    // accessors appeared as six callers left.
    const source = [
      'export class RemoteMirrorService {',
      '  #ctx: object = {}',
      '  get #attachmentStore(): object { return this.#ctx }',
      '  usesIt(): void { this.#ctx }',
      '}',
      '',
    ].join('\n')
    // `#attachmentStore` is one of the accessor names the real class uses, so this
    // stands in for the real exclusion rather than a synthetic one.
    const { holders } = couplingProblems(source)
    assert.equal(
      holders.get('#ctx'),
      1,
      'the ordinary method counts; the accessor member does not',
    )
  })



  it('does not end a member at a brace inside its parameter list', () => {
    // Counting braces from the declaration line closes them inside a wrapped
    // signature whose parameter *types* contain braces. On the real class this
    // reported `forwardFork` as 3 lines of 78, `#promoteNativeDraft` as 2 of 75 and
    // `startBlankSession` as 3 of 27 — three members measured as almost nothing,
    // which is the same silent under-report the other parser defects had.
    const source = [
      'export class RemoteMirrorService {',
      '  #inner: number = 0',
      '  #other: number = 0',
      '  wide(',
      '    request: { readonly atSeq?: number },',
      '    flag?: boolean,',
      '  ): number {',
      '    void this.#other',
      '    return this.#inner',
      '  }',
      '}',
      '',
    ].join('\n')
    const { reach } = couplingProblems(source)
    const wide = reach.find(entry => entry.name === 'wide')
    assert.ok(wide !== undefined)
    assert.equal(
      wide.count,
      2,
      'both fields of a member whose signature contains a brace are reachable',
    )
  })

  it('merges a getter and its setter instead of dropping one of them', () => {
    // Both are one name, so a `Map` keyed by name kept whichever came last and
    // silently discarded the other's fields. Nothing caught it: the only assertion
    // about the real file is "no problems", and an undercount always satisfies that.
    // On the real class this is `#sessionRows`/`#workspaceRows`/`#hiddenRows`, each
    // a getter plus a setter, so three members' reach was being under-reported.
    const source = [
      'export class RemoteMirrorService {',
      '  #one: number = 0',
      '  #two: number = 0',
      '  get #pair(): number { return this.#one }',
      '  set #pair(value: number) { this.#two = value }',
      '  wide(): number { return this.#pair }',
      '}',
      '',
    ].join('\n')
    const { reach } = couplingProblems(source)
    const wide = reach.find(entry => entry.name === 'wide')
    assert.ok(wide !== undefined)
    assert.equal(wide.count, 2, 'both the getter\'s and the setter\'s fields are reachable through the name')
  })

  it('reports a comment that cites a member this class does not declare', () => {
    // A renamed method leaves comments pointing at something that is not there.
    // Three had accumulated; the compiler does not read comments, so nothing else
    // could catch them.
    const source = [
      'export class RemoteMirrorService {',
      '  #real: number = 0',
      '  /** Reads `#real`, and also `#gone`. */',
      '  use(): number {',
      '    return this.#real',
      '  }',
      '}',
      '',
    ].join('\n')
    const problems = danglingCitations(source)
    assert.equal(problems.length, 1, 'only the member that does not exist is reported')
    assert.match(/** @type {string} */ (problems[0]), /cites `#gone`/u)
  })

  it('accepts a citation of another class, and reports a former name', () => {
    // `Session#appendRecord` is DSH's, so the owner prefix exempts it. A bare
    // `#name` the class does not declare is a dangling citation whether or not
    // the prose says it used to be called that: a comment describing a name
    // that no longer exists is exactly the rot this check is for.
    const source = [
      'export class RemoteMirrorService {',
      '  #real: number = 0',
      '  /**',
      '   * Reaches DSH\'s `Session#appendRecord`.',
      '   * This is `#real` (then named `#old`).',
      '   */',
      '  use(): number {',
      '    return this.#real',
      '  }',
      '}',
      '',
    ].join('\n')
    const problems = danglingCitations(source)
    assert.equal(problems.length, 1, 'only the undeclared bare name is reported')
    assert.match(/** @type {string} */ (problems[0]), /cites `#old`/u)
  })

  it('passes on the real service, so a failure means the class changed', () => {
    // The direction that matters: a hand-written fixture cannot notice drift in
    // the file this check exists for.
    const text = readFileSync(SERVICE, 'utf8')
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
    //
    // The bounds are wide on purpose: they say "this read the whole class", not
    // "the class is exactly this size". What they must never become is a number a
    // broken parse also satisfies.
    const text = readFileSync(SERVICE, 'utf8')
    const { reach, fields, methodCount, holders } = couplingProblems(text)
    assert.ok(methodCount > 150, `expected the whole class, measured ${String(methodCount)} methods`)
    assert.ok(fields.length > 30, `expected every declared field, measured ${String(fields.length)}`)
    const widest = reach[0]
    assert.ok(widest !== undefined)
    assert.ok(
      widest.count > 25,
      `the widest method reaches ${String(widest.count)} fields; the measurement is not reading the source`,
    )
    // And the measurement must actually find hubs. Which fields are hubs changes
    // as the refactor narrows them, so the assertion is on the *shape* rather than
    // on a particular name: if the parse regressed to reading only direct field
    // names and no call graph, every count would collapse and every budget would
    // pass. Some field being named by more than thirty methods is what a parse of
    // this class looks like at any point in that refactor.
    const widestHolder = Math.max(...holders.values())
    assert.ok(
      widestHolder > 30,
      `the most-held field is named by ${String(widestHolder)} methods; the measurement is not following calls`,
    )
    assert.ok(
      (holders.get('#hosts') ?? 0) > 20,
      `#hosts is named by ${String(holders.get('#hosts') ?? 0)} methods; the class slice is wrong`,
    )
  })
})
