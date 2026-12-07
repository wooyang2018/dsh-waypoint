/**
 * One function decides whether a remote root contains a path.
 *
 * The same three lines were written out at six call sites — `remote/fs.ts`,
 * `mirror/attribution.ts` twice, `mirror/service.ts` twice, and the CLI's workspace
 * lookup. They did not agree: some normalised the root to a trailing separator before
 * the prefix test, some did not, and one compared against the raw root directly.
 *
 * The disagreement is not cosmetic. A hand-written `path.startsWith(root)` without
 * the separator answers *true* for a sibling whose name merely starts the same way:
 * `/srv/project` contains `/srv/project-backup`. That is the shape of the defect this
 * suite exists for — a workspace that claims a directory it does not own, silently,
 * and only for the spelling that skipped the normalisation.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { remoteRootContains } from '../../src/mirror/anchor-path.ts'

describe('remote root containment', () => {
  it('accepts the root itself', () => {
    assert.equal(remoteRootContains('/srv/project', '/srv/project'), true)
  })

  it('accepts a path below the root', () => {
    assert.equal(remoteRootContains('/srv/project', '/srv/project/src/index.ts'), true)
    assert.equal(remoteRootContains('/srv/project', '/srv/project/a/b/c'), true)
  })

  it('refuses a sibling that merely starts with the same characters', () => {
    // The case a bare `startsWith(root)` gets wrong, and the reason the separator has
    // to be part of the comparison rather than a formatting detail.
    assert.equal(remoteRootContains('/srv/project', '/srv/project-backup'), false)
    assert.equal(remoteRootContains('/srv/project', '/srv/project2/x'), false)
  })

  it('treats a trailing separator on the root as the same root', () => {
    // Two spellings of one root must answer identically; that was the other half of
    // the six-copy problem.
    for (const root of ['/srv/project', '/srv/project/']) {
      assert.equal(remoteRootContains(root, '/srv/project/x'), true, root)
      assert.equal(remoteRootContains(root, '/srv/project-backup'), false, root)
      assert.equal(remoteRootContains(root, '/srv/project'), true, root)
    }
  })

  it('refuses an empty root rather than matching everything', () => {
    // `/` normalises to the empty string, and an empty prefix matches every path —
    // so the root itself has to be compared directly instead.
    assert.equal(remoteRootContains('/', '/anything'), false)
    assert.equal(remoteRootContains('', '/anything'), false)
  })

  it('does not treat an unrelated path as contained', () => {
    assert.equal(remoteRootContains('/srv/project', '/opt/other'), false)
    assert.equal(remoteRootContains('/srv/project', '/srv'), false)
  })
})
