/**
 * A mirrored Session's subagent start carrying a file, and the refusals around it.
 *
 * The forwarded start used to forward text only: this side read the activation
 * spec's parts, kept the `text` ones, and raised `mirror/unsupported` for
 * anything else with a sentence about there being no admission path on the host.
 * That was true and it was a wall — a delegation that needed to hand over a
 * document could only describe it and hope the child found it.
 *
 * The host has an admission path now (`fileUploads.uploadStream`, the same call
 * the prompt route makes), so the wall moves: a file part is forwarded as bytes,
 * and the two failures that remain are named rather than guessed at. A host that
 * cannot admit a file is `agent/unavailable`, and a file over the forward limit
 * fails here with the limit named, before anything crosses.
 *
 * @module test/mirror-subagent-attachments
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MAX_FORWARDED_FILE_BYTES } from '../../src/limits.ts'
import { LocalError } from '../../src/errors.ts'
import type { MirrorLocalFiles } from '../../src/mirror/service.ts'

import { DEFAULT_CAPABILITIES, harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** One mounted fixture, as the cases below receive it. */
type Mounted = ReturnType<typeof harness> & {
  readonly record: { readonly localSessionId: string; readonly anchor: string }
}

/** A local-file seam holding the given absolute paths. */
function localFilesWith(entries: Record<string, string | Buffer>): MirrorLocalFiles {
  return {
    async stat(path) {
      const value = entries[path]
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      const data = typeof value === 'string' ? Buffer.from(value) : value
      return { isFile: () => true, isDirectory: () => false, size: data.byteLength }
    },
    async readFile(path) {
      const value = entries[path]
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return typeof value === 'string' ? Buffer.from(value) : value
    },
  }
}

/** Mirror `parent` as a local Session and hand back its record. */
async function mounted(
  capabilities: readonly string[] = DEFAULT_CAPABILITIES,
  options: { localFiles?: MirrorLocalFiles; platform?: NodeJS.Platform } = {},
): Promise<Mounted> {
  const test = harness(undefined, options.localFiles, options.platform)
  test.setCapabilities([...capabilities])
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  return { ...test, record }
}

