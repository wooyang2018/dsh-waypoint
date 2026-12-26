/**
 * A streamed frame's cursor is the position *after* the event it carries.
 *
 * The follower has two ways to produce an `event` frame: replay the suffix from a
 * snapshot, or forward one arriving live through `session/event`. Both must publish
 * the same meaning, and only one did. The replay path calls `cursor.accept(event)`
 * and then reports `cursor.next`; the live path reported `cursor.next` as it stood
 * *before* the event was accepted, so a live frame named its own event instead of
 * the position after it.
 *
 * A client that uses the cursor to resume — the mirror does exactly that — would
 * then re-request the event it had just received. The duplicate is filtered locally,
 * so nothing breaks loudly; the cost is a wasted round trip per live event and a
 * resume point that quietly disagrees with the replay path for the same log.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

import { followLiveSession } from '../src/stream.ts'

/** One committed event, shaped as the follower reads it. */
function event(seq: number): SessionEvent {
  return {
    seq,
    type: 'user/message',
    time: Date.parse('2026-12-07T00:00:00.000Z'),
    data: { content: [{ type: 'text', text: `m${String(seq)}` }] },
  } as unknown as SessionEvent
}

/**
 * A Session stand-in plus the emitter the follower subscribes to.
 *
 * Only the members the follower touches exist: `id`, `seq`, `snapshotEvents()` and
 * the `session/event` / `session/disposed` channels. `emit` is what a commit does.
 */
function harness(startCursor: number, replay: SessionEvent[] = []): {
  ctx: Context
  session: Session
  emit(event: SessionEvent): void
} {
  const listeners: Array<(owner: Session, item: SessionEvent) => void> = []
  const session = {
    id: 'session-stream',
    // The replay window is `[startCursor, session.seq)`, so the log length is what
    // decides whether anything is replayed at all.
    seq: startCursor + replay.length,
    // The follower asks for a window; honouring it is what makes the replay path
    // reachable at all, and ignoring the arguments would make every case look
    // "already caught up".
    snapshotEvents: (from = 0, to = Number.MAX_SAFE_INTEGER) =>
      replay.filter(item => item.seq >= from && item.seq < to),
  } as unknown as Session
  const ctx = {
    on(name: string, handler: (owner: Session, item: SessionEvent) => void) {
      if (name === 'session/event') listeners.push(handler)
      return () => {}
    },
  } as unknown as Context
  return {
    ctx,
    session,
    emit(item) { for (const listener of listeners) listener(session, item) },
  }
}

/** Collect frames until `wanted` arrives, then abort the follower. */
async function collect(
  setup: ReturnType<typeof harness>,
  startCursor: number,
  wanted: (frame: { type: string }) => boolean,
  drive: () => void,
): Promise<Array<{ type: string, cursor: number, event?: { seq: number } }>> {
  const controller = new AbortController()
  const frames: Array<{ type: string, cursor: number, event?: { seq: number } }> = []
  const iterator = followLiveSession(setup.ctx, setup.session, startCursor, {
    hostId: 'host-1',
    // This file is about event cursors; the shared ticker is exercised on its own.
    heartbeat: { subscribe: () => () => {} },
    signal: controller.signal,
  })
  drive()
  try {
    for (;;) {
      const next = await Promise.race([
        iterator.next(),
        new Promise<{ done: true }>(resolve => { setTimeout(() => resolve({ done: true }), 50) }),
      ])
      if ('done' in next && next.done === true) break
      const frame = (next as { value: { type: string, cursor: number, event?: { seq: number } } }).value
      frames.push(frame)
      if (wanted(frame)) break
    }
  } finally {
    controller.abort()
  }
  return frames
}

describe('a live event frame', () => {
  it('names the position after the event, like the replay path does', async () => {
    const setup = harness(3)
    const frames = await collect(
      setup,
      3,
      frame => frame.type === 'event',
      () => { setTimeout(() => setup.emit(event(3)), 5) },
    )
    const live = frames.find(frame => frame.type === 'event')
    assert.ok(live !== undefined, 'the live event was forwarded')
    assert.equal(live.event?.seq, 3, 'it carries the event')
    assert.equal(
      live.cursor,
      4,
      'and its cursor is the position after it (seq + 1), not the event\'s own seq',
    )
  })

  it('agrees with a replayed frame for the same event', async () => {
    // The comparison that makes the claim meaningful: the same log position, reached
    // two ways, must publish the same cursor. Before the fix these differed by one
    // and nothing compared them.
    const replayed = await collect(harness(0, [event(0)]), 0, frame => frame.type === 'event', () => {})
    const replayFrame = replayed.find(frame => frame.type === 'event')
    assert.ok(replayFrame !== undefined, 'the replay produced the event')
    assert.equal(replayFrame.cursor, 1, 'a replayed frame names the position after the event')

    // Same starting position, same event, different path.
    const liveSetup = harness(0)
    const liveFrames = await collect(
      liveSetup,
      0,
      frame => frame.type === 'event',
      () => { setTimeout(() => liveSetup.emit(event(0)), 5) },
    )
    const liveFrame = liveFrames.find(frame => frame.type === 'event')
    assert.ok(liveFrame !== undefined, 'the live path produced the event')
    assert.equal(
      liveFrame.cursor,
      replayFrame.cursor,
      'the same event at the same start must publish the same cursor on both paths',
    )
  })

  it('does not renumber a duplicate the cursor already passed', async () => {
    // A duplicate is filtered at enqueue, so no frame is emitted for it. This pins
    // that the fix did not turn the filter into a re-delivery.
    const setup = harness(5)
    const frames = await collect(
      setup,
      5,
      frame => frame.type === 'event',
      () => {
        setTimeout(() => setup.emit(event(3)), 5)
        setTimeout(() => setup.emit(event(5)), 10)
      },
    )
    const events = frames.filter(frame => frame.type === 'event')
    assert.equal(events.length, 1, 'only the unprojected event is forwarded')
    assert.equal(events[0]?.event?.seq, 5)
    assert.equal(events[0]?.cursor, 6)
  })
})
