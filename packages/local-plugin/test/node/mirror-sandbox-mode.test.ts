import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { harness, parent, parentSnapshot, REMOTE_EVENT_TIME } from '../support/mirror-fixture.ts'

/**
 * A snapshot whose remote log ends in a `sandbox/mode` switch.
 *
 * The event is last on purpose: the alignment this replaces scanned backwards
 * for the newest one, so a mode written before the turn would have answered the
 * same question with the same value, and a case that means "the remote stands at
 * X" must not be able to pass because of an older event instead.
 */
function snapshotEndingIn(mode: string) {
  const base = parentSnapshot([])
  return {
    ...base,
    cursor: base.cursor + 1,
    events: [
      ...base.events,
      { seq: base.cursor, time: REMOTE_EVENT_TIME, type: 'sandbox/mode', data: { mode } },
    ],
  }
}

/**
 * Answer the `sandboxMode` projection with one fixed value, as a folded log would.
 *
 * A mirror's projection is this machine's fold of whatever it last replayed, so
 * seeding it with a value the remote log does not hold is exactly the state the
 * mount-time alignment was written to "repair".
 */
function projectSandboxMode(test: ReturnType<typeof harness>, mode: string): void {
  test.ctx.provide('sessionProjections', {
    stateOf: (_session: unknown, key: string) => key === 'sandboxMode' ? mode : undefined,
  } as never)
}

/** The `sandbox/mode` payloads the local replay landed, in order. */
function replayedModes(test: ReturnType<typeof harness>, localSessionId: string) {
  const session = test.sessions.get(localSessionId)
  assert.ok(session !== undefined, 'the fixture must hold the local Session')
  return session.snapshotEvents()
    .filter(event => event.type === 'sandbox/mode')
    .map(event => (event.data as { mode?: string }).mode)
}

/**
 * The mode a mirrored Session ends up with is the one its own log replayed.
 *
 * There is no write to the host here, and no route to make one: the value is a
 * fact of the remote Session log, so this side derives it by replay and nothing
 * else. What used to be tested beside this — that mounting did not *push* the
 * local projection over the remote — is answered by there being no forwarding
 * path left at all, which the fixture's recorded command list can still prove.
 */
describe('the sandbox mode of a mirrored Session', () => {
  it('replays the remote mode rather than the local projection', async () => {
    // The two differ, which is exactly the state the mount-time alignment was
    // written to "repair": it read the local projection, compared it with the
    // remote log, and wrote the local value to the host. The projection on a
    // mirror is this machine's fold of whatever it last replayed, so the repair
    // was a second writer for a fact the remote log already owns — and the
    // remote's own value could have been set by another client a moment ago.
    const test = harness()
    projectSandboxMode(test, 'danger-full-access')
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotEndingIn('workspace-write'))
    try {
      await test.service.start()
      const record = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
      assert.deepEqual(replayedModes(test, record.localSessionId), ['workspace-write'],
        'the local log carries the remote mode, not the projection')
      assert.deepEqual(test.commands, [], 'and mounting sends the host nothing')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('re-attaches onto the same replayed mode, still without a write', async () => {
    // A re-attach is where the repair was most likely to fire: the local
    // projection survives in the Session the mirror reuses, and a remote that
    // moved on while this machine was down makes the two differ.
    const test = harness()
    projectSandboxMode(test, 'danger-full-access')
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, snapshotEndingIn('workspace-write'))
    let second: ReturnType<typeof test.newService> | undefined
    try {
      await test.service.start()
      const record = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
      assert.deepEqual(replayedModes(test, record.localSessionId), ['workspace-write'])
      await test.service.dispose()

      second = test.newService()
      await second.start()
      // A second mount replays nothing new: the event is already in the local log
      // and the mirror record says so, so the log still holds exactly one mode.
      assert.deepEqual(replayedModes(test, record.localSessionId), ['workspace-write'],
        're-attaching adds no second mode event')
      assert.deepEqual(test.commands, [], 'and re-attaching sends the host nothing either')
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
