import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'

import { FORKED_SESSION_ID, harness, parent } from '../support/mirror-fixture.ts'

/**
 * A replay must never append an event the transcript already holds.
 *
 * A mirrored Session's log lives in memory only, so `mirrors.json` is the only
 * durable statement about where the mirror had got to — and the replay floor it
 * carries is the only thing between a mount and a second copy of history.
 *
 * Both cases below failed before the fix, and neither announces itself: nothing
 * in the transcript says an event arrived twice. What made it visible at all was
 * a `goal/change` create folded twice, which DSH's strict goal fold answers by
 * latching `failure` for the rest of the Session's life. The local banner then
 * reads "active" forever while the host has long since completed the goal, and
 * every later goal mutation is rejected there as a stale revision. That is why
 * these assertions count events rather than trusting any projection.
 */

type RawEvent = {
  seq: number
  type: string
  data: unknown
  surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number }
  sourceEventSeqs?: readonly number[]
}

/** Build the snapshot the fixture will serve for `parent.sessionId`. */
function snapshotOf(
  events: RawEvent[],
  live = false,
  cursor?: number,
  truncated = false,
) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated,
    events: events.map(event => ({ ...event, time: '2026-11-19T00:00:00.000Z' })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
/** One goal mutation, shaped exactly as the goal domain writes it. */
const goal = (
  seq: number,
  operation: 'create' | 'complete',
  revision: number,
  phase: string,
): RawEvent => ({
  seq,
  type: 'goal/change',
  data: {
    kind: 'goal/change',
    version: 1,
    operation,
    goal: { id: 'goal-test', revision, objective: 'mirror the remote goal', phase, maxGoalRounds: 20 },
    roundsStarted: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + seq,
  },
})

/** A history whose goal is created and then completed. */
const HISTORY: RawEvent[] = [
  start(1, 0),
  say(1, 'hello', 1),
  goal(2, 'create', 1, 'active'),
  goal(3, 'complete', 2, 'complete'),
]

/** A remote `/compact` checkpoint: a `user/message` that replaces a remote span. */
const checkpoint = (seq: number, from: number, to: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: {
    source: { kind: 'compact-checkpoint', compactionId: 'compaction-1', sourceCommandId: 'command-1' },
    content: [{ type: 'text', text: 'Summary of the compacted history' }],
  },
  surfaceOp: { op: 'replace', startSeq: from, endSeq: to },
  sourceEventSeqs: [from, to],
})

/** Ten remote events, enough for a window to slide over. */
const TEN: RawEvent[] = Array.from({ length: 5 }, (_, index) => [
  start(index + 1, index * 2),
  say(index + 1, `m${String(index + 1)}`, index * 2 + 1),
]).flat()

type Fixture = ReturnType<typeof harness>
type SessionRecord = {
  lastSeq: number
  localSeqAtLastSeq?: number
  localSessionId: string
  replayWindow?: Array<[number, number]>
}

/** The persisted mirror state as `mirrors.json` holds it, field for field. */
function persistedState(test: Fixture): { sessions: Record<string, SessionRecord> } {
  return JSON.parse(readFileSync(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
    sessions: Record<string, SessionRecord>
  }
}

/** Mount one mirror over `events`. */
async function mounted(events: RawEvent[] = HISTORY) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(events))
  await test.service.start()
  const ref = Object.keys(persistedState(test).sessions)[0]
  assert.ok(ref !== undefined, 'the remote Session was mirrored')
  const localSessionId = persistedState(test).sessions[ref]!.localSessionId
  const local = test.sessions.get(localSessionId)
  assert.ok(local !== undefined, 'the local mirror Session exists')
  return { test, ref, localSessionId, local }
}

/** The event types of one local log, in order. */
function typesOf(test: Fixture, localSessionId: string): string[] {
  const session = test.sessions.get(localSessionId)
  assert.ok(session !== undefined)
  return session.snapshotEvents().map(event => event.type)
}

