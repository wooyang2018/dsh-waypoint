/**
 * Browser-authored uploads staged for a mirrored subagent, and their host routes.
 *
 * DSH's local upload store refuses a child Session, so the plugin stages the
 * bytes itself and keeps the receipt until the continuation that cites it is
 * forwarded or discarded. These cases drive the staging methods on the mirror
 * service, the bounded tables behind them, and the three host API endpoints the
 * browser bridge calls.
 *
 * @module test/mirror-subagent-staging
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import { HOST_API_PATH } from '../../src/host-api/contract.ts'
import { registerHostApi } from '../../src/host-api/handler.ts'
import { MAX_FORWARDED_FILE_MB } from '../../src/limits.ts'
import { SubagentAttachmentStaging } from '../../src/mirror/subagent-staging.ts'
import { mirroredNamespaceFixture, type MirroredNamespaceFixture } from '../support/mirrored-namespace-fixture.ts'

/** Register the host API over the fixture and answer parsed route responses. */
function hostRoute(f: MirroredNamespaceFixture) {
  let routeFetch: ((request: Request) => Promise<Response>) | undefined
  const dispose = registerHostApi({
    connection: {
      fetch: {
        register: (route: { fetch(request: Request): Promise<Response> }) => {
          routeFetch = request => route.fetch(request)
          return async () => {}
        },
      },
    },
    get: (name: string) => f.ctx.get(name as never),
  } as never, f.hostCalls.hosts, f.mirrors)
  return {
    dispose,
    async post(endpoint: string, payload: unknown) {
      assert.ok(routeFetch !== undefined)
      const response = await routeFetch(new Request(`http://localhost${HOST_API_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload }),
      }))
      return await response.json() as {
        ok: boolean
        value?: unknown
        error?: { code?: string; message?: string; ui?: { key?: string; params?: Record<string, unknown> } }
      }
    },
  }
}

function notStaged(error: unknown): true {
  assert.ok(error instanceof LocalError, `expected LocalError, got ${String(error)}`)
  assert.equal(error.code, 'request/invalid')
  assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentNotStaged' })
  return true
}

describe('staging browser uploads for a mirrored subagent', () => {
  it('stages a file, associates its position, and clears both after discard', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const bytes = Buffer.from('browser upload bytes')
      const staged = await f.mirrors.stageSubagentAttachment(f.childSessionId, {
        type: 'file',
        data: bytes.toString('base64'),
        name: 'notes.txt',
      })
      assert.equal(staged.handled, true)
      if (!staged.handled) return
      assert.equal(typeof staged.value.receiptId, 'string')
      assert.equal((staged.value.file as { name?: string }).name, 'notes.txt')
      assert.deepEqual(
        f.mirrors.associateSubagentPromptParts(f.childSessionId, 'request-1', [
          { index: 2, receiptId: staged.value.receiptId },
        ]),
        { handled: true },
      )
      assert.deepEqual(f.mirrors.discardSubagentPromptParts(f.childSessionId, 'request-1'), { handled: true })
      await assert.rejects(
        Promise.resolve().then(() => f.mirrors.associateSubagentPromptParts(f.childSessionId, 'request-2', [
          { index: 0, receiptId: staged.value.receiptId },
        ])),
        notStaged,
      )
    } finally {
      await f.teardown()
    }
  })

  it('stages an image only with an accepted media type and within the image bounds', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      const staged = await f.mirrors.stageSubagentAttachment(f.childSessionId, {
        type: 'image',
        data: image.toString('base64'),
        mediaType: 'image/png',
        name: 'shot.png',
      })
      assert.equal(staged.handled, true)
      if (staged.handled) {
        assert.equal(typeof staged.value.receiptId, 'string')
        assert.equal((staged.value.image as { mediaType?: string }).mediaType, 'image/png')
      }
      await assert.rejects(
        Promise.resolve().then(() => f.mirrors.stageSubagentAttachment(f.childSessionId, {
          type: 'image',
          data: image.toString('base64'),
        })),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /needs a media type/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorImageMediaTypeMissing' })
          return true
        },
      )
      await assert.rejects(
        Promise.resolve().then(() => f.mirrors.stageSubagentAttachment(f.childSessionId, {
          type: 'image',
          data: image.toString('base64'),
          mediaType: 'image/bmp',
        })),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /not accepted by this installation/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorImageMediaTypeMissing' })
          return true
        },
      )
      const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 7)
      await assert.rejects(
        Promise.resolve().then(() => f.mirrors.stageSubagentAttachment(f.childSessionId, {
          type: 'image',
          data: oversized.toString('base64'),
          mediaType: 'image/png',
        })),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /forward limit/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentTooLarge', params: { limit: 5 } })
          return true
        },
      )
    } finally {
      await f.teardown()
    }
  })

  it('refuses a staged file over the forward limit before storing it', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const oversized = Buffer.alloc(Math.floor(12 * 1024 * 1024 * 3 / 4) + 1, 3)
      await assert.rejects(
        Promise.resolve().then(() => f.mirrors.stageSubagentAttachment(f.childSessionId, {
          type: 'file',
          data: oversized.toString('base64'),
          name: 'huge.bin',
        })),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /forward limit/u)
          assert.deepEqual(error.ui, { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_MB } })
          return true
        },
      )
    } finally {
      await f.teardown()
    }
  })

  it('answers handled: false for a Session that is not a mirrored child', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.deepEqual(await f.mirrors.stageSubagentAttachment(f.localSessionId, {
        type: 'file',
        data: Buffer.from('x').toString('base64'),
      }), { handled: false })
      assert.deepEqual(f.mirrors.associateSubagentPromptParts('session-native', 'request-1', []), { handled: false })
      assert.deepEqual(f.mirrors.discardSubagentPromptParts('session-native', 'request-1'), { handled: false })
      assert.deepEqual(f.mirrors.associateSubagentPromptParts(f.localSessionId, 'request-1', []), { handled: false })
    } finally {
      await f.teardown()
    }
  })

  it('refuses an association citing a receipt that was never staged', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      await assert.rejects(
        Promise.resolve().then(() => f.mirrors.associateSubagentPromptParts(f.childSessionId, 'request-1', [
          { index: 0, receiptId: 'missing-receipt' },
        ])),
        (error: unknown) => {
          assert.ok(notStaged(error))
          assert.match((error as LocalError).message, /no longer available on this machine/u)
          return true
        },
      )
    } finally {
      await f.teardown()
    }
  })
})

describe('the host API routes for staged subagent uploads', () => {
  it('stages, associates and discards over HTTP and keeps zero-byte files', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const route = hostRoute(f)
      const bytes = Buffer.from('route upload')
      const staged = await route.post('host/subagent/attachment', {
        localSessionId: f.childSessionId,
        type: 'file',
        data: bytes.toString('base64'),
        name: 'route.txt',
      })
      assert.equal(staged.ok, true)
      const stagedValue = staged.value as { handled: boolean; value: { receiptId: string; file: unknown } }
      assert.equal(stagedValue.handled, true)
      assert.equal(typeof stagedValue.value.receiptId, 'string')
      const associated = await route.post('host/subagent/prompt-parts', {
        localSessionId: f.childSessionId,
        requestId: 'request-http',
        parts: [{ index: 1, receiptId: stagedValue.value.receiptId }],
      })
      assert.deepEqual(associated, { ok: true, value: { handled: true } })
      const discarded = await route.post('host/subagent/prompt-parts/discard', {
        localSessionId: f.childSessionId,
        requestId: 'request-http',
      })
      assert.deepEqual(discarded, { ok: true, value: { handled: true } })
      const empty = await route.post('host/subagent/attachment', {
        localSessionId: f.childSessionId,
        type: 'file',
        data: '',
        name: 'empty.txt',
      })
      assert.equal(empty.ok, true, 'a zero-byte file carries empty base64 and is still a valid upload')
      assert.equal((empty.value as { handled: boolean }).handled, true)
      route.dispose()
    } finally {
      await f.teardown()
    }
  })

  it('answers handled: false for a non-mirrored Session through HTTP', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const route = hostRoute(f)
      assert.deepEqual(await route.post('host/subagent/attachment', {
        localSessionId: 'session-native',
        type: 'file',
        data: 'eA==',
      }), { ok: true, value: { handled: false } })
      assert.deepEqual(await route.post('host/subagent/prompt-parts', {
        localSessionId: 'session-native',
        requestId: 'request-1',
        parts: [],
      }), { ok: true, value: { handled: false } })
      assert.deepEqual(await route.post('host/subagent/prompt-parts/discard', {
        localSessionId: 'session-native',
        requestId: 'request-1',
      }), { ok: true, value: { handled: false } })
      route.dispose()
    } finally {
      await f.teardown()
    }
  })

  it('refuses malformed payloads with named fields', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const route = hostRoute(f)
      const badType = await route.post('host/subagent/attachment', {
        localSessionId: f.childSessionId, type: 'audio', data: 'eA==',
      })
      assert.equal(badType.ok, false)
      assert.equal(badType.error?.code, 'request/invalid')
      assert.match(badType.error?.message ?? '', /payload\.type must be "file" or "image"/u)
      const badParts = await route.post('host/subagent/prompt-parts', {
        localSessionId: f.childSessionId, requestId: 'request-1', parts: 'nope',
      })
      assert.equal(badParts.ok, false)
      assert.match(badParts.error?.message ?? '', /payload\.parts must be an array/u)
      const badIndex = await route.post('host/subagent/prompt-parts', {
        localSessionId: f.childSessionId, requestId: 'request-1', parts: [{ index: -1, receiptId: 'r' }],
      })
      assert.equal(badIndex.ok, false)
      assert.match(badIndex.error?.message ?? '', /payload\.parts\[\]\.index must be a non-negative integer/u)
      const badData = await route.post('host/subagent/attachment', {
        localSessionId: f.childSessionId, type: 'file', data: 42,
      })
      assert.equal(badData.ok, false)
      assert.match(badData.error?.message ?? '', /payload\.data must be a string/u)
      const missingSession = await route.post('host/subagent/prompt-parts/discard', {
        requestId: 'request-1',
      })
      assert.equal(missingSession.ok, false)
      assert.match(missingSession.error?.message ?? '', /payload\.localSessionId must be a non-empty string/u)
      route.dispose()
    } finally {
      await f.teardown()
    }
  })

  it('carries a staging refusal with its ui key back through the route', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const route = hostRoute(f)
      const missingMediaType = await route.post('host/subagent/attachment', {
        localSessionId: f.childSessionId,
        type: 'image',
        data: 'eA==',
      })
      assert.equal(missingMediaType.ok, false)
      assert.equal(missingMediaType.error?.code, 'request/invalid')
      assert.deepEqual(missingMediaType.error?.ui, { key: 'error.mirrorImageMediaTypeMissing' })
      route.dispose()
    } finally {
      await f.teardown()
    }
  })
})

describe('the bounded staging tables', () => {
  it('evicts the oldest receipt and association past their caps', () => {
    const staging = new SubagentAttachmentStaging()
    for (let index = 0; index < 257; index += 1) {
      staging.stageReceipt('child-a', `receipt-${String(index)}`, {
        type: 'file',
        attachment: { attachmentId: `id-${String(index)}` },
      })
    }
    assert.equal(staging.receipt('child-a', 'receipt-0'), undefined)
    assert.notEqual(staging.receipt('child-a', 'receipt-1'), undefined)
    assert.notEqual(staging.receipt('child-a', 'receipt-256'), undefined)
    for (let index = 0; index < 129; index += 1) {
      staging.associate('child-a', `request-${String(index)}`, [{ index: 0, receiptId: `receipt-${String(index + 1)}` }])
    }
    assert.equal(staging.association('child-a', 'request-0'), undefined)
    assert.notEqual(staging.association('child-a', 'request-1'), undefined)
    assert.notEqual(staging.association('child-a', 'request-128'), undefined)
  })

  it('clears only the forgotten child and only the discarded request receipts', () => {
    const staging = new SubagentAttachmentStaging()
    staging.stageReceipt('child-a', 'a-file', { type: 'file', attachment: { attachmentId: 'a' } })
    staging.stageReceipt('child-a', 'a-other', { type: 'file', attachment: { attachmentId: 'b' } })
    staging.stageReceipt('child-b', 'b-file', { type: 'file', attachment: { attachmentId: 'c' } })
    staging.associate('child-a', 'request-a', [{ index: 0, receiptId: 'a-file' }])
    staging.associate('child-a', 'request-other', [{ index: 0, receiptId: 'a-other' }])
    staging.associate('child-b', 'request-b', [{ index: 0, receiptId: 'b-file' }])
    staging.discard('child-a', 'request-a')
    assert.equal(staging.receipt('child-a', 'a-file'), undefined)
    assert.notEqual(staging.receipt('child-a', 'a-other'), undefined)
    staging.forget('child-a')
    assert.equal(staging.receipt('child-a', 'a-other'), undefined)
    assert.equal(staging.association('child-a', 'request-other'), undefined)
    assert.notEqual(staging.receipt('child-b', 'b-file'), undefined)
    assert.notEqual(staging.association('child-b', 'request-b'), undefined)
  })
})
