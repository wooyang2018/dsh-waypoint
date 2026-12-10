import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

/**
 * A goal must survive the replay that a real conversation produces.
 *
 * `@deepseek-ai/dsh-goal` folds goals strictly, and its fold is *one-way*: the
 * first event it cannot place is latched into the projection's `failure`, and
 * from then on every later event returns the same state. The frozen value is a
 * perfectly valid-looking goal, so the failure is invisible — the banner keeps
 * showing the phase it froze at while the host has long since moved on, and every
 * mutation the user then attempts is refused by the host as a stale revision.
 *
 * The log below is the shape a real Session produces, taken from one:
 *
 * ```text
 * seq 22  goal/change   create    roundsStarted 0
 * seq 28  user/message  { kind: 'goal', goalId, revision 1, round 1 }
 * seq 41  goal/change   complete  roundsStarted 1
 * ```
 *
 * `isMirrorNoise` used to drop seq 28 as "a `user/message` whose source is not a
 * human", so the completion arrived declaring `roundsStarted: 1` against a fold
 * that still read `0` and latched
 * `goal complete does not preserve the current counters and timestamps`.
 *
 * Both halves are pinned here: the correct log folds, and the log with the round
 * removed still fails. Without the second case a future filter could start
 * keeping everything and this file would still pass while no longer proving
 * anything about the count.
 */

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

