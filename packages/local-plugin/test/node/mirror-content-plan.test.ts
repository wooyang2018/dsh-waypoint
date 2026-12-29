/**
 * The one content planner behind all three mirrored prompt routes.
 *
 * These cases drive `planPromptContent` directly with a store double: every
 * input shape the top-level prompt, subagent start and subagent continuation
 * can carry is turned into the protocol wire shape, in prompt order, with
 * capability checks before any read and attachment identities deduplicated.
 *
 * @module test/mirror-content-plan
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import type { AgentCapability } from '@dsh-waypoint/protocol'
import { planPromptContent, type PromptPlanStrategy } from '../../src/mirror/content-plan.ts'
import type { AttachmentStore } from '../../src/mirror/attachments.ts'

interface StoredAttachment {
  readonly data: Buffer
  readonly mediaType?: string
  readonly name?: string
}

/** A store double keyed by the reference object identity. */
function storeDouble(entries: Map<unknown, StoredAttachment>): AttachmentStore {
  return {
    async readImage(ref: unknown) {
      const stored = entries.get(ref)
      if (stored === undefined) throw new Error('attachment not found')
      return { data: stored.data, mediaType: stored.mediaType, ref: { mediaType: stored.mediaType, name: stored.name } }
    },
    async *readFileStream(ref: unknown) {
      const stored = entries.get(ref)
      if (stored === undefined) throw new Error('attachment not found')
      yield stored.data
    },
  }
}

function strategy(overrides: Partial<PromptPlanStrategy> = {}): PromptPlanStrategy {
  return {
    fileCapability: 'subagent.prompt-files',
    operation: 'subagent prompt',
    hostId: 'host-1',
    localSessionId: 'session-1',
    supports: () => true,
    store: storeDouble(new Map()),
    ...overrides,
  }
}

function stagedFile(entries: Map<unknown, StoredAttachment>, bytes: Buffer, name = 'notes.txt') {
  const ref = { attachmentId: `sha256:${name}`, name, bytes: bytes.byteLength }
  entries.set(ref, { data: bytes, name })
  return ref
}

function stagedImage(entries: Map<unknown, StoredAttachment>, bytes: Buffer, mediaType = 'image/png', name = 'shot.png') {
  const ref = { attachmentId: `sha256:${name}`, mediaType, bytes: bytes.byteLength, width: 1, height: 1, name }
  entries.set(ref, { data: bytes, mediaType, name })
  return ref
}

function outdated(error: unknown): true {
  assert.ok(error instanceof LocalError, `expected LocalError, got ${String(error)}`)
  assert.equal(error.code, 'mirror/unsupported')
  assert.match(error.message, /predates this route/u)
  assert.deepEqual(error.ui, { key: 'error.agentOutdated' })
  return true
}

