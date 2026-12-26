/**
 * A live follower consumes the shared heartbeat source instead of arming its
 * own interval: one subscription per follower, heartbeat frames on every tick
 * with that follower's cursor, and an unsubscribe before the queue closes.
 *
 * @module test/stream-heartbeat
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { followLiveSession } from '../src/stream.ts'
import type { HeartbeatSource } from '../src/heartbeat.ts'

function event(seq: number): SessionEvent {
  return {
    seq,
    type: 'user/message',
    time: Date.parse('2026-12-26T00:00:00.000Z'),
    data: { content: [{ type: 'text', text: `m${String(seq)}` }] },
  } as unknown as SessionEvent
}

function harness(replay: SessionEvent[]) {
  const session = {
    id: 'session-heartbeat',
    seq: replay.length,
    snapshotEvents: (from = 0, to = Number.MAX_SAFE_INTEGER) =>
      replay.filter(item => item.seq >= from && item.seq < to),
  } as unknown as Session
  const ctx = {
    on: () => () => {},
  } as unknown as Context
  const listeners = new Set<() => void>()
  let subscribeCalls = 0
  let unsubscribeCalls = 0
  const heartbeat: HeartbeatSource = {
    subscribe(listener) {
      subscribeCalls += 1
      listeners.add(listener)
      return () => {
        if (!listeners.delete(listener)) return
        unsubscribeCalls += 1
      }
    },
  }
  return {
    ctx,
    session,
    heartbeat,
    listeners,
    stats: () => ({ subscribeCalls, unsubscribeCalls, subscribed: listeners.size }),
    tick: () => { for (const listener of [...listeners]) listener() },
  }
}

describe('a follower\u2019s heartbeat', () => {
  it('comes from the injected source, carries the advanced cursor, and unsubscribes before closing', async () => {
    const setup = harness([event(0), event(1)])
    const controller = new AbortController()
    const iterator = followLiveSession(setup.ctx, setup.session, 0, {
      hostId: 'host-1',
      heartbeat: setup.heartbeat,
      signal: controller.signal,
    })
    const first = await iterator.next()
    assert.equal(first.done, false)
    assert.equal((first.value as { type: string }).type, 'ready')
    assert.deepEqual(setup.stats(), { subscribeCalls: 1, unsubscribeCalls: 0, subscribed: 1 })

    // Drain the replayed suffix so the follower's cursor advances to 2.
    assert.equal(((await iterator.next()).value as { type: string }).type, 'event')
    assert.equal(((await iterator.next()).value as { type: string }).type, 'event')

    const before = Date.now()
    setup.tick()
    const heartbeat = await iterator.next()
    assert.equal(heartbeat.done, false)
    const frame = heartbeat.value as { type: string; cursor: number; time: number }
    assert.equal(frame.type, 'heartbeat')
    assert.equal(frame.cursor, 2, 'the frame names this follower\u2019s next cursor')
    assert.ok(frame.time >= before && frame.time <= Date.now())

    controller.abort()
    const end = await iterator.next()
    assert.equal((end.value as { type: string }).type, 'end')
    const done = await iterator.next()
    assert.equal(done.done, true)
    assert.deepEqual(
      setup.stats(),
      { subscribeCalls: 1, unsubscribeCalls: 1, subscribed: 0 },
      'the follower has unsubscribed before the generator finishes',
    )
    assert.doesNotThrow(() => { setup.tick() }, 'a later tick cannot push into the closed queue')
  })

  it('unsubscribes when the consumer stops early', async () => {
    const setup = harness([])
    const controller = new AbortController()
    const iterator = followLiveSession(setup.ctx, setup.session, 0, {
      hostId: 'host-1',
      heartbeat: setup.heartbeat,
      signal: controller.signal,
    })
    await iterator.next()
    assert.equal(setup.stats().subscribed, 1)
    await iterator.return(undefined)
    assert.deepEqual(setup.stats(), { subscribeCalls: 1, unsubscribeCalls: 1, subscribed: 0 })
  })
})
