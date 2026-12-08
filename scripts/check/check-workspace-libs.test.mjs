/**
 * The workspace-lib gate has to catch the stale build it exists for.
 *
 * Its job is to explain a typecheck failure that names a symbol "that clearly
 * exists in source": the consumer reads a package through `main`/`types`/`exports`,
 * which point into a gitignored `lib/`, so an edit without a rebuild is invisible
 * to `tsc`. Three things it could not see are covered here — a package whose
 * `src/` is missing (it was skipped outright), a bundle named only by `exports`
 * (it was never compared), and a bundle that says which version it was built from
 * (only timestamps were compared, and a version bump leaves the timestamp alone).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'

import { builtEntries, workspaceLibProblems } from './check-workspace-libs.mjs'

/** @type {string[]} */
const roots = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/**
 * Write one file, optionally stamping its modification time.
 *
 * @param {string} file Absolute path.
 * @param {string} contents File text.
 * @param {number} [seconds] Modification time, in epoch seconds.
 * @returns {void}
 */
function write(file, contents, seconds) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents)
  if (seconds !== undefined) utimesSync(file, seconds, seconds)
}

/**
 * A workspace package under a fresh repository root.
 *
 * @param {object} options Package shape.
 * @param {string} options.name Package name.
 * @param {string} [options.version] Manifest version.
 * @param {Record<string, unknown>} [options.fields] Extra manifest fields.
 * @param {Record<string, number>} [options.files] Relative path to stamp, seconds.
 * @param {boolean} [options.withSource] Whether `src/` holds a newer source file.
 * @returns {{ root: string, dir: string }} The root and the package directory.
 */
function workspace(options) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-libs-'))
  roots.push(root)
  const dir = join(root, 'packages', options.name)
  write(join(dir, 'package.json'), JSON.stringify({
    name: options.name,
    version: options.version ?? '1.0.0',
    main: 'lib/index.js',
    types: 'lib/types/index.d.ts',
    exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
    ...options.fields ?? {},
  }))
  if (options.withSource !== false) {
    // The source is the newest thing in the tree unless a case says otherwise.
    write(join(dir, 'src', 'index.ts'), 'export {}\n', 2_000)
  }
  for (const [relative, seconds] of Object.entries(options.files ?? {})) {
    const banner = relative.endsWith('index.js')
      ? `/* ${options.name}@${options.version ?? '1.0.0'} — bundled host entry */\n`
      : ''
    write(join(dir, relative), `${banner}export {}\n`, seconds)
  }
  return { root, dir }
}

/** The entries of a plain package: `main`, `types`, and whatever `exports` adds. */
const FRESH = {
  'lib/index.js': 3_000,
  'lib/types/index.d.ts': 3_000,
}

describe('the entries a package publishes', () => {
  it('reads main, types and the runtime targets under exports', () => {
    assert.deepEqual(
      builtEntries({
        main: 'lib/index.js',
        types: 'lib/types/index.d.ts',
        exports: {
          '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
          './client': { types: './lib/types/client/index.d.ts', default: './lib/client.js' },
          './package.json': './package.json',
        },
      }),
      ['lib/index.js', 'lib/types/index.d.ts', 'lib/client.js'],
    )
  })

  it('reads the executables named by bin', () => {
    // `bin` carries the same promise as `main`: the file it names is run, so a
    // stale one is a stale command. `@dsh-waypoint/installer` publishes exactly
    // one artifact of its own — `lib/cli.js`, produced by `build-host.mjs --cli`
    // with a version banner — and names it only here. It was the one built file
    // in the repository this gate could not see, and the install CLI is what runs
    // on a user's machine.
    assert.deepEqual(
      builtEntries({
        main: 'lib/index.js',
        types: 'lib/types/index.d.ts',
        bin: { 'dsh-waypoint-install': 'lib/cli.js' },
      }),
      ['lib/index.js', 'lib/types/index.d.ts', 'lib/cli.js'],
    )
    // The single-command shape, and the `./` spelling that `main` also accepts.
    assert.deepEqual(builtEntries({ bin: 'lib/cli.js' }), ['lib/cli.js'])
    assert.deepEqual(builtEntries({ bin: { a: './lib/cli.js' } }), ['lib/cli.js'])
    // A bin path that repeats `main` is one entry, not two.
    assert.deepEqual(builtEntries({ main: 'lib/cli.js', bin: { a: 'lib/cli.js' } }), ['lib/cli.js'])
  })
})

describe('workspaceLibProblems', () => {
  it('passes a package whose built entries are newer than its source', () => {
    const { root } = workspace({ name: 'a', files: FRESH })
    assert.deepEqual(workspaceLibProblems({ root }), [])
  })

  it('reports an entry an exports condition names and no main does', () => {
    // `lib/client.js` is the bundle the sidebar loads; a stale one is exactly the
    // "no exported member" confusion this gate is about, and the check never looked.
    const { root } = workspace({
      name: 'a',
      fields: { exports: { '.': { default: './lib/index.js' }, './client': { default: './lib/client.js' } } },
      files: FRESH,
    })
    assert.deepEqual(workspaceLibProblems({ root }), [
      { name: 'a', relative: 'lib/client.js', reason: 'missing' },
    ])
  })

  it('reports a bundle built for a version the manifest no longer names', () => {
    // A version bump followed by a build of only part of the tree: the timestamp
    // looks fine because the file was regenerated, and only the banner knows.
    const { root } = workspace({ name: 'a', version: '1.1.0', files: FRESH })
    write(join(root, 'packages', 'a', 'lib', 'index.js'), '/* a@1.0.0 — bundled host entry */\nexport {}\n', 3_000)
    assert.deepEqual(workspaceLibProblems({ root }), [
      { name: 'a', relative: 'lib/index.js', reason: 'stale (built for 1.0.0, the manifest is 1.1.0)' },
    ])
  })

  it('reports an entry older than its source, and only that entry', () => {
    const { root } = workspace({
      name: 'a',
      files: { 'lib/index.js': 1_000, 'lib/types/index.d.ts': 3_000 },
    })
    assert.deepEqual(workspaceLibProblems({ root }), [
      { name: 'a', relative: 'lib/index.js', reason: 'stale' },
    ])
  })

  it('reports a package that declares entries but holds no source', () => {
    // It cannot be rebuilt into the `lib/` its consumers resolve, and it used to
    // leave the check without a word (`sourceMtime === 0 -> continue`).
    const { root } = workspace({ name: 'a', files: FRESH, withSource: false })
    assert.deepEqual(workspaceLibProblems({ root }), [
      { name: 'a', relative: 'src', reason: 'missing, so its entries cannot be built from source' },
    ])
  })

  it('ignores a package that publishes no build output', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-libs-'))
    roots.push(root)
    write(join(root, 'packages', 'docs-only', 'package.json'), JSON.stringify({ name: 'docs-only' }))
    assert.deepEqual(workspaceLibProblems({ root }), [])
  })
})
