/**
 * A draft's first prompt has to carry its attachments.
 *
 * `acceptance.md` recorded `attachment-roundtrip` as a confirmed product defect:
 * the attachment chip rendered locally, the remote Session was created, and its
 * log held three setting events with `promptCount: 0` and no warning on either
 * side. The root cause written down there was a lost queue hand-off inside
 * `#materializeBlankOnce` — "the queue was moved, why was nothing sent" — but that
 * migration was deleted before the note was written, so the note describes code
 * that no longer exists and cannot be the explanation.
 *
 * What remains testable without a host is the service-level question: starting
 * from a draft, does `send()` with a file part reach `promptSession` carrying that
 * part? This case answers exactly that, and nothing about the browser: the
 * composer half is a different layer and the acceptance scenario owns it.
 *
 * The distinction matters when this passes. It would mean the fault is above this
 * seam — in what the composer hands the Agent, or in what the scenario asserts —
 * rather than in the forwarding path, and the open item then belongs to the
 * scenario rather than to `#sendPrompt`.
 *
 * @module test/draft-attachment-forward
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness } from '../support/mirror-fixture.ts'

/** Bytes one case stages as an attached file. */
const FILE_BYTES = new TextEncoder().encode('the file the user attached\n')

/** The staged reference a prompt part carries, as the real composer mints one. */
const STAGED = { attachmentId: 'sha256:staged-draft-file', name: 'notes.txt', bytes: FILE_BYTES.byteLength }

/**
 * Pump until `done` holds, failing rather than returning quietly.
 *
 * A wait that gives up silently let the assertions after it run against a state
 * the mirror never reached, which reads as a pass.
 * @param done - condition being waited for.
 * @param attempts - 5ms ticks to give it.
 */
async function waitFor(done: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (done()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`waitFor: the condition did not hold within ${attempts} ticks`)
}

describe('a draft prompt with a file part', () => {
  it('reaches the host with the file, not just its text', async () => {
    const test = harness()
    try {
      await test.service.start()
      // The bytes have to be readable on this side before the part can be carried:
      // `#promptContent` reads them out of the local store and inlines them, because
      // the local receipt cannot survive the tunnel.
      test.setLocalAttachment(STAGED, { data: FILE_BYTES, name: 'notes.txt' })

      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId, 'the fixture mirrors a workspace')
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown): void
      }
      assert.ok(lazy !== undefined, 'the draft registered an Agent')

      lazy.send({
        id: 'message-with-file',
        role: 'user',
        content: [
          { type: 'text', text: 'please read this' },
          { type: 'file', attachment: STAGED },
        ],
      })

      await waitFor(() => test.prompts.length > 0)
      assert.equal(test.prompts.length, 1, 'the first prompt materialized the Session and was forwarded')
      const prompt = test.prompts[0]
      assert.ok(prompt !== undefined)

      const parts = prompt.content ?? []
      const files = parts.filter(part => part.type === 'file')
      assert.equal(files.length, 1, 'the file part reached the host, rather than being dropped on the way')
      const carried = files[0] as { data?: unknown; name?: unknown }
      assert.equal(
        Buffer.from(String(carried.data), 'base64').toString('utf8'),
        Buffer.from(FILE_BYTES).toString('utf8'),
        'the bytes the user attached are the bytes that travel',
      )
      assert.equal(carried.name, 'notes.txt', 'the display name came from the staged reference')
      assert.equal(
        parts.filter(part => part.type === 'text').length,
        1,
        'the text part is forwarded beside the file rather than instead of it',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
