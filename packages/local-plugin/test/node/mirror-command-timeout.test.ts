/**
 * A command that outlives its wait is still running, not failed.
 *
 * `mirrorCommandTimeoutMs` bounds how long the *composer* waits. A handler may
 * legitimately run for minutes — `/compact` performs a summarization call — and
 * the host keeps working after the caller stops waiting, appending
 * `command/done` when it finishes.
 *
 * Treating the bound as a failure was the worst of the available readings: the
 * user is told their command died while the host is still running it, and nothing
 * later retracts that. The wire now says `running`, and the mirror reports it
 * through the same notice channel a refused preset uses, because by then the
 * caller has returned and there is nowhere else for the sentence to land.
 *
 * What must NOT change: a caller cancellation is still a rejection. That is a
 * decision the user made, not a duration the call ran into, and swallowing it
 * would make "stop" look like "still going".
 *
 * @module test/mirror-command-timeout
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** One mounted mirror, with the fake host's command runner failing as asked. */
async function mounted(failure: Error) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  test.setFailCommand(failure)
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined)
  return { test, record }
}

describe('a forwarded command that outlives its wait', () => {
  it('answers running instead of failing, and says so through the notice channel', async () => {
    // The shape `RemoteAgentClient` produces when its per-call timer fires: the
    // abort reason is what the sentence is matched against.
    const { test, record } = await mounted(
      Object.assign(new Error('remote agent request failed'), {
        cause: new Error('request timed out after 120000ms'),
      }),
    )
    try {
      const answer = await test.service.executeCommandOnHost(record.localSessionId, '/compact')
      assert.equal(answer.kind, 'running', 'a spent wait is not a failed command')

      const notices = test.service.takeNotices(record.localSessionId) as readonly {
        readonly ui?: { readonly key?: string, readonly params?: Record<string, string> }
      }[]
      assert.equal(notices.length, 1, 'the user hears it, since the caller already returned')
      assert.equal(notices[0]?.ui?.key, 'error.mirrorCommandStillRunning')
      assert.equal(notices[0]?.ui?.params?.command, '/compact', 'the notice names the command')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps a genuine remote failure a failure', async () => {
    // The distinction the sentence-match has to preserve: an agent that answered
    // an error has not accepted anything, and calling that "running" would hide a
    // real fault behind a hopeful word.
    const { test, record } = await mounted(new Error('the remote agent rejected the line'))
    try {
      await assert.rejects(
        async () => await test.service.executeCommandOnHost(record.localSessionId, '/compact'),
        /rejected the line/u,
      )
      assert.deepEqual(test.service.takeNotices(record.localSessionId), [], 'no notice for a real failure')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps a caller cancellation a rejection, not a slow command', async () => {
    const { test, record } = await mounted(
      Object.assign(new Error('remote agent request failed'), {
        cause: new Error('request timed out after 120000ms'),
      }),
    )
    try {
      const controller = new AbortController()
      controller.abort(new Error('the user pressed stop'))
      await assert.rejects(
        async () => await test.service.executeCommandOnHost(record.localSessionId, '/compact', controller.signal),
      )
      assert.deepEqual(test.service.takeNotices(record.localSessionId), [], 'stopping is not "still running"')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
