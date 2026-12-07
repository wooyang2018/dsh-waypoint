/**
 * The namespace check must fail on the mistakes it exists for.
 *
 * `check-path-decisions.mjs` runs from `pretypecheck`, so a false negative is
 * invisible: the gate goes green while the next raw `/`-prefix test ships the same
 * defect the check was added for. Each case below is one shape of that mistake —
 * a copy in a watched file, an allowlisted copy that stays, an allowlist that no
 * longer has a reason — plus the detail that a doc comment naming the test must not
 * be read as one.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'

import { pathDecisionProblems, rawSlashLines } from './check-path-decisions.mjs'

/** The one file the production run allows. */
const ALLOWED_FILE = 'packages/local-plugin/src/mirror/anchor-path.ts'

/**
 * Write one fixture tree and remove it when the body finishes.
 *
 * @param {Record<string, string>} files Path to contents, relative to a fresh root.
 * @param {(root: string) => void} body The case, given the root.
 */
function fixture(files, body) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-path-decisions-'))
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

describe('a raw "/" prefix test', () => {
  it('is found in code, and not in prose', () => {
    const source = [
      "if (path.startsWith('/')) return", // line 1
      " * prose naming startsWith('/')", // line 2
      "// another comment about startsWith('/')", // line 3
      'const remote = isRemoteAbsolute(path)', // line 4
    ].join('\n')
    assert.deepEqual(rawSlashLines(source), [1])
  })

  it('fails a watched file that decides a namespace itself', () => {
    fixture({
      'packages/local-plugin/src/remote/fs.ts': "const local = path.startsWith('/') ? undefined : path\n",
    }, root => {
      const problems = pathDecisionProblems(root, new Map())
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /packages\/local-plugin\/src\/remote\/fs\.ts:1/u)
      assert.match(problems[0] ?? '', /classifyDirectory/u)
    })
  })

  it('passes the allowed file, and fails the permission once it is unused', () => {
    fixture({
      [`packages/local-plugin/src/remote/fs.ts`]: 'const remote = isRemoteAbsolute(path)\n',
      [ALLOWED_FILE]: "export function isRemoteAbsolute(path: string) { return path.startsWith('/') }\n",
    }, root => {
      assert.deepEqual(pathDecisionProblems(root, new Map([[ALLOWED_FILE, 'the helper']])), [])
    })
    fixture({
      [ALLOWED_FILE]: 'export const nothing = 1\n',
    }, root => {
      const problems = pathDecisionProblems(root, new Map([[ALLOWED_FILE, 'the helper']]))
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /no longer contains such a test/u)
    })
  })

  it('ignores a file outside the watched tree', () => {
    fixture({
      'packages/local-plugin/src/client/somewhere.ts': "if (path.startsWith('/')) return\n",
    }, root => {
      assert.deepEqual(pathDecisionProblems(root, new Map()), [])
    })
  })
})
