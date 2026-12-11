/**
 * A preset switch on a Session that already exists on its host is refused.
 *
 * `agent-preset/selected` is a Session-log fact, and the log a materialized mirror
 * holds belongs to the host. The stock `agentPresets.select` appends it here, where
 * it can neither take effect remotely — the host fixed the preset when it created
 * the Session — nor stay honest locally, because it becomes a node the host never
 * wrote and `#transcriptBeyondRecord` reads nodes like that as remote content.
 *
 * The namespace used to be a blanket `delegate`, justified by DSH's own
 * `agent-preset/locked` refusal. That argument does not hold: the lock is decided
 * from *this* process's view, while a mirror's "has this Session started" is a
 * replay of the host's log, so the two can disagree — and a guard that fires only
 * when they agree is not a guard. These cases drive the adapter the way
 * `src/index.ts` installs it, so what they pin is the decision, not the plumbing.
 *
 * A **draft** is the exception that keeps the feature: its preset is chosen before
 * any remote Session exists and is consumed by `createSession`, so the stock method
 * has to keep answering there.
 *
 * @module test/mirror-agent-preset
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import { installMirroredAgentPreset } from '../../src/remote/namespaces.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** The stock preset registry, reduced to what the adapter replaces. */
interface PresetRegistry {
  select(agent: unknown, preset: string): string
}

/**
 * One mounted mirror, plus the preset registry the adapter patches.
 *
 * `stock` records every call that reached the unpatched method, which is how these
 * cases tell "the refusal happened" from "the refusal happened and then the local
 * write ran anyway".
 */
async function mounted() {
  const test = harness()
  const stock: Array<{ agent: unknown; preset: string }> = []
  const presets: PresetRegistry = {
    select: (agent, preset) => {
      stock.push({ agent, preset })
      return preset
    },
  }
  test.ctx.provide('agentPresets', presets as never)
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const restore = installMirroredAgentPreset(test.ctx, test.service)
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

describe('switching the Agent preset of a mirrored Session', () => {
  it('refuses a materialized mirror instead of appending a preset the host never wrote', async () => {
    await withMounted(async test => {
      const error = (() => {
        try {
          test.presets.select({ id: test.record.localSessionId }, 'ptc')
          return undefined
        } catch (caught) {
          return caught
        }
      })()

      assert.ok(error instanceof LocalError, 'the refusal is the mirror\'s own named failure')
      assert.equal(error.code, 'mirror/unsupported')
      assert.equal(error.retryable, false, 'a preset a host already fixed is not worth retrying')
      assert.equal(error.ui?.key, 'error.mirrorAgentPresetUnsupported')
      assert.deepEqual(
        (error.details as { operation?: unknown }).operation,
        'agentPresets/select',
        'the refusal names the operation, so the log line says what was asked for',
      )
      assert.deepEqual(test.stock, [], 'nothing reached the stock method, so nothing was appended')
    })
  })

  it('leaves a draft on the stock method, because its preset still decides something', async () => {
    // A draft has no remote Session yet, and `createSession` consumes the preset it
    // carries. Refusing here would take away the one place a preset choice is still
    // meaningful, and would leave an empty composer unable to start a Session.
    await withMounted(async test => {
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })

      const answered = test.presets.select({ id: blank.localSessionId }, 'ptc')

      assert.equal(answered, 'ptc', 'the draft is answered by the stock registry')
      assert.deepEqual(test.stock.map(call => call.preset), ['ptc'],
        'and it is the stock method that answered, not this adapter')
    })
  })

  it('leaves an ordinary local Session alone', async () => {
    await withMounted(async test => {
      const answered = test.presets.select({ id: 'session-not-a-mirror' }, 'standard')

      assert.equal(answered, 'standard')
      assert.deepEqual(test.stock.map(call => call.preset), ['standard'])
    })
  })

  it('falls through for an agent it cannot identify', async () => {
    // A caller that passes something without an id is not a Session this adapter can
    // judge. Delegating keeps the stock method's own refusal (or its own behaviour)
    // in charge instead of inventing one from a missing field.
    await withMounted(async test => {
      assert.equal(test.presets.select(undefined, 'standard'), 'standard')
      assert.equal(test.stock.length, 1)
    })
  })
})
