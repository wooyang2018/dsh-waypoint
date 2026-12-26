import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { JsonValue, RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { DEFAULT_CAPABILITIES, harness, parent } from '../support/mirror-fixture.ts'

/**
 * What a mirrored Session shows as pending, and where that answer comes from.
 *
 * The queue is the remote Agent's inbox. It reaches this side two ways:
 *
 * 1. the owning host's own pending answer, read per poll and after every queue
 *    mutation;
 * 2. the `agent/inbox/spliced` events that host wrote, folded by the `inbox`
 *    projection — the offline answer, and the only one after a restart.
 *
 * What this file used to assert is now gone: that a queued row was a *local* splice
 * this side wrote, that a mount re-drove the flush from it, and that a row whose
 * prompt was already delivered could be recognised and dropped. All three existed
 * because of the local write. With the host owning the queue there is nothing to
 * re-drive and nothing to reconcile, and the interesting questions are about
 * priority, fallback and failure.
 */

/** A remote event as these cases write it. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

/** Snapshot the fixture will serve, in the shape the remote contract uses. */
function snapshotOf(events: RawEvent[], live = false, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-11-27T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const end = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/end', data: { turn } })

/** One complete first turn: the mounted history every case starts from. */
const HISTORY = [start(1, 0), say(1, 'earlier', 1), end(1, 2)]

/** One queued message, identified the way the queue dock identifies it. */
function queued(id: string, text: string) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

/** One splice the host would have written into its own log. */
function spliceEvent(seq: number, inserted: JsonValue[], target = 'next-turn'): RawEvent {
  return {
    seq,
    type: 'agent/inbox/spliced',
    data: { target, start: 0, ...inserted.length === 0 ? { removedCount: 1 } : {}, inserted },
  }
}

interface ProjectedSession {
  snapshotEvents(): Array<{ type: string; data?: unknown }>
}

/** Fold a Session's splices the way DSH's `inbox` projection does. */
function projectInbox(session: ProjectedSession): Record<'next-turn' | 'next-step', unknown[]> {
  const queues: Record<'next-turn' | 'next-step', unknown[]> = { 'next-turn': [], 'next-step': [] }
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'agent/inbox/spliced') continue
    const data = (event.data ?? {}) as { target?: unknown; start?: unknown; removedCount?: unknown; inserted?: unknown[] }
    if (data.target !== 'next-turn' && data.target !== 'next-step') {
      throw new Error('invalid persisted inbox splice: unknown target')
    }
    const target = data.target
    const list = queues[target]
    const startAt = data.start
    const removed = data.removedCount === undefined ? 0 : data.removedCount
    if (!Number.isSafeInteger(startAt) || (startAt as number) < 0 || (startAt as number) > list.length
      || !Number.isSafeInteger(removed) || (removed as number) < 0
      || (startAt as number) + (removed as number) > list.length || !Array.isArray(data.inserted)) {
      throw new Error('invalid persisted inbox splice')
    }
    list.splice(startAt as number, removed as number, ...data.inserted)
    const ids = new Set<string>()
    for (const message of [...queues['next-turn'], ...queues['next-step']]) {
      const id = (message as { id?: unknown }).id
      if (typeof id !== 'string' || ids.has(id)) throw new Error('invalid persisted inbox splice: duplicate message')
      ids.add(id)
    }
  }
  return queues
}

/** Provide the `inbox` projection the running Host would. */
function provideInboxProjection(test: ReturnType<typeof harness>): void {
  test.ctx.provide('sessionProjections', {
    stateOf: (session: ProjectedSession, key: string) => key === 'inbox' ? projectInbox(session) : undefined,
  } as never)
}

/** The splices a dock would fold, newest last. */
function splices(local: ProjectedSession): Array<{ removedCount?: number; inserted?: unknown[] }> {
  return local.snapshotEvents()
    .filter(event => event.type === 'agent/inbox/spliced')
    .map(event => event.data as { removedCount?: number; inserted?: unknown[] })
}

interface Mounted {
  readonly test: ReturnType<typeof harness>
  readonly sessionId: string
  readonly remoteSessionId: string
  readonly local: ProjectedSession
  readonly agent: { readonly inbox: { readonly nextTurn: readonly unknown[]; hasPending: boolean } }
}

/** Mount one mirror whose remote log is the healthy history. */
async function mounted(): Promise<Mounted> {
  const test = harness()
  provideInboxProjection(test)
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(HISTORY, false, 3))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote session was mirrored')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the local mirror session exists')
  const agent = test.liveAgents.get(record.localSessionId) as unknown as Mounted['agent']
  assert.ok(agent !== undefined, 'the mirror Agent is registered')
  return { test, sessionId: record.localSessionId, remoteSessionId: parent.sessionId, local, agent }
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 60))
}

