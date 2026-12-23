/**
 * Fail when a test file in any package's `test/` belongs to no typecheck project.
 *
 * Two arrangements are checked, because two exist. `packages/local-plugin` splits
 * its suite by world (`test/node/` under the base libraries, `test/client/` under
 * the client config); the three library packages have one `test/` each and a
 * single `tsconfig.test.json` that reads `src` alongside it. The second shape was
 * missing for a long time: `protocol`, `remote-agent` and `installer` each
 * typechecked `"include": ["src"]` only, so 36 test files were compiled by nobody
 * and a fixture could drift out of its service's shape without failing anything —
 * the drift is invisible because `tsx` strips types at run time. Six such
 * drifts were sitting in the tree when this branch was added.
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
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { repoRoot } from '../lib/paths.mjs'
import { isMain } from '../lib/entry.mjs'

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
 * A path in the form `parseJsonConfigFileContent` answers with.
 *
 * Its `fileNames` are absolute and use `/` on every platform, and Windows paths
 * are case-insensitive; a membership test that skipped either fold would report a
 * covered file as missing, or a missing one as covered.
 *
 * @param {string} path Absolute path.
 * @returns {string} Comparable form.
 */
function comparable(path) {
  const normalized = resolve(path).split('\\').join('/')
  return ts.sys.useCaseSensitiveFileNames ? normalized : normalized.toLowerCase()
}

/**
 * A path as a message spells it: relative to the root, forward slashes.
 *
 * The rest of the checkers report in that form, and a Windows run otherwise
 * prints `packages\local-plugin\...` where every other line uses `/`.
 *
 * @param {string} root Repository root.
 * @param {string} path Absolute path.
 * @returns {string} The path a reader can copy into a link or a shell.
 */
function show(root, path) {
  return relative(root, path).split(sep).join('/')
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
  if (files.length === 0) problems.push(`no *.test.ts under ${show(root, testRoot)}`)

  for (const file of files) {
    const parts = relative(testRoot, file).split(sep)
    if (parts.length < 2 || !WORLDS.includes(parts[0] ?? '')) {
      problems.push(
        `${show(root, file)} is outside ${WORLDS.map(world => `test/${world}/`).join(' and ')}`,
      )
    }
  }

  for (const [world, name] of Object.entries(PROJECTS)) {
    const project = join(packageDir, name)
    if (!existsSync(project)) {
      problems.push(`${show(root, project)} is missing`)
      continue
    }
    const read = ts.readConfigFile(project, ts.sys.readFile)
    if (read.error !== undefined) {
      problems.push(
        `${show(root, project)} is not a readable config: `
          + ts.flattenDiagnosticMessageText(read.error.messageText, ' '),
      )
      continue
    }
    // Read through TypeScript rather than `JSON.parse`, because the fields this
    // check asks about are not the ones written on the line: `extends` supplies or
    // overrides `include`, `exclude` takes files back out of it, `files` replaces
    // it entirely, and a JSONC comment makes `JSON.parse` throw on a config tsc
    // reads happily. Parsing the text hid all four — a test file named in
    // `exclude` still counted as covered because its directory was still
    // mentioned in `include`.
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(project), undefined, project)
    const fatal = parsed.errors.filter(error => error.category === ts.DiagnosticCategory.Error)
    if (fatal.length > 0) {
      problems.push(
        `${show(root, project)} does not resolve: `
          + fatal.map(error => ts.flattenDiagnosticMessageText(error.messageText, ' ')).join('; '),
      )
      continue
    }
    /** @type {unknown[]} */
    const include = Array.isArray(parsed.raw?.include) ? parsed.raw.include : []
    // `raw` is typed as `any`; the filtered list is what the caller can trust as text.
    const names = /** @type {string[]} */ (include.filter(entry => typeof entry === 'string'))
    // A directory include is recursive by definition; a glob has to say so. A
    // single-level glob (`test/client/*.ts`) covers the files directly inside the
    // directory and nothing below them, which is the blind spot this check exists
    // for: a `test/client/<sub>/…` file would be checked by no project while the
    // whole gate still exited 0.
    if (!names.some(entry => coversWorld(entry, world))) {
      problems.push(
        `${show(root, project)} must include "test/${world}", "test/${world}/**" `
          + `or "test/${world}/**/*.ts" (nothing narrower reads the whole directory)`,
      )
    }
    // And the config has to actually answer for every file the directory holds:
    // an `exclude`, a `files` list, or a nested config can leave the include
    // pattern intact while a file falls out of the program, which is the state
    // this check exists to make impossible.
    const covered = new Set(parsed.fileNames.map(comparable))
    for (const file of files) {
      const parts = relative(testRoot, file).split(sep)
      if (parts[0] !== world) continue
      if (covered.has(comparable(file))) continue
      problems.push(
        `${show(root, file)} is in test/${world}/ but not in ${show(root, project)}`
          + ' (a `files` list, an `exclude`, or a glob that does not match it)',
      )
    }
  }

  problems.push(...simpleModeProblems(root))

  return problems
}

