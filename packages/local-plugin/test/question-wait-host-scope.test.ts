/**
 * Which host a question frame belongs to.
 *
 * A question id belongs to the remote that minted it, not to this process, and two
 * hosts can hold the same one: a Session log copied between machines, or two SSH
 * aliases naming one. Keyed by the id alone, a frame reported by one host reached
 * whichever card was registered last — and the abort path reports `cancelled`
 * unless its own runtime carries that host's marker, so an expiry on one host
 * answered a question the other was still waiting on. To the model that reads as
 * "a human declined this", which is a decision nobody made.
 *
 * The expiry path is covered here rather than in `question-queue.test.ts` because
 * that file pins the queue, and this one needs a card the remote never showed to
 * the queue at all.
 *
 * @module test/question-wait-host-scope
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type Card, openCards, waitFor } from './question-bridge-harness.ts'
import { removalFixture } from './workspace-removal-fixture.ts'

describe('question frames are scoped to one host', () => {
  it('keeps the other host\'s card open when one host expires the same question id', async () => {
    const f = await removalFixture()
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const localA = f.service.localSessionId(f.host.id, 'remote-session')
      const localB = f.service.localSessionId(f.hostB.id, 'remote-session')
      assert.ok(localA, 'host A mirrors the Session')
      assert.ok(localB, 'host B mirrors the Session')
      assert.notEqual(localA, localB, 'each host gets its own local Session')
      f.service.reportVisibleSession(localA)
      f.service.reportVisibleSession(localB)

      const question = {
        id: 'shared-question',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Which one?' }],
      }
      await f.requestQuestion(f.host.id, { ...question })
      await waitFor(() => opened.length === 1, 'the first host opened a card')
      await f.requestQuestion(f.hostB.id, { ...question })
      await waitFor(() => opened.length === 2, 'the second host opened its own card for the same id')

      await f.pushQuestionFrame(f.host.id, {
        type: 'expired',
        id: 'shared-question',
        reason: 'the window closed',
      })
      await waitFor(() => opened[0]!.aborted(), 'the expiry closed the card that belongs to that host')
      assert.deepEqual(
        f.questionOutcomes,
        [],
        'closing a card reports nothing: the remote already dropped the question',
      )
      assert.equal(opened[1]!.aborted(), false, 'the other host\'s card for the same id is untouched')

      opened[1]!.answer(['second-host'])
      await waitFor(() => f.questionOutcomes.length === 1, 'the surviving card still answers its own host')
      assert.deepEqual(f.questionOutcomes, [{
        hostId: f.hostB.id,
        questionId: 'shared-question',
        outcome: { kind: 'answer', answers: [{ id: 'q1', selected: ['second-host'] }] },
      }])
    } finally {
      off()
      await f.close()
    }
  })

  it('closes the card and reports nothing when its own window shuts', async () => {
    const f = await removalFixture()
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const local = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(local, 'the Session is mirrored')
      f.service.reportVisibleSession(local)

      await f.requestQuestion(f.host.id, {
        id: 'only-question',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Continue?' }],
      })
      await waitFor(() => opened.length === 1, 'a card opened')
      await f.pushQuestionFrame(f.host.id, {
        type: 'expired',
        id: 'only-question',
        reason: 'the window closed',
      })
      await waitFor(() => opened[0]!.aborted(), 'the card closed')
      assert.deepEqual(
        f.questionOutcomes,
        [],
        'an expiry is not an answer, so nothing goes back to the remote',
      )
    } finally {
      off()
      await f.close()
    }
  })
})
