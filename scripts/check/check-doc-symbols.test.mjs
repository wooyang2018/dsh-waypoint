import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  citationsIn,
  commentCitationsOf,
  declaredMembers,
  docSymbolProblems,
  proseOf,
} from './check-doc-symbols.mjs'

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

describe('commentCitationsOf', () => {
  it('reads citations from comment lines only', () => {
    const source = [
      '// A `#declared` one, and a `#gone` one.',
      ' * Block body cites `#alsoGone`.',
      'const code = "`#inAString`"',
      'void this.#used()',
    ].join('\n')
    assert.deepEqual(
      commentCitationsOf(source).map(citation => citation.name),
      ['declared', 'gone', 'alsoGone'],
    )
  })

  it('skips `Class#member`, which names somebody else', () => {
    // The part before the `#` is outside this check's vocabulary, so a comment
    // about a DSH member is not this repository's promise to keep.
    assert.deepEqual(commentCitationsOf('// See `RemoteMirrorService#save` for this.'), [])
  })

  it('accepts the `()` spelling, since that is how a call is written', () => {
    assert.deepEqual(
      commentCitationsOf('// `#save()` wrote it.'),
      [{ name: 'save', line: 1 }],
    )
  })
})

describe('prose about the spelling is not a citation', () => {
  it('ignores a double-backtick span', () => {
    // Markdown writes a literal backtick by doubling the fence, so a sentence
    // documenting this rule names the form rather than citing a member. Reading
    // it as a citation reported `#member` — the one name that never exists.
    const markdown = 'Only `` `#member` `` in backticks is a citation.'
    assert.deepEqual(citationsIn(markdown), [])
  })

  it('still reads a real citation on a line that also quotes the form', () => {
    const markdown = 'The form `` `#x` `` is a citation, and so is `#real`.'
    assert.deepEqual(citationsIn(markdown).map(citation => citation.name), ['real'])
  })

  it('ignores a double-backtick span in a source comment too', () => {
    const source = '// Only `` `#member` `` is a citation, unlike `#real`.'
    assert.deepEqual(
      commentCitationsOf(source).map(citation => citation.name),
      ['real'],
    )
  })
})

describe('sources are held to the same vocabulary as documents', () => {
  it('reports a comment citing a member nothing declares', () => {
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map(),
      new Set(['present']),
      new Map([['packages/a/src/x.ts', ['// cites `#gone` here.', ''].join('\n')]]),
    )
    assert.equal(problems.length, 1)
    assert.match(String(problems[0]), /packages\/a\/src\/x\.ts:1: cites `#gone`/u)
  })

  it('does not report a source whose citations all resolve', () => {
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map(),
      new Set(['present']),
      new Map([['packages/a/src/x.ts', ['// cites `#present` here.', ''].join('\n')]]),
    )
    assert.deepEqual(problems, [])
  })

  it('reaches a citation outside a class body', () => {
    // The reason this moved here: the old implementation sliced the class body,
    // so a stale reference in a module-level comment above it was invisible. That
    // is where seven of the nine real ones were found.
    const source = [
      '/**',
      ' * The marker error is only a signal for `#gone`.',
      ' */',
      'export class Thing {',
      '  #present = 1',
      '}',
      ''].join('\n')
    const problems = docSymbolProblems(
      '/nonexistent',
      new Map(),
      new Set(['present']),
      new Map([['packages/a/src/x.ts', source]]),
    )
    assert.equal(problems.length, 1)
    assert.match(String(problems[0]), /cites `#gone`/u)
  })
})
