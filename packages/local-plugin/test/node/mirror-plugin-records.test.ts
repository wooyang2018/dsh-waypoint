/**
 * A remote plugin record has to reach the local log as a *record*, on both paths.
 *
 * DSH reads an experimental plugin record only from an event carrying
 * `ignorable: true` (`pluginRecordOf` in `@deepseek-ai/dsh-session`), and a
 * projection such as `worktree` folds exactly those. Two mirror paths used to
 * lose the record silently, for two different reasons:
 *
 * - the seed path dropped every `plugin:` type, because the role table answered
 *   `local-only` for the whole prefix — true when the only plugin records in a
 *   mirror's log were ours, wrong once a remote host commits its own;
 * - the live path re-appended the event through `Session.append`, whose envelope
 *   has no `ignorable`, so the record was in the log and unreadable.
 *
 * Both produced the same symptom: a permanently empty projection and no error
 * anywhere. So the cases below are deliberately pairs — the same remote log
 * replayed once through a fresh mount and once through the live stream — and the
 * assertion that matters is that the two agree with DSH's own reader.
 *
 * @module dsh-waypoint/test/node/mirror-plugin-records
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { checkSessionLog, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { PluginRecord, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { eventRole, isMirrorLocalAppend, toSeedEvent } from '../../src/mirror/events.ts'
import { harness, parent, REMOTE_EVENT_TIME } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

/**
 * A record the remote host committed for a projection this side never runs.
 *
 * `worktree/created` is a real record an installed `dsh-worktree` writes, and the
 * mirror has no compile-time knowledge of it: the whole point is that the rule is
 * the namespace, not a list of names.
 */
const REMOTE_RECORD_TYPE = 'plugin:worktree/created'
const REMOTE_RECORD_DATA = { worktreeId: 'worktree-1', path: '/srv/project', branch: 'feature' }

/** One of the mirror's own diagnostics, which a host never sends. */
const LOCAL_RECORD_TYPE = 'plugin:dsh-waypoint/log-gap'
const LOCAL_RECORD_DATA = { reason: 'event-skipped', fromSeq: 1, toSeq: 1, eventType: 'tool/call' }

/** One remote event, with `ignorable` when the caller built a record. */
function event(seq: number, type: string, data: unknown, ignorable = false): RawEvent {
  return { seq, type, data: data as RemoteSessionEvent['data'], ...ignorable ? { ignorable: true as const } : {} }
}

/** A snapshot the fixture will serve: the same events a host would report. */
function snapshotOf(events: readonly RawEvent[], live = false) {
  return {
    cursor: (events.at(-1)?.seq ?? -1) + 1,
    live,
    truncated: false,
    events: events.map(item => ({ ...item, time: REMOTE_EVENT_TIME })),
  }
}

/** A short conversation, so the record lands inside a log a client can render. */
function conversation(): RawEvent[] {
  return [
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] }),
    event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

/** The remote log both paths replay: one conversation turn plus the two records. */
function remoteLog(): RawEvent[] {
  const log = conversation()
  return [
    ...log,
    event(3, REMOTE_RECORD_TYPE, REMOTE_RECORD_DATA, true),
    event(4, LOCAL_RECORD_TYPE, LOCAL_RECORD_DATA, true),
  ]
}

/** The `plugin:` records a local log holds, as DSH's own reader sees them. */
function recordsOf(events: readonly RemoteSessionEvent[]): Array<{ type: string, ignorable: unknown, record?: PluginRecord }> {
  return events
    .filter(item => item.type.startsWith('plugin:'))
    .map(item => ({
      type: item.type,
      ignorable: item.ignorable,
      record: pluginRecordOf(item as unknown as SessionEvent),
    }))
}

/** Find the one local Session a fixture mirrored. */
async function mirroredSession(test: ReturnType<typeof harness>, remoteSessionId: string) {
  const state = await test.state()
  const record = Object.values(state.sessions).find(item => item.remoteSessionId === remoteSessionId)
  assert.ok(record !== undefined, `the remote Session ${remoteSessionId} was mirrored`)
  const session = test.sessions.get(record.localSessionId)
  assert.ok(session !== undefined, 'the local mirror Session exists')
  return { record, session }
}

/**
 * The stale `lastSeq` a case damages on purpose.
 *
 * `FakeSession` publishes its log but not its id, so the persisted record is read
 * from the fixture's own state file — the same file the mirror reads on mount.
 * @param test - the fixture.
 * @param localSessionId - the local Session whose record to read.
 * @returns the persisted mirror record, field for field.
 */
