/**
 * The gate has to reject the configs it exists for.
 *
 * `check-test-projects.mjs` is a build failure, so its own judgement needs a
 * failing path: a guard that only ever reads the two configs this checkout ships
 * proves nothing about the `include` someone edits next. These cases build a
 * repository-shaped tree in a temporary directory and drive the check against it.
 *
 * The interesting one is the narrow glob. Because coverage used to be decided with
 * `entry.startsWith('test/node/**')`, a config that read `test/node/**\/*-helper.ts`
 * — four files out of a directory — still satisfied the gate, and the rest of the
 * directory could fall out of both typecheck projects while both `tsc` runs and
 * this check exited 0.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'

import { coversWorld, testProjectProblems } from './check-test-projects.mjs'

/** @type {string[]} Temporary trees this suite created, removed when it ends. */
const created = []

after(() => {
  for (const root of created) rmSync(root, { recursive: true, force: true })
})

/**
 * Write one file, creating its directories.
 *
 * @param {string} path Absolute path.
 * @param {string} contents File text.
 * @returns {void}
 */
function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

/**
 * A repository-shaped tree with one test file per world.
 *
 * @param {string[]} nodeInclude `include` of the Node project.
 * @param {string[]} clientInclude `include` of the DOM project.
 * @param {string[]} [extraFiles] Additional `*.test.ts` paths, package-relative.
 * @returns {string} The tree's root.
 */
function tree(nodeInclude, clientInclude, extraFiles = []) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-test-projects-'))
  created.push(root)
  const packageDir = join(root, 'packages', 'local-plugin')
  write(join(packageDir, 'test',  'node', 'one.test.ts'), 'export {}\n')
  write(join(packageDir, 'test', 'client', 'two.test.ts'), 'export {}\n')
  for (const file of extraFiles) write(join(packageDir, file), 'export {}\n')
  write(join(packageDir, 'tsconfig.test.json'), JSON.stringify({ include: nodeInclude }))
  write(join(packageDir, 'tsconfig.test.dom.json'), JSON.stringify({ include: clientInclude }))
  return root
}

describe('test typecheck coverage', () => {
  it('accepts the projects this checkout ships', () => {
    // Whatever the gate does to a fixture, the repository has to pass it.
    assert.deepEqual(testProjectProblems(), [])
  })

  it('counts a directory include and both recursive spellings', () => {
    for (const entry of ['test/node', 'test/node/**', 'test/node/**/*.ts']) {
      assert.equal(coversWorld(entry, 'node'), true, entry)
    }
  })

  it('refuses every include that reads only part of a world', () => {
    for (const entry of [
      'test/node/*.ts',
      'test/node/**/*-helper.ts',
      'test/node/**/*.e2e.ts',
      'test/node/**/nested',
      'test/node_modules',
    ]) {
      assert.equal(coversWorld(entry, 'node'), false, entry)
    }
  })

  it('reports a project whose include no longer reads its whole world', () => {
    const root = tree(['test/node/**/*-helper.ts'], ['test/client'])
    const problems = testProjectProblems({ root })
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0] ?? '', /tsconfig\.test\.json/u)
    assert.match(problems[0] ?? '', /nothing narrower reads the whole directory/u)
  })

  it('reports a project that reads neither world directory', () => {
    const root = tree(['test/node/*.ts'], ['test/client/*.ts'])
    const problems = testProjectProblems({ root })
    assert.equal(problems.length, 2, problems.join('\n'))
  })

  it('reports a test file outside the two worlds', () => {
    const root = tree(['test/node'], ['test/client'], ['test/support/helper.test.ts'])
    const problems = testProjectProblems({ root })
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0] ?? '', /outside test\/node\/ and test\/client\//u)
  })
})
