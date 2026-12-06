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
import { repoRoot } from '../lib/paths.mjs'

const PACKAGE = join(repoRoot, 'packages', 'local-plugin')
const TEST_ROOT = join(PACKAGE, 'test')
/** Directories under `test/` that hold test cases. Everything else is support data. */
const WORLDS = ['node', 'client']
/** The project that reads each world. */
const PROJECTS = {
  node: join(PACKAGE, 'tsconfig.test.json'),
  client: join(PACKAGE, 'tsconfig.test.dom.json'),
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

/** @type {string[]} */
const problems = []

const files = existsSync(TEST_ROOT) ? testFiles(TEST_ROOT) : []
if (files.length === 0) problems.push(`no *.test.ts under ${relative(repoRoot, TEST_ROOT)}`)

for (const file of files) {
  const parts = relative(TEST_ROOT, file).split(sep)
  if (parts.length < 2 || !WORLDS.includes(parts[0] ?? '')) {
    problems.push(
      `${relative(repoRoot, file)} is outside ${WORLDS.map(world => `test/${world}/`).join(' and ')}`,
    )
  }
}

for (const [world, project] of Object.entries(PROJECTS)) {
  if (!existsSync(project)) {
    problems.push(`${relative(repoRoot, project)} is missing`)
    continue
  }
  /** @type {{ include?: unknown }} */
  let config
  try {
    config = JSON.parse(readFileSync(project, 'utf8'))
  } catch (error) {
    problems.push(`${relative(repoRoot, project)} is not readable JSON: ${String(error)}`)
    continue
  }
  const include = Array.isArray(config.include) ? config.include : []
  const names = include.filter(entry => typeof entry === 'string')
  // A directory include is recursive by definition; a glob has to say so. A
  // single-level glob (`test/client/*.ts`) covers the files directly inside the
  // directory and nothing below them, which is the blind spot this check exists
  // for: a `test/client/<sub>/…` file would be checked by no project while the
  // whole gate still exited 0.
  const covers = names.some(entry => entry === `test/${world}` || entry.startsWith(`test/${world}/**`))
  if (!covers) {
    problems.push(
      `${relative(repoRoot, project)} must include "test/${world}" or "test/${world}/**/*.ts"`
        + ' (a single-level glob leaves subdirectories unchecked)',
    )
  }
}

if (problems.length > 0) {
  console.error(`Every test file must live in ${WORLDS.map(world => `test/${world}/`).join(' or ')}:`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exitCode = 1
}
