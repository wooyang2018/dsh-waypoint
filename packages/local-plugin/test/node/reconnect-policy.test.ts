/**
 * The reconnect budget, exercised as a decision rather than a timer.
 *
 * These cases are the ones the old rule got wrong, written down so that a future
 * change to the numbers has to argue with them first. The failure they encode is
 * specific and measured: three attempts at 1 s / 2 s / 4 s is about seven seconds
 * of backoff, and a remote `dsh web` that has just been restarted needs around ten
 * seconds before it writes a state file — so a host coming back from a reboot gave
 * up while the process it was waiting for was still booting.
 *
 * @module test/reconnect-policy
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decideReconnect, isAwaitingReconnect } from '../../src/reconnect-policy.ts'

/** The shipped defaults, restated so a change to either one fails here. */
const DEFAULTS = { windowMs: 120_000, attemptLimit: 0, maxDelayMs: 30_000 } as const

describe('reconnect policy', () => {
  it('keeps trying well past the seven seconds the attempt budget allowed', () => {
    // The tenth attempt is still inside a two-minute window, and its backoff has
    // levelled off at the ceiling rather than growing without bound.
    const decision = decideReconnect({ ...DEFAULTS, now: 10_000, since: 0, attempt: 9 })
    assert.equal(decision.kind, 'retry')
    assert.equal(decision.kind === 'retry' ? decision.delayMs : 0, 30_000)
  })

  it('backs off exponentially until the ceiling, then holds', () => {
    const delays = [0, 1, 2, 3, 4, 5, 6].map(attempt => {
      const decision = decideReconnect({ ...DEFAULTS, now: 0, since: 0, attempt })
      assert.equal(decision.kind, 'retry')
      return decision.kind === 'retry' ? decision.delayMs : 0
    })
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
  })

  it('gives up once the window is spent, and reports how long it tried', () => {
    const decision = decideReconnect({ ...DEFAULTS, now: 130_000, since: 0, attempt: 4 })
    assert.equal(decision.kind, 'waiting')
    assert.equal(decision.kind === 'waiting' ? decision.spentMs : 0, 130_000)
  })

  it('measures the window from the segment start, so flaps do not accumulate', () => {
    // A host that has been flapping for exactly the window is spent; one that was
    // healthy half an hour ago and has been down for ten seconds is not. The
    // difference is which instant `since` names, and it is the whole reason the
    // budget stopped counting attempts.
    const flaps = decideReconnect({ ...DEFAULTS, now: 1_000_000, since: 1_000_000 - 5_000, attempt: 12 })
    assert.equal(flaps.kind, 'retry', 'twelve attempts in five seconds is a flapping host, not a spent budget')
    const spent = decideReconnect({ ...DEFAULTS, now: 1_000_000, since: 1_000_000 - 200_000, attempt: 1 })
    assert.equal(spent.kind, 'waiting')
  })

  it('retries forever when the window is zero', () => {
    // `reconnectWindowMs: 0` is the documented "never stop" setting, and it must
    // not be confused with "no attempts": the attempt cap is separate.
    const decision = decideReconnect({ ...DEFAULTS, windowMs: 0, now: 10 * 24 * 3_600_000, since: 0, attempt: 40 })
    assert.equal(decision.kind, 'retry')
  })

  it('still honours an attempt cap when a profile asks for one', () => {
    // Kept for a profile that relied on the old key. It can only shorten the
    // window, never extend it, which is why the two are checked together.
    const capped = decideReconnect({ ...DEFAULTS, windowMs: 0, attemptLimit: 3, now: 0, since: 0, attempt: 3 })
    assert.equal(capped.kind, 'waiting')
    const underCap = decideReconnect({ ...DEFAULTS, windowMs: 0, attemptLimit: 3, now: 0, since: 0, attempt: 2 })
    assert.equal(underCap.kind, 'retry')
  })

  it('numbers the attempt it is about to make, not the one already spent', () => {
    // The card shows "auto-retry #N", and N has to be the attempt the countdown is
    // for. Off-by-one here reads as a retry that never happened.
    const first = decideReconnect({ ...DEFAULTS, now: 0, since: 0, attempt: 0 })
    assert.equal(first.attempt, 1)
    const second = decideReconnect({ ...DEFAULTS, now: 0, since: 0, attempt: 1 })
    assert.equal(second.attempt, 2)
  })

  it('cannot overflow the backoff exponent', () => {
    // `2 ** 900` is `Infinity`, and a card stuck on "retrying in Infinitys" is
    // worse than one that gave up. The ceiling clamps it long before that.
    const decision = decideReconnect({ ...DEFAULTS, windowMs: 0, now: 0, since: 0, attempt: 900 })
    assert.equal(decision.kind === 'retry' ? decision.delayMs : Infinity, 30_000)
  })
})

describe('isAwaitingReconnect', () => {
  it('waits while a tunnel exit has an attempt scheduled', () => {
    // The tunnel-exit record is `phase: 'error'` carrying `detail: 'reconnecting'`.
    // Answering `host/not-connected` there is the defect: a host up for hours reported
    // as gone in the middle of a run, with the reconnect already in flight.
    assert.equal(isAwaitingReconnect('error', 'reconnecting'), true)
    assert.equal(isAwaitingReconnect('connecting', 'reconnecting'), true)
    assert.equal(isAwaitingReconnect('connecting', null), true)
  })

  it('does not wait when nothing is coming', () => {
    // `disconnected` is a person's decision: waiting would answer it slowly instead of
    // honestly. `idle` never started, and a bare `error` has no attempt behind it.
    assert.equal(isAwaitingReconnect('disconnected', null), false)
    assert.equal(isAwaitingReconnect('idle', null), false)
    assert.equal(isAwaitingReconnect('error', null), false)
    assert.equal(isAwaitingReconnect('error', 'preparing'), false)
  })

  it('treats a connected host as ready rather than as something to wait for', () => {
    // Callers use this to decide whether to enter the wait at all; answering true for
    // a live host is what lets one predicate cover both branches.
    assert.equal(isAwaitingReconnect('connected', null), true)
  })
})
