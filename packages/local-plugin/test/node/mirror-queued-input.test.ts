import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { deliveredQueuedInput } from '../../src/mirror/events.ts'
import { installRemoteSessionQueue } from '../../src/remote/session-queue.ts'
import { FakeSessionController } from '../support/session-queue-fixture.ts'
import { harness, parent } from '../support/mirror-fixture.ts'

/**
 * A queued message lives in the Session log, not in this process.
 *
 * The mirror keeps its pending input as `agent/inbox/spliced` events, which the
 * Host's `inbox` projection folds into the queue the composer's dock renders.
 * Two failures follow if the mirror reads its own arrays instead:
 *
 * - a row queued by an earlier process still renders, while the live queue has
 *   forgotten it — so delete and edit answer `session/queue-item-not-found`, and
 *   no `turn/end` flush ever reads it;
 * - the same row can be a leftover whose prompt is already in the transcript,
 *   and replaying it would deliver a turn the user already ran.
 *
 * These cases drive both halves: a restored row is live for the dock and gets
 * delivered, and a restored row the log already delivered is dropped.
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
/** Ephemeral remote seqs: the open second turn runs from 3. */
const OPEN = [start(2, 3), say(2, 'working', 4)]

/** One queued message, identified the way the queue dock identifies it. */
function queued(id: string, text: string) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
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
    const target = data.target === 'next-step' ? 'next-step' : 'next-turn'
    const list = queues[target]
    const startAt = typeof data.start === 'number' ? data.start : list.length
    const removed = typeof data.removedCount === 'number' ? data.removedCount : 0
    list.splice(startAt, removed, ...(Array.isArray(data.inserted) ? data.inserted : []))
  }
  return queues
}

/**
 * Present the `inbox` projection the running Host would.
 *
 * Without it the inbox falls back to its own arrays, which is the production
 * shape only when a composition has no projection service — the very state this
 * file exists to stop relying on. The state is the two lists directly, as the
 * pinned release's projection defines it.
 */
function provideInboxProjection(test: ReturnType<typeof harness>): void {
  test.ctx.provide('sessionProjections', {
    stateOf: (session: ProjectedSession, key: string) => key === 'inbox' ? projectInbox(session) : undefined,
  } as never)
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Let the fire-and-forget prompt path finish when nothing is expected to arrive. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 60))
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
  readonly local: ProjectedSession & { seq: number; append(type: string, data: unknown): number }
  readonly agent: { readonly inbox: { readonly nextTurn: readonly unknown[] }; send(message: unknown): void }
}

/**
 * Mount one mirror with a live second turn already running.
 *
 * `running` only becomes true when a `turn/start` is *projected*, and the mount
 * seeds history without projecting it — so the open turn is appended by an
 * explicit poll. That is also how a real Session reaches this state: it is
 * already running when the user queues the follow-up.
 */
async function mountedRunning(): Promise<Mounted> {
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
  test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN], true, 5))
  await test.poll(parent.sessionId)
  const agent = test.liveAgents.get(record.localSessionId) as unknown as Mounted['agent']
  assert.ok(agent !== undefined, 'the mirror Agent is registered')
  return { test, sessionId: record.localSessionId, local, agent }
}

/** Restart the plugin over the same Session store, as an app restart does. */
async function restart(test: ReturnType<typeof harness>) {
  await test.service.dispose()
  const second = test.newService()
  await second.start()
  return second
}

describe('queued input a Session log already delivered', () => {
  const spliced = (seq: number, inserted: unknown[], target = 'next-turn') => ({
    seq,
    type: 'agent/inbox/spliced',
    data: { target, start: 0, ...inserted.length === 0 ? { removedCount: 1 } : {}, inserted },
  })
  const replied = (seq: number, id: string, text: string) => ({
    seq,
    type: 'user/message',
    data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })

  it('reports a queued row whose own id came back as a user message', () => {
    const delivered = deliveredQueuedInput([
      spliced(2, [queued('item-1', 'do it')]),
      replied(5, 'item-1', 'do it'),
    ])
    assert.deepEqual([...delivered], ['item-1'])
  })

  it('reports the echo-won race by text and attachment signature', () => {
    // The remote's own `user/message` can arrive before the send resolves, in
    // which case the local node carries the remote id, not the queued one.
    const delivered = deliveredQueuedInput([
      spliced(2, [queued('item-2', 'do it')]),
      replied(5, 'remote-id', 'do it'),
    ])
    assert.deepEqual([...delivered], ['item-2'])
  })

  it('ignores an identical prompt delivered before the row was queued', () => {
    const delivered = deliveredQueuedInput([
      replied(1, 'earlier', 'again'),
      spliced(2, [queued('item-3', 'again')]),
    ])
    assert.deepEqual([...delivered], [])
  })

  it('leaves a different prompt alone', () => {
    const delivered = deliveredQueuedInput([
      spliced(2, [queued('item-4', 'do it')]),
      replied(5, 'other', 'something else'),
    ])
    assert.deepEqual([...delivered], [])
  })

  it('does not report a row the log already removed', () => {
    const delivered = deliveredQueuedInput([
      spliced(2, [queued('item-5', 'do it')]),
      spliced(3, []),
    ])
    assert.deepEqual([...delivered], [])
  })

  it('settles one row per delivery when the same text was queued twice', () => {
    const delivered = deliveredQueuedInput([
      spliced(2, [queued('first', 'same'), queued('second', 'same')]),
      replied(5, 'remote-id', 'same'),
    ])
    assert.deepEqual([...delivered], ['first'])
  })
})

