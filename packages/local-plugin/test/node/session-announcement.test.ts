/**
 * A local Session is only usable once it has been *announced*, not just entered.
 *
 * DSH 0.3 split Session construction in two, and the split is not cosmetic:
 * `sessions.enter(session)` puts the Session in the store and installs the append
 * hooks, and `sessions.announce(session)` dispatches `session/created`. Between the
 * two the Session is read-only — every `append` throws `cannot append before
 * session/created completes` — and nothing outside the store knows it exists,
 * because DSH's own Session controller is what turns `session/created` into
 * `api-session/added`, the event a browser's Session list is built from.
 *
 * The mirror called only `enter`. Two separate user-visible failures followed, and
 * neither named its cause:
 *
 * - a new blank never reached the browser's list, so opening it failed with
 *   `sessions.retain: unknown session …`, and archiving that stranded row failed
 *   too (the plugin's pending-blank archive path answered "no remote id");
 * - the first append to any mirror Session threw. For a promoted draft that append
 *   is the first projection, which the poll path catches and logs, so the
 *   transcript simply stopped growing.
 *
 * These cases pin the announcement itself rather than either symptom, because the
 * symptom is what a lower layer had already been declaring covered.
 *
 * @module test/node/session-announcement
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { harness, parent } from '../support/mirror-fixture.ts'

/** One remote event before the fake host stamps its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

/** The snapshot the fake host serves for the one remote Session below. */
function snapshotOf(events: readonly RawEvent[]) {
  return {
    cursor: (events.at(-1)?.seq ?? -1) + 1,
    live: false,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-11-19T00:00:00.000Z') })),
  }
}

/** Mount one mirrored Session over a one-turn remote history. */
async function mounted() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote Session was mirrored')
  return { ...test, record }
}

describe('publishing a locally created Session', () => {
  it('announces the blank it creates, not merely enters it', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)

      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })

      assert.deepEqual(test.announced, [blank.localSessionId],
        'the blank must be announced, or no client can list or open it')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('announces a reused blank only once', async () => {
    // Reuse is the ordinary path for a second `+` click in the same workspace. It
    // must not announce again: the real store refuses a second announcement, and a
    // double that quietly allowed it would hide a blank announced twice.
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)

      const first = await test.service.startBlankSession('host-test', { localWorkspaceId })
      const second = await test.service.startBlankSession('host-test', { localWorkspaceId })

      assert.equal(second.localSessionId, first.localSessionId, 'the second click reuses the draft')
      assert.deepEqual(test.announced, [first.localSessionId])
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('announces every Session a mirror mounts', async () => {
    // The seeded-mirror path creates a local Session of its own, and it has the same
    // requirement: an entered-but-unannounced mirror cannot be appended to, so its
    // projections would throw and the transcript would stay empty.
    const test = await mounted()
    try {
      assert.deepEqual(test.announced, [test.record.localSessionId])
      assert.ok(test.sessions.get(test.record.localSessionId) !== undefined, 'and it is in the store')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('drops the entry when a creation listener vetoes the Session', async () => {
    // A synchronous throw in a `session/created` listener vetoes creation. The entry
    // is already in the store at that point, so leaving it would produce a Session
    // that can never be appended to and never appears in a list — the same stranded
    // record, now invisible to every cleanup path as well.
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const before = new Set(test.sessions.keys())

      test.ctx.on('session/created' as never, (() => { throw new Error('vetoed') }) as never)

      await assert.rejects(test.service.startBlankSession('host-test', { localWorkspaceId }))
      const created = [...test.sessions.keys()].filter(id => !before.has(id))
      assert.deepEqual(created, [], 'a vetoed Session must not stay in the store')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