const GOAL_ID = 'goal-cb9b5c31-7e3e-4a69-a541-c8e3557b4fab'
const CREATED_AT = 1_796_825_566_487

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const end = (turn: number, seq: number): RawEvent => ({
  seq,
  type: 'turn/end',
  data: { turn, reason: { kind: 'completed' } },
})
const prompt = (text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { id: `msg-${String(seq)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})

/** One goal mutation, shaped exactly as the goal domain writes it. */
const change = (
  seq: number,
  operation: 'create' | 'complete',
  phase: 'active' | 'complete',
  revision: number,
  roundsStarted: number,
  updatedAt: number,
): RawEvent => ({
  seq,
  type: 'goal/change',
  data: {
    kind: 'goal/change',
    version: 1,
    operation,
    goal: {
      id: GOAL_ID,
      revision,
      objective: '请你打印print',
      phase,
      maxGoalRounds: 256,
    },
    roundsStarted,
    createdAt: CREATED_AT,
    updatedAt,
  },
})

/**
 * The automatic continuation message that carries round N of a goal.
 *
 * This is the event the filter used to drop. Its source is not `user` — it is the
 * goal domain attributing an automatic turn — and that is precisely what the old
 * rule read as "injected context".
 */
const round = (seq: number, roundNumber: number, revision: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: {
    id: `msg-round-${String(roundNumber)}`,
    role: 'user',
    content: [{ type: 'text', text: `<goal_round>\nRound: ${String(roundNumber)}/256\n</goal_round>` }],
    source: { kind: 'goal', goalId: GOAL_ID, revision, round: roundNumber },
  },
})

/** Mount one mirror over `events` and hand back the local Session and its goal fold. */
async function mounted(events: RawEvent[]) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, {
    cursor: events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1,
    live: false,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-12-10T00:00:00.000Z') })),
  })
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the fixture must have a local Session')
  return { test, local }
}

/**
 * Fold the goal ourselves, with the same strict rules the projection uses.
 *
 * The harness composes no `sessionProjections` service, so the projection cannot
 * be read here. Folding the replayed log with the domain's own rules is the
 * stronger assertion anyway: it says what the transcript *means*, independently
 * of whether this deployment registered the unit.
 *
 * @param session - the local log to fold.
 * @returns the goal it describes, and the first failure that stopped it.
 */
function foldGoal(session: { snapshotEvents(): ReadonlyArray<{ readonly type: string; readonly data?: unknown }> }): {
  phase?: string
  roundsStarted: number
  failure: string | null
} {
  let phase: string | undefined
  let revision = 0
  let roundsStarted = 0
  let createdAt: number | undefined
  let updatedAt: number | undefined
  for (const event of session.snapshotEvents()) {
    try {
      if (event.type === 'goal/change') {
        const change = event.data as {
          operation: string
          goal: { revision: number; phase: string }
          roundsStarted: number
          createdAt: number
          updatedAt: number
          cleared?: { revision: number }
          clearedAt?: number
        }
        if (change.operation === 'clear') {
          if (change.cleared === undefined || change.cleared.revision !== revision + 1) {
            throw new Error('goal clear requires the next revision')
          }
          if (change.clearedAt !== undefined && updatedAt !== undefined && change.clearedAt < updatedAt) {
            throw new Error('goal clear timestamp cannot precede the current goal update')
          }
          phase = undefined
          revision = 0
          roundsStarted = 0
          createdAt = undefined
          updatedAt = undefined
          continue
        }
        if (change.operation === 'create') {
          if (change.goal.revision !== 1 || change.roundsStarted !== 0) {
            throw new Error('goal create requires a fresh active revision-one goal with zero rounds')
          }
        } else {
          if (phase === undefined) throw new Error(`goal ${change.operation} requires a current goal`)
          if (change.goal.revision !== revision + 1) {
            throw new Error(`goal ${change.operation} must advance the current goal by one revision`)
          }
          if (createdAt === undefined || updatedAt === undefined) throw new Error('current goal fold lacks updatedAt')
          if (change.createdAt !== createdAt || change.updatedAt < updatedAt
            || change.roundsStarted !== roundsStarted) {
            throw new Error(`goal ${change.operation} does not preserve the current counters and timestamps`)
          }
        }
        phase = change.goal.phase
        revision = change.goal.revision
        roundsStarted = change.roundsStarted
        createdAt = change.createdAt
        updatedAt = change.updatedAt
        continue
      }
      if (event.type !== 'user/message') continue
      const source = (event.data as { source?: { kind?: string; goalId?: string; revision?: number; round?: number } })
        .source
      if (source?.kind !== 'goal') continue
      if (phase !== 'active' || source.round !== roundsStarted + 1 || source.revision !== revision) {
        throw new Error(`goal round is not the next admitted round of the active goal`)
      }
      roundsStarted = source.round
    } catch (error) {
      // `applyGoalProjection` keeps the state it had before the failing event —
      // that is what makes the freeze invisible — so the fold answers with the
      // last value it accepted, not with nothing.
      return { ...phase === undefined ? {} : { phase }, roundsStarted, failure: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ...phase === undefined ? {} : { phase }, roundsStarted, failure: null }
}

describe('a goal that a real conversation produced', () => {
  it('folds create, its round and its completion without latching', async () => {
    const { test, local } = await mounted([
      start(1, 0),
      prompt('请你打印print', 1),
      end(1, 2),
      change(3, 'create', 'active', 1, 0, CREATED_AT),
      start(2, 4),
      round(5, 1, 1),
      end(2, 6),
      change(7, 'complete', 'complete', 2, 1, CREATED_AT + 1),
    ])
    try {
      const state = foldGoal(local)
      assert.equal(state.failure, null, 'the fold never hit an event it could not place')
      assert.equal(state.phase, 'complete', 'the banner follows the host instead of freezing')
      assert.equal(state.roundsStarted, 1, 'the round counter came from the replayed message')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('latches when the round message is missing, which is what the old filter produced', async () => {
    // The same log minus seq 5. This is not a hypothetical: it is exactly what the
    // filter used to hand the fold, and it is why one dropped event froze a
    // Session for good. Asserting the failure here is what makes the first case
    // meaningful — a filter that kept *nothing* would also "never latch".
    const { test, local } = await mounted([
      start(1, 0),
      prompt('请你打印print', 1),
      end(1, 2),
      change(3, 'create', 'active', 1, 0, CREATED_AT),
      start(2, 4),
      end(2, 6),
      change(7, 'complete', 'complete', 2, 1, CREATED_AT + 1),
    ])
    try {
      const state = foldGoal(local)
      assert.match(
        String(state.failure ?? ''),
        /does not preserve the current counters and timestamps/u,
        'the strict fold rejects a completion whose round was never counted',
      )
      assert.equal(state.phase, 'active', 'the frozen banner keeps claiming the goal is running')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the round message in the transcript as a turn trigger', async () => {
    // The fold is not the only consumer: the chat client renders a non-human
    // `user/message` as its own card, so a dropped round also loses a visible
    // turn from the conversation.
    const { test, local } = await mounted([
      start(1, 0),
      prompt('go', 1),
      end(1, 2),
      change(3, 'create', 'active', 1, 0, CREATED_AT),
      start(2, 4),
      round(5, 1, 1),
      end(2, 6),
    ])
    try {
      const sources = local.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .map(event => (event.data as { source?: { kind?: string } }).source?.kind)
      assert.deepEqual(sources, ['user', 'goal'], 'the automatic round is a transcript node of its own')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a latched goal projection', () => {
  it('is reported once and left alone, because an automatic rebuild cannot converge', async () => {
    // The latch is locally observable, so noticing it needs no round trip — but
    // *acting* on it does not belong on a timer. The replacement re-seeds the same
    // host log, so a log that latches latches again there: an automatic rebuild
    // would loop forever against a cause only the host can remove, archiving one
    // Session per tick under a user who never asked.
    //
    // The log is the broken one from above — a completion whose round was dropped.
    // It cannot arise any more, because the filter keeps rounds, but a user's
    // machine still holds logs written by the release that dropped them.
    const test = harness()
    test.foldGoalProjections()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, { cursor: 0, live: false, truncated: false, events: [] })
    await test.service.start()
    const before = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(before !== undefined, 'the fixture mirrors the parent Session')
    try {
      test.setSnapshot(parent.sessionId, {
        cursor: 8,
        live: true,
        truncated: false,
        events: [
          start(1, 0),
          prompt('请你打印print', 1),
          end(1, 2),
          change(3, 'create', 'active', 1, 0, CREATED_AT),
          start(2, 4),
          end(2, 6),
          change(7, 'complete', 'complete', 2, 1, CREATED_AT + 1),
        ].map(event => ({ ...event, time: Date.parse('2026-12-10T00:00:00.000Z') })),
      })
      await test.poll(parent.sessionId)

      // Reported, not acted on.
      assert.deepEqual(
        test.service.takeNotices().map(notice => notice.kind),
        ['mirrorGoalLatched'],
        'a frozen banner is announced, because nothing else would say so',
      )
      const after = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(after !== undefined)
      assert.equal(after.localSessionId, before.localSessionId,
        'and the Session the user is reading is not replaced under them')

      // Further ticks say nothing new: the condition has not changed.
      await test.poll(parent.sessionId)
      assert.deepEqual(test.service.takeNotices(), [], 'one report per latch, not one per tick')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('rebuilds only when a caller explicitly asks', async () => {
    // The recovery still exists; it is simply a request rather than a reflex.
    const test = harness()
    test.foldGoalProjections()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, { cursor: 0, live: false, truncated: false, events: [] })
    await test.service.start()
    const before = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(before !== undefined)
    try {
      test.setSnapshot(parent.sessionId, {
        cursor: 8,
        live: true,
        truncated: false,
        events: [
          start(1, 0),
          prompt('请你打印print', 1),
          end(1, 2),
          change(3, 'create', 'active', 1, 0, CREATED_AT),
          start(2, 4),
          end(2, 6),
          change(7, 'complete', 'complete', 2, 1, CREATED_AT + 1),
        ].map(event => ({ ...event, time: Date.parse('2026-12-10T00:00:00.000Z') })),
      })
      await test.poll(parent.sessionId)

      const report = await test.service.reconcileGoal(before.localSessionId)
      assert.equal(report.outcome, 'rebuilt', 'an explicit request does rebuild')
      assert.notEqual(report.localSessionId, before.localSessionId, 'onto a fresh local Session')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('leaves a healthy mirror alone', async () => {
    // A fold that merely trails the host is caught up by the next replay step and
    // must never be reported as frozen.
    const test = harness()
    test.foldGoalProjections()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, { cursor: 0, live: false, truncated: false, events: [] })
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined)
    try {
      test.setSnapshot(parent.sessionId, {
        cursor: 4,
        live: true,
        truncated: false,
        events: [
          start(1, 0),
          prompt('go', 1),
          end(1, 2),
          change(3, 'create', 'active', 1, 0, CREATED_AT),
        ].map(event => ({ ...event, time: Date.parse('2026-12-10T00:00:00.000Z') })),
      })
      await test.poll(parent.sessionId)

      assert.deepEqual(test.service.takeNotices(), [], 'a healthy fold says nothing')
      const after = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(after !== undefined)
      assert.equal(after.localSessionId, record.localSessionId, 'and keeps the Session the user was reading')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