describe('a re-attach served a window with nothing to map', () => {
  it('keeps the replay floor instead of replaying the history again', async () => {
    // An empty snapshot is what a cold remote answers with, and what a window
    // made only of headers and noise reduces to. The mapping then proves
    // nothing — which used to be read as proof that `lastSeq` was unjustified,
    // clamping it to 1 so the next poll appended every event a second time.
    const { test, ref, localSessionId } = await mounted()
    const before = typesOf(test, localSessionId)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      await test.service.dispose()

      second = test.newService()
      test.setSnapshot(parent.sessionId, snapshotOf([], false, 4))
      await second.start()
      const reattached = persistedState(test).sessions[ref]
      assert.ok(reattached !== undefined, 'the record survives the re-attach')
      assert.equal(reattached.lastSeq, before.length, 'an empty window does not lower the replay floor')

      // The poll that follows a cold remote: the whole window is served again.
      test.setSnapshot(parent.sessionId, snapshotOf(HISTORY))
      await second.advance(parent.sessionId)

      assert.deepEqual(typesOf(test, localSessionId), before, 'the transcript is replayed once, not twice')
      assert.equal(before.filter(type => type === 'goal/change').length, 2, 'one create and one complete')
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('the replay table a re-attach restores', () => {
  it('places a replayed compaction over the span the record proves', async () => {
    // A re-attach cannot rebuild the remote→local table positionally: the local
    // log carries events the remote never sent, and a sliding window restarts the
    // remote numbering at the window's first event. Translating a replacement's
    // span through such a table replaces the wrong history — here it would delete
    // the ten events the user already read instead of the ten being summarised.
    const { test, localSessionId } = await mounted(TEN)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      await test.service.dispose()

      // The remote grew, so the window this mount is served starts mid-log.
      const served = [...TEN, checkpoint(10, 5, 9)]
      second = test.newService()
      test.setSnapshot(parent.sessionId, snapshotOf(served.slice(5), false, 11, true))
      await second.start()
      await second.advance(parent.sessionId)

      const placed = test.sessions.get(localSessionId)!.snapshotEvents()
        .find(event => (event.data as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint')
      assert.ok(placed !== undefined, 'the checkpoint is placed, not dropped')
      assert.deepEqual(
        placed.surfaceOp,
        { op: 'replace', startSeq: 5, endSeq: 9 },
        'the replacement covers the local nodes for remote seqs 5–9',
      )
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('drops a replacement rather than placing it through a table it cannot verify', async () => {
    // A record that describes a different log is worse than no record: the
    // replacement would delete whatever happens to sit at the seqs it names.
    const { test, ref, localSessionId } = await mounted(TEN)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      await test.service.dispose()

      const path = join(test.stateDir, 'mirrors.json')
      const state = persistedState(test)
      const record = state.sessions[ref]
      assert.ok(record !== undefined && record.replayWindow !== undefined, 'the mount stored a table')
      record.replayWindow = record.replayWindow.map(pair => [pair[0], pair[1] === 0 ? 1 : pair[1] - 1])
      writeFileSync(path, JSON.stringify(state))

      second = test.newService()
      test.setSnapshot(parent.sessionId, snapshotOf([...TEN, checkpoint(10, 5, 9)], false, 11))
      await second.start()
      await second.advance(parent.sessionId)

      const after = test.sessions.get(localSessionId)!.snapshotEvents()
      const placed = after.filter(
        event => (event.data as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint',
      )
      assert.deepEqual(placed, [], 'an unverifiable table places nothing')
      assert.equal(
        after.filter(event => event.type === 'user/message').length,
        5,
        'the messages the checkpoint would have replaced are still there',
      )
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a fork cut that needs the remote numbering', () => {
  it('forwards the boundary the restored table proves', async () => {
    // The client names a boundary in this projection's numbering; the host cuts
    // its own log. A positional table would answer local 7 with remote 9 — the
    // end of the window rather than the event the user pointed at — because the
    // window this mount was served starts at remote seq 5.
    const { test, localSessionId } = await mounted(TEN)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      await test.service.dispose()

      second = test.newService()
      test.setSnapshot(parent.sessionId, snapshotOf(TEN.slice(5), false, 10, true))
      test.setRemote([parent, {
        sessionId: FORKED_SESSION_ID,
        workspaceId: 'remote-workspace',
        cwd: '/srv/project',
        createdAt: '2026-11-19T00:00:00.000Z',
        live: true,
        eventCount: 1,
      }])
      test.setSnapshot(FORKED_SESSION_ID, snapshotOf(TEN.slice(0, 2)))
      await second.start()

      const child = await second.forwardFork(localSessionId, { atSeq: 7 })
      assert.ok(child !== undefined, 'a mirrored Session answers with its local child')
      assert.deepEqual(test.forks, [{ hostId: 'host-test', sessionId: parent.sessionId, atSeq: 7 }])
      assert.notEqual(child.sessionId, localSessionId, 'the answer is the local child, not the parent')
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses the cut rather than forwarding a number from another numbering', async () => {
    // With no table the mirror cannot say which remote event a local seq is, and
    // a forwarded guess lands on an unrelated event or on none. The host is not
    // asked at all.
    const { test, ref, localSessionId } = await mounted(TEN)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      await test.service.dispose()

      const path = join(test.stateDir, 'mirrors.json')
      const state = persistedState(test)
      const record = state.sessions[ref]
      assert.ok(record !== undefined && record.replayWindow !== undefined, 'the mount stored a table')
      record.replayWindow = record.replayWindow.map(pair => [pair[0], pair[1] === 0 ? 1 : pair[1] - 1])
      writeFileSync(path, JSON.stringify(state))

      second = test.newService()
      test.setSnapshot(parent.sessionId, snapshotOf(TEN, false, 10))
      await second.start()

      await assert.rejects(
        async () => await second!.forwardFork(localSessionId, { atSeq: 7 }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'the refusal is a named error')
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /no remote event at or before it/u)
          return true
        },
      )
      assert.deepEqual(test.forks, [], 'nothing is asked of the host')
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a record that lags its own transcript', () => {
  it('moves the replay floor past the content it already holds', async () => {
    // The record is written by `#save()`, which is fail-soft: a lost write leaves
    // `lastSeq` and `localSeqAtLastSeq` behind a transcript that kept growing.
    // Replaying from there appends what the user already reads, and no projection
    // can tell the difference afterwards.
    const { test, ref, localSessionId } = await mounted()
    const before = typesOf(test, localSessionId)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      await test.service.dispose()

      const path = join(test.stateDir, 'mirrors.json')
      const state = persistedState(test)
      for (const entry of Object.values(state.sessions)) {
        entry.lastSeq = 2
        entry.localSeqAtLastSeq = 0
      }
      writeFileSync(path, JSON.stringify(state))

      second = test.newService()
      await second.start()
      const after = typesOf(test, localSessionId)

      assert.equal(
        after.filter(type => type === 'goal/change').length,
        2,
        'the goal create the transcript already holds is not appended again',
      )
      assert.deepEqual(
        after.filter(type => type !== 'plugin:dsh-waypoint/log-gap'),
        before,
        'every node the transcript had is still there, in order',
      )
      assert.ok(
        after.includes('plugin:dsh-waypoint/log-gap'),
        'the range the mirror stops trusting is recorded as a hole',
      )
      const repaired = persistedState(test).sessions[ref]
      assert.ok(repaired !== undefined)
      assert.equal(repaired.lastSeq, 4, 'the floor now covers the content the transcript already holds')
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
