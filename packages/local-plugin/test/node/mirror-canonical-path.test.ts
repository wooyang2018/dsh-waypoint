/**
 * Resolving a local path whose last components do not exist yet.
 *
 * `realpathSync` answers for a whole string or not at all, and "not at all" is the
 * ordinary case in this plugin: a file about to be created, a directory a tool is
 * asking about. The old fallback returned the unresolved spelling, which every
 * consumer then compared against a *resolved* anchor — so a child of an anchor
 * stopped matching the anchor itself as soon as the two spellings differed. macOS
 * (`/var/…` is a symlink to `/private/var/…`) and any Windows junction are the two
 * shapes that exist; the junction is the one this machine can create without
 * elevation.
 *
 * @module test/mirror-canonical-path
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { canonicalPath } from '../../src/mirror/util.ts'

/**
 * A temporary root, removed when the body finishes.
 *
 * @param body - the case, given the root.
 */
function withRoot(body: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-canonical-'))
  try {
    body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('canonicalPath', () => {
  it('resolves the existing prefix and appends what does not exist', () => {
    withRoot(root => {
      mkdirSync(join(root, 'exists'))
      // The expected base is itself resolved: `tmpdir()` is a symlink on macOS, so
      // comparing against the raw spelling would test the host instead of the rule.
      const base = canonicalPath(root)
      assert.equal(
        canonicalPath(join(root, 'exists', 'missing', 'file.ts')),
        join(base, 'exists', 'missing', 'file.ts'),
      )
    })
  })

  it('follows a directory link before appending the missing tail', t => {
    withRoot(root => {
      mkdirSync(join(root, 'target'), { recursive: true })
      const link = join(root, 'link')
      try {
        symlinkSync(join(root, 'target'), link, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        t.skip('this host cannot create a directory link without elevation')
        return
      }
      const target = canonicalPath(join(root, 'target'))
      assert.equal(canonicalPath(link), target, 'the link itself resolves')
      assert.equal(
        canonicalPath(join(link, 'missing', 'file.ts')),
        join(target, 'missing', 'file.ts'),
        'a missing child of the link resolves through it',
      )
    })
  })

  it('returns a relative or empty spelling unchanged', () => {
    assert.equal(canonicalPath(''), '')
    assert.equal(canonicalPath('relative/dir'), 'relative/dir')
  })
})
