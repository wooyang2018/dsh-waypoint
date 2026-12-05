/**
 * A mirror that cannot poll must slow down, say so once, and stop following a
 * Session that no longer exists.
 *
 * `#poll`'s catch logged one warning and then re-armed the timer at the
 * configured interval, whatever failed. A host that went away, a revoked token or
 * a Session deleted on the host therefore produced one request and one warning
 * per mirror per interval, forever: twenty mirrors on a dead host were 800
 * requests a minute, and no log line was distinguishable from the first one.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import { pollDelayMs } from '../../src/mirror/service.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

async function mounted() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)!
  return { ...test, localSessionId: record.localSessionId }
}

/** Poll-failure warnings, as the fixture's logger recorded them. */
function pollFailuresLogged(warnings: readonly string[]): string[] {
  return warnings.filter(line => /mirror poll .* failed/u.test(line))
}

describe('mirror poll backoff', () => {
  it('doubles the wait per failure and caps it at half a minute', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(n => pollDelayMs(n, 1_500)), [
      1_500, 3_000, 6_000, 12_000, 24_000, 30_000, 30_000,
    ])
    assert.equal(pollDelayMs(1, 100), 500, 'a healthy host keeps the configured floor')
    assert.equal(pollDelayMs(0, 60_000), 60_000, 'a mirror that has not failed polls at its interval')
  })

  it('counts failures and reports the same one only once', async () => {
    const test = await mounted()
    try {
      test.setSnapshotFailure(new LocalError('host/not-connected', 'host host-test is not connected'))
      await test.poll(parent.sessionId)
      await test.poll(parent.sessionId)
      await test.poll(parent.sessionId)
      const runtime = test.service.runtimeForLocalSession(test.localSessionId)!
      assert.equal(runtime.pollFailures, 3)
      assert.equal(runtime.stopped, false, 'an unreachable host is waited out, not abandoned')
      assert.equal(pollFailuresLogged(test.warnings).length, 1, 'a repeating failure is not a repeating warning')
      assert.equal(
        test.debugLines.filter(line => /still failing/u.test(line)).length,
        2,
        'the repeats drop to debug, which still shows the mirror is retrying',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('stops following a Session only after two consecutive not-found answers', async () => {
    const test = await mounted()
    try {
      test.setSnapshotFailure(new LocalError('agent/error', 'remote agent: session is not known', {
        details: { remoteCode: 'session/not-found' },
      }))
      const runtime = test.service.runtimeForLocalSession(test.localSessionId)!
      await test.poll(parent.sessionId)
      assert.equal(runtime.notFoundStreak, 1)
      assert.equal(runtime.stopped, false, 'one transient read is not a death sentence')
      await test.poll(parent.sessionId)
      assert.equal(runtime.stopped, true)
      // A stopped mirror is not polled again, so the host is not asked forever.
      let asked = 0
      test.setSnapshotFailure(undefined)
      const original = test.hosts.snapshot
      test.hosts.snapshot = async (...args: Parameters<typeof original>) => {
        asked += 1
        return original(...args)
      }
      await test.poll(parent.sessionId)
      assert.equal(asked, 0)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('resets the failure count once the host answers', async () => {
    const test = await mounted()
    try {
      const runtime = test.service.runtimeForLocalSession(test.localSessionId)!
      test.setSnapshotFailure(new LocalError('host/not-connected', 'host host-test is not connected'))
      await test.poll(parent.sessionId)
      assert.equal(runtime.pollFailures, 1)
      assert.notEqual(runtime.lastError, null)
      test.setSnapshotFailure(undefined)
      await test.poll(parent.sessionId)
      assert.equal(runtime.pollFailures, 0)
      assert.equal(runtime.lastError, null)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
