/**
 * The cumulative attachment budget one mirrored prompt is measured against.
 *
 * A single file is capped at `MAX_FORWARDED_FILE_BYTES` (9 MiB) because base64
 * expands it into the remote agent's 12 MiB prompt body. That per-file check is
 * not a body budget: images had no byte check at all, and several files or
 * images that each passed their own rule could sum past the remote route's cap
 * and turn into a generic `request/too-large` after the prompt had crossed the
 * tunnel. These cases drive the real service prompt path (`#promptContent`,
 * `#resolveTextReferences`, attachment forwarding and the budget right before
 * `promptSession`) and assert the local refusal names the contributing files,
 * reaches the client notice with the localized ui key, and sends nothing.
 *
 * @module test/mirror-attachment-budget
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AGENT_PROMPT_BODY_BYTES } from '@dsh-waypoint/protocol'
import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_PROMPT_BYTES, MAX_FORWARDED_PROMPT_MB } from '../../src/limits.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

const MIB = 1024 * 1024

async function mounted(localFiles?: import('../../src/mirror/service.ts').MirrorLocalFiles, platform?: NodeJS.Platform) {
  const test = harness(undefined, localFiles, platform)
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

/** Let the asynchronous send chain settle (forwarded prompt, notice or warning). */
function settle(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 120))
}

function userMessage(content: readonly unknown[]) {
  return { role: 'user', content }
}

/** One local image reference whose bytes are `size` repeated bytes. */
function image(size: number, tag: number) {
  return {
    attachment: {
      attachmentId: `sha256:${String(tag).padStart(64, String(tag))}`,
      mediaType: 'image/png',
      bytes: size,
      width: 1,
      height: 1,
    },
    name: `image-${tag}.png`,
  }
}

function stagedFile(name: string, size: number, tag: number) {
  const attachment = { attachmentId: `sha256:${String(tag).padStart(64, String(tag))}`, name, bytes: size }
  return { attachment, name }
}

/** The one prompt-failure notice the fixture queued, if any. */
function promptNotice(test: Awaited<ReturnType<typeof mounted>>) {
  const notices = test.service.takeNotices() as readonly {
    kind: string
    ui?: { key: string; params?: Record<string, unknown> }
  }[]
  return notices.find(notice => notice.kind === 'mirrorPromptFailed')
}

/** Bare local payload sizes; the prompt body carries their base64, as the service checks. */
function encoded(bytes: number): number {
  return 4 * Math.ceil(bytes / 3)
}

