/**
 * A cold Session means "not observable from here", not "the turn finished".
 *
 * `snapshot.live` reports whether the remote holds an in-memory log for the
 * Session. After a remote restart it is false for every Session — including one
 * whose turn is still running there — so a mirror that treats it as proof the turn
 * ended writes a synthetic `turn/end` the remote never sent. That write is:
 *
 * - irreversible, because the local log is append-only;
 * - indistinguishable from a real one, because it carries the same event type, so
 *   `#restoredMapping`'s pairwise check accepts it and no consistency pass can find
 *   it later;
 * - user-visible as a finished turn: the stop button disappears and the transcript
 *   reads as complete while the remote is still working.
 *
 * The fix keeps the backstop it was protecting (a prompt the remote accepted but
 * never started must not leave `running` true forever) and narrows it: a local end
 * is written only when the mirrored log also shows no open turn.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

/** Build the snapshot the fixture serves for `parent.sessionId`. */
function snapshotOf(events: RawEvent[], live: boolean, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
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
const end = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/end', data: { turn } })

/** A history with turn 1 open: started, one message, never ended. */
const OPEN_TURN: RawEvent[] = [start(1, 0), say(1, 'work in progress', 1)]

/** A history whose turn 1 completed. */
const CLOSED_TURN: RawEvent[] = [...OPEN_TURN, end(1, 2)]

type Fixture = ReturnType<typeof harness>

/**
 * Provide the `turnBoundary` projection the recovery decision reads.
 *
 * The real projection is written by DSH's own agent: `openTurnStartSeq` carries the
 * seq of the `turn/start` that opened a turn, and is explicitly `null` once the turn
 * ends. A fixture that omits `sessionProjections` entirely read as "no open turn" —
 * which is why the first version of this file passed against the broken code.
 *
 * @param test - fixture to enrich.
 * @param open - whether the projected log currently has a turn open.
 */
function provideTurnBoundary(test: Fixture, open: boolean): void {
  test.ctx.provide('sessionProjections', {
    stateOf: (_session: unknown, key: string) =>
      key === 'turnBoundary' ? { openTurnStartSeq: open ? 2 : null } : undefined,
  } as never)
}

/** Mount one mirror over `events` and leave turn 1 open. */
async function mountedRunning(): Promise<{ test: Fixture, localSessionId: string }> {
  const test = harness()
  provideTurnBoundary(test, true)
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf([], false, 0))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote Session was mirrored')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the local mirror Session exists')
  // Seed nothing, then poll the open turn in as live history: `running` only
  // becomes true when a `turn/start` is *projected*, and the mount seeds without
  // projecting.
  test.setSnapshot(parent.sessionId, snapshotOf(OPEN_TURN, true))
  await test.poll(parent.sessionId)
  return { test, localSessionId: record.localSessionId }
}

/** Every `turn/end` the local log holds, in order. */
function turnEnds(test: Fixture, localSessionId: string): number[] {
  const session = test.sessions.get(localSessionId)
  assert.ok(session !== undefined)
  return session.snapshotEvents()
    .filter(event => event.type === 'turn/end')
    .map(event => (event.data as { turn?: number }).turn ?? -1)
}

describe('a cold Session with a turn still open', () => {
  it('does not write a turn/end the remote never sent', async () => {
    const { test, localSessionId } = await mountedRunning()
    try {
      assert.deepEqual(turnEnds(test, localSessionId), [], 'the turn is open, so nothing has ended it')

      // The remote restarted: it now answers with no in-memory log while its
      // sequence is fully caught up. This is exactly the shape that used to be
      // read as "the turn is over".
      test.setSnapshot(parent.sessionId, snapshotOf(OPEN_TURN, false))
      await test.poll(parent.sessionId)

      assert.deepEqual(
        turnEnds(test, localSessionId),
        [],
        'a cold log is not evidence that an open turn ended',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('still closes a turn the log shows as ended', async () => {
    // The backstop this change narrows rather than removes: when the projected log
    // has no open turn, a cold remote really cannot still be running, and leaving
    // `running` true would queue every later prompt forever.
    const test = harness()
    provideTurnBoundary(test, false)
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf([], false, 0))
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(candidate => candidate.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined)
    try {
      test.setSnapshot(parent.sessionId, snapshotOf(CLOSED_TURN, true))
      await test.poll(parent.sessionId)
      // A completed turn projects its own `turn/end`; a later cold poll must not
      // add a second one for the same turn.
      test.setSnapshot(parent.sessionId, snapshotOf(CLOSED_TURN, false))
      await test.poll(parent.sessionId)
      assert.deepEqual(turnEnds(test, record.localSessionId), [1], 'the turn ended exactly once')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