describe('a queue restored from the Session log', () => {
  it('is live for the dock and is delivered once the mirror mounts again', async () => {
    const view = await mountedRunning()
    try {
      view.agent.send(queued('item-restored', 'after the restart'))
      assert.equal(view.agent.inbox.nextTurn.length, 1, 'the follow-up is queued')

      // No turn ends before the restart, so only a queue read from the log can
      // still know about this item afterwards.
      const second = await restart(view.test)
      try {
        await waitFor(
          () => view.test.prompts.length === 1,
          'the restored queue is handed to the remote at mount',
        )
        assert.equal(view.test.prompts[0]?.text, 'after the restart')
        assert.equal(view.test.prompts[0]?.mode, 'queue', 'it is still queued delivery')
        const restored = view.test.liveAgents.get(view.sessionId) as unknown as Mounted['agent']
        assert.equal(restored.inbox.nextTurn.length, 0, 'the queue is empty once delivered')
        // The removal was recorded, so the dock clears instead of leaving the row
        // behind for the next mount to send a second time.
        assert.equal(splices(view.local).at(-1)?.removedCount, 1, 'the dock is told to drop it')
      } finally {
        await second.dispose()
      }
    } finally {
      await view.test.service.dispose()
    }
  })

  it('fulfils an edit or removal on the row the dock renders', async () => {
    const view = await mountedRunning()
    const controller = new FakeSessionController()
    view.test.ctx.provide('sessionController', controller)
    const restore = installRemoteSessionQueue(view.test.ctx, view.test.service)
    try {
      // A row written to the log by anything other than this process — a previous
      // run, or another writer of the same Session — is what the dock shows. The
      // live queue must read the same place, or `updateQueue` answers not-found
      // for a row the user can see.
      view.local.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        inserted: [queued('item-foreign', 'visible but unknown')],
      })
      assert.equal(view.agent.inbox.nextTurn.length, 1, 'the live queue reads the log')

      await controller.updateQueue({
        sessionId: view.sessionId,
        itemId: 'item-foreign',
        action: { kind: 'remove' },
      })
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'the removal reached the queue')
      assert.equal(splices(view.local).at(-1)?.removedCount, 1, 'and is visible to the dock')
    } finally {
      restore()
      await view.test.service.dispose()
    }
  })
})

describe('a queued message whose delivery fails', () => {
  it('stays queued instead of disappearing with the failed send', async () => {
    // The removal splice is recorded before the send, because a send the log
    // cannot mark as delivered leaves a row a later mount delivers a second
    // time. What that order costs is this case: the host refuses the prompt, so
    // nothing was appended to the transcript and nothing reached the remote —
    // and the row holding the only copy of what the user wrote was already gone
    // from the dock.
    const view = await mountedRunning()
    try {
      view.agent.send(queued('item-failed', 'do not lose me'))
      assert.equal(view.agent.inbox.nextTurn.length, 1, 'the follow-up is queued')
      view.test.setFailPrompt(true)

      // The running turn ends, which is what hands the queue to the remote.
      view.test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN, end(2, 5)], true, 6))
      await view.test.poll(parent.sessionId)
      await settle()

      assert.equal(view.test.prompts.length, 0, 'the send failed')
      assert.equal(view.agent.inbox.nextTurn.length, 1, 'the message the user wrote is still queued')
      assert.equal(
        (view.agent.inbox.nextTurn[0] as { id?: unknown }).id,
        'item-failed',
        'and it is the same row, not a copy of it',
      )
      // The dock is told to keep it: one removal and one re-insertion, so a
      // reader folding the log sees the row exactly where it was.
      const folded = projectInbox(view.local)
      assert.deepEqual(folded['next-turn'].map(item => (item as { id?: unknown }).id), ['item-failed'])

      // It is delivered once the host answers again, and only once.
      view.test.setFailPrompt(false)
      view.test.setSnapshot(parent.sessionId, snapshotOf([
        ...HISTORY,
        ...OPEN,
        end(2, 5),
        start(3, 6),
        end(3, 7),
      ], true, 8))
      await view.test.poll(parent.sessionId)
      await waitFor(() => view.test.prompts.length === 1, 'the restored row is delivered once')
      assert.equal(view.test.prompts[0]?.text, 'do not lose me')
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'the queue is empty once delivered')
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })
})

describe('a restored row whose prompt the log already delivered', () => {
  it('is dropped at mount instead of being sent a second time', async () => {
    const view = await mountedRunning()
    try {
      view.agent.send(queued('item-delivered', 'already ran'))
      // The echo-won race: the delivery was recorded under the remote's id, so
      // nothing but text and signature ties it back to the queued row.
      view.local.append('user/message', {
        id: 'remote-echo',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'already ran' }],
      })

      const second = await restart(view.test)
      try {
        await settle()
        assert.deepEqual(view.test.prompts, [], 'an already delivered prompt is not sent again')
        const restored = view.test.liveAgents.get(view.sessionId) as unknown as Mounted['agent']
        assert.equal(restored.inbox.nextTurn.length, 0, 'the leftover row is cleared')
        assert.equal(splices(view.local).at(-1)?.removedCount, 1, 'the dock is told to drop it')
      } finally {
        await second.dispose()
      }
    } finally {
      await view.test.service.dispose()
    }
  })
})
