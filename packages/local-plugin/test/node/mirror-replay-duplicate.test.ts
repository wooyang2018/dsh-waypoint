import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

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

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'> & {
  surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number }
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
    events: events.map(event => ({ ...event, time: Date.parse('2026-11-19T00:00:00.000Z') })),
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

/**
 * One title the remote logged without a human naming it.
 *
 * The source matters: a `user` title already stops this machine's title service,
 * so only an automatic one is pinned, and the pin is an append this process made.
 */
const automaticTitle = (seq: number, title: string): RawEvent => ({
  seq,
  type: 'session/title',
  data: { title, messageSeqs: [1], source: { kind: 'fallback' } },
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
}

/** The persisted mirror state as `mirrors.json` holds it, field for field. */
function persistedState(test: Fixture): { sessions: Record<string, SessionRecord> } {
  return JSON.parse(readFileSync(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
    sessions: Record<string, SessionRecord>
  }
}

/**
 * The replay tables as the sidecar holds them.
 *
 * Since the tables moved out of `mirrors.json` (they were the one unbounded
 * part of a file rewritten per event), a case that wants to damage a table does
 * it in `mirror-windows.json` — the file `#load` reads it from.
 */
function persistedWindows(test: Fixture): {
  version: number
  windows: Record<string, Array<[number, number]>>
} {
  return JSON.parse(readFileSync(join(test.stateDir, 'mirror-windows.json'), 'utf8')) as {
    version: number
    windows: Record<string, Array<[number, number]>>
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

      const path = join(test.stateDir, 'mirror-windows.json')
      const stored = persistedWindows(test)
      const table = stored.windows[ref]
      assert.ok(table !== undefined, 'the mount stored a table')
      stored.windows[ref] = table.map(pair => [pair[0], pair[1] === 0 ? 1 : pair[1] - 1])
      writeFileSync(path, JSON.stringify(stored))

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

      const path = join(test.stateDir, 'mirror-windows.json')
      const stored = persistedWindows(test)
      const table = stored.windows[ref]
      assert.ok(table !== undefined, 'the mount stored a table')
      stored.windows[ref] = table.map(pair => [pair[0], pair[1] === 0 ? 1 : pair[1] - 1])
      writeFileSync(path, JSON.stringify(stored))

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

describe('a replay range that keeps growing with the mount', () => {
  /**
   * Re-attach over a sliding window, with `grown` as the snapshot it is served.
   *
   * The window starts mid-log, so the table the record restores can prove remote
   * seqs 5–9 only. Every event above 9 is one this mount placed itself.
   */
  async function reattached(grown: RawEvent[]) {
    const view = await mounted(TEN)
    await view.test.service.dispose()
    const second = view.test.newService()
    view.test.setSnapshot(parent.sessionId, snapshotOf(grown.slice(5), false, (grown.at(-1)?.seq ?? 0) + 1, true))
    view.test.setRemote([parent, {
      sessionId: FORKED_SESSION_ID,
      workspaceId: 'remote-workspace',
      cwd: '/srv/project',
      createdAt: '2026-11-19T00:00:00.000Z',
      live: true,
      eventCount: 1,
    }])
    view.test.setSnapshot(FORKED_SESSION_ID, snapshotOf(TEN.slice(0, 2)))
    await second.start()
    return { ...view, second }
  }

  it('cuts a fork at an event the window did not cover when it was restored', async () => {
    // The restored range ends at remote 9; events 10 and 11 arrived on this
    // mount and are in the table. With the upper end frozen at 9 they fell
    // outside it, so the `below` rule answered "the last remote event this
    // projection had shown" — remote 9 — and the host cut the log one turn
    // earlier than the user pointed at, silently. The event is in the table, so
    // the honest answer is that event.
    const view = await reattached([...TEN, start(6, 10), say(6, 'm6', 11)])
    try {
      const local = view.test.sessions.get(view.localSessionId)
      assert.ok(local !== undefined)
      const newest = local.snapshotEvents().at(-1)
      assert.ok(newest !== undefined, 'the events that arrived on this mount were placed')
      const child = await view.second.forwardFork(view.localSessionId, { atSeq: newest.seq })
      assert.ok(child !== undefined, 'a mirrored Session answers with its local child')
      assert.deepEqual(view.test.forks, [{ hostId: 'host-test', sessionId: parent.sessionId, atSeq: 11 }])
    } finally {
      await view.second.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('refuses a fork below the restored range instead of cutting at its first event', async () => {
    // The other side of the same bound. Remote 0 and 1 are in this log but not
    // in the table the record restored, so their local nodes have no remote
    // counterpart to name; cutting at remote 5 would fork away history the user
    // is looking at while telling nobody.
    const view = await reattached([...TEN, start(6, 10), say(6, 'm6', 11)])
    try {
      await assert.rejects(
        async () => await view.second.forwardFork(view.localSessionId, { atSeq: 0 }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'the refusal is a named error')
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /falls outside the remote range this mount could verify/u)
          return true
        },
      )
      assert.deepEqual(view.test.forks, [], 'nothing is asked of the host')
    } finally {
      await view.second.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('places a replacement that spans events which arrived on this mount', async () => {
    // A remote `/compact` is placed as a replacement over the remote range it
    // summarises. Spanning 10–11 made it reach past the restored window's end,
    // which is the one case that must be dropped — but only because an unproved
    // span cannot be replaced in part. These events were placed by this mount, so
    // the span is proved, and dropping the checkpoint leaves the compacted
    // messages standing beside the summary that replaced them.
    const view = await reattached([...TEN, start(6, 10), say(6, 'm6', 11), checkpoint(12, 10, 11)])
    try {
      const placed = view.test.sessions.get(view.localSessionId)!.snapshotEvents()
        .find(event => (event.data as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint')
      assert.ok(placed !== undefined, 'the checkpoint is placed, not dropped')
      assert.equal((placed.surfaceOp as { op?: string } | undefined)?.op, 'replace')
    } finally {
      await view.second.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('extends the range over an event the live stream delivered', async () => {
    // The live path advances `lastSeq` itself and never re-reads the snapshot, so
    // it is the one that has to report its own coverage. Without that, a mirror
    // that mounted once grows a permanent hole below everything it has shown, and
    // the fork test above would pass here and fail in the field.
    const view = await reattached([...TEN])
    try {
      view.test.pushEvent(parent.sessionId, start(6, 10))
      view.test.pushEvent(parent.sessionId, say(6, 'live text', 11))
      const local = view.test.sessions.get(view.localSessionId)
      assert.ok(local !== undefined)
      const deadline = Date.now() + 2_000
      while (!local.snapshotEvents().some(event => JSON.stringify(event.data).includes('live text'))) {
        assert.ok(Date.now() < deadline, 'the live event reached the mirror')
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const newest = local.snapshotEvents().at(-1)
      assert.ok(newest !== undefined)
      await view.second.forwardFork(view.localSessionId, { atSeq: newest.seq })
      assert.deepEqual(view.test.forks, [{ hostId: 'host-test', sessionId: parent.sessionId, atSeq: 11 }])
    } finally {
      await view.second.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })
})

describe('a truncated window that skips ahead of the record', () => {
  it('drops the replay range the jump left behind', async () => {
    // A mount restores a verified range over the tail it was served, and that range
    // describes the numbering *of that window*. When a later window starts past where
    // the mirror had got to, the events it carries belong to another stretch of the
    // remote log — and a range left in place keeps answering for the old one, because
    // `#remoteBoundaryFor` skips every entry outside it and `#spanInsideWindow` refuses
    // every span that is not wholly inside it. The visible cost is a `/compact`
    // silently dropped (its summary never replaces what it summarised) and a fork cut
    // at the end of the stale range while being answered as success. The gap branch
    // has always realigned the table; the truncated branch only moved `lastSeq`, and
    // these two are the same event in two shapes.
    // Re-attach over a sliding window so the runtime holds a range it did *not* place
    // itself: the same shape `reattached` builds in the case above, restated here
    // because this one needs the service after the mount, not the fixture's helper.
    const view = await mounted(TEN)
    await view.test.service.dispose()
    const second = view.test.newService()
    view.test.setRemote([parent, {
      sessionId: FORKED_SESSION_ID,
      workspaceId: 'remote-workspace',
      cwd: '/srv/project',
      createdAt: '2026-11-19T00:00:00.000Z',
      live: true,
      eventCount: 1,
    }])
    view.test.setSnapshot(FORKED_SESSION_ID, snapshotOf(TEN.slice(0, 2)))
    view.test.setSnapshot(parent.sessionId, snapshotOf(TEN.slice(5), false, 10, true))
    await second.start()
    const { test, localSessionId } = view
    try {
      const local = test.sessions.get(localSessionId)
      assert.ok(local !== undefined)
      const baseline = local.snapshotEvents().length

      // The remote restarted and now serves only its tail: seqs 10–13 are never sent,
      // and the window opens at 14. It stays live, so this is the jump alone rather
      // than the jump plus the cold-remote teardown `#poll` would otherwise run.
      test.setSnapshot(parent.sessionId, snapshotOf([
        start(8, 14),
        say(8, 'm8', 15),
        checkpoint(16, 14, 15),
      ], true, 17, true))
      await second.advance(parent.sessionId)
      assert.ok(
        local.snapshotEvents().slice(baseline).some(event => event.type === 'plugin:dsh-waypoint/log-gap'),
        'the window really was a jump, so the branch under test ran',
      )
      const placed = local.snapshotEvents().slice(baseline)
        .find(event => (event.data as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint')
      assert.ok(
        placed !== undefined,
        'a replacement wholly inside the served window is placed, not dropped by a range the jump made stale',
      )

      // And the same range question on the fork path: the cut this node justifies is
      // remote 16, not the 9 an abandoned range answers with.
      await second.forwardFork(localSessionId, { atSeq: placed.seq })
      assert.deepEqual(
        test.forks,
        [{ hostId: 'host-test', sessionId: parent.sessionId, atSeq: 16 }],
        'the cut names the event the user pointed at, not the end of a range the jump invalidated',
      )
    } finally {
      await second.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a local node the mirror did not write', () => {
  it('is treated as remote content, which is the direction this check has to take', async () => {
    // `#transcriptBeyondRecord` reads the transcript for evidence that the record
    // under-reports. The rule used to be "the whole `plugin:` prefix is ours", so a
    // record written under *another* owner's name read as this side's bookkeeping.
    // That is no longer the rule: a remote host commits records under its own
    // owners' names, and the mirror replays them, so the prefix cannot say which
    // side wrote a node — and the one answer that must never be given is "ours"
    // for a node the host wrote, because that hides the very condition this check
    // exists to detect.
    //
    // So a foreign `plugin:` record above the floor is now read as remote content.
    // When it really was remote, the floor is behind and the repair is correct; when
    // another local plugin wrote one into a mirrored Session's log, the cost is a
    // recorded hole — visible, and a missed detection rather than a silent one. The
    // opposite mistake raises `lastSeq` over events nobody has seen, which is
    // unrecoverable.
    const { test, ref, localSessionId } = await mounted()
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      const local = test.sessions.get(localSessionId)
      assert.ok(local !== undefined)
      // A record another owner committed, above the position the record accounts for.
      local.append('plugin:some-other-plugin/note', { note: 'written under another name' })
      await test.service.dispose()

      const path = join(test.stateDir, 'mirrors.json')
      const state = persistedState(test)
      for (const entry of Object.values(state.sessions)) {
        entry.lastSeq = 4
        entry.localSeqAtLastSeq = 4
      }
      writeFileSync(path, JSON.stringify(state))

      second = test.newService()
      await second.start()
      const after = typesOf(test, localSessionId)

      assert.equal(
        after.filter(type => type === 'plugin:dsh-waypoint/log-gap').length,
        1,
        'a record this side cannot prove it wrote is remote content the record missed, so the range is marked',
      )
      assert.equal(
        persistedState(test).sessions[ref]?.lastSeq,
        4,
        'the floor itself does not move here: the snapshot cursor and lastSeq agree',
      )
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('leaves this mirror\'s own record alone', async () => {
    // The other half of the same rule, and the one that must stay quiet: a
    // `plugin:dsh-waypoint/` record is written on this side by construction, so a
    // node above the floor that is ours proves nothing. Reading it as remote content
    // would raise `lastSeq` over events nobody has seen — the silent loss caused by
    // the check itself.
    const { test, ref, localSessionId } = await mounted()
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      const local = test.sessions.get(localSessionId)
      assert.ok(local !== undefined)
      local.appendRecord('plugin:dsh-waypoint/routing-miss', { operation: 'files.list', path: '/srv/project', base: '/srv/project' })
      await test.service.dispose()

      const path = join(test.stateDir, 'mirrors.json')
      const state = persistedState(test)
      for (const entry of Object.values(state.sessions)) {
        entry.lastSeq = 4
        entry.localSeqAtLastSeq = 4
      }
      writeFileSync(path, JSON.stringify(state))

      second = test.newService()
      await second.start()
      const after = typesOf(test, localSessionId)

      assert.equal(
        after.filter(type => type === 'plugin:dsh-waypoint/log-gap').length,
        0,
        'nothing in the transcript is remote content the record missed, so no floor repair is warranted',
      )
      assert.equal(
        persistedState(test).sessions[ref]?.lastSeq,
        4,
        'the replay floor stays where the record says, instead of being raised over unread events',
      )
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

describe('the title a seed was built from', () => {
  it('is pinned at mount, because a seed announces no events of its own', async () => {
    // The replayed-title pin cannot cover this one: a seed hands DSH a batch of
    // events and emits nothing, so the `session/event` listener that pins every
    // replayed title never runs for the window this mount was built from. Without
    // `#pinSeededTitle` the first user message the user reads drives this
    // machine's own title service again, which is a local write for a
    // conversation the host owns. The two pins are separate entries and this case
    // is the one that fails if only the seeded one is removed.
    const { test, localSessionId } = await mounted([...HISTORY, automaticTitle(4, 'Seeded title')])
    try {
      // A seed writes the title into the local log directly, so the observable
      // fact is the pin's own append: a user-sourced `session/title` carrying the
      // title the seed used.
      assert.deepEqual(test.pinnedTitles, [{
        sessionId: localSessionId,
        title: 'Seeded title',
      }], 'the mount pinned the title it was seeded with')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a title this machine pinned', () => {
  it('is not read as remote content the record lags behind', async () => {
    // Pinning is a local append. The only way to make this machine's title
    // service stand down is to rename the mirrored Session with the title the
    // host already has, and a rename appends a `session/title`. That append
    // lands above `localSeqAtLastSeq` — the record was written before the mount
    // pinned anything — so the next re-attach found a `session/title` it did not
    // believe this side could write, and read it as mirrored content the record
    // does not account for. The floor then jumped to the snapshot cursor, which
    // silently skipped every remote event that arrived while this machine was
    // away, and a `record-behind` hole was recorded for a gap that never existed.
    const history = [...HISTORY, automaticTitle(4, 'Remote fallback title')]
    const { test, localSessionId } = await mounted(history)
    let second: ReturnType<Fixture['newService']> | undefined
    try {
      assert.deepEqual(test.pinnedTitles, [{
        sessionId: localSessionId,
        title: 'Remote fallback title',
      }], 'the mount pinned the title the host logged')
      const before = typesOf(test, localSessionId)
      await test.service.dispose()

      second = test.newService()
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...history,
        start(2, 5),
        say(2, 'after the restart', 6),
      ]))
      await second.start()

      const after = typesOf(test, localSessionId)
      assert.equal(
        after.includes('plugin:dsh-waypoint/log-gap'),
        false,
        'the pin is this machine\'s own append, so there is no hole to record',
      )
      assert.deepEqual(
        after.filter(type => type !== 'session/title'),
        [...before.filter(type => type !== 'session/title'), 'turn/start', 'user/message'],
        'the turn the host added while this machine was away is replayed, not skipped',
      )
      assert.equal(
        after.filter(type => type === 'session/title').length,
        before.filter(type => type === 'session/title').length,
        'a title the log already pins is not pinned again',
      )
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
