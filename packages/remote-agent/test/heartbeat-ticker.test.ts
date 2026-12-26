/**
 * The shared heartbeat interval: one timer per service, not one per follower.
 *
 * A fake scheduler is injected so these cases can count armed intervals and
 * drive ticks deterministically without swapping process globals or waiting for
 * a real clock.
 *
 * @module test/heartbeat-ticker
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HeartbeatTicker, type HeartbeatScheduler } from '../src/heartbeat.ts'

interface FakeTimer {
  readonly callback: () => void
  readonly intervalMs: number
  active: boolean
  unrefCalls: number
  unref(): void
}

function fakeScheduler(): {
  scheduler: HeartbeatScheduler
  timers: FakeTimer[]
  active(): FakeTimer[]
  tick(): void
} {
  const timers: FakeTimer[] = []
  const scheduler: HeartbeatScheduler = {
    setInterval(callback, intervalMs) {
      const timer: FakeTimer = {
        callback,
        intervalMs,
        active: true,
        unrefCalls: 0,
        unref() { timer.unrefCalls += 1 },
      }
      timers.push(timer)
      return timer
    },
    clearInterval(handle) {
      const timer = handle as FakeTimer
      assert.equal(timer.active, true, 'an armed interval is never cleared twice')
      timer.active = false
    },
  }
  return {
    scheduler,
    timers,
    active: () => timers.filter(timer => timer.active),
    tick() {
      for (const timer of [...timers]) {
        if (timer.active) timer.callback()
      }
    },
  }
}

describe('HeartbeatTicker', () => {
  it('rejects a non-positive or non-finite interval', () => {
    const { scheduler } = fakeScheduler()
    for (const invalid of [0, -1, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => new HeartbeatTicker(invalid, scheduler), RangeError)
    }
  })

  it('arms one unref\u2019d interval for any number of subscribers and broadcasts in order', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(250, fake.scheduler)
    const calls: string[] = []

    assert.equal(fake.timers.length, 0, 'no timer exists before the first subscriber')
    const offA = ticker.subscribe(() => { calls.push('a') })
    assert.equal(fake.timers.length, 1)
    assert.equal(fake.timers[0]?.intervalMs, 250)
    assert.equal(fake.timers[0]?.unrefCalls, 1, 'the shared timer never keeps the process alive')
    const offB = ticker.subscribe(() => { calls.push('b') })
    const offC = ticker.subscribe(() => { calls.push('c') })
    assert.equal(fake.timers.length, 1, 'N subscribers still own one interval')
    assert.equal(fake.active().length, 1)

    fake.tick()
    assert.deepEqual(calls, ['a', 'b', 'c'])
    fake.tick()
    assert.deepEqual(calls, ['a', 'b', 'c', 'a', 'b', 'c'])

    offA()
    offB()
    offC()
  })

  it('unsubscribing removes only that listener and is idempotent', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(100, fake.scheduler)
    const calls: string[] = []
    const offA = ticker.subscribe(() => { calls.push('a') })
    ticker.subscribe(() => { calls.push('b') })

    offA()
    offA()
    fake.tick()
    assert.deepEqual(calls, ['b'], 'a removed once; b still listens')
    assert.equal(fake.active().length, 1, 'the timer remains while a subscriber remains')
  })

  it('clears the interval when the last subscriber leaves and re-arms lazily', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(100, fake.scheduler)
    const calls: string[] = []
    const offA = ticker.subscribe(() => { calls.push('a') })
    const offB = ticker.subscribe(() => { calls.push('b') })
    assert.equal(fake.active().length, 1)

    offA()
    assert.equal(fake.active().length, 1)
    offB()
    assert.equal(fake.active().length, 0, 'the last unsubscribe clears the interval')
    fake.tick()
    assert.equal(calls.length, 0)

    const offC = ticker.subscribe(() => { calls.push('c') })
    assert.equal(fake.timers.length, 2, 'a later subscriber arms a fresh interval')
    assert.equal(fake.active().length, 1)
    fake.tick()
    assert.deepEqual(calls, ['c'])
    offC()
    assert.equal(fake.active().length, 0)
  })

  it('keeps repeated subscriptions of the same function independent', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(100, fake.scheduler)
    let calls = 0
    const listener = () => { calls += 1 }
    const first = ticker.subscribe(listener)
    const second = ticker.subscribe(listener)
    assert.equal(ticker.size, 2)
    assert.equal(fake.timers.length, 1)
    fake.tick()
    assert.equal(calls, 2)
    first()
    fake.tick()
    assert.equal(calls, 3, 'only the first subscription was removed')
    assert.equal(ticker.size, 1)
    second()
    assert.equal(fake.active().length, 0)
  })

  it('dispose clears the interval and makes later subscriptions and stale unsubscribes inert', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(100, fake.scheduler)
    const calls: string[] = []
    const offA = ticker.subscribe(() => { calls.push('a') })
    ticker.subscribe(() => { calls.push('b') })
    assert.equal(fake.active().length, 1)

    ticker.dispose()
    ticker.dispose()
    assert.equal(fake.active().length, 0, 'dispose clears the shared interval')
    assert.equal(ticker.size, 0)
    fake.tick()
    assert.equal(calls.length, 0)

    const late = ticker.subscribe(() => { calls.push('late') })
    assert.equal(fake.timers.length, 1, 'subscribing after dispose starts no timer')
    assert.equal(fake.active().length, 0)
    fake.tick()
    assert.equal(calls.length, 0)
    late()
    offA()
    assert.equal(fake.timers.length, 1)
  })

  it('isolates a throwing callback from every other listener', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(100, fake.scheduler)
    const calls: string[] = []
    ticker.subscribe(() => { calls.push('first') })
    ticker.subscribe(() => { throw new Error('broken follower') })
    ticker.subscribe(() => { calls.push('last') })

    assert.doesNotThrow(() => { fake.tick() })
    assert.deepEqual(calls, ['first', 'last'])
  })

  it('walks the subscribers that existed when the tick began', () => {
    const fake = fakeScheduler()
    const ticker = new HeartbeatTicker(100, fake.scheduler)
    const calls: string[] = []
    let offB: () => void = () => {}
    const offA = ticker.subscribe(() => {
      calls.push('a')
      offB()
      ticker.subscribe(() => { calls.push('c') })
    })
    offB = ticker.subscribe(() => { calls.push('b') })

    fake.tick()
    assert.deepEqual(calls, ['a', 'b'], 'the tick finishes its snapshot; new listeners wait')
    fake.tick()
    assert.deepEqual(calls, ['a', 'b', 'a', 'c'], 'next tick calls the updated set: a and the new c')
    offA()
  })
})
