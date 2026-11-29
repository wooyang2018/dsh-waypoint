/**
 * Where the packer writes, which decides what a profile is allowed to reference.
 *
 * `--out` exists so a development install can pack outside the checkout. The
 * profile records the path it installs from, and pnpm resolves that record on
 * every later install, so a tarball in a tree that can be removed is the failure
 * `dev-install.mjs` is about. The default output directory must stay exactly what
 * it was: publish, CI and the acceptance harness all read
 * `packages/local-plugin/dsh-waypoint-*.tgz`.
 */
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { packOutputDirectory } from './npm-pack.mjs'

describe('packOutputDirectory', () => {
  it('returns the fallback when --out is absent', () => {
    assert.equal(packOutputDirectory([], '/repo/packages/local-plugin'), '/repo/packages/local-plugin')
    assert.equal(packOutputDirectory(['--release'], '/repo/packages/local-plugin'), '/repo/packages/local-plugin')
  })

  it('resolves an explicit directory', () => {
    const absolute = join(tmpdir(), 'dsh-waypoint-scratch')
    assert.equal(packOutputDirectory(['--out', absolute], '/repo/x'), resolve(absolute))
    assert.equal(packOutputDirectory(['--release', '--out', 'scratch'], '/repo/x'), resolve('scratch'))
    assert.equal(packOutputDirectory(['--out', 'scratch', '--release'], '/repo/x'), resolve('scratch'))
  })

  it('refuses a flag without a usable value', () => {
    // A missing value would otherwise be read as the default, silently packing
    // into the checkout the caller asked to avoid.
    assert.throws(() => packOutputDirectory(['--out'], '/repo/x'), /--out needs a directory/u)
    assert.throws(() => packOutputDirectory(['--out', ''], '/repo/x'), /--out needs a directory/u)
    assert.throws(() => packOutputDirectory(['--out', '   '], '/repo/x'), /--out needs a directory/u)
    assert.throws(() => packOutputDirectory(['--out', '--release'], '/repo/x'), /--out needs a directory/u)
  })
})