describe('cumulative attachment budget for one mirrored prompt', () => {
  it('refuses two images whose encoded sizes sum past the prompt body cap, naming both', async () => {
    const test = await mounted()
    try {
      // 7 MiB each: individually allowed (images have no single-image cap here),
      // together about 18.7 MiB base64 against the 12 MiB body limit.
      const first = image(7 * MIB, 1)
      const second = image(7 * MIB, 2)
      test.setLocalAttachment(first.attachment, { data: Buffer.alloc(7 * MIB, 1), mediaType: 'image/png', name: first.name })
      test.setLocalAttachment(second.attachment, { data: Buffer.alloc(7 * MIB, 1), mediaType: 'image/png', name: second.name })
      test.agent.send(userMessage([
        { type: 'text', text: 'look at these' },
        { type: 'image', ...first },
        { type: 'image', ...second },
      ]))
      await settle()
      assert.equal(test.prompts.length, 0, 'nothing may be sent when the body cannot fit')
      const notice = promptNotice(test)
      assert.ok(notice !== undefined, 'the refusal reaches the client notice channel')
      assert.deepEqual(notice.ui, {
        key: 'error.mirrorPromptTooLarge',
        params: { limit: MAX_FORWARDED_PROMPT_MB, names: `${first.name}, ${second.name}` },
      })
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('refuses a mixed image and file prompt that individually pass their own limits', async () => {
    const test = await mounted()
    try {
      const picture = image(5 * MIB, 3)
      const report = stagedFile('report.pdf', 5 * MIB, 4)
      test.setLocalAttachment(picture.attachment, { data: Buffer.alloc(5 * MIB, 2), mediaType: 'image/png', name: picture.name })
      test.setLocalAttachment(report.attachment, { data: Buffer.alloc(5 * MIB, 3), name: report.name })
      test.agent.send(userMessage([
        { type: 'image', ...picture },
        { type: 'file', ...report },
      ]))
      await settle()
      assert.equal(test.prompts.length, 0, 'the mixed prompt never leaves this machine')
      const notice = promptNotice(test)
      assert.ok(notice !== undefined)
      // 5 MiB + 5 MiB is under 9 MiB per file, but both expand to ~6.67 MiB
      // base64, about 13.3 MiB together.
      assert.ok(encoded(5 * MIB) * 2 > AGENT_PROMPT_BODY_BYTES)
      assert.deepEqual(notice.ui, {
        key: 'error.mirrorPromptTooLarge',
        params: { limit: MAX_FORWARDED_PROMPT_MB, names: `${picture.name}, ${report.name}` },
      })
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('counts a staged file and an @-referenced local file in the same budget', async () => {
    // A POSIX-spelled path with an injected local view, so the case is
    // portable across the Windows and Linux test hosts; the real service still
    // parses, classifies, reads and rewrites the reference itself.
    const referenced = '/waypoint-budget/notes.txt'
    const localFiles: import('../../src/mirror/service.ts').MirrorLocalFiles = {
      stat: async () => ({ isFile: () => true, isDirectory: () => false, size: 4 * MIB }),
      readFile: async () => Buffer.alloc(4 * MIB, 5),
    }
    const test = await mounted(localFiles, 'linux')
    try {
      const attached = stagedFile('big-attachment.bin', 6 * MIB, 5)
      test.setLocalAttachment(attached.attachment, { data: Buffer.alloc(6 * MIB, 4), name: attached.name })
      test.agent.send(userMessage([
        { type: 'text', text: `@${referenced} compare this` },
        { type: 'file', ...attached },
      ]))
      await settle()
      assert.equal(test.prompts.length, 0)
      const notice = promptNotice(test)
      assert.ok(notice !== undefined)
      assert.equal(notice.ui?.key, 'error.mirrorPromptTooLarge')
      // The rewritten referenced file is named by its basename, and the staged
      // attachment by its display name; both contributors are reported.
      assert.equal(notice.ui?.params?.limit, MAX_FORWARDED_PROMPT_MB)
      const names = String(notice.ui?.params?.names)
      assert.match(names, /notes\.txt/u)
      assert.match(names, /big-attachment\.bin/u)
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('forwards the same shapes when their encoded total stays within the cap', async () => {
    const test = await mounted()
    try {
      const picture = image(3 * MIB, 6)
      const report = stagedFile('small.pdf', 2 * MIB, 7)
      const pictureBytes = Buffer.alloc(3 * MIB, 6)
      const reportBytes = Buffer.alloc(2 * MIB, 7)
      test.setLocalAttachment(picture.attachment, { data: pictureBytes, mediaType: 'image/png', name: picture.name })
      test.setLocalAttachment(report.attachment, { data: reportBytes, name: report.name })
      test.agent.send(userMessage([
        { type: 'text', text: 'both fit' },
        { type: 'image', ...picture },
        { type: 'file', ...report },
      ]))
      await settle()
      assert.equal(test.prompts.length, 1, 'under the budget the prompt is sent as before')
      const content = test.prompts[0]?.content ?? []
      assert.deepEqual(content.map(part => part.type), ['text', 'image', 'file'])
      assert.ok(encoded(3 * MIB) + encoded(2 * MIB) <= MAX_FORWARDED_PROMPT_BYTES)
      assert.equal(test.prompts[0]?.text, 'both fit')
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('keeps the single-file limit and its message unchanged, and still accepts a file at the single-file cap', async () => {
    const over = await mounted()
    try {
      const tooBig = stagedFile('huge.bin', MAX_FORWARDED_FILE_BYTES + 1, 8)
      // The store chunks the stream; readAllBytes stops as soon as the cap is
      // crossed, so a small over-cap buffer is enough to hit the same refusal.
      over.setLocalAttachment(tooBig.attachment, { data: Buffer.alloc(MAX_FORWARDED_FILE_BYTES + 1, 1), name: tooBig.name })
      over.agent.send(userMessage([{ type: 'file', ...tooBig }]))
      await settle()
      assert.equal(over.prompts.length, 0)
      const notice = promptNotice(over)
      assert.ok(notice !== undefined)
      assert.deepEqual(notice.ui, {
        key: 'error.mirrorAttachmentTooLarge',
        params: { limit: 9 },
      }, 'one oversized file still gets the per-file refusal, not the cumulative one')
    } finally {
      await over.service.dispose(); await over.ctx.fiber.dispose()
    }

    const exact = await mounted()
    try {
      // Exactly 9 MiB base64-expands to the whole 12 MiB cap and is admitted.
      const atCap = stagedFile('at-cap.bin', MAX_FORWARDED_FILE_BYTES, 9)
      exact.setLocalAttachment(atCap.attachment, { data: Buffer.alloc(MAX_FORWARDED_FILE_BYTES, 1), name: atCap.name })
      exact.agent.send(userMessage([{ type: 'file', ...atCap }]))
      await settle()
      assert.equal(exact.prompts.length, 1, 'a single 9 MiB file still fits the prompt body exactly')
      assert.equal(exact.prompts[0]?.content?.find(part => part.type === 'file')?.name, 'at-cap.bin')
    } finally {
      await exact.service.dispose(); await exact.ctx.fiber.dispose()
    }
  })

})
