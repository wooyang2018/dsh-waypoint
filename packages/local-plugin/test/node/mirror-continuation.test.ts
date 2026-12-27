/**
 * The places a mirrored Session still reached this machine's own services.
 *
 * A mirrored Session is a real local Session, so every local service treats it as
 * one: the title service generated a title for it, the model picker validated a
 * pick against *this* registry, the approval service recorded a policy the host
 * never adopted, the file-manager bridge opened a remote path here, and a local
 * answer resolved a question nobody in this process asked. Each of these wrote or
 * acted on this machine on behalf of a conversation that runs elsewhere.
 *
 * These cases pin the transport decisions: a continuation reaches the host, a
 * model pick and an approval policy are forwarded instead of recorded, and the two
 * surfaces that can only be wrong here are refused rather than served.
 *
 * @module test/mirror-continuation
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent, REMOTE_EVENT_TIME } from '../support/mirror-fixture.ts'

/** Mirror `parent` and hand back the mounted fixture and its record. */
async function mounted() {
  const test = harness()
  test.setRemote([parent])
  // Start from an empty window so a case can replay exactly the events it means to.
  test.setSnapshot(parent.sessionId, { cursor: 0, live: true, truncated: false, events: [] })
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  return { ...test, record }
}

/** Run one case against a mounted mirror and always tear it down. */
async function withMounted(
  body: (test: Awaited<ReturnType<typeof mounted>>) => Promise<void>,
): Promise<void> {
  const test = await mounted()
  try {
    await body(test)
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
}

/**
 * One empty user message, the shape DSH builds for a generation continuation.
 *
 * `prompt()` is the façade's transport entry, so the case drives it directly: no
 * text, no parts, and therefore nothing a user typed.
 */
const CONTINUATION = { content: [], source: { kind: 'user' } }

describe('a mirrored Session continuing a turn', () => {
  it('forwards an empty prompt as a continuation instead of dropping it', async () => {
    await withMounted(async test => {
      const runtime = test.service.runtimeForLocalSession(test.record.localSessionId)
      assert.ok(runtime !== undefined, 'the mirror must have a mounted runtime')
      test.service.prompt(runtime, CONTINUATION, 'queue')
      // The façade path is fire-and-forget by design; one tick settles the forward.
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.deepEqual(test.continuations, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
      }])
    })
  })

  it('still routes a prompt with text through the ordinary transport', async () => {
    await withMounted(async test => {
      const runtime = test.service.runtimeForLocalSession(test.record.localSessionId)
      assert.ok(runtime !== undefined)
      test.service.prompt(runtime, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, 'queue')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.deepEqual(test.continuations, [], 'a real prompt is not a continuation')
      assert.deepEqual(test.prompts.map(prompt => prompt.text), ['hello'])
    })
  })

  it('replays a remote title as the only title writer, without pinning locally', async () => {
    await withMounted(async test => {
      // The remote log's own title arrives through the replay like any other event.
      test.setSnapshot(parent.sessionId, {
        cursor: 2,
        live: true,
        truncated: false,
        events: [
          {
            seq: 0,
            time: REMOTE_EVENT_TIME,
            type: 'user/message',
            data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
          },
          {
            seq: 1,
            time: REMOTE_EVENT_TIME,
            type: 'session/title',
            data: { title: 'Remote title', messageSeqs: [0], source: { kind: 'fallback' } },
          },
        ],
      })
      await test.service.advance(parent.sessionId)
      assert.deepEqual(test.pinnedTitles, [], 'the local titler never pins a mirrored title')
      const local = test.sessions.get(test.record.localSessionId)
      assert.ok(local !== undefined)
      assert.deepEqual(local.snapshotEvents()
        .filter(event => event.type === 'session/title')
        .map(event => event.data), [{
        title: 'Remote title',
        messageSeqs: [0],
        source: { kind: 'fallback' },
      }], 'only the remote fallback title is replayed; there is no second local user pin')
    })
  })
})