function persistedRecord(test: ReturnType<typeof harness>, localSessionId: string): { lastSeq?: number } {
  const state = JSON.parse(readFileSync(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
    sessions: Record<string, { localSessionId: string; lastSeq?: number }>
  }
  const found = Object.values(state.sessions).find(item => item.localSessionId === localSessionId)
  assert.ok(found !== undefined, 'the mirror record exists')
  return found
}

describe('a remote plugin record replayed from a snapshot', () => {
  it('is seeded as a record DSH can read, and our own records are not seeded', async () => {
    // The seed path is where the role table decides: `local-only` is filtered out
    // of the window, `bookkeeping` is replayed. Before the change both records here
    // were `local-only`, so the remote one never reached the local log at all.
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf(remoteLog()))
    try {
      await test.service.start()
      const { session } = await mirroredSession(test, parent.sessionId)

      const records = recordsOf(session.snapshotEvents())
      assert.deepEqual(records.map(item => item.type), [REMOTE_RECORD_TYPE],
        'the remote record is seeded, and the local-only one is not')
      const [seeded] = records
      assert.ok(seeded !== undefined)
      assert.equal(seeded.ignorable, true, 'a seeded record carries the marker that makes it one')
      assert.ok(seeded.record !== undefined, 'DSH reads the seeded event as a plugin record')
      assert.equal(seeded.record.type, REMOTE_RECORD_TYPE, 'the record keeps the type the host wrote')
      assert.deepEqual(seeded.record.data, REMOTE_RECORD_DATA, 'the payload travels unchanged')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
  it('produces a seed event the real Session log validation accepts', async () => {
    // The seed never passes through `appendPluginRecord` — a Session created from a
    // whole log has no record commit in it — so the envelope field alone has to
    // satisfy DSH. `assertSessionEventEnvelope` in `dsh-session` lists `ignorable`
    // among the allowed keys and requires it to be `true` or absent.
    //
    // This used to build a `Session` through the constructor. DSH 0.3 removed both
    // `Session.create` and the store's `create`, and constructing one now needs the
    // `sessionData` service to have written a header to storage first — a dependency
    // this fixture has no reason to carry. `checkSessionLog` is the function that
    // change made public, and it runs exactly the seed invariants the construction
    // path enforces, so the assertion keeps its subject without the scaffolding.
    const seed = toSeedEvent(
      { seq: 7, time: REMOTE_EVENT_TIME, type: REMOTE_RECORD_TYPE, data: REMOTE_RECORD_DATA as never, ignorable: true },
      0,
      new Map([[7, 0]]),
    )
    const checked = checkSessionLog('probe-seed' as SessionId, undefined, [seed], SessionLogOffset(0), 'snapshot')
    const [only] = checked.events
    assert.ok(only !== undefined)
    assert.equal(only.type, REMOTE_RECORD_TYPE)
    assert.equal((only as { ignorable?: unknown }).ignorable, true)
    assert.equal(pluginRecordOf(only)?.type, REMOTE_RECORD_TYPE)
  })
})

describe('a remote plugin record delivered live', () => {
  it('is appended as a record DSH can read', async () => {
    // The live path appends one event at a time, so it could have used
    // `appendPluginRecord` — and rounding it to `Session.append` is what produced a
    // log whose records no reader would open.
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf(conversation(), true))
    try {
      await test.service.start()
      const { session } = await mirroredSession(test, parent.sessionId)
      const next = session.seq
      test.pushEvent(parent.sessionId, {
        seq: next,
        type: REMOTE_RECORD_TYPE,
        data: REMOTE_RECORD_DATA as never,
        ignorable: true,
      })

      const deadline = Date.now() + 2_000
      while (!session.snapshotEvents().some(item => item.type === REMOTE_RECORD_TYPE)) {
        assert.ok(Date.now() < deadline, 'the live record reached the mirror')
        await new Promise(resolve => { setTimeout(resolve, 5) })
      }

      const records = recordsOf(session.snapshotEvents())
      assert.equal(records.length, 1, 'the live path appended exactly one record')
      const [live] = records
      assert.ok(live !== undefined)
      assert.equal(live.ignorable, true, 'a live record carries the marker that makes it one')
      assert.ok(live.record !== undefined, 'DSH reads the live event as a plugin record')
      assert.equal(live.record.type, REMOTE_RECORD_TYPE, 'the record keeps the type the host wrote')
      assert.deepEqual(live.record.data, REMOTE_RECORD_DATA, 'the payload travels unchanged')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('the two replay paths', () => {
  it('leave the same record behind for DSH to fold', async () => {
    // The assertion that was impossible before: whichever way the same remote event
    // arrives, a reader sees the same record. Anything that folds `plugin:` records
    // — `worktree` is the one that exposed this — depends on exactly this.
    const seeded = harness()
    seeded.setRemote([parent])
    seeded.setSnapshot(parent.sessionId, snapshotOf(remoteLog()))
    const live = harness()
    live.setRemote([parent])
    live.setSnapshot(parent.sessionId, snapshotOf(conversation(), true))
    try {
      await seeded.service.start()
      const seededView = await mirroredSession(seeded, parent.sessionId)
      await live.service.start()
      const liveView = await mirroredSession(live, parent.sessionId)
      const next = liveView.session.seq
      live.pushEvent(parent.sessionId, {
        seq: next,
        type: REMOTE_RECORD_TYPE,
        data: REMOTE_RECORD_DATA as never,
        ignorable: true,
      })
      const deadline = Date.now() + 2_000
      while (!liveView.session.snapshotEvents().some(item => item.type === REMOTE_RECORD_TYPE)) {
        assert.ok(Date.now() < deadline, 'the live record reached the mirror')
        await new Promise(resolve => { setTimeout(resolve, 5) })
      }

      const project = (events: readonly RemoteSessionEvent[]) => recordsOf(events)
        .filter(item => item.type === REMOTE_RECORD_TYPE)
        .map(item => ({ type: item.record?.type, data: item.record?.data }))
      assert.deepEqual(project(liveView.session.snapshotEvents()), project(seededView.session.snapshotEvents()),
        'the seeded and the live record are the same record')
      assert.deepEqual(project(liveView.session.snapshotEvents()),
        [{ type: REMOTE_RECORD_TYPE, data: REMOTE_RECORD_DATA }])
    } finally {
      await seeded.service.dispose()
      await seeded.ctx.fiber.dispose()
      await live.service.dispose()
      await live.ctx.fiber.dispose()
    }
  })
})

describe('our own plugin records', () => {
  it('stay local-only, and a remote log carrying one is not treated as remote content', async () => {
    // A host does not send these — but a log that contains one must not be read as
    // remote content. The namespace rule says so in one place now, and the seed
    // filter is what makes it true for a snapshot that (wrongly) carries one.
    assert.equal(eventRole(LOCAL_RECORD_TYPE), 'local-only')
    assert.equal(isMirrorLocalAppend(LOCAL_RECORD_TYPE), true)

    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf([
      ...conversation(),
      event(3, LOCAL_RECORD_TYPE, LOCAL_RECORD_DATA, true),
      event(4, LOCAL_RECORD_TYPE, LOCAL_RECORD_DATA, true),
    ]))
    try {
      await test.service.start()
      const { session } = await mirroredSession(test, parent.sessionId)
      assert.deepEqual(recordsOf(session.snapshotEvents()), [],
        'this side writes its own records; one in the remote log is not replayed as remote content')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('the replay floor a re-attach verifies', () => {
  /** A log with one more turn, so the floor has somewhere to move to. */
  function laterLog(): RawEvent[] {
    return [
      ...conversation(),
      event(3, 'turn/start', { turn: 2 }),
      event(4, 'user/message', { id: 'm2', role: 'user', content: [{ type: 'text', text: 'later' }] }),
      event(5, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ]
  }

  /**
   * Mount, append one record above the recorded floor, then re-attach over a
   * snapshot that grew by a turn.
   *
   * `#transcriptBeyondRecord` is what turns a node above `localSeqAtLastSeq` into
   * either "routine bookkeeping" or "the record lags the transcript". The two
   * answers differ in what the user sees next, so the case asserts the visible
   * consequence rather than the private predicate.
   */
  async function reattachedWith(record: { type: string, data: unknown }) {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf(conversation()))
    await test.service.start()
    const first = await mirroredSession(test, parent.sessionId)
    // A record this side wrote, above the position the persisted record accounts for.
    first.session.appendRecord(record.type, record.data as never)
    await test.service.dispose()

    test.setSnapshot(parent.sessionId, snapshotOf(laterLog()))
    const second = test.newService()
    await second.start()
    return { test, second, session: first.session }
  }

  it('leaves our own record alone', async () => {
    const { test, second, session } = await reattachedWith({ type: LOCAL_RECORD_TYPE, data: LOCAL_RECORD_DATA })
    try {
      const events = session.snapshotEvents()
      assert.deepEqual(
        events.filter(item => item.type === LOCAL_RECORD_TYPE).length,
        1,
        'the record the mirror appended is the only one: no hole was invented for it',
      )
      assert.equal(
        persistedRecord(test, session.id).lastSeq,
        6,
        'the grew-by-one-turn floor is the snapshot cursor',
      )
      assert.ok(
        events.some(item => (item.data as { id?: unknown }).id === 'm2'),
        'the turn that arrived while this machine was away is replayed, not skipped',
      )
    } finally {
      await second.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('detects a foreign record as remote content the record missed', async () => {
    // The direction that matters: a record another owner wrote, sitting above the
    // floor, is evidence that the record under-reports — not the mirror's own
    // bookkeeping. Reading it as ours is the failure that hides the condition this
    // check exists for; the cost here is a logged hole, which a user can see.
    const { test, second, session } = await reattachedWith({ type: REMOTE_RECORD_TYPE, data: REMOTE_RECORD_DATA })
    try {
      const events = session.snapshotEvents()
      const gap = events.filter(item => item.type === LOCAL_RECORD_TYPE)
      assert.equal(gap.length, 1, 'the disagreement is recorded as a hole in the transcript')
      assert.equal((gap[0]?.data as { reason?: unknown }).reason, 'record-behind',
        'the hole says the record was behind, not that an event was skipped')
      assert.equal(
        persistedRecord(test, session.id).lastSeq,
        6,
        'the floor moved past the content the transcript already holds',
      )
      assert.equal(
        events.some(item => (item.data as { id?: unknown }).id === 'm2'),
        false,
        'the replay past the repaired floor is skipped instead of duplicated',
      )
    } finally {
      await second.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
