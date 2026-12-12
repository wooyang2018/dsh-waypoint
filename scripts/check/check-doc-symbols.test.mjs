import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { citationsIn, declaredMembers, docSymbolProblems, proseOf } from './check-doc-symbols.mjs'

describe('declaredMembers', () => {
  it('reads every private declaration shape', () => {
    const source = [
      'export class Thing {',
      '  #plain = 1',
      '  readonly #readonlyField = new Map()',
      '  static #count = 0',
      '  async #method(): Promise<void> {}',
      '  get #accessor(): number { return 1 }',
      '  #plain2: number | undefined',
      '}',
    ].join('\n')
    assert.deepEqual(
      [...declaredMembers(source)].sort(),
      ['accessor', 'count', 'method', 'plain', 'plain2', 'readonlyField'],
    )
  })

  it('ignores a private name used rather than declared', () => {
    // `this.#value` and `obj.#value` are uses: only a declaration line counts, so
    // a document citing a member that exists nowhere is still reported.
    assert.deepEqual([...declaredMembers('void this.#used\n')], [])
    assert.deepEqual([...declaredMembers('const x = 1 // #mentioned\n')], [])
  })
})

describe('proseOf', () => {
  it('drops fenced blocks, so a shebang is not a citation', () => {
    const markdown = [
      'A member `#real` is declared.',
      '```sh',
      '#!/usr/bin/env node',
      '# `dsh plugin add` takes a lock',
      '```',
      'Another `#also` one.',
    ].join('\n')
    assert.doesNotMatch(proseOf(markdown), /dsh plugin add/u)
    assert.match(proseOf(markdown), /#real/u)
    assert.match(proseOf(markdown), /#also/u)
  })

  it('keeps an inline code span, which is where a citation lives', () => {
    assert.match(proseOf('See `#sendPrompt` for the write path.'), /#sendPrompt/u)
  })
})

describe('citationsIn', () => {
  it('reads one leading # only, and reports 1-based lines', () => {
    const found = citationsIn(['intro', '', 'Cites `#one` and `Mirror#other`.'].join('\n'))
    assert.deepEqual(found, [{ name: 'one', line: 3 }])
  })

  it('does not read a link fragment as a citation', () => {
    assert.deepEqual(citationsIn('See [the gate](../x.md#文档门禁) for the rule.'), [])
  })

  it('reads a called member, because `()` is the spelling that once hid three dead citations', () => {
    // Found in an audit: three pages cited `#save()`, a member that had been split
    // into `#saveCritical` and `#saveAdvisory`. The old pattern required the closing
    // backtick to follow the identifier, so none of them was ever checked.
    assert.deepEqual(citationsIn('It runs `#save()` in the stream.'), [{ name: 'save', line: 1 }])
  })

  it('reports a called member that no longer exists', () => {
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map([['docs/a.md', 'Then `#save()` returns.']]),
      new Set(['saveAdvisory', 'saveCritical']),
    )
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /#save\b/u)
  })
})

describe('docSymbolProblems', () => {
  it('reports a document citing a member nothing declares', () => {
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map([['docs/a.md', 'Cites `#gone` here.']]),
      new Set(['present']),
    )
    assert.equal(problems.length, 1)
    assert.match(String(problems[0]), /docs\/a\.md:1: cites `#gone`/u)
  })

  it('passes a document whose citations all resolve', () => {
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map([['docs/a.md', 'Cites `#present`.']]),
      new Set(['present']),
    )
    assert.deepEqual(problems, [])
  })

  it('exempts the history page, which records names that no longer exist', () => {
    // The whole point of that entry is that the member was deleted, so holding
    // it to the current vocabulary would delete the record instead of the bug.
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map([['docs/contributing/pitfalls.md', 'The deleted `#gone` did this.']]),
      new Set(),
    )
    assert.deepEqual(problems, [])
  })
})
