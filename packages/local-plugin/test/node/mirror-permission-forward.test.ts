/**
 * Switching a preset reaches the host that owns the Session, or fails visibly.
 *
 * A permission preset is not one fact but three: `permission/preset`,
 * `sandbox/mode` and `approval/policy`. The picker's own `set` applies all three
 * by calling the bare log appenders, which only append — so on a mirrored Session
 * it wrote a local permission state the host never adopted, and the two knobs it
 * set had no forwarding path at all except a listener that turned any local
 * `sandbox/mode` into a remote write. The result was the divergence this whole
 * line of work removes: this machine showed a preset, the host ran another, and
 * a failure left the picker on a value the host had refused.
 *
 * The host already owns the operation: `/permission <preset>` is an ordinary
 * command, and a mirrored Session's commands execute in the process holding its
 * log. So the pick forwards that line, the host writes all three events, and the
 * replay is what this side then shows.
 *
 * @module test/mirror-permission-forward
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** Mirror `parent` and hand back the fixture, its record and its Agent. */
async function mounted() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const agent = test.liveAgents.get(record.localSessionId) as unknown as { session: unknown } | undefined
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  return { ...test, record, agent }
}

async function withMounted(body: (test: Awaited<ReturnType<typeof mounted>>) => Promise<void>): Promise<void> {
  const test = await mounted()
  try {
    await body(test)
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
}

/** The three events one preset switch writes, as this Session's log holds them. */
function permissionEvents(sessionId: string, test: { sessions: Map<string, { snapshotEvents(): Array<{ type: string }> }> }) {
  const session = test.sessions.get(sessionId)
  assert.ok(session !== undefined, 'the fixture must hold the local Session')
  return session.snapshotEvents()
    .map(event => event.type)
    .filter(type => type === 'permission/preset' || type === 'sandbox/mode' || type === 'approval/policy')
}

describe('switching a permission preset on a mirrored Session', () => {
  it('forwards the preset as a command instead of writing the three events here', async () => {
    await withMounted(async test => {
      assert.equal(
        await test.service.setPermissionPresetOnHost(test.record.localSessionId, 'workspace-write'),
        'forwarded',
      )

      assert.deepEqual(test.commands, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        line: '/permission workspace-write',
      }], 'the host is asked to switch, in the form its own picker uses')
      // The three keys are the host's to write. Writing them here as well would
      // make this log a second writer of the permission state, which is exactly
      // how the picker came to show a preset the host was not running.
      assert.deepEqual(permissionEvents(test.record.localSessionId, test), [],
        'no local permission event is written for a materialized mirror')
    })
  })

  it('reports a host that refuses the switch instead of leaving a stale preset on screen', async () => {
    await withMounted(async test => {
      test.setFailCommand(new LocalError('agent/error', 'command bridge unavailable', {
        details: { remoteCode: 'route/not-found' },
      }))

      await assert.rejects(
        () => test.service.setPermissionPresetOnHost(test.record.localSessionId, 'danger-full-access'),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'the refusal reaches the caller as a LocalError')
          assert.equal(error.ui?.key, 'error.mirrorPermissionPresetFailed')
          return true
        },
        'a refused switch must fail loudly',
      )
      assert.deepEqual(permissionEvents(test.record.localSessionId, test), [],
        'and nothing may be recorded locally')
    })
  })

  it('treats an unparsed command as a refusal, not as success', async () => {
    // The registry answers `unknown` for a line it cannot parse or a command it
    // does not have. Reading that as success would report a preset the host never
    // saw — the same lie the local write used to tell.
    await withMounted(async test => {
      test.setUnknownCommands(['/permission workspace-write'])

      await assert.rejects(
        () => test.service.setPermissionPresetOnHost(test.record.localSessionId, 'workspace-write'),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.ui?.key, 'error.mirrorPermissionPresetFailed')
          return true
        },
      )
      assert.deepEqual(permissionEvents(test.record.localSessionId, test), [])
    })
  })

  it('declines a Session that is not a mirror', async () => {
    await withMounted(async test => {
      assert.equal(
        await test.service.setPermissionPresetOnHost('session-local', 'workspace-write'),
        'not-mirror',
      )
      assert.deepEqual(test.commands, [])
    })
  })

  it('refuses when the host is not connected, and writes nothing', async () => {
    await withMounted(async test => {
      test.setHostPhase('disconnected')
      await assert.rejects(
        () => test.service.setPermissionPresetOnHost(test.record.localSessionId, 'workspace-write'),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'host/not-connected')
          return true
        },
      )
      assert.deepEqual(permissionEvents(test.record.localSessionId, test), [])
    })
  })

  it('never forwards a local sandbox mode on its own any more', async () => {
    // The listener that turned any local `sandbox/mode` append into a remote write
    // is gone, and so is the route it called. It was the last remaining "local
    // value pushed over the remote's", and the case it was written for — a preset
    // switch — now travels as one command that the host answers with its own
    // events. There is no mode write left to record, so the host sees no command
    // either: appending the event locally is all that can happen, and nothing
    // follows it.
    //
    // What the listener still does — and what this case therefore still guards —
    // is *stop* at a `sandbox/mode`. The model-selection forwarding below that
    // guard reads any event carrying `provider` and `model`, so a removed guard
    // would make a mode event carrying those two fields rewrite the reused
    // Agent's options. The payload here carries both on purpose.
    await withMounted(async test => {
      const session = test.sessions.get(test.record.localSessionId)
      assert.ok(session !== undefined)
      const options = () => (test.liveAgents.get(test.record.localSessionId) as unknown as {
        options: Record<string, unknown>
      }).options
      const before = { ...options() }
      ;(session as unknown as { append(type: string, data: unknown): void })
        .append('sandbox/mode', { mode: 'danger-full-access', provider: 'not-a-provider', model: 'not-a-model' })
      await new Promise(resolve => { setImmediate(resolve) })

      assert.deepEqual(test.commands, [], 'a local sandbox event no longer reaches the host')
      assert.deepEqual(options(), before,
        'and its provider/model fields are not read as a model selection')
    })
  })
})
