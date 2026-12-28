/**
 * One operation behind every model pick on a mirrored Session.
 *
 * A pick reaches the plugin from two places — the Host's own
 * `sessionController.selectModel` (interposed) and the `host/session/model` route
 * the model directory commits through — and it targets two different states: a
 * draft whose remote Session does not exist yet, and a materialized mirror whose
 * log lives on the host. `installSelection` is that decision, and these cases pin
 * both arms plus the "forward it exactly once" property the local-event bridge
 * would otherwise violate.
 *
 * @module test/mirror-selection
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** Mirror `parent` and hand back the fixture and its record. */
async function mounted() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  return { ...test, record }
}

/** Run one case and always tear the mirror down. */
async function withMounted(body: (test: Awaited<ReturnType<typeof mounted>>) => Promise<void>): Promise<void> {
  const test = await mounted()
  try {
    await body(test)
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
}

/** One selection the fixture's remote catalog offers. */
const SELECTION = { provider: 'deepseek-official', model: 'deepseek-reasoner' }

describe('installing a model selection', () => {
  it('records a draft pick without asking the host for a Session it does not have', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      assert.deepEqual(await test.service.installSelection(blank.localSessionId, SELECTION), { selected: SELECTION })
      assert.deepEqual(test.selections, [], 'a draft has no remote Session to change')
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as { session: unknown }
      assert.ok(lazy !== undefined)
      assert.equal(test.service.selectionForBlank(lazy.session as never)?.model, SELECTION.model)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards exactly one pick on a materialized mirror, with no local copy', async () => {
    await withMounted(async test => {
      assert.deepEqual(await test.service.installSelection(test.record.localSessionId, SELECTION), { selected: SELECTION })
      // The remote hears it once, and it hears it as a pick rather than as a
      // field on the next prompt: `model/selection` is the host's event to write.
      assert.deepEqual(test.selections, [{
        provider: SELECTION.provider,
        model: SELECTION.model,
      }])
      const session = test.sessions.get(test.record.localSessionId)
      assert.ok(session !== undefined)
      const recorded = session.snapshotEvents().filter(event => event.type === 'model/selection')
      assert.deepEqual(recorded, [], 'a materialized mirror keeps no local copy of the choice')
      // The picker still shows it: the in-flight value answers until the host's
      // own event arrives and clears it.
      assert.deepEqual(test.service.forwardedSelection(test.record.localSessionId), {
        provider: SELECTION.provider,
        model: SELECTION.model,
      })
    })
  })

  it('shows the host-normalized choice rather than echoing the request', async () => {
    await withMounted(async test => {
      test.setSelectModelAnswer(() => ({ selected: { provider: 'canonical', model: 'small' } }))
      assert.deepEqual(await test.service.installSelection(test.record.localSessionId, { provider: 'chosen', model: 'large', reasoningEffort: 'high' }), { selected: { provider: 'canonical', model: 'small' } })
      assert.deepEqual(test.service.forwardedSelection(test.record.localSessionId), { provider: 'canonical', model: 'small' })
    })
  })

  it('declines a Session that is not a mirror', async () => {
    await withMounted(async test => {
      assert.equal(await test.service.installSelection('session-local', SELECTION), false)
      assert.deepEqual(test.selections, [])
    })
  })
})
