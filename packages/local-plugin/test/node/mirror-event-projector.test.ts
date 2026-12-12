/**
 * The projection tables and the lock that lets one writer at a time touch them.
 *
 * Two things here are easy to break in a way nothing would notice:
 *
 * - `ProjectionLock` has to *serialize*, and it has to recover from a step that
 *   throws. A tail rebuilt from only the fulfilled branch would wedge every later
 *   caller behind a promise that never settles — the mirror would stop following
 *   and the only symptom would be a transcript that stopped growing.
 * - `advance` is now the single place `lastSeq` moves for a projected event, so its
 *   three effects have to travel together: the mapping entry, the proved range, and
 *   the persisted position. Splitting them is how the two arrival paths diverged in
 *   the first place.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  adoptSnapshotSequence,
  extendReplayWindow,
  markPlaced,
  spanInsideWindow,
  ProjectionTables,
} from '../../src/mirror/event-projector.ts'
import { ProjectionLock } from '../../src/mirror/projection-lock.ts'
import type { MirrorRuntime } from '../../src/mirror/types.ts'

/** The smallest runtime the projection helpers read. */
function runtime(overrides: Partial<MirrorRuntime> = {}): MirrorRuntime {
  const record = { hostId: 'h', remoteSessionId: 'r', localSessionId: 'l', lastSeq: 0 } as never
  return {
    record,
    session: { seq: 0, snapshotEvents: () => [] } as never,
    agent: {} as never,
    timer: undefined,
    stream: undefined,
    assistant: undefined,
    remoteToLocalSeq: new Map<number, number>(),
    skippedRemoteSeqs: new Set<number>(),
    pendingAssistantEnds: new Map(),
    assistantAttempt: undefined,
    durableAssistantSteps: new Set(),
    latestTurn: 0,
    awaitingTurn: null,
    applyingRemote: false,
    running: false,
    stopped: false,
    lastError: null,
    pollFailures: 0,
    notFoundStreak: 0,
    pendingUsers: [],
    waiters: [],
    ...overrides,
  } as unknown as MirrorRuntime
}

describe('ProjectionLock', () => {
  it('runs steps one at a time, in arrival order', async () => {
    const lock = new ProjectionLock()
    const order: string[] = []
    /** One step that yields to the event loop while holding the lock. */
    const step = (name: string): Promise<void> => lock.run(async () => {
      order.push(`${name}:in`)
      await new Promise(resolve => setTimeout(resolve, 5))
      order.push(`${name}:out`)
    })
    await Promise.all([step('a'), step('b'), step('c')])
    // Without serialization the `:in` entries would all precede the `:out`s.
    assert.deepEqual(order, ['a:in', 'a:out', 'b:in', 'b:out', 'c:in', 'c:out'])
  })

  it('does not wedge the chain when a step throws', async () => {
    const lock = new ProjectionLock()
    await assert.rejects(lock.run(async () => { throw new Error('projection failed') }), /projection failed/u)
    // The mirror keeps following: the next step still runs.
    const result = await lock.run(async () => 'ran')
    assert.equal(result, 'ran')
  })

  it('returns what the step returned', async () => {
    const lock = new ProjectionLock()
    assert.equal(await lock.run(async () => 42), 42)
  })
})

