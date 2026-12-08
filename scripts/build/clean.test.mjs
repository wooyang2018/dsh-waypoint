/**
 * `clean.mjs` deletes `packages/<name>/lib`, and its flags exist to narrow that.
 *
 * The accident this file guards is a typo: `--keep-traked` fell through to the
 * `Set`-membership check, so the run took the default branch and removed exactly
 * the tracked files the real flag exists to leave alone. The warning it printed
 * afterwards names files that are already gone.
 *
 * `release/publish-local.mjs` had already answered the same question — an
 * unrecognised argument is an error, not an extra — for a far cheaper
 * consequence. These cases assert the two scripts now agree.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { clean, readFlags } from './clean.mjs'

describe('clean.mjs flag parsing', () => {
  it('does nothing when imported', () => {
    // This module's top-level body used to be the deletion itself, so importing
    // it to reach `readFlags` removed every package's `lib/` — which it did, the
    // first time this test file ran. The cost was one `pnpm build`; the shape is
    // the problem, because the next importer (a combined maintenance script, an
    // editor action) would pay it too.
    assert.equal(typeof clean, 'function', 'the body must be reachable as a function')
    // And it must be guarded: the entry check is what keeps `pnpm clean` working
    // while making the import inert. Asserted against the source, since the only
    // other way to observe it is to delete the tree.
    const source = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
    assert.match(source, /if \(process\.argv\[1\] !== undefined/u)
    assert.match(source, /pathToFileURL\(process\.argv\[1\]\)\.href === import\.meta\.url/u)
  })

  it('reads the two flags it documents', () => {
    assert.deepEqual(readFlags([]), { dryRun: false, keepTracked: false })
    assert.deepEqual(readFlags(['--dry-run']), { dryRun: true, keepTracked: false })
    assert.deepEqual(readFlags(['--keep-tracked']), { dryRun: false, keepTracked: true })
    assert.deepEqual(readFlags(['--dry-run', '--keep-tracked']), { dryRun: true, keepTracked: true })
    // Order does not matter, and a repeat is harmless.
    assert.deepEqual(readFlags(['--keep-tracked', '--dry-run', '--dry-run']), { dryRun: true, keepTracked: true })
  })

  it('refuses the one-letter typo instead of taking the destructive default', () => {
    // The whole point: `--keep-traked` must not be silently ignored. Reaching the
    // default branch means `rmSync` over tracked files.
    assert.throws(() => readFlags(['--keep-traked']), /unknown argument --keep-traked/u)
    assert.throws(() => readFlags(['--dryrun']), /unknown argument --dryrun/u)
    assert.throws(() => readFlags(['--dry-run', 'extra']), /unknown argument extra/u)
  })

  it('names the flags in the usage it prints', () => {
    // An error that does not say what was expected leaves the operator guessing
    // at the exact command that removes build output.
    try {
      readFlags(['--nope'])
      assert.fail('expected a throw')
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error)
      assert.match(message, /--dry-run/u)
      assert.match(message, /--keep-tracked/u)
    }
  })
})
