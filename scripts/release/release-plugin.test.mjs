/**
 * Where `release-plugin.mjs` writes, and what it says about it.
 *
 * The output directory is not cosmetic: a development install hands the tarball
 * path to `dsh plugin add`, the profile records it, and pnpm resolves that record
 * before every later install — so packing into the checkout is what makes a
 * profile stop installing anything once the checkout is removed. `--out` is the
 * flag that moves the artifact out, and it must not disturb the default that
 * publish, CI and the acceptance harness rely on.
 *
 * These are source assertions on purpose: running the packer needs a built
 * workspace, which a unit test must not require.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { repoRoot } from '../lib/paths.mjs'

const SOURCE = readFileSync(join(repoRoot, 'scripts', 'release', 'release-plugin.mjs'), 'utf8')

describe('release-plugin.mjs', () => {
  it('packs into --out when given, and into the package directory otherwise', () => {
    // The fallback is the default every other consumer reads; the flag is what a
    // development install passes to stay out of the checkout.
    assert.match(SOURCE, /packOutputDirectory\(process\.argv\.slice\(2\), pluginDir\)/u)
    assert.match(SOURCE, /const outDir = /u)
    assert.match(SOURCE, /const target = join\(outDir, tarballName\(version\)\)/u)
    // The artifact must no longer be written beside the sources.
    assert.equal(
      /join\(pluginDir, tarballName\(/u.test(SOURCE),
      false,
      'the tarball must be written to the output directory, not the package directory',
    )
  })

  it('creates the output directory before copying into it', () => {
    const created = SOURCE.indexOf('mkdirSync(outDir')
    const copied = SOURCE.indexOf('copyFileSync(packTarball')
    assert.ok(created > 0 && copied > created, 'mkdir must precede the copy')
  })

  it('prunes older development builds in the same directory it writes', () => {
    // Pruning the package directory while packing elsewhere would delete another
    // checkout's artifacts.
    assert.match(SOURCE, /pruneDevelopmentBuilds\(outDir, /u)
    assert.match(SOURCE, /function pruneDevelopmentBuilds\(directory, keep\)/u)
    assert.match(SOURCE, /unlinkSync\(join\(directory, name\)\)/u)
  })

  it('keeps --release behaviour and the stdout contract untouched', () => {
    assert.match(SOURCE, /const release = process\.argv\.includes\('--release'\)/u)
    // The writer is shared now (`scripts/lib/tarball-path.mjs`), so the check is
    // that the packer calls it with the target and writes nothing else to stdout.
    assert.match(SOURCE, /printTarballPath\(target\)/u)
    const writes = [...SOURCE.matchAll(/process\.stdout\.write\(([^\n]*)/gu)].map(match => match[1] ?? '')
    for (const write of writes) {
      assert.match(write, /target/u, `stdout must carry the tarball path alone, saw: ${write}`)
    }
  })
})
