/**
 * Fail when a test file in `packages/local-plugin/test/` belongs to no typecheck project.
 *
 * `pnpm typecheck` reads two projects over that directory, and the directory itself is the
 * declaration: `test/node/` under the base libraries, `test/client/` under the client config,
 * `test/support/` for the fixtures both import. While the split was a pair of filename lists
 * instead, three files were excluded from one project and excluded again inside the other, so
 * nothing checked them and both `tsc` runs still exited 0. A file that nothing checks looks
 * exactly like a green one, which is why this is a build failure rather than a review note.
 *
 * It also asserts each project still names the directory it reads: an `include` edited down to
 * one side would leave the other side unchecked, silently.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repoRoot } from '../lib/paths.mjs'

/** Directories under `test/` that hold test cases. Everything else is support data. */
const WORLDS = ['node', 'client']
/** The project that reads each world, relative to the package directory. */
const PROJECTS = {
  node: 'tsconfig.test.json',
  client: 'tsconfig.test.dom.json',
}

/**
 * Every `*.test.ts` under `dir`, recursively.
 *
 * @param {string} dir Directory to scan.
 * @returns {string[]} Absolute paths.
 */
function testFiles(dir) {
  /** @type {string[]} */
  const found = []
  /** @type {string[]} */
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith('.test.ts')) found.push(full)
    }
  }
  return found
}

/**
 * Whether one `include` entry reads a whole world directory.
 *
 * Only the directory itself and its two recursive spellings count. The check used
 * to ask `entry.startsWith('test/node/**')`, which accepts `test/node/**\/*-helper.ts`:
 * a glob that begins with the world's path and reads a handful of files, after
 * which the gate reported a directory nobody was checking as covered. The part
 * that matters is everything *after* the world's name, so the pattern is compared
 * as a whole rather than by prefix.
 *
 * @param {string} entry One `include` pattern, as written in the config.
 * @param {string} world Directory under `test/` the project must read.
 * @returns {boolean} true when every file under that directory is included.
 */
export function coversWorld(entry, world) {
  const base = `test/${world}`
  return entry === base || entry === `${base}/**` || entry === `${base}/**/*.ts`
}

/**
 * Every reason the test projects do not cover the test suite.
 *
 * @param {{ root?: string }} [options] Repository root; defaults to this checkout.
 * @returns {string[]} One line per problem, empty when the split holds.
 */
export function testProjectProblems(options = {}) {
  const root = options.root ?? repoRoot
  const packageDir = join(root, 'packages', 'local-plugin')
  const testRoot = join(packageDir, 'test')
  /** @type {string[]} */
  const problems = []

  const files = existsSync(testRoot) ? testFiles(testRoot) : []
  if (files.length === 0) problems.push(`no *.test.ts under ${relative(root, testRoot)}`)

  for (const file of files) {
    const parts = relative(testRoot, file).split(sep)
    if (parts.length < 2 || !WORLDS.includes(parts[0] ?? '')) {
      problems.push(
        `${relative(root, file)} is outside ${WORLDS.map(world => `test/${world}/`).join(' and ')}`,
      )
    }
  }

  for (const [world, name] of Object.entries(PROJECTS)) {
    const project = join(packageDir, name)
    if (!existsSync(project)) {
      problems.push(`${relative(root, project)} is missing`)
      continue
    }
    /** @type {{ include?: unknown }} */
    let config
    try {
      config = JSON.parse(readFileSync(project, 'utf8'))
    } catch (error) {
      problems.push(`${relative(root, project)} is not readable JSON: ${String(error)}`)
      continue
    }
    const include = Array.isArray(config.include) ? config.include : []
    const names = include.filter(entry => typeof entry === 'string')
    // A directory include is recursive by definition; a glob has to say so. A
    // single-level glob (`test/client/*.ts`) covers the files directly inside the
    // directory and nothing below them, which is the blind spot this check exists
    // for: a `test/client/<sub>/…` file would be checked by no project while the
    // whole gate still exited 0.
    if (!names.some(entry => coversWorld(entry, world))) {
      problems.push(
        `${relative(root, project)} must include "test/${world}", "test/${world}/**" `
          + `or "test/${world}/**/*.ts" (nothing narrower reads the whole directory)`,
      )
    }
  }

  return problems
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const problems = testProjectProblems()
  if (problems.length > 0) {
    console.error(`Every test file must live in ${WORLDS.map(world => `test/${world}/`).join(' or ')}:`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  }
}
