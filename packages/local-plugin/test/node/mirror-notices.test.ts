/**
 * The mirror's clock is injectable, and injecting it must not rewrite what is
 * persisted.
 *
 * Cooldowns and TTLs used `Date.now()` inline, so the only way to test one was to
 * wait for it: a five-minute archived-notice window and a sixty-second notice
 * lifetime are not observably testable in a unit test otherwise. The clock is now
 * a constructor input — but the record timestamps written to `mirrors.json` keep
 * reading the real clock, because a test that moves time must not rewrite the
 * state file with dates from 1970 and break every ordering assertion that reads
 * it.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { SYSTEM_CLOCK, type MirrorClock } from '../../src/mirror/service.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'
import { removalFixture } from '../support/workspace-removal-fixture.ts'

/** The system clock with `now` replaced by a value a test can move. */
function clockAt(time: { value: number }): MirrorClock {
  return { ...SYSTEM_CLOCK, now: () => time.value }
}

describe('injected clock', () => {
  it('drives the visible-Session freshness window instead of the wall clock', async () => {
    const time = { value: 1_000_000 }
    const test = harness(clockAt(time))
    try {
      test.service.reportVisibleSession('local-1')
      assert.equal(test.service.isSessionVisible('local-1'), true)
      time.value += 5_000
      assert.equal(test.service.isSessionVisible('local-1'), true, 'exactly at the window is still fresh')
      time.value += 1
      assert.equal(test.service.isSessionVisible('local-1'), false)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps writing real wall-clock stamps into mirrors.json', async () => {
    const time = { value: 0 }
    const test = harness(clockAt(time))
    try {
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, parentSnapshot([]))
      await test.service.start()
      const state = JSON.parse(await readFile(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
        sessions: Record<string, { updatedAt?: string }>
      }
      const stamps = Object.values(state.sessions).map(record => record.updatedAt)
      assert.ok(stamps.length > 0, 'the mirror persisted a record')
      for (const stamp of stamps) {
        assert.match(stamp ?? '', /^\d{4}-\d{2}-\d{2}T/u)
        assert.ok(
          Date.parse(stamp ?? '') > Date.parse('2026-01-01T00:00:00.000Z'),
          `a fake decision clock must not date a persisted record: ${String(stamp)}`,
        )
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

/**
 * The two windows the notice path runs on.
 *
 * Both are longer than a test can wait — five minutes of archived-notice
 * cooldown and one minute of notice lifetime — so they are only assertable
 * through the injected clock. Without these cases a deleted cooldown check or
 * an expiry filter that always kept the entry stayed green.
 */
describe('clock-driven notice windows', () => {
  it('repeats the archived notice only after the cooldown has passed', async () => {
    const time = { value: 1_000_000 }
    const f = await removalFixture(undefined, { clock: clockAt(time) })
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)

      f.service.reportVisibleSession(localId)
      assert.deepEqual(f.service.takeNotices().map(notice => notice.kind), ['remoteArchived'])

      // Four minutes in, the heartbeat keeps repeating and the user hears nothing.
      time.value += 4 * 60_000
      f.service.reportVisibleSession(localId)
      assert.deepEqual(f.service.takeNotices(), [], 'an open heartbeat must not repeat the notice')

      // Past the window it is shown again: a user who returns later still needs to
      // learn why a prompt is refused.
      time.value += 60_001
      f.service.reportVisibleSession(localId)
      assert.deepEqual(
        f.service.takeNotices().map(notice => notice.kind),
        ['remoteArchived'],
        'the cooldown must not silence the notice forever',
      )
    } finally { await f.close() }
  })

  it('delivers a notice that is still inside its TTL', async () => {
    const time = { value: 1_000_000 }
    const f = await removalFixture(undefined, { clock: clockAt(time) })
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))
      // The archive now refuses instead of hiding the row, so the notice is the
      // only thing the failure left behind. `throws`, not `rejects`: the stock
      // method is synchronous (one parameter, no `async`), which is the shape
      // `checkArchiveContract` now requires of this double before it installs the
      // interposer at all.
      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      time.value += 59_999
      assert.equal(f.service.takeNotices().length, 1, 'a poll just inside the TTL still collects it')
    } finally { await f.close() }
  })

  it('drops a notice nobody collected before its TTL', async () => {
    const time = { value: 1_000_000 }
    const f = await removalFixture(undefined, { clock: clockAt(time) })
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))
      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      time.value += 60_000
      assert.deepEqual(f.service.takeNotices(), [], 'an uncollected notice must not outlive its TTL')
    } finally { await f.close() }
  })
})

describe('notice delivery is scoped to one Session', () => {
  it('keeps another Session\'s notice queued instead of destroying it', async () => {
    // Delivery destroys: what `takeNotices` returns is removed from the queue. So a
    // claim made while conversation A is on screen must not take B's notice with it —
    // that is not a filter, it is a loss, and it happened before the TTL or the cap
    // could mean anything.
    const time = { value: 1_000_000 }
    const f = await removalFixture(undefined, { clock: clockAt(time) })
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))
      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      // The claim names a different Session, so it gets nothing...
      assert.deepEqual(f.service.takeNotices('local-somewhere-else'), [])
      // ...and the notice is still there for the Session it belongs to.
      time.value += 1_000
      const delivered = f.service.takeNotices(localId)
      assert.equal(delivered.length, 1, 'the notice survived a claim for another Session')
      assert.equal(f.service.takeNotices(localId).length, 0, 'and delivery is still once per notice')
    } finally { await f.close() }
  })

  it('an unscoped take still drains everything, for callers that show no Session', async () => {
    // The parameter is optional because the panel may be on no Session at all. That
    // caller genuinely has nothing to place a notice against, so draining is correct
    // there — the defect was doing it on behalf of a specific Session.
    const time = { value: 1_000_000 }
    const f = await removalFixture(undefined, { clock: clockAt(time) })
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))
      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))
      assert.equal(f.service.takeNotices().length, 1)
      assert.deepEqual(f.service.takeNotices(localId), [])
    } finally { await f.close() }
  })
})
