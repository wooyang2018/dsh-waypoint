/**
 * Closing the cards a reconnected stream proves are gone.
 *
 * An expiry tombstone covers a window that shut while the bridge was away, but the
 * tombstone map lives in memory and is bounded, so an agent restart clears it and a
 * disconnect longer than its TTL outlives it. The stream then replays neither a
 * `request` nor an `expired` for that question, and the card from the previous
 * stream would wait for an answer nobody will read. The `snapshot` frame that ends
 * every replay is what makes that state visible.
 *
 * The ordering covered last is the reason the frame is separate from `ready`: it is
 * written after the tombstones, so a window that closed while the bridge was away is
 * still closed by its own frame, with the remote's own sentence, and only the silent
 * losses reach the reconciliation.
 *
 * @module test/question-snapshot-reconcile
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type Card, openCards, waitFor } from '../support/question-bridge-harness.ts'
import { deferred, removalFixture } from '../support/workspace-removal-fixture.ts'

/** Record what the mirror logged, so a case can tell the two closing paths apart. */
function captureLogs(
  f: { ctx: { logger: { info: (...args: unknown[]) => void; debug: (...args: unknown[]) => void } } },
): { info: string[]; debug: string[] } {
  const info: string[] = []
  const debug: string[] = []
  const render = (args: unknown[]): string => args.map(value => String(value)).join(' ')
  f.ctx.logger.info = (...args: unknown[]) => { info.push(render(args)) }
  f.ctx.logger.debug = (...args: unknown[]) => { debug.push(render(args)) }
  return { info, debug }
}

describe('a snapshot closes the cards its host no longer holds', () => {
  it('closes a card the remote forgot, without reporting an answer', async () => {
    // A restart empties both the pending table and the tombstones, so the replay
    // carries nothing about this question. Without the snapshot the card would wait
    // for an answer nobody will read.
    const f = await removalFixture()
    const logs = captureLogs(f)
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const local = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(local, 'the Session is mirrored')
      f.service.reportVisibleSession(local)

      await f.requestQuestion(f.host.id, {
        id: 'forgotten',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Still there?' }],
      })
      await waitFor(() => opened.length === 1, 'a card opened')
      await f.pushQuestionFrame(f.host.id, { type: 'snapshot', pending: [] })

      await waitFor(() => opened[0]!.aborted(), 'the snapshot closed the card')
      assert.deepEqual(
        f.questionOutcomes,
        [],
        'a question the remote forgot is not an answer the user gave',
      )
      assert.equal(
        logs.debug.some(line => line.includes('after its replay')),
        true,
        'the silent loss is the path that logged, not the expiry reason',
      )
      assert.equal(
        logs.info.some(line => line.includes('closed on the remote')),
        false,
        'no expiry was reported, so nothing may be logged as one',
      )
    } finally {
      off()
      await f.close()
    }
  })

  it('leaves a card the snapshot still names alone', async () => {
    const f = await removalFixture()
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const local = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(local, 'the Session is mirrored')
      f.service.reportVisibleSession(local)

      await f.requestQuestion(f.host.id, {
        id: 'still-held',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Answer me?' }],
      })
      await waitFor(() => opened.length === 1, 'a card opened')
      await f.pushQuestionFrame(f.host.id, { type: 'snapshot', pending: ['still-held'] })
      await new Promise(done => setImmediate(done))
      assert.equal(opened[0]!.aborted(), false, 'the remote still holds it')

      opened[0]!.answer(['fine'])
      await waitFor(() => f.questionOutcomes.length === 1, 'the card still answers')
      assert.deepEqual(f.questionOutcomes[0]?.outcome, {
        kind: 'answer',
        answers: [{ id: 'q1', selected: ['fine'] }],
      })
    } finally {
      off()
      await f.close()
    }
  })

  it('drops a queued question instead of opening a card the flush would show', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const gate = deferred<void>()
    const snapshotEntered = deferred<void>()
    f.gateSnapshots(gate.promise, () => { snapshotEntered.resolve() })
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      const start = f.service.start()
      await snapshotEntered.promise
      // No runtime yet, so there is no card to publish against and the request
      // waits in the queue the mount would flush.
      await f.requestQuestion(f.host.id, {
        id: 'queued-then-forgotten',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Anyone?' }],
      })
      await f.pushQuestionFrame(f.host.id, { type: 'snapshot', pending: [] })
      gate.resolve()
      await start
      await new Promise(done => setTimeout(done, 40))
      assert.equal(opened.length, 0, 'the flush found nothing to dispatch')
      assert.deepEqual(f.questionOutcomes, [], 'nothing was answered on the user\'s behalf')
    } finally {
      off()
      await f.close()
    }
  })

  it('does not touch another host\'s card', async () => {
    const f = await removalFixture()
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const localA = f.service.localSessionId(f.host.id, 'remote-session')
      const localB = f.service.localSessionId(f.hostB.id, 'remote-session')
      assert.ok(localA, 'host A mirrors the Session')
      assert.ok(localB, 'host B mirrors the Session')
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
      await waitFor(() => opened.length === 2, 'the second host opened its own card')

      await f.pushQuestionFrame(f.host.id, { type: 'snapshot', pending: [] })
      await waitFor(() => opened[0]!.aborted(), 'the snapshot closed its own host\'s card')
      assert.equal(opened[1]!.aborted(), false, 'the other host still holds its card')
      assert.deepEqual(f.questionOutcomes, [], 'no answer was invented for either host')
    } finally {
      off()
      await f.close()
    }
  })

  it('lets an expiry replayed before the snapshot name the reason', async () => {
    // The frame is sent after the tombstones precisely so this ordering survives:
    // the remote's own sentence closes the card, and the reconcile has nothing left
    // to find.
    const f = await removalFixture()
    const logs = captureLogs(f)
    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const local = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(local, 'the Session is mirrored')
      f.service.reportVisibleSession(local)

      await f.requestQuestion(f.host.id, {
        id: 'expired-then-snapshot',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Still there?' }],
      })
      await waitFor(() => opened.length === 1, 'a card opened')
      await f.pushQuestionFrame(f.host.id, {
        type: 'expired',
        id: 'expired-then-snapshot',
        reason: 'the question window closed before it was answered',
      })
      await f.pushQuestionFrame(f.host.id, { type: 'snapshot', pending: [] })
      await waitFor(() => opened[0]!.aborted(), 'the card closed')

      assert.equal(
        logs.info.some(line => line.includes('the question window closed before it was answered')),
        true,
        'the tombstone closed it, with the reason the remote gave',
      )
      assert.equal(
        logs.debug.some(line => line.includes('after its replay')),
        false,
        'the reconcile had nothing left to close',
      )
      assert.deepEqual(f.questionOutcomes, [], 'neither path reports an answer')
    } finally {
      off()
      await f.close()
    }
  })
})
