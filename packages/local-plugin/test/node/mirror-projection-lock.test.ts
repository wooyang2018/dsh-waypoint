/**
 * Two loops project one remote log; the position must move exactly once per event.
 *
 * A mirrored Session is fed from a poll (`#replaySnapshot`) and an SSE stream
 * (`#followStream`). Both decide "this seq is unprojected", await a change-summary
 * fetch and an attachment fetch, then write `lastSeq`. Nothing used to separate
 * those three steps, so the second loop could slip into the await, project the same
 * event, and advance the position — after which the first loop resumed and wrote
 * its stale value back.
 *
 * Both symptoms are silent. The transcript gains a duplicate event, which nothing
 * announces: the reading looks like the remote sent it twice. And `lastSeq` moves
 * backwards, so the next pass re-reads a range it already consumed; with a poison
 * event in it, the same hole is recorded again.
 *
 * `#detectDivergence` cannot see either. Its test is `snapshot.cursor < last`, a
 * question about the *remote* log going backwards; a local position written back to
 * a smaller value looks like progress to it.
 *
 * The assertions below therefore count events and read the persisted position, the
 * same way `mirror-replay-duplicate.test.ts` does — a projection's own bookkeeping
 * is exactly what is under test and cannot be trusted to report on itself.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

/** Build the snapshot the fixture serves for `parent.sessionId`. */
function snapshotOf(events: RawEvent[], live = false) {
  return {
    cursor: events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1,
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-12-07T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

/** One short history: a turn opened and one message in it. */
const HISTORY: RawEvent[] = [start(1, 0), say(1, 'hello', 1)]

type Fixture = ReturnType<typeof harness>

/** The persisted mirror state as `mirrors.json` holds it. */
function persistedState(test: Fixture): {
  sessions: Record<string, { lastSeq: number; localSessionId: string }>
} {
  return JSON.parse(readFileSync(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
    sessions: Record<string, { lastSeq: number; localSessionId: string }>
  }
}

/** The event types of one local log, in order. */
function typesOf(test: Fixture, localSessionId: string): string[] {
  const session = test.sessions.get(localSessionId)
  assert.ok(session !== undefined, 'the local mirror Session exists')
  return session.snapshotEvents().map(event => event.type)
}

describe('concurrent projection of one remote log', () => {
  it('does not project an event twice when two advances overlap', async () => {
    // Two `advance` calls in flight at once is what the poll timer and the SSE
    // stream do naturally: both are scheduled, both find the same lastSeq, both
    // project. Before the projection lock the second one re-appended the same
    // events, and `mirrors.json` ended up at a lower `lastSeq` than the number of
    // events the transcript holds.
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf(HISTORY))
    await test.service.start()
    const ref = Object.keys(persistedState(test).sessions)[0]
    assert.ok(ref !== undefined)
    const localSessionId = persistedState(test).sessions[ref]!.localSessionId
    try {
      // Serve one more event, then ask both paths for it at the same time.
      const grown = [...HISTORY, say(2, 'more', 2)]
      test.setSnapshot(parent.sessionId, snapshotOf(grown))
      await Promise.all([
        test.service.advance(parent.sessionId),
        test.service.advance(parent.sessionId),
      ])

      const types = typesOf(test, localSessionId)
      assert.equal(
        types.filter(type => type === 'user/message').length,
        2,
        'the transcript holds each remote message once, not once per arrival path',
      )
      assert.equal(
        persistedState(test).sessions[ref]!.lastSeq,
        3,
        'the position ends past the newest event, not written back to a stale value',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('serializes steps rather than interleaving them', async () => {
    // The lock has to cover the awaited fetch, not just the append: a projection
    // that released between "decide" and "record" would still interleave. This
    // asserts the observable shape of that — steps run one at a time — through the
    // only public seam that produces more than one step for the same mirror.
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf(HISTORY))
    await test.service.start()
    const ref = Object.keys(persistedState(test).sessions)[0]
    assert.ok(ref !== undefined)
    const localSessionId = persistedState(test).sessions[ref]!.localSessionId
    try {
      const grown = [...HISTORY, say(2, 'a', 2), say(3, 'b', 3)]
      test.setSnapshot(parent.sessionId, snapshotOf(grown))
      // Five overlapping requests: with a lock the result is order-independent,
      // because only the first finds anything to do.
      await Promise.all(Array.from({ length: 5 }, () => test.service.advance(parent.sessionId)))
      const types = typesOf(test, localSessionId)
      assert.deepEqual(
        types,
        ['turn/start', 'user/message', 'user/message', 'user/message'],
        'each remote event is projected exactly once',
      )
      assert.equal(persistedState(test).sessions[ref]!.lastSeq, 4)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