describe('the splices a remote host wrote', () => {
  it('are replayed, so the queue survives a mount that cannot reach the host', async () => {
    // The `inbox` fold is the queue's durable history. Dropping these was what made
    // a mirrored Session's pending input a local invention; replaying them is what
    // lets a disconnected client still answer "three messages are waiting".
    const test = harness()
    provideInboxProjection(test)
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf([
      ...HISTORY,
      spliceEvent(3, [queued('remote-1', 'queued on the host')]),
    ], false, 4))
    // A connected host with the pending route; the replayed splice is the queue
    // this dock reads.
    await test.service.start()
    try {
      test.setHostPhase('disconnected')
      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)
      const local = test.sessions.get(record.localSessionId)
      assert.ok(local !== undefined)
      assert.equal(
        local.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'),
        true,
        'the host\u2019s splice is replayed into this log',
      )
      const agent = test.liveAgents.get(record.localSessionId) as unknown as Mounted['agent']
      assert.deepEqual(
        agent.inbox.nextTurn.map(message => (message as { id?: unknown }).id),
        ['remote-1'],
        'the replayed fold is what the dock reads',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses a connected host that lacks the pending route instead of falling back silently', async () => {
    const test = harness()
    provideInboxProjection(test)
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY], false, 3))
    await test.service.start()
    try {
      test.setCapabilities([
        'health', 'host.info', 'session.list', 'session.snapshot', 'session.follow',
        'session.prompt', 'session.cancel', 'approval.follow', 'approval.answer',
        'question.follow', 'question.answer',
      ])
      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)
      await assert.rejects(
        test.service.forwardPending(record.localSessionId),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'mirror/unsupported')
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.agentOutdated')
          return true
        },
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('are not a transcript node: they are bookkeeping, so nothing renders them', async () => {
    const view = await mounted()
    try {
      view.test.setSnapshot(parent.sessionId, snapshotOf([
        ...HISTORY,
        spliceEvent(3, [queued('remote-2', 'not a bubble')]),
      ], false, 4))
      await view.test.poll(parent.sessionId)
      const projected = projectInbox(view.local)
      assert.deepEqual(projected['next-turn'].map(item => (item as { id?: unknown }).id), ['remote-2'])
      // The message never becomes a transcript bubble; only the fold sees it.
      assert.equal(
        view.local.snapshotEvents().some(event => event.type === 'user/message'
          && (event.data as { id?: unknown }).id === 'remote-2'),
        false,
        'a queued message is not written as history',
      )
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })
})

describe('the host\u2019s own pending answer', () => {
  it('wins over the projection, because it is the queue as the host reads it now', async () => {
    const view = await mounted()
    try {
      // The projection still holds an item the host has since taken.
      view.test.setSnapshot(parent.sessionId, snapshotOf([
        ...HISTORY,
        spliceEvent(3, [queued('stale-1', 'already taken')]),
      ], false, 4))
      await view.test.poll(parent.sessionId)
      view.test.setPending(view.remoteSessionId, { queue: { 'next-turn': [], 'next-step': [] }, plan: { active: false } })
      await view.test.poll(parent.sessionId)
      assert.equal(view.agent.inbox.hasPending, false, 'the live answer displaces the replay')
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('is not asked of a draft, which has no remote Session yet', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as Mounted['agent']
      assert.ok(lazy !== undefined)
      assert.equal(lazy.inbox.nextTurn.length, 0, 'a draft has nothing pending and asks nobody')
      assert.deepEqual(test.queueMutations, [])
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a pending read that fails', () => {
  it('costs freshness, not the follow: the poll loop keeps running', async () => {
    // A pending read is a convenience that makes the dock current. If a host that
    // cannot answer also stopped the mirror, a transient failure would end the
    // Session's live updates — so the failure is logged at debug and nothing else
    // changes: the queue keeps its last known answer, and later snapshots replay.
    const view = await mounted()
    try {
      // A host that answers nothing at all for `pendingState`.
      view.test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.snapshot-pending'))
      view.test.hosts.pendingState = async () => { throw new Error('pending read is down') }
      await view.test.poll(parent.sessionId)
      await settle()

      const runtime = view.test.service.runtimeForLocalSession(view.sessionId)
      assert.ok(runtime !== undefined)
      assert.equal(runtime.lastError, null, 'a pending read failure is not a mirror failure')

      // The mirror kept going: a later snapshot is still replayed.
      view.test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, start(2, 3), say(2, 'later', 4)], true, 5))
      await view.test.poll(parent.sessionId)
      assert.equal(
        view.local.snapshotEvents().some(event => event.type === 'turn/start'),
        true,
        'the poll loop survived the failed read',
      )
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })
})

describe('the pending queue after a restart', () => {
  it('is still the host\u2019s answer, and no local splice is written for it', async () => {
    const view = await mounted()
    try {
      const baseline = splices(view.local).length
      view.test.setPending(view.remoteSessionId, {
        queue: { 'next-turn': [queued('after-restart', 'queued on the host')], 'next-step': [] },
        plan: { active: false },
      })
      await view.test.poll(parent.sessionId)

      assert.deepEqual(
        view.agent.inbox.nextTurn.map(message => (message as { id?: unknown }).id),
        ['after-restart'],
      )
      assert.equal(splices(view.local).length, baseline, 'reading a queue writes nothing')
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })
})

describe('inbox history cut by a truncated seed', () => {
  it('keeps the queue fold valid without the splice whose prefix was trimmed', async () => {
    const test = harness()
    provideInboxProjection(test)
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, {
      cursor: 8,
      live: false,
      truncated: true,
      events: [
        { seq: 3, time: Date.parse('2026-11-27T00:00:00.000Z'), type: 'turn/start', data: { turn: 2 } },
        {
          seq: 4,
          time: Date.parse('2026-11-27T00:00:00.000Z'),
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
        },
        {
          seq: 5,
          time: Date.parse('2026-11-27T00:00:00.000Z'),
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', start: 0, inserted: [queued('after-cut', 'still queued')] },
        },
        { ...end(2, 6), time: Date.parse('2026-11-27T00:00:00.000Z') },
      ],
    })
    await test.service.start()
    try {
      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined, 'the remote session was mirrored')
      const local = test.sessions.get(record.localSessionId)
      assert.ok(local !== undefined, 'the local mirror session exists')
      const seeded = local.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')
      assert.deepEqual(
        seeded.map(event => (event.data as { inserted?: unknown[] }).inserted?.length ?? null),
        [1],
        'only the splice whose queue state this window contains is replayed',
      )
      assert.deepEqual(
        projectInbox(local)['next-turn'].map(item => (item as { id?: unknown }).id),
        ['after-cut'],
        'the seeded queue folds to the state the window can prove',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
