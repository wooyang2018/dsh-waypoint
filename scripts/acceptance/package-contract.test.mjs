/**
 * The packaging contract's freshness rule.
 *
 * A stale tarball is invisible from the verdict alone: the driver installs the
 * newest artifact, the agent it provisions is the one inside that artifact, and a
 * scenario then measures a build nobody chose. This is the check that notices, so
 * it is pinned here rather than discovered by a confusing acceptance failure.
 *
 * @module scripts/acceptance/package-contract.test
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { archiveIsStale, newestSourceMtime } from './package-contract.mjs'

/** One throwaway package directory with a source file and a tarball. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dshwp-package-contract-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'index.ts'), 'export {}\n')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  writeFileSync(join(dir, 'dsh-waypoint-1.2.1.tgz'), 'not a real archive')
  return dir
}

/**
 * Move one path to an explicit epoch-milliseconds instant.
 * @param {string} path File to touch.
 * @param {number} ms Epoch milliseconds.
 */
function setMtime(path, ms) {
  utimesSync(path, new Date(ms), new Date(ms))
}

test('an archive older than the sources is stale', () => {
  const dir = fixture()
  try {
    const tarball = join(dir, 'dsh-waypoint-1.2.1.tgz')
    setMtime(join(dir, 'package.json'), 900)
    setMtime(join(dir, 'src', 'index.ts'), 1_000)
    setMtime(tarball, 500)
    assert.equal(archiveIsStale(tarball, newestSourceMtime(dir)), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an archive packed after the last source edit is fresh', () => {
  const dir = fixture()
  try {
    const tarball = join(dir, 'dsh-waypoint-1.2.1.tgz')
    setMtime(join(dir, 'package.json'), 900)
    setMtime(join(dir, 'src', 'index.ts'), 1_000)
    setMtime(tarball, 2_000)
    assert.equal(archiveIsStale(tarball, newestSourceMtime(dir)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no artifact is not a stale artifact', () => {
  assert.equal(archiveIsStale(undefined, Date.now()), false)
  assert.equal(archiveIsStale(join(tmpdir(), 'missing-tarball.tgz'), Date.now()), false)
})
