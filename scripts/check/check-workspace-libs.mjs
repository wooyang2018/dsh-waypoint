/**
 * Report workspace packages whose built entry point is missing or stale.
 *
 * Several packages here depend on each other through `workspace:*`, which pnpm
 * links with a junction straight into the source directory. Their `main` and
 * `types` still point at `lib/`, which is gitignored. So editing `src` without
 * rebuilding makes the *consumer's* typecheck read the old bundle and fail with
 * a misleading error such as "has no exported member" for a symbol that clearly
 * exists in source.
 *
 * This check turns that into one actionable message. It is advisory: it only
 * inspects workspace links and compares what the artifacts say about themselves.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repoRoot } from '../lib/paths.mjs'

/**
 * Recursively collect the newest modification time under `dir`.
 *
 * Only TypeScript sources count: a build the consumer can resolve is produced
 * from `.ts`/`.tsx`, and generated `lib/` or `dist/` would otherwise compare
 * against itself.
 *
 * @param {string} dir Directory to scan.
 * @returns {number} Milliseconds since the epoch, or 0 when nothing was found.
 */
function newestSource(dir) {
  let newest = 0
  /** @type {string[]} */
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue
        stack.push(full)
        continue
      }
      if (!/\.(ts|tsx|mts|cts)$/.test(entry.name)) continue
      const mtime = statSync(full).mtimeMs
      if (mtime > newest) newest = mtime
    }
  }
  return newest
}

/**
 * Workspace package directories, by package name.
 *
 * @param {string} root Repository root.
 * @returns {Map<string, { dir: string, manifest: any }>} One entry per published package.
 */
function workspacePackages(root) {
  /** @type {Map<string, { dir: string, manifest: any }>} */
  const packages = new Map()
  const packagesDir = join(root, 'packages')
  if (!existsSync(packagesDir)) return packages
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(packagesDir, entry.name)
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.name === 'string') packages.set(manifest.name, { dir, manifest })
    } catch {
      // A malformed manifest is somebody else's error to report.
    }
  }
  return packages
}

/**
 * Entry points a consumer resolves through the package manifest.
 *
 * `main` and `types` are the two fields the typecheck reads directly. `exports` is
 * where the rest of a package's public surface lives — `./client` is a bundle that
 * no `main` names — so a target there is just as much a build product as
 * `lib/index.js`, and leaving it out was how the client bundle went unbuilt and
 * unnoticed. Two kinds of value are skipped: `./package.json`, which is source
 * content rather than a product, and the `*.d.ts` conditions, which restate the
 * declarations `types` already names (a client-only declaration is emitted by no
 * build here at all, so checking it would fail on a healthy checkout).
 *
 * @param {any} manifest Parsed `package.json`.
 * @returns {string[]} Relative entry paths that should exist after a build.
 */
export function builtEntries(manifest) {
  /** @type {string[]} */
  const entries = []
  /**
   * Record one manifest value as an entry path.
   *
   * @param {unknown} value The field value.
   * @param {boolean} fromExports Whether it came out of `exports`.
   */
  const add = (value, fromExports) => {
    if (typeof value !== 'string' || value === '') return
    // `./lib/x` and `lib/x` name the same file; a package uses both spellings
    // across `main` and `exports`, and the same entry must not be reported twice.
    const relative = value.startsWith('./') ? value.slice(2) : value
    if (relative === 'package.json') return
    if (fromExports && relative.endsWith('.d.ts')) return
    entries.push(relative)
  }
  for (const field of ['main', 'types']) add(manifest[field], false)
  /** @param {unknown} value */
  const visit = value => {
    if (typeof value === 'string') add(value, true)
    else if (Array.isArray(value)) for (const item of value) visit(item)
    else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) visit(item)
  }
  visit(manifest.exports)
  // `bin` is a second manifest shape with the same promise: the file it names is
  // run, so a stale one is a stale command. `@dsh-waypoint/installer`'s only
  // artifact is `lib/cli.js`, named by nothing else in its manifest, so this
  // field was the entire executable surface of that package and the only file in
  // the repository the check could not see. It is `{ name: path }` (or a bare
  // string for a package with one command).
  if (typeof manifest.bin === 'string') add(manifest.bin, false)
  else if (typeof manifest.bin === 'object' && manifest.bin !== null) {
    for (const value of Object.values(manifest.bin)) add(value, false)
  }
  return [...new Set(entries)]
}

/**
 * The manifest version a built bundle says it was built from.
 *
 * `build-host.mjs` writes `/* name@version — bundled host entry *\/` at the top of
 * every bundle it produces, so the artifact carries the version it was built for.
 * A tsc-emitted file carries none, which is why this answers `undefined` rather
 * than guessing.
 *
 * @param {string} file Absolute path to a built entry.
 * @returns {string | undefined} The version, when the file declares one.
 */
function declaredVersion(file) {
  // The banner is the first line; reading the whole bundle to find it would read a
  // megabyte of JavaScript per package on every typecheck.
  const head = readFileSync(file, 'utf8').slice(0, 400)
  return /\/\* \S+@([^\s]+) — bundled host entry \*\//u.exec(head)?.[1]
}

/**
 * Every workspace package whose built entries are missing or behind their source.
 *
 * @param {{ root?: string }} [options] Repository root; defaults to this checkout.
 * @returns {{ name: string, relative: string, reason: string }[]} One entry per problem.
 */
export function workspaceLibProblems(options = {}) {
  const root = options.root ?? repoRoot
  /** @type {{ name: string, relative: string, reason: string }[]} */
  const problems = []
  for (const [name, { dir, manifest }] of workspacePackages(root)) {
    const built = builtEntries(manifest)
    if (built.length === 0) continue
    const sourceDir = join(dir, 'src')
    // A package that declares built entries but holds no source cannot be rebuilt
    // into them: every consumer resolves a `lib/` the repository cannot reproduce.
    // This used to `continue`, so the package silently left the check.
    if (!existsSync(sourceDir)) {
      problems.push({ name, relative: 'src', reason: 'missing, so its entries cannot be built from source' })
      continue
    }
    const sourceMtime = newestSource(sourceDir)
    for (const relative of built) {
      const target = join(dir, relative)
      if (!existsSync(target)) {
        problems.push({ name, relative, reason: 'missing' })
        continue
      }
      // A bundle records the version it was built from. A mismatch is a version
      // bump nobody rebuilt, which a timestamp cannot prove: a fresh checkout, a
      // copied tree and a clock skew all give a stale entry a plausible mtime.
      const declared = declaredVersion(target)
      if (declared !== undefined && declared !== manifest.version) {
        problems.push({
          name,
          relative,
          reason: `stale (built for ${declared}, the manifest is ${manifest.version})`,
        })
        continue
      }
      if (sourceMtime !== 0 && statSync(target).mtimeMs < sourceMtime) {
        problems.push({ name, relative, reason: 'stale' })
      }
    }
  }
  return problems
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const problems = workspaceLibProblems()
  if (problems.length > 0) {
    process.stderr.write('Workspace builds are out of date:\n')
    for (const problem of problems) {
      process.stderr.write(`  ${problem.name}  ${problem.relative} is ${problem.reason}\n`)
    }
    const names = [...new Set(problems.map(problem => problem.name))]
    process.stderr.write(
      `\nRun "pnpm build" (or build ${names.join(', ')}) before typechecking.\n` +
      'Consumers resolve these packages through main/types/exports, so an unbuilt src change\n' +
      'surfaces as a confusing "no exported member" error in the consuming package.\n',
    )
    process.exitCode = 1
  }
}
