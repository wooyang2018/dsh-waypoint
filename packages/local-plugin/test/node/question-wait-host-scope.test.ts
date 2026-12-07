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

import type { RemoteSessionSummary, SessionSnapshot } from '@dsh-waypoint/protocol'

import { type Card, openCards, waitFor } from '../support/question-bridge-harness.ts'
import { removalFixture } from '../support/workspace-removal-fixture.ts'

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

  it('names the collision when one host holds the same id for two Sessions', async () => {
    // `expired` and `snapshot` name a question by id alone, so the bridge is only
    // total because one agent process mints each id once (`docs/internals/protocol.md`).
    // This manufactures the state that would break that: one host, two Sessions,
    // one id. The frames cannot say which Session an expiry meant, so the only
    // honest behaviour left is to say so and keep the newest wait.
    const f = await removalFixture()
    const second: RemoteSessionSummary = {
      sessionId: 'remote-session-2',
      workspaceId: f.workspace.workspaceId,
      cwd: f.workspace.path,
      createdAt: '2026-01-01T00:00:01.000Z',
      live: true,
      eventCount: 1,
    }
    f.setCatalog([
      {
        sessionId: 'remote-session',
        workspaceId: f.workspace.workspaceId,
        cwd: f.workspace.path,
        createdAt: '2026-01-01T00:00:00.000Z',
        live: true,
        eventCount: 1,
      },
      second,
    ])
    f.snapshots.set('remote-session-2', {
      hostId: f.host.id,
      sessionId: 'remote-session-2',
      workspaceId: f.workspace.workspaceId,
      cwd: f.workspace.path,
      cursor: 1,
      live: true,
      truncated: false,
      events: [{ seq: 0, type: 'turn/start', time: Date.now(), data: { turn: 1 } }],
    } satisfies SessionSnapshot)

    const opened: Card[] = []
    const off = openCards(f.ctx, opened)
    try {
      await f.service.start()
      const first = f.service.localSessionId(f.host.id, 'remote-session')
      const other = f.service.localSessionId(f.host.id, 'remote-session-2')
      assert.ok(first, 'the first Session is mirrored on that host')
      assert.ok(other, 'the second Session is mirrored on the same host')
      assert.notEqual(first, other, 'the two Sessions are distinct locally')
      f.service.reportVisibleSession(first)
      f.service.reportVisibleSession(other)

      const question = { id: 'shared-question', questions: [{ id: 'q1', question: 'Which one?' }] }
      await f.requestQuestion(f.host.id, { ...question, sessionId: 'remote-session' })
      await waitFor(() => opened.length === 1, 'the first Session opened a card')
      await f.requestQuestion(f.host.id, { ...question, sessionId: 'remote-session-2' })
      await waitFor(() => opened.length === 2, 'the second Session opened its own card for the same id')

      const collisions = f.warnings.filter((args): args is unknown[] =>
        Array.isArray(args) && String(args[0]).includes('both hold question'))
      assert.equal(collisions.length, 1, 'the collision is named exactly once')
      const named = collisions[0]!.map(String).join(' ')
      assert.match(named, /host-a/, 'the warning names the host')
      assert.match(named, /remote-session/, 'and the first Session')
      assert.match(named, /remote-session-2/, 'and the second')

      // What the degradation looks like: the kept wait is the newest, so the
      // expiry closes the second card and the first keeps waiting. Pinned so a
      // future change that widens the key has to come here and say so.
      await f.pushQuestionFrame(f.host.id, {
        type: 'expired',
        id: 'shared-question',
        reason: 'the window closed',
      })
      await waitFor(() => opened[1]!.aborted(), 'the expiry closed the card whose wait was kept')
      assert.equal(opened[0]!.aborted(), false, 'the first card is the documented casualty')
      assert.deepEqual([...f.questionOutcomes], [], 'closing a card never reports an outcome')

      // The survivor is still answerable, which is what keeps the collision from
      // turning into a `cancelled` the model would read as a decision.
      opened[0]!.answer(['first'])
      await waitFor(() => f.questionOutcomes.length === 1, 'the surviving card answers')
      assert.equal(f.questionOutcomes[0]!.outcome.kind, 'answer')
    } finally {
      off()
      await f.close()
    }
  })
})
