/**
 * A refused permission-preset switch has to reach the person who clicked it.
 *
 * `permissionPresets.set` is synchronous in DSH's contract, so the adapter in
 * `remote/namespaces.ts` cannot throw a refusal at its caller: it forwards
 * `/permission <preset>` to the owning host and returns `undefined` either way.
 * Before this notice existed the failure stopped at `ctx.logger.warn`, and the
 * user watched the picker revert with no explanation on the page at all.
 *
 * These cases drive the adapter the way `src/index.ts` installs it — over the
 * live `permissionPresets` service the context carries — and read the queued
 * notices the claim heartbeat delivers. They do not call
 * `setPermissionPresetOnHost` directly: that path is already covered by
 * `mirror-permission-forward.test.ts`, and what this file is about is the
 * one thing that path could not prove, that a rejection becomes a notice.
 *
 * @module test/mirror-permission-notice
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { HostNotice } from '../../src/host-api/contract.ts'
import { LocalError } from '../../src/errors.ts'
import { installMirroredPermissionPreset } from '../../src/remote/namespaces.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** The stock preset service, reduced to what the adapter replaces. */
interface PresetService {
  set(session: unknown, name: string): void
}

/**
 * One mounted mirror, plus the preset service the adapter patches.
 *
 * `stock` records the appends the *unpatched* service would have made. A refused
 * forward must never fall through to them: writing `permission/preset`,
 * `sandbox/mode` and `approval/policy` here is exactly the local lie the forward
 * exists to remove.
 */
async function mounted() {
  const test = harness()
  const stock: string[] = []
  const presets: PresetService = { set: (_session, name) => { stock.push(name) } }
  test.ctx.provide('permissionPresets', presets as never)
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const restore = installMirroredPermissionPreset(test.ctx, test.service)
  // Nothing the mirror does on its own may be mistaken for this adapter's notice.
  assert.deepEqual(test.service.takeNotices(), [], 'a healthy mount queues nothing')
  return { ...test, record, presets, stock, restore }
}

async function withMounted(body: (test: Awaited<ReturnType<typeof mounted>>) => Promise<void>): Promise<void> {
  const test = await mounted()
  try {
    await body(test)
  } finally {
    test.restore()
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
}

/** Let the fire-and-forget forward settle, as the page's next poll would. */
async function settle(): Promise<void> {
  await new Promise(resolve => { setTimeout(resolve, 60) })
}

/** The one notice queued for a permission switch, narrowed from the union. */
function permissionNotice(notices: readonly HostNotice[]) {
  assert.equal(notices.length, 1, 'exactly one notice, so the picker reverts with one explanation')
  const [notice] = notices
  assert.ok(notice !== undefined)
  assert.equal(notice.kind, 'mirrorPermissionFailed')
  assert.ok(notice.kind === 'mirrorPermissionFailed')
  return notice
}

describe('a permission-preset switch the host would not adopt', () => {
  it('queues one notice that names the preset, instead of only warning in a log', async () => {
    await withMounted(async test => {
      test.setFailCommand(new LocalError('agent/error', 'command bridge unavailable', {
        details: { remoteCode: 'route/not-found' },
      }))

      test.presets.set({ id: test.record.localSessionId }, 'danger-full-access')
      await settle()

      const notice = permissionNotice(test.service.takeNotices())
      assert.equal(notice.localSessionId, test.record.localSessionId,
        'the notice is addressed to the Session whose picker reverted')
      assert.equal(notice.ui.key, 'error.mirrorPermissionPresetFailed')
      assert.deepEqual(notice.ui.params, { preset: 'danger-full-access' },
        'the sentence needs the preset the user actually picked')
      assert.deepEqual(test.stock, [], 'a refused switch never falls through to the local appends')
    })
  })

  it('treats an unparsed command line as a refusal the user hears about', async () => {
    // The registry answers `unknown` for a line it cannot parse or a command this
    // host does not register. Reading that as success would report a preset the
    // host never saw, and saying nothing would hide the revert: both leave the
    // user believing a switch happened that did not.
    await withMounted(async test => {
      test.setUnknownCommands(['/permission workspace-write'])

      test.presets.set({ id: test.record.localSessionId }, 'workspace-write')
      await settle()

      const notice = permissionNotice(test.service.takeNotices())
      assert.equal(notice.ui.key, 'error.mirrorPermissionPresetFailed')
      assert.deepEqual(notice.ui.params, { preset: 'workspace-write' })
      assert.deepEqual(test.stock, [])
    })
  })

  it('queues nothing when the host takes the switch', async () => {
    await withMounted(async test => {
      test.presets.set({ id: test.record.localSessionId }, 'workspace-write')
      await settle()

      assert.deepEqual(test.commands, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        line: '/permission workspace-write',
      }], 'the host heard exactly one switch, in its own picker\u2019s form')
      assert.deepEqual(test.service.takeNotices(), [], 'success is silent')
      assert.deepEqual(test.stock, [], 'and nothing was appended locally either way')
    })
  })

  it('queues the refusal when the host is gone, instead of leaving a silent revert', async () => {
    // A disconnected host cannot take the switch at all: `setPermissionPresetOnHost`
    // calls `#requireConnectedHost` first, which throws `host/not-connected` before
    // anything crosses the tunnel. The picker still reverts — it has no answer that
    // says otherwise — so this is one of the silent reverts the notice exists for,
    // and the adapter queues one on that path too.
    //
    // The sentence is the preset one rather than the bare connection sentence, and
    // that is a decision: the user's problem is "my preset did not take", and the
    // preset copy says both halves — what did not happen and what to check. The
    // connection code by itself would name a host without ever mentioning that the
    // pick was refused, which reads as a sidebar-status problem instead of a
    // permission one. `reportSelectionFailure` makes the opposite choice for model
    // picks because there the error's own reference can be more specific; here the
    // only non-preset cause is the disconnect, and the preset copy covers it.
    await withMounted(async test => {
      test.setHostPhase('disconnected')

      test.presets.set({ id: test.record.localSessionId }, 'workspace-write')
      await settle()

      const notice = permissionNotice(test.service.takeNotices())
      assert.equal(notice.ui.key, 'error.mirrorPermissionPresetFailed',
        'the user is told the preset did not take, not left with a silent revert')
      assert.deepEqual(notice.ui.params, { preset: 'workspace-write' })
      assert.deepEqual(test.commands, [], 'nothing was forwarded to a host that is not there')
      assert.deepEqual(test.stock, [], 'and nothing was written locally')
    })
  })
})
