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

import { coversWorld, simpleModeProblems, testProjectProblems } from './check-test-projects.mjs'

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
 * @param {string | object} nodeConfig Text, or a value to serialize, for the Node project.
 * @param {string | object} clientConfig Same, for the DOM project.
 * @param {string[]} [extraFiles] Additional `*.test.ts` paths, package-relative.
 * @returns {{ root: string, packageDir: string }} The tree, so a case can add files.
 */
function tree(nodeConfig, clientConfig, extraFiles = []) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-test-projects-'))
  created.push(root)
  const packageDir = join(root, 'packages', 'local-plugin')
  write(join(packageDir, 'test',  'node', 'one.test.ts'), 'export {}\n')
  write(join(packageDir, 'test', 'client', 'two.test.ts'), 'export {}\n')
  for (const file of extraFiles) write(join(packageDir, file), 'export {}\n')
  write(join(packageDir, 'tsconfig.test.json'), asText(nodeConfig))
  write(join(packageDir, 'tsconfig.test.dom.json'), asText(clientConfig))
  return { root, packageDir }
}

/**
 * Config text, from either a string or a value to serialize.
 *
 * @param {string | object} config Config contents.
 * @returns {string} Text to write.
 */
function asText(config) {
  return typeof config === 'string' ? config : JSON.stringify(config)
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
    // A glob that matches a handful of files: the project resolves, so the only
    // thing wrong with it is how little of the world it reads.
    const { root } = tree(
      { include: ['test/node/**/*-helper.ts'] },
      { include: ['test/client'] },
      ['test/node/one-helper.ts'],
    )
    const problems = testProjectProblems({ root })
    // Both halves of a narrow glob: the project stops naming the directory it has
    // to read, and the file it left out is named, which is the line a reader can
    // act on.
    assert.equal(problems.length, 2, problems.join('\n'))
    assert.match(problems[0] ?? '', /tsconfig\.test\.json/u)
    assert.match(problems[0] ?? '', /nothing narrower reads the whole directory/u)
    assert.match(problems[1] ?? '', /test\/node\/one\.test\.ts is in test\/node\//u)
  })

  it('reports a project that reads neither world directory', () => {
    const { root } = tree({ include: ['test/node/*.ts'] }, { include: ['test/client/*.ts'] })
    const problems = testProjectProblems({ root })
    assert.equal(problems.length, 2, problems.join('\n'))
  })

  it('reports a test file outside the two worlds', () => {
    const { root } = tree({ include: ['test/node'] }, { include: ['test/client'] }, ['test/support/helper.test.ts'])
    const problems = testProjectProblems({ root })
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0] ?? '', /outside test\/node\/ and test\/client\//u)
  })
})

describe('what a project config actually says', () => {
  it('reads a config JSON.parse would refuse', () => {
    // tsc accepts comments; a check that insists on JSON.parse-able text fails on
    // a config the compiler itself reads.
    const { root } = tree(
      '{\n  // the world under the base libraries\n  "include": ["test/node"]\n}\n',
      {
        include: ['test/client'],
      },
    )
    assert.deepEqual(testProjectProblems({ root }), [])
  })

  it('follows extends to the include the project inherits', () => {
    // The Node project names no `include` of its own. Reading the file as text
    // reported "must include test/node" for a project that reads all of it.
    const { root, packageDir } = tree(
      { extends: './tsconfig.base.json' },
      { include: ['test/client'] },
    )
    write(join(packageDir, 'tsconfig.base.json'), JSON.stringify({ include: ['test/node'] }))
    assert.deepEqual(testProjectProblems({ root }), [])
  })

  it('reports a test file an exclude takes back out of the program', () => {
    // The include pattern still names the directory, so the text of the config
    // looks complete; the file itself is in no project. The second file keeps the
    // program non-empty, which is a different (and louder) failure.
    const { root } = tree(
      { include: ['test/node/**/*.ts'], exclude: ['test/node/one.test.ts'] },
      { include: ['test/client'] },
      ['test/node/three.test.ts'],
    )
    const problems = testProjectProblems({ root })
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0] ?? '', /test\/node\/one\.test\.ts is in test\/node\//u)
  })

  it('reports a project that lists its files one by one', () => {
    const { root } = tree(
      { files: ['test/node/one.test.ts'] },
      { include: ['test/client'] },
    )
    const problems = testProjectProblems({ root })
    // `files` replaces `include`, so the project no longer names the directory it
    // has to read — the file it does list is covered, which is exactly why the
    // directory has to be asserted separately.
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0] ?? '', /nothing narrower reads the whole directory/u)
  })
})

/**
 * Build one single-test library package shaped like `protocol`, with a `src/`
 * module whose ambient augmentation the test project has to see.
 *
 * @param {string[]} include - The test project's `include` value.
 * @param {string[]} [exclude] - Files the config takes back out of the program.
 * @returns {string} The fixture root.
 */
function libraryTree(include, exclude) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-lib-projects-'))
  created.push(root)
  const packageDir = join(root, 'packages', 'protocol')
  write(join(packageDir, 'src', 'index.ts'), 'export {}\n')
  write(join(packageDir, 'src', 'nested', 'deep.ts'), 'export {}\n')
  write(join(packageDir, 'test', 'one.test.ts'), 'export {}\n')
  write(join(packageDir, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json' },
  }))
  write(join(packageDir, 'tsconfig.test.json'), JSON.stringify({
    compilerOptions: { noEmit: true },
    include,
    ...exclude === undefined ? {} : { exclude },
  }))
  return root
}

describe('library test projects include their sources', () => {
  it('accepts a test project whose include reads src and test', () => {
    assert.deepEqual(simpleModeProblems(libraryTree(['src', 'test'])), [])
  })

  it('reports source files a test-only include leaves out of the program', () => {
    // `include: ["test"]` compiles the tests, but module augmentations declared
    // in `src/` are then invisible to them — the old 36-files-untyped gap was
    // fixed by adding `src` to this list, and nothing stopped it from drifting
    // back until this check existed.
    const problems = simpleModeProblems(libraryTree(['test']))
    assert.equal(problems.length, 2, problems.join('\n'))
    assert.ok(problems.every(problem => /is in src\/ but not in .*tsconfig\.test\.json.*must include src/u.test(problem)))
    assert.ok(problems.some(problem => /src\/index\.ts/u.test(problem)))
    assert.ok(problems.some(problem => /src\/nested\/deep\.ts/u.test(problem)))
  })

  it('reports a source file an exclude takes back out of the program', () => {
    const problems = simpleModeProblems(libraryTree(['src', 'test'], ['src/nested/deep.ts']))
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0] ?? '', /src\/nested\/deep\.ts is in src\/ but not in/u)
  })
})
