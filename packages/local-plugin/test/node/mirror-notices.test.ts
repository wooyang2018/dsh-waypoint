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