describe('ProjectionTables', () => {
  it('advance moves the mapping, the range and the position together', () => {
    const tables = new ProjectionTables()
    const rt = runtime({ session: { seq: 7, snapshotEvents: () => [] } as never })
    rt.replayWindow = { first: 0, last: 0 }

    tables.advance(rt, 1, 7, true)

    assert.equal(rt.remoteToLocalSeq.get(1), 7, 'the mapping entry is recorded')
    assert.deepEqual(rt.replayWindow, { first: 0, last: 1 }, 'a contiguous step extends the proved range')
    assert.equal((rt.record as { lastSeq: number }).lastSeq, 2, 'the position moves past the event')
    assert.equal((rt.record as { localSeqAtLastSeq?: number }).localSeqAtLastSeq, 7)
  })

  it('advance does not invent a mapping entry the caller did not claim', () => {
    // An event that produced no node — filtered as noise — still advances the
    // position, but must not claim a node it never placed.
    const tables = new ProjectionTables()
    const rt = runtime()
    tables.advance(rt, 3, undefined, false)
    assert.equal(rt.remoteToLocalSeq.size, 0)
    assert.equal((rt.record as { lastSeq: number }).lastSeq, 4)
  })

  it('adopt drops what the gap invalidated and resets the proved range', () => {
    const tables = new ProjectionTables()
    const rt = runtime()
    rt.remoteToLocalSeq.set(1, 10)
    rt.remoteToLocalSeq.set(5, 20)
    rt.skippedRemoteSeqs.add(1)
    rt.replayWindow = { first: 1, last: 5 }

    tables.adopt(rt, 5)

    assert.deepEqual([...rt.remoteToLocalSeq.keys()], [1], 'entries at or past the gap are dropped')
    // Only seqs at or past the gap are dropped; seq 1 is below it and stays.
    assert.deepEqual([...rt.skippedRemoteSeqs], [1], 'skip entries below the gap survive')
    assert.equal(rt.replayWindow, undefined, 'nothing above the gap was proved by this mount')
    assert.equal((rt.record as { lastSeq: number }).lastSeq, 5)
  })
})

describe('projection predicates', () => {
  it('extends the range only by a contiguous step', () => {
    const rt = runtime()
    rt.replayWindow = { first: 3, last: 5 }
    assert.equal(extendReplayWindow(rt, 6), true)
    assert.deepEqual(rt.replayWindow, { first: 3, last: 6 })
    // A gap must not start claiming the events it skipped over.
    assert.equal(extendReplayWindow(rt, 9), false)
    assert.deepEqual(rt.replayWindow, { first: 3, last: 6 })
  })

  it('treats a replacement span outside the restored window as unplaceable', () => {
    const rt = runtime()
    rt.replayWindow = { first: 10, last: 20 }
    const withSpan = (startSeq: number, endSeq: number) =>
      ({ seq: 21, type: 'user/message', data: {}, surfaceOp: { op: 'replace', startSeq, endSeq } }) as never
    assert.equal(spanInsideWindow(rt, withSpan(12, 18)), true)
    assert.equal(spanInsideWindow(rt, withSpan(8, 18)), false, 'a span reaching before the window is refused')
    assert.equal(spanInsideWindow(rt, withSpan(12, 22)), false, 'and one reaching past the end')
    // Without a restored window there is nothing to prove against, so anything goes.
    rt.replayWindow = undefined
    assert.equal(spanInsideWindow(rt, withSpan(0, 999)), true)
  })

  it('records the local position without touching the remote one', () => {
    const record: { localSeqAtLastSeq?: number; lastSeq?: number } = { lastSeq: 40 }
    markPlaced(record, { seq: 12 })
    assert.equal(record.localSeqAtLastSeq, 12)
    assert.equal(record.lastSeq, 40, 'the remote position is not this function\'s business')
  })
})

describe('adopting a snapshot sequence', () => {
  it('drops waiting assistant ends above the new position', () => {
    // The frame is keyed by the remote seq it waits for, and the loop this sits in
    // is the one place that says "nothing above this seq was proved here". Leaving
    // an entry behind lets a later re-adoption of that number emit an `end` for a
    // turn that already finished — a stale fact, not merely a leaked map entry.
    const rt = runtime({
      remoteToLocalSeq: new Map([[3, 10], [7, 11]]),
      pendingAssistantEnds: new Map([
        [4, { type: 'end', index: 0 } as never],
        [9, { type: 'end', index: 1 } as never],
      ]),
    })
    adoptSnapshotSequence(rt, 5)
    assert.deepEqual([...rt.pendingAssistantEnds.keys()], [4], 'only the entry below the new position survives')
    assert.deepEqual([...rt.remoteToLocalSeq.keys()], [3], 'the mapping is pruned by the same rule')
  })

  it('keeps a waiting end that the new position still covers', () => {
    const rt = runtime({ pendingAssistantEnds: new Map([[2, { type: 'end', index: 0 } as never]]) })
    adoptSnapshotSequence(rt, 9)
    assert.equal(rt.pendingAssistantEnds.size, 1)
  })
})
