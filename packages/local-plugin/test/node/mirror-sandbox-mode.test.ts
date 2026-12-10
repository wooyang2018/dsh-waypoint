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

/** Answer the `sandboxMode` projection with one fixed value, as a folded log would. */
function projectSandboxMode(test: ReturnType<typeof harness>, mode: string): void {
  test.ctx.provide('sessionProjections', {
    stateOf: (_session: unknown, key: string) => key === 'sandboxMode' ? mode : undefined,
  } as never)
}

describe('the sandbox mode of a mirrored Session', () => {
  it('mounts without pushing this side\'s mode over the remote\'s', async () => {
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
      assert.deepEqual(test.sandboxModes, [], 'mounting writes no sandbox mode to the host')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('re-attaches without pushing this side\'s mode over the remote\'s', async () => {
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
      assert.deepEqual(test.sandboxModes, [], 'the first mount writes nothing')
      await test.service.dispose()

      second = test.newService()
      await second.start()
      assert.deepEqual(test.sandboxModes, [], 're-attaching writes nothing either')
    } finally {
      await second?.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
