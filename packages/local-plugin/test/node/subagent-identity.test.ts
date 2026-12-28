/**
 * Classification of a remote Session summary decides whether it is mirrored,
 * where it is anchored, and whether its shadow is removed as an orphan.
 *
 * @module test/subagent-identity
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isSubagentSummary, mirrorPlacement } from '../../src/mirror/subagent-identity.ts'

describe('subagent mirror placement', () => {
  it('treats origin as the sole subagent fact and ignores a workspace attribution', () => {
    const summary = { origin: 'subagent' as const, parentSession: 'remote-parent', workspaceId: 'remote-workspace' }
    assert.equal(isSubagentSummary(summary), true)
    assert.deepEqual(mirrorPlacement(summary), { kind: 'subagent', parentRemoteSessionId: 'remote-parent' })
  })

  it('refuses a subagent without a usable parent even when it names a workspace', () => {
    for (const parentSession of [undefined, '']) {
      const summary = { origin: 'subagent' as const, parentSession, workspaceId: 'remote-workspace' }
      assert.equal(isSubagentSummary(summary), true)
      assert.deepEqual(mirrorPlacement(summary), { kind: 'none', reason: 'subagent-without-parent' })
    }
  })

  it('places only non-subagent origins by their workspace attribution', () => {
    for (const origin of [undefined, 'side' as const, 'rewind' as const]) {
      const summary = { origin, workspaceId: 'remote-workspace' }
      assert.equal(isSubagentSummary(summary), false)
      assert.deepEqual(mirrorPlacement(summary), { kind: 'top-level', remoteWorkspaceId: 'remote-workspace' })
      assert.deepEqual(mirrorPlacement({ origin, workspaceId: '' }), { kind: 'none', reason: 'unattributed' })
      assert.deepEqual(mirrorPlacement({ origin, workspaceId: null }), { kind: 'none', reason: 'unattributed' })
    }
  })
})
