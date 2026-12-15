/**
 * Wait until a freshly created blank Session is addressable in the browser.
 *
 * Creating a blank on the host and opening it are two different systems.
 * `host/session/blank` answers as soon as the host has announced the Session
 * (`session/created` → `api-session/added` → the browser's Session list), but the
 * answer and that list are two deliveries of two events. `openSession` resolves
 * through `sessions.retain`, which **throws** `sessions.retain: unknown session
 * <id>` for an id the list has not published yet, so a healthy creation raced its
 * own notification and the whole click was reported as a failed creation.
 *
 * The four cases below are the four answers the wait can give: already visible (no
 * wait), visible after a pull, never visible (the budget runs out), and no list at
 * all (this composition has no Session controller).
 *
 * @module test/client/blank-visibility
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { awaitBlankVisible, type SessionListSource } from '../../src/client/blank-visibility.ts'

/** A Session list a case can publish into, and count refreshes on. */
function listSource(initiallyPublished: readonly string[] = []): SessionListSource & {
  readonly refreshes: number
  publish(sessionId: string): void
} {
  const byId: Record<string, unknown> = {}
  for (const id of initiallyPublished) byId[id] = { id }
  const listeners = new Set<() => void>()
  let refreshes = 0
  const source = {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    async refresh() { refreshes += 1 },
    publish(sessionId: string) {
      byId[sessionId] = { id: sessionId }
      for (const listener of listeners) listener()
    },
  }
  return Object.defineProperty(source, 'refreshes', { get: () => refreshes }) as never
}

/** Small enough that a case proves the wait without spending seconds on it. */
const FAST = { attempts: 4, intervalMs: 5 }

describe('waiting for a new blank to become addressable', () => {
  it('answers at once when the list already carries the id', async () => {
    // The common case: the notification arrived before the host's answer. Waiting
    // here would add latency to every new session for no reason.
    const source = listSource(['session-new'])
    assert.equal(await awaitBlankVisible(source, 'session-new', FAST), true)
    assert.equal(source.refreshes, 0, 'nothing to refresh when the list already knows it')
  })

  it('pulls the list rather than only waiting on the push', async () => {
    // A lost `api-session/added` is a real case — a reconnect between the two
    // deliveries — so the wait has to ask the Host as well as listen for the notice.
    const source = listSource()
    setImmediate(() => { source.publish('session-new') })
    assert.equal(await awaitBlankVisible(source, 'session-new', FAST), true)
    assert.equal(source.refreshes > 0, true, 'the pull is what recovers a lost push')
  })

  it('does not shorten the wait when an unrelated Session appears', async () => {
    // A list change for another Session is not evidence about this one. If the wait
    // reused one already-resolved promise, the remaining attempts would fire
    // back-to-back and the budget of seconds would collapse into one tick.
    const source = listSource()
    const budget = { attempts: 3, intervalMs: 200 }
    const originalRefresh = source.refresh.bind(source)
    let scheduled = false
    source.refresh = async () => {
      await originalRefresh()
      if (scheduled) return
      scheduled = true
      // Publish while the first interval is actually running (after the wait
      // subscribed), so this is the case that used to wake it prematurely.
      setTimeout(() => { source.publish('session-other') }, 5)
    }
    const waiting = awaitBlankVisible(source, 'session-new', budget)
    await new Promise<void>(resolve => setTimeout(resolve, 60))
    assert.equal(source.refreshes, 1, 'the first interval is still running; no extra pulls yet')
    source.publish('session-new')
    assert.equal(await waiting, true)
  })

  it('wakes early when the target id is published', async () => {
    // The push path: the id arriving mid-interval resolves the wait at once, not
    // after the full 1 s interval.
    const source = listSource()
    const budget = { attempts: 5, intervalMs: 1_000 }
    const started = Date.now()
    const waiting = awaitBlankVisible(source, 'session-new', budget)
    setTimeout(() => { source.publish('session-new') }, 20)
    assert.equal(await waiting, true)
    assert.ok(Date.now() - started < 500, 'a published id must not wait out the interval')
  })

  it('gives up rather than hanging when the id never appears', async () => {
    const source = listSource()
    assert.equal(await awaitBlankVisible(source, 'session-never', FAST), false)
    assert.equal(source.refreshes, FAST.attempts, 'each attempt asks once')
  })

  it('does not guess when this composition has no Session list', async () => {
    // No `sessions` service means no list to read. Answering `false` is honest: the
    // caller keeps the behaviour it had rather than waiting for something absent.
    assert.equal(await awaitBlankVisible(undefined, 'session-new', FAST), false)
  })
})