describe('planning one prompt content across the three routes', () => {
  it('runs text through the resolver and forwards the files it produced in order', async () => {
    const file = { type: 'file' as const, data: Buffer.from('notes').toString('base64'), name: 'notes.md' }
    const planned = await planPromptContent(
      [
        { type: 'text', text: '@local notes' },
        { type: 'text', text: '' },
      ],
      strategy({
        resolveText: async text => ({
          text: text === '@local notes' ? '[notes.md] notes' : '',
          files: text === '@local notes' ? [file] : [],
        }),
      }),
    )
    assert.deepEqual(planned, [
      { type: 'text', text: '[notes.md] notes' },
      { type: 'file', data: file.data, name: 'notes.md' },
    ])
  })

  it('drops empty text when no resolver is present and keeps other parts', async () => {
    const planned = await planPromptContent(
      [{ type: 'text', text: '' }, { type: 'image', data: 'AAAA', mediaType: 'image/png' }],
      strategy(),
    )
    assert.deepEqual(planned, [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }])
  })

  it('passes a browser-encoded image through untouched', async () => {
    const planned = await planPromptContent(
      [{ type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png', name: 'shot.png' }],
      strategy({ imageCapability: 'subagent.images' }),
    )
    assert.deepEqual(planned, [
      { type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png', name: 'shot.png' },
    ])
  })

  it('reads an image attachment from the local store with the store media type', async () => {
    const entries = new Map<unknown, StoredAttachment>()
    const image = Buffer.from([137, 80, 78, 71])
    const ref = stagedImage(entries, image)
    const planned = await planPromptContent(
      [{ type: 'image', attachment: ref, name: 'override.png' }],
      strategy({ imageCapability: 'subagent.images', store: storeDouble(entries) }),
    )
    assert.deepEqual(planned, [
      { type: 'image', data: image.toString('base64'), mediaType: 'image/png', name: 'override.png' },
    ])
  })

  it('refuses an image part with no attachment', async () => {
    await assert.rejects(
      planPromptContent([{ type: 'image' }], strategy()),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.match(error.message, /an image part carries no attachment/u)
        assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentNotStaged' })
        return true
      },
    )
  })

  it('refuses an image before reading when the host lacks the image capability', async () => {
    const entries = new Map<unknown, StoredAttachment>()
    const ref = stagedImage(entries, Buffer.from([1]))
    await assert.rejects(
      planPromptContent(
        [{ type: 'image', attachment: ref }],
        strategy({
          imageCapability: 'subagent.images',
          supports: capability => capability !== 'subagent.images',
          store: storeDouble(entries),
        }),
      ),
      outdated,
    )
  })

  it('passes verbatim file bytes through and keeps their display name', async () => {
    const planned = await planPromptContent(
      [{ type: 'file', data: 'aGVsbG8=', name: 'notes.txt' }],
      strategy(),
    )
    assert.deepEqual(planned, [{ type: 'file', data: 'aGVsbG8=', name: 'notes.txt' }])
  })

  it('reads a file attachment into bytes and deduplicates one identity across the prompt', async () => {
    const entries = new Map<unknown, StoredAttachment>()
    const bytes = Buffer.from('handoff')
    const ref = stagedFile(entries, bytes)
    const planned = await planPromptContent(
      [
        { type: 'file', attachment: ref, name: 'handoff.md' },
        { type: 'file', attachment: ref, name: 'handoff.md' },
      ],
      strategy({ store: storeDouble(entries) }),
    )
    assert.deepEqual(planned, [
      { type: 'file', data: bytes.toString('base64'), name: 'handoff.md' },
    ])
  })

  it('resolves a staged receipt into a file or image and deduplicates it', async () => {
    const entries = new Map<unknown, StoredAttachment>()
    const fileBytes = Buffer.from('staged file')
    const imageBytes = Buffer.from([137, 80, 78, 71, 1])
    const fileRef = stagedFile(entries, fileBytes)
    const imageRef = stagedImage(entries, imageBytes)
    const receipts = new Map<string, { type: 'file' | 'image'; attachment: unknown; name?: string }>([
      ['receipt-file', { type: 'file', attachment: fileRef, name: 'staged.txt' }],
      ['receipt-image', { type: 'image', attachment: imageRef, name: 'staged.png' }],
    ])
    const planned = await planPromptContent(
      [
        { type: 'file', receiptId: 'receipt-file' },
        { type: 'file', receiptId: 'receipt-image' },
        { type: 'file', receiptId: 'receipt-file' },
      ],
      strategy({
        store: storeDouble(entries),
        resolveReceipt: async receiptId => receipts.get(receiptId),
      }),
    )
    assert.deepEqual(planned, [
      { type: 'file', data: fileBytes.toString('base64'), name: 'staged.txt' },
      { type: 'image', data: imageBytes.toString('base64'), mediaType: 'image/png', name: 'staged.png' },
    ])
  })

  it('refuses a receipt that names nothing staged', async () => {
    await assert.rejects(
      planPromptContent([{ type: 'file', receiptId: 'gone' }], strategy({ resolveReceipt: async () => undefined })),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.match(error.message, /the file receipt names no upload staged on this machine/u)
        assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentNotStaged' })
        return true
      },
    )
  })

  it('refuses a file part that carries neither bytes, attachment nor receipt', async () => {
    await assert.rejects(
      planPromptContent([{ type: 'file' }], strategy()),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.match(error.message, /a file part carries no attachment/u)
        assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentNotStaged' })
        return true
      },
    )
  })

  it('refuses a file before reading when the host lacks the route capability', async () => {
    const capabilities: AgentCapability[] = ['subagent.files']
    const entries = new Map<unknown, StoredAttachment>()
    const ref = stagedFile(entries, Buffer.from('bytes'))
    await assert.rejects(
      planPromptContent(
        [{ type: 'file', attachment: ref }],
        strategy({
          fileCapability: 'subagent.prompt-files',
          supports: capability => capabilities.includes(capability),
          store: storeDouble(entries),
        }),
      ),
      outdated,
    )
  })

  it('names the local store when an attachment read has no attachment service', async () => {
    const entries = new Map<unknown, StoredAttachment>()
    const ref = stagedFile(entries, Buffer.from('bytes'))
    await assert.rejects(
      planPromptContent([{ type: 'file', attachment: ref }], strategy({ store: undefined })),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'mirror/attachments-unavailable')
        assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentServiceUnavailable' })
        return true
      },
    )
  })

  it('refuses an unknown part kind with the shared sentence', async () => {
    await assert.rejects(
      planPromptContent([{ type: 'audio', data: 'AAAA' }], strategy()),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'mirror/unsupported')
        assert.match(error.message, /a mirrored Session can forward text, file and image parts; a audio part/u)
        assert.deepEqual(error.ui, { key: 'error.mirrorUnsupported' })
        return true
      },
    )
  })

  it('refuses a prompt whose encoded attachment total exceeds the body budget', async () => {
    const big = 'A'.repeat(7 * 1024 * 1024)
    await assert.rejects(
      planPromptContent(
        [
          { type: 'image', data: big, mediaType: 'image/png', name: 'one.png' },
          { type: 'image', data: big, mediaType: 'image/png', name: 'two.png' },
        ],
        strategy(),
      ),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.deepEqual(error.ui, {
          key: 'error.mirrorPromptTooLarge',
          params: { limit: 12, names: 'one.png, two.png' },
        })
        return true
      },
    )
  })
})
