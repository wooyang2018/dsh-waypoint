/**
 * A model pick reaches the host as a pick, never as a prompt field.
 *
 * The remote records a Session's model as an event in its own log. This side used
 * to write that event too, then forward the same choice again on every prompt:
 * the remote's `promptSession` re-runs its own `selectModel` whenever the request
 * names a provider and model, so each mirrored prompt re-imposed whatever this
 * machine had last replayed. After another client changed the model, or after a
 * restart, that value was stale — and the prompt, not the pick, was what made it
 * win.
 *
 * What replaces it: one forward per pick, on the same operation that already
 * exists (`installSelection`), and prompts that carry no selection at all. These
 * cases pin the three facts a user can observe — no local `model/selection` write,
 * no selection on the wire, and one forward per pick — plus the draft path, where
 * the forward has to wait for the remote Session to exist and still land before
 * the first prompt.
 *
 * @module test/mirror-selection-forward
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
  const agent = test.liveAgents.get(record.localSessionId)
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  return { ...test, record, agent }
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

/**
 * Wait for the prompt path to reach the state a case asserts on.
 *
 * `agent.send()` returns before the prompt crosses the tunnel, so a case that
 * asserts on the forwarded call has to wait for the observable rather than sleep
 * for a guess at how long an awaited double takes.
 *
 * @param done - state to wait for.
 * @param reason - what the case waited for, named on failure.
 */
async function settle(done: () => boolean, reason: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (done()) return
    await new Promise(resolve => { setImmediate(resolve) })
  }
  assert.fail(`the prompt path never settled: ${reason}`)
}

/** One selection the fixture's remote catalog offers. */
const SELECTION = { provider: 'deepseek-official', model: 'deepseek-reasoner' }

/** The `model/selection` events one local Session log holds. */
function localSelections(localSessionId: string, test: { sessions: Map<string, { snapshotEvents(): Array<{ type: string }> }> }) {
  const session = test.sessions.get(localSessionId)
  assert.ok(session !== undefined, 'the fixture must hold the local Session')
  return session.snapshotEvents().filter(event => event.type === 'model/selection')
}

describe('forwarding a model selection', () => {
  it('forwards a materialized pick without writing it into the local log', async () => {
    await withMounted(async test => {
      assert.deepEqual(await test.service.installSelection(test.record.localSessionId, SELECTION), { selected: SELECTION })
      assert.deepEqual(test.selections, [{ provider: SELECTION.provider, model: SELECTION.model }],
        'the host hears the pick exactly once')
      // The log belongs to the host. A local copy would be a second writer of a
      // fact the replayed echo already carries, and it is what every prompt then
      // re-imposed on the remote.
      assert.deepEqual(localSelections(test.record.localSessionId, test), [],
        'no local model/selection is written for a materialized mirror')
    })
  })

  it('sends the following prompt with no selection on it', async () => {
    await withMounted(async test => {
      await test.service.installSelection(test.record.localSessionId, SELECTION)
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'run under it' }] })
      await settle(() => test.prompts.length === 1, 'the prompt is forwarded')

      // The remote's own `promptSession` re-runs `selectModel` when the request
      // names a model, so a prompt-carried selection would be a second writer —
      // and this side's copy of the choice, not the host's, would be what runs.
      // `#hosts.promptSession` has no parameter for one (the type is the guard),
      // and the remote agent refuses a body that names one.
      assert.deepEqual(test.selections, [{ provider: SELECTION.provider, model: SELECTION.model }],
        'the pick was forwarded as a pick, not as a prompt field')
    })
  })

  it('reports a pick the host refuses instead of recording it locally', async () => {
    await withMounted(async test => {
      test.setFailSelectModel(new LocalError('agent/error', 'model not available', {
        details: { remoteCode: 'session/model-unavailable' },
      }))
      await assert.rejects(
        () => test.service.installSelection(test.record.localSessionId, SELECTION),
        (error: unknown) => {
          // The browser needs a sentence it can render: a stable `ui` key, not a
          // host message this side cannot translate.
          assert.ok(error instanceof LocalError, 'the refusal reaches the caller as a LocalError')
          assert.equal(error.ui?.key, 'error.modelSelectionFailed')
          // The wire code has to survive the wrapper that re-raises it. `agent/error`
          // is what this plugin calls nearly every remote failure, so a caller that
          // wants "this model is not available here" rather than "something failed"
          // has only `details.remoteCode` to read.
          assert.equal(error.details.remoteCode, 'session/model-unavailable')
          return true
        },
        'a refused pick must fail loudly',
      )
      assert.deepEqual(test.selections, [], 'the fixture refused it, so it was never accepted')
      assert.deepEqual(localSelections(test.record.localSessionId, test), [],
        'a refused pick must not be recorded either')
    })
  })

  it('does not label a local failure with a wire code it never carried', async () => {
    // The field answers "did the host decline this, or did the transport fail?", and
    // a local failure labelled with a remote code answers it wrongly in the direction
    // that hides an outage. `remoteFailureCode` would fall back to the error's own
    // `code` here, which is this side's taxonomy, so this path reads the wire code
    // strictly.
    await withMounted(async test => {
      test.setFailSelectModel(new LocalError('agent/unavailable', 'the host is not connected'))
      await assert.rejects(
        () => test.service.installSelection(test.record.localSessionId, SELECTION),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.details.remoteCode, undefined, 'a local refusal carries no wire code')
          assert.equal(error.ui?.key, 'error.modelSelectionFailed')
          return true
        },
      )
    })
  })

  it('forwards a draft pick once the remote Session exists, before its first prompt', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })

      // A draft has no remote Session: the pick is recorded on the blank Session
      // and forwarded by the materialization, never by the pick itself.
      assert.deepEqual(await test.service.installSelection(blank.localSessionId, SELECTION), { selected: SELECTION })
      assert.deepEqual(test.selections, [], 'a draft cannot address a remote Session yet')

      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      }
      assert.ok(lazy !== undefined)
      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hi' }] }, undefined, true)
      await settle(() => test.prompts.length === 1, 'the first prompt is forwarded')

      assert.deepEqual(test.selections, [{ provider: SELECTION.provider, model: SELECTION.model }],
        'the pick is forwarded exactly once')
      // Order matters: a selection that arrives after the prompt has no effect on
      // the turn the prompt starts, which is the whole reason the draft records a
      // pick at all.
      const remoteSessionId = test.prompts[0]?.sessionId
      assert.deepEqual(test.order.filter(entry => entry.endsWith(`:${String(remoteSessionId)}`)), [
        `selection:${String(remoteSessionId)}`,
        `prompt:${String(remoteSessionId)}`,
      ], 'the forward lands before the prompt')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
