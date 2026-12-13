/**
 * A preset switch on a Session that exists on its host is forwarded to that host.
 *
 * `agent-preset/selected` is a Session-log fact, and the log a materialized mirror
 * holds belongs to the host. The stock `agentPresets.select` appends it here, where
 * it becomes a node the host never wrote and `#transcriptBeyondRecord` reads it as
 * remote content.
 *
 * The adapter refused for a while, on two arguments. The first — that the host
 * fixed the preset at creation — is simply not what DSH does: its registry
 * recomposes the Agent and appends the node, and refuses only a Session that has
 * already run a turn (`agent-preset/locked`). The second is the interesting one:
 * that lock is decided from *the process reading it*, so a local guard would be
 * judging from this machine's replay. It is a real trap, and the answer is not to
 * guard harder but to stop guessing — the host answers, and its answer travels
 * back. These cases pin exactly that.
 *
 * A **draft** is the exception that keeps the feature local: its preset is chosen
 * before any remote Session exists and is consumed by `createSession`.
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
  select(agent: unknown, preset: string): string | Promise<string>
}

/**
 * One mounted mirror, plus the preset registry the adapter patches.
 *
 * `stock` records every call that reached the unpatched method, which is how these
 * cases tell "the host was asked" from "the host was asked and then the local write
 * ran anyway".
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
  it('asks the host, and answers the id the host committed', async () => {
    await withMounted(async test => {
      const answer = await test.presets.select({ id: test.record.localSessionId }, 'ptc')
      assert.equal(answer, 'ptc', 'the committed id comes back to the caller')
      assert.deepEqual(test.presetSelections, [{
        hostId: 'host-test',
        sessionId: test.record.remoteSessionId,
        preset: 'ptc',
      }], 'the host was asked, with the remote Session id rather than the local one')
      assert.deepEqual(test.stock, [], 'nothing reached the stock method, so nothing was appended here')
    })
  })

  it('carries the host\'s own refusal instead of turning it into a mirror error', async () => {
    // This is the reason the adapter forwards at all. DSH refuses a switch on a
    // Session that has already started, and that sentence explains itself; a local
    // guard would read this machine's replay and could disagree with the host about
    // whether the Session started, so it would sometimes refuse a legal switch and
    // sometimes allow an illegal one.
    await withMounted(async test => {
      test.setFailSelectPreset(new LocalError('request/invalid', 'This session has already started'))
      await assert.rejects(
        async () => await test.presets.select({ id: test.record.localSessionId }, 'ptc'),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.equal(error.retryable, false)
          assert.equal(error.ui?.key, 'error.mirrorAgentPresetRefused')
          assert.match(error.message, /already started/u, 'the host\'s sentence survives')
          return true
        },
      )
      assert.deepEqual(test.stock, [], 'a refusal must not fall through to the local write')
    })
  })

  it('leaves a draft on the stock method, because its preset still decides something', async () => {
    // A draft has no remote Session yet, and `createSession` consumes the preset it
    // carries. Forwarding here would ask a host about a Session it has not created,
    // and refusing would leave an empty composer unable to start one.
    await withMounted(async test => {
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })

      const answered = await test.presets.select({ id: blank.localSessionId }, 'ptc')

      assert.equal(answered, 'ptc', 'the draft is answered by the stock registry')
      assert.deepEqual(test.stock.map(call => call.preset), ['ptc'],
        'and it is the stock method that answered, not this adapter')
      assert.deepEqual(test.presetSelections, [], 'the host was not asked about a Session it has not created')
    })
  })

  it('leaves an ordinary local Session alone', async () => {
    await withMounted(async test => {
      await test.presets.select({ id: 'local-plain' }, 'ptc')
      assert.deepEqual(test.stock, [{ agent: { id: 'local-plain' }, preset: 'ptc' }],
        'the stock method owns a Session this machine runs')
      assert.deepEqual(test.presetSelections, [], 'no host traffic for a local Session')
    })
  })

  it('falls through for an agent it cannot identify', async () => {
    await withMounted(async test => {
      await test.presets.select({}, 'ptc')
      assert.equal(test.stock.length, 1, 'an unidentifiable agent keeps the stock method')
    })
  })
})