/** Run one case against a mounted mirror and always tear it down. */
async function withMounted(
  body: (test: Mounted) => Promise<void>,
  capabilities: readonly string[] = DEFAULT_CAPABILITIES,
  options: { localFiles?: MirrorLocalFiles; platform?: NodeJS.Platform } = {},
): Promise<void> {
  const test = await mounted(capabilities, options)
  try {
    await body(test)
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
}

/** One staged local file, as the composer saw it. */
function stagedFile(name: string, data: Buffer) {
  return { attachment: { attachmentId: `sha256:${'c'.repeat(64)}`, name, bytes: data.byteLength }, name }
}

describe('a forwarded subagent prompt carrying a file', () => {
  it('still forwards text unchanged', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        provider: 'fork',
        label: 'Handoff document',
        prompt: [{ type: 'text', text: 'write the handoff document' }],
        delivery: 'caller',
      })
      assert.ok(started !== undefined)
      assert.deepEqual(test.subagentStarts[0]?.request.prompt, [
        { type: 'text', text: 'write the handoff document' },
      ])
    })
  })

  it('resolves a local @ file reference in the start text into a file part', async () => {
    const local = '/data/local/plan.md'
    const data = Buffer.from('# plan\n')
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        provider: 'fork',
        label: 'Plan handoff',
        prompt: [{ type: 'text', text: `@${local} follow this plan` }],
        delivery: 'caller',
      })
      assert.ok(started !== undefined)
      assert.deepEqual(test.subagentStarts[0]?.request.prompt, [
        { type: 'text', text: '[plan.md] follow this plan' },
        { type: 'file', data: data.toString('base64'), name: 'plan.md' },
      ])
    }, DEFAULT_CAPABILITIES, { localFiles: localFilesWith({ [local]: data }), platform: 'linux' })
  })

  it('carries the file part as bytes the host can admit', async () => {
    await withMounted(async test => {
      const data = Buffer.from('the handoff document')
      // One object, referenced twice: the local store is keyed by the reference's
      // identity, so two equal literals are two different attachments.
      const staged = stagedFile('handoff.md', data)
      test.setLocalAttachment(staged.attachment, { data, name: 'handoff.md' })
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        provider: 'fork',
        label: 'Handoff document',
        prompt: [
          { type: 'text', text: 'read the attachment' },
          { type: 'file', ...staged },
        ],
        delivery: 'caller',
      })
      assert.ok(started !== undefined)
      assert.deepEqual(test.subagentStarts[0]?.request.prompt, [
        { type: 'text', text: 'read the attachment' },
        { type: 'file', data: data.toString('base64'), name: 'handoff.md' },
      ], 'the exact bytes travel, with the display name the user gave them')
    })
  })

  it('refuses a file over the forward limit, naming the limit', async () => {
    await withMounted(async test => {
      // One byte past the cap, so the boundary is what is being measured rather
      // than an obviously enormous buffer.
      const data = Buffer.alloc(MAX_FORWARDED_FILE_BYTES + 1, 1)
      const staged = stagedFile('huge.bin', data)
      test.setLocalAttachment(staged.attachment, { data, name: 'huge.bin' })
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          provider: 'fork',
          label: 'Handoff document',
          prompt: [{ type: 'file', ...staged }],
          delivery: 'caller',
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /forward limit/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_BYTES / (1024 * 1024) } })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'an oversized file never leaves this side')
    })
  })

  it('names the reinstall when the host cannot admit a file at all', async () => {
    // `subagent.start` without `subagent.files`: the exact mixed-version host the
    // capability exists to describe. Sending the bytes would have the host refuse
    // the start it otherwise serves, which reads as a broken plugin rather than
    // as an agent one release behind.
    await withMounted(async test => {
      const data = Buffer.from('bytes')
      const staged = stagedFile('notes.txt', data)
      test.setLocalAttachment(staged.attachment, { data, name: 'notes.txt' })
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          provider: 'fork',
          label: 'Handoff document',
          prompt: [{ type: 'file', ...staged }],
          delivery: 'caller',
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /predates this route/u)
          assert.deepEqual(error.ui, { key: 'error.agentOutdated' })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'nothing is asked of an agent that cannot carry the bytes')
    }, DEFAULT_CAPABILITIES.filter(capability => capability !== 'subagent.files'))
  })

  it('carries an image part as base64 bytes plus its media type', async () => {
    await withMounted(async test => {
      const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
      const staged = stagedImage('shot.png', data, 'image/png')
      test.setLocalAttachment(staged.attachment, { data, mediaType: 'image/png', name: 'shot.png' })
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        provider: 'fork',
        label: 'Screenshot handoff',
        prompt: [
          { type: 'text', text: 'look at the screenshot' },
          { type: 'image', ...staged },
        ],
        delivery: 'caller',
      })
      assert.ok(started !== undefined)
      assert.deepEqual(test.subagentStarts[0]?.request.prompt, [
        { type: 'text', text: 'look at the screenshot' },
        { type: 'image', data: data.toString('base64'), mediaType: 'image/png', name: 'shot.png' },
      ], 'the image travels as base64 with the media type the local store verified')
    })
  })

  it('forwards one attachment identity only once across image parts', async () => {
    await withMounted(async test => {
      const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 4, 5])
      const staged = stagedImage('twice.png', data, 'image/png')
      test.setLocalAttachment(staged.attachment, { data, mediaType: 'image/png', name: 'twice.png' })
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        provider: 'fork',
        label: 'Screenshot handoff',
        prompt: [
          { type: 'image', ...staged },
          { type: 'image', ...staged },
        ],
        delivery: 'caller',
      })
      assert.ok(started !== undefined)
      assert.deepEqual(test.subagentStarts[0]?.request.prompt, [
        { type: 'image', data: data.toString('base64'), mediaType: 'image/png', name: 'twice.png' },
      ])
    })
  })

  it('names the reinstall when the host cannot admit an image at all', async () => {
    await withMounted(async test => {
      const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 6])
      const staged = stagedImage('shot.png', data, 'image/png')
      test.setLocalAttachment(staged.attachment, { data, mediaType: 'image/png', name: 'shot.png' })
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          provider: 'fork',
          label: 'Screenshot handoff',
          prompt: [{ type: 'image', ...staged }],
          delivery: 'caller',
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /predates this route/u)
          assert.deepEqual(error.ui, { key: 'error.agentOutdated' })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'nothing is asked of an agent that cannot carry the image')
    }, DEFAULT_CAPABILITIES.filter(capability => capability !== 'subagent.images'))
  })

  it('refuses an image whose store entry carries no media type', async () => {
    await withMounted(async test => {
      const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 7])
      const staged = stagedImage('untyped.png', data, undefined)
      test.setLocalAttachment(staged.attachment, { data, name: 'untyped.png' })
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          provider: 'fork',
          label: 'Screenshot handoff',
          prompt: [{ type: 'image', ...staged }],
          delivery: 'caller',
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /no media type/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorImageMediaTypeMissing' })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'an image with no media type never leaves this side')
    })
  })

  it('refuses an image part that names no staged attachment', async () => {
    await withMounted(async test => {
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          provider: 'fork',
          label: 'Screenshot handoff',
          prompt: [{ type: 'image' }],
          delivery: 'caller',
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /an image part carries no attachment/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentNotStaged' })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [])
    })
  })
})

/** One staged local image, as the composer saw it. */
function stagedImage(name: string, data: Buffer, mediaType: string | undefined) {
  return {
    attachment: {
      attachmentId: `sha256:${'d'.repeat(64)}`,
      name,
      bytes: data.byteLength,
      ...mediaType === undefined ? {} : { mediaType },
      width: 1,
      height: 1,
    },
    name,
  }
}