/**
 * Every reason a single-`test/` package does not typecheck its tests.
 *
 * The shape is deliberately narrow: a package qualifies when it has a `test/`
 * directory, and must then own a `tsconfig.test.json` whose program covers every
 * `*.test.ts` under it, and that project must be reachable from the package's
 * `typecheck` script — a config nothing runs is the same green lie as no config.
 *
 * @param {string} root Repository root.
 * @returns {string[]} One line per problem.
 */
export function simpleModeProblems(root) {
  /** @type {string[]} */
  const problems = []
  const packages = join(root, 'packages')
  if (!existsSync(packages)) return problems
  for (const entry of readdirSync(packages, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const packageDir = join(packages, entry.name)
    // `local-plugin` is the split case, already checked above.
    if (entry.name === 'local-plugin') continue
    const testRoot = join(packageDir, 'test')
    if (!existsSync(testRoot)) continue
    const files = testFiles(testRoot)
    if (files.length === 0) continue
    const project = join(packageDir, 'tsconfig.test.json')
    if (!existsSync(project)) {
      problems.push(`${show(root, project)} is missing, so ${String(files.length)} test file(s) are checked by no project`)
      continue
    }
    const read = ts.readConfigFile(project, ts.sys.readFile)
    if (read.error !== undefined) {
      problems.push(
        `${show(root, project)} is not a readable config: `
          + ts.flattenDiagnosticMessageText(read.error.messageText, ' '),
      )
      continue
    }
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(project), undefined, project)
    const fatal = parsed.errors.filter(error => error.category === ts.DiagnosticCategory.Error)
    if (fatal.length > 0) {
      problems.push(
        `${show(root, project)} does not resolve: `
          + fatal.map(error => ts.flattenDiagnosticMessageText(error.messageText, ' ')).join('; '),
      )
      continue
    }
    const covered = new Set(parsed.fileNames.map(comparable))
    for (const file of files) {
      if (covered.has(comparable(file))) continue
      problems.push(`${show(root, file)} is in test/ but not in ${show(root, project)}`)
    }
    // `include: ["test"]` alone makes every test compile, but leaves `src/` out of
    // the program: a `declare module` augmentation in `src/index.ts` (for example
    // `ctx.webServer`) is then invisible to the test project, and tests compile
    // against a world that does not have the service. The three library packages
    // declare `["src", "test"]`; pin that they actually include every source file.
    const srcRoot = join(packageDir, 'src')
    const sources = existsSync(srcRoot) ? sourceFiles(srcRoot) : []
    for (const file of sources) {
      if (covered.has(comparable(file))) continue
      problems.push(
        `${show(root, file)} is in src/ but not in ${show(root, project)}: `
          + 'a test project must include src so module augmentations are in the program',
      )
    }
    // The contract above is only worth anything if `pnpm typecheck` runs it.
    const manifest = join(packageDir, 'package.json')
    if (!existsSync(manifest)) continue
    const scripts = /** @type {{ scripts?: Record<string, string> }} */ (
      JSON.parse(ts.sys.readFile(manifest) ?? '{}')
    )
    const typecheck = scripts.scripts?.typecheck ?? ''
    if (!typecheck.includes('tsconfig.test.json')) {
      problems.push(
        `${show(root, manifest)} typecheck must run \`tsc -p tsconfig.test.json\`, `
          + `otherwise ${String(files.length)} test file(s) are checked by a project nothing executes`,
      )
    }
  }
  return problems
}

/**
 * Every TypeScript source file under one directory, recursively.
 *
 * @param {string} dir Directory to scan.
 * @returns {string[]} Absolute paths of `.ts`/`.tsx` files.
 */
function sourceFiles(dir) {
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
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) found.push(full)
    }
  }
  return found
}

if (isMain(import.meta.url)) {
  const problems = testProjectProblems()
  if (problems.length > 0) {
    console.error(`Every test file must live in ${WORLDS.map(world => `test/${world}/`).join(' or ')}:`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  }
}
