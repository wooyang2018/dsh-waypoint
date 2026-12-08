/**
 * The assertion check must fail on the mistakes it exists for.
 *
 * `check-type-assertions.mjs` runs from `pretypecheck`, so a false negative is
 * invisible: the gate goes green while the next `as never` ships the call the
 * type checker stopped checking. Each case below is one shape of that mistake —
 * a cast in a watched file, an allowlisted file that keeps its casts, an
 * allowlist entry whose reason has expired, an entry for a file that moved —
 * plus the two details that decide whether the check is usable at all: prose in
 * a doc comment is not a cast, and the narrowing spellings (`as const`,
 * `as Readonly<…>`) are not what this check forbids.
 *
 * The production run is asserted too. Seeding the allowlist from the review is
 * the one step nobody re-reads, and an entry that no longer matches its file
 * would only surface there.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'

import { assertionLines, assertionProblems } from './check-type-assertions.mjs'

/** A file the production run allows, used as the moving part in the cases below. */
const ALLOWED_FILE = 'packages/remote-agent/src/service.ts'

/** A file the production run does not allow. */
const PLAIN_FILE = 'packages/remote-agent/src/fresh.ts'

/**
 * Write one fixture tree and remove it when the body finishes.
 *
 * @param {Record<string, string>} files Path to contents, relative to a fresh root.
 * @param {(root: string) => void} body The case, given the root.
 */
function fixture(files, body) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-type-assertions-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      const full = join(root, path)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
    body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('a widening cast', () => {
  it('is found in code, and not in prose', () => {
    const source = [
      'registry.execute(agent as never, line)', // line 1
      ' * a comment naming `as never` and `as unknown as`', // line 2
      '// another comment about as never', // line 3
      'const view = value as unknown as Record<string, unknown>', // line 4
      'const frozen = { a: 1 } as const', // line 5
      'const read = options as Readonly<Options>', // line 6
    ].join('\n')
    assert.deepEqual(assertionLines(source), [1, 4])
  })

  it('fails a watched file that widens a type without permission', () => {
    fixture({
      [PLAIN_FILE]: 'export const run = (x: unknown) => (x as never)\n',
    }, root => {
      const problems = assertionProblems(root, new Map())
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /packages\/remote-agent\/src\/fresh\.ts:1/u)
      assert.match(problems[0] ?? '', /as never/u)
    })
  })

  it('reports a file once, however many casts it carries', () => {
    // A per-occurrence report reads as a number to raise in the same commit; the
    // unit of permission is the file, so the file is the unit of failure.
    fixture({
      [PLAIN_FILE]: 'const a = x as never\nconst b = y as never\nconst c = z as unknown as string\n',
    }, root => {
      const problems = assertionProblems(root, new Map())
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /fresh\.ts:1,2,3/u)
      assert.match(problems[0] ?? '', /3 widening casts/u)
    })
  })

  it('passes the allowed file, and fails the permission once it is unused', () => {
    fixture({
      [ALLOWED_FILE]: 'const agent = x as never\n',
    }, root => {
      assert.deepEqual(assertionProblems(root, new Map([[ALLOWED_FILE, 'the host adapter']])), [])
    })
    fixture({
      [ALLOWED_FILE]: 'export const nothing = 1\n',
    }, root => {
      const problems = assertionProblems(root, new Map([[ALLOWED_FILE, 'the host adapter']]))
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /no longer widens a type; remove the entry/u)
    })
  })

  it('fails an entry whose file is not in the watched tree', () => {
    // A renamed or moved module leaves the entry behind, and the permission then
    // reads as covering code that no longer exists.
    fixture({
      [PLAIN_FILE]: 'export const nothing = 1\n',
    }, root => {
      const problems = assertionProblems(root, new Map([['packages/protocol/src/gone.ts', 'moved']]))
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /does not sit in the watched tree/u)
    })
  })

  it('ignores a file outside the watched tree', () => {
    fixture({
      'packages/local-plugin/src/somewhere.ts': 'const v = x as never\n',
    }, root => {
      assert.deepEqual(assertionProblems(root, new Map()), [])
    })
  })
})

describe('the production allowlist', () => {
  it('matches the tree it is seeded from', () => {
    // An entry that no longer matches would make the gate red for whoever runs
    // `pnpm typecheck` next, with a sentence pointing at a file they may not own.
    assert.deepEqual(assertionProblems(), [])
  })
})
