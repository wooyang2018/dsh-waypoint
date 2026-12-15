/**
 * Feedback events replayed from the host, folded by the local Session's own
 * feedback projection.
 *
 * DSH's `MessageFeedbackService.currentItems` folds feedback only for events
 * whose `data.sessionId` equals the Session being read. A replayed remote event
 * carries the *remote* Session id, so without the rewrite in `mirror/events.ts`
 * every replayed rating is discarded by the local fold even though the host
 * stored it. These cases replay a `feedback/message-put`, a delete and a
 * `feedback/record` through the fixture and read the local fold's answer.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { mirroredNamespaceFixture } from '../support/mirrored-namespace-fixture.ts'

describe('replayed feedback events', () => {
  it('rewrites a replayed message-put sessionId to the local Session', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const local = f.localSession()
      const before = local.snapshotEvents().length
      f.pushEvent({
        seq: 5,
        type: 'feedback/message-put',
        data: {
          sessionId: 'session-parent',
          item: {
            messageId: 'message-1',
            rating: 'positive',
            note: 'clear',
            version: 'v1',
            createdAt: 1,
            updatedAt: 2,
          },
        },
      })
      await f.poll()
      const events = f.localSession().snapshotEvents().slice(before)
      const put = events.find(event => event.type === 'feedback/message-put')
      assert.ok(put !== undefined, 'the replayed event lands in the local log')
      assert.equal(
        (put.data as { sessionId?: unknown }).sessionId,
        f.localSessionId,
        'the fold matches only the local Session id',
      )
    } finally {
      await f.teardown()
    }
  })

  it('rewrites a replayed message-delete sessionId and leaves feedback/record alone', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const local = f.localSession()
      const before = local.snapshotEvents().length
      f.pushEvent({
        seq: 5,
        type: 'feedback/message-delete',
        data: { sessionId: 'session-parent', messageId: 'message-1' },
      })
      f.pushEvent({
        seq: 6,
        type: 'feedback/record',
        data: { text: 'slow', category: 'service-stability' },
      })
      await f.poll()
      const events = f.localSession().snapshotEvents().slice(before)
      const removed = events.find(event => event.type === 'feedback/message-delete')
      assert.ok(removed !== undefined)
      assert.equal((removed.data as { sessionId?: unknown }).sessionId, f.localSessionId)
      const record = events.find(event => event.type === 'feedback/record')
      assert.ok(record !== undefined)
      assert.deepEqual(record.data, { text: 'slow', category: 'service-stability' })
    } finally {
      await f.teardown()
    }
  })
})
