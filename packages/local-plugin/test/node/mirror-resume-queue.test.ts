/**
 * rc.1 `Agent.wake()` on a mirrored Session forwards to the owning host.
 *
 * `sessionController.resumeQueue` wakes the local Agent that owns a Session's
 * inbox. For a mirrored Session the inbox lives on the remote host, so the
 * façade's `wake()` must travel to that host's own `resumeQueue` instead of
 * starting any local work; a draft with no remote Session yet has nothing to
 * wake.
 *
 * @module test/mirror-resume-queue
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent } from '../support/mirror-fixture.ts'

const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 40) })

describe('resuming a mirrored Session queue', () => {
  it('forwards wake() to the owning host instead of running locally', async () => {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, { cursor: 1, live: false, truncated: false, events: [] })
    await test.service.start()
    try {
      const record = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
      const agent = test.liveAgents.get(record.localSessionId)
      assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
      assert.equal(typeof (agent as unknown as { wake?: unknown }).wake, 'function', 'rc.1 Agent contract carries wake()')
      ;(agent as unknown as { wake(): void }).wake()
      await settle()
      assert.deepEqual(test.resumedQueues, [parent.sessionId], 'the wake reached the owning host')
      assert.deepEqual(test.prompts, [], 'and inserted no new prompt')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})
