/**
 * Opening a cold Session resumes it; a sidebar full of them resumes nothing.
 *
 * A mirror built while the host was up goes cold when that host restarts: the
 * durable log survives, no Agent has loaded it, and the follow route refuses
 * until something resolves the Session. Resolving replays a log, so *when* it
 * happens is the whole design question — and the answer is "when a client says
 * this Session is on screen", which the heartbeat already reports.
 *
 * Mounting is not that signal. `#ensureMirrorOnce` runs for every mirrored
 * Session on every sync pass, so a rule that resumed on mount would turn forty
 * sidebar rows into forty Agents on every reconnect — the regression this file
 * exists to prevent, not merely a performance note.
 *
 * @module test/mirror-cold-follow-once
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/**
 * Mount one **cold** mirror and hand back the fixture.
 *
 * `live: false` is the state after a remote `dsh web` restart: the log is on
 * disk and readable, no Agent has loaded it. A hot mount legitimately opens a
 * stream at mount time — that is what "live" means — so a case about the cold
 * path has to start from the cold snapshot or it is measuring the other branch.
 */
async function mounted() {
  const test = harness()
  // Cold on **both** halves: the summary's `live` is what gates the mount-time
  // stream, and the snapshot's `live` is what gates the poll path. Setting only
  // one would measure the branch this file is not about.
  test.setRemote([{ ...parent, live: false }])
  test.setSnapshot(parent.sessionId, { ...parentSnapshot([]), live: false })
  await test.service.start()
  return test
}

describe('a cold mirror and the visible-Session report', () => {
  it('does not open a stream merely because the Session was mounted', async () => {
    const test = await mounted()
    try {
      // The mount itself is what a sync pass does for every row. If this opened a
      // stream, the cost would scale with the sidebar rather than with attention.
      await new Promise<void>(done => setImmediate(done))
      assert.deepEqual(test.streamOpens, [], 'mounting is not a request to follow')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('opens exactly one stream when a client reports the Session visible', async () => {
    const test = await mounted()
    try {
      const record = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)

      test.service.reportVisibleSession(record.localSessionId)
      await new Promise<void>(done => setImmediate(done))

      assert.deepEqual(test.streamOpens, [parent.sessionId], 'one report, one follow')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not open a second stream for a repeated report of the same Session', async () => {
    // The heartbeat repeats every few seconds while a Session stays open. Only a
    // *switch* counts, which is what `#lastVisibleReported` tracks.
    const test = await mounted()
    try {
      const record = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)

      test.service.reportVisibleSession(record.localSessionId)
      await new Promise<void>(done => setImmediate(done))
      test.service.reportVisibleSession(record.localSessionId)
      await new Promise<void>(done => setImmediate(done))

      assert.equal(test.streamOpens.length, 1, 'a repeated report is not a new request')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
