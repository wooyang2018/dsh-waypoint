/**
 * The browser bridge that routes mirrored subagent uploads and continuation
 * `file` parts through the plugin's own host API.
 *
 * DSH's stock client refuses both (`fileUpload` rejects a subagent Session,
 * `Session.prompt` rejects a `file` part for a subagent address), so these
 * cases drive the two patches at the seam they work at: a fake `sessions`
 * service exposing a real class prototype, a fake `fileUpload` double, and a
 * recording host API. The stock methods must stay untouched for every Session
 * that is not a mirrored subagent, and every refusal or native-subagent answer
 * must fall back to them unchanged.
 *
 * @module test/client/subagent-attachments
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_FILE_MB } from '../../src/forward-limits.ts'
import { RemoteUiError, type HostsApi } from '../../src/client/api.ts'
import {
  installSubagentAttachments,
  installSubagentPromptBridge,
  installSubagentUploadBridge,
} from '../../src/client/subagent-attachments.ts'

/** One stock Session whose `prompt` records what it was called with. */
class FakeSession {
  readonly sessionId: string
  readonly calls: Array<{ content: unknown; mode: unknown; signal: unknown; requestId: unknown }> = []
  result: unknown = { ok: true, value: { accepted: true } }
  failure: Error | undefined

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  async prompt(content: unknown, mode: unknown, signal?: unknown, requestId?: unknown): Promise<unknown> {
    this.calls.push({ content, mode, signal, requestId })
    if (this.failure !== undefined) throw this.failure
    return this.result
  }
}

/** A `sessions` service double with lazily materialized Sessions. */
class FakeSessions {
  readonly sessions = new Map<string, FakeSession>()
  readonly subagents = new Set<string>(['child-mirror', 'child-native'])
  readonly retainCalls: string[] = []

  retain(target: unknown): { sessionId: string; binding: { sessionId: string; session: FakeSession } } {
    const id = String(target)
    this.retainCalls.push(id)
    let session = this.sessions.get(id)
    if (session === undefined) {
      session = new FakeSession(id)
      this.sessions.set(id, session)
    }
    return { sessionId: id, binding: { sessionId: id, session } }
  }

  subagentAddress(id: string): unknown {
    return this.subagents.has(id)
      ? { parentSessionId: 'parent', childSessionId: id, mode: 'fork' }
      : undefined
  }

  binding(id: string): { sessionId: string; session: FakeSession } | undefined {
    const session = this.sessions.get(id)
    return session === undefined ? undefined : { sessionId: id, session }
  }

  readonly list = {
    getSnapshot: () => ({ ids: [...this.sessions.keys()], byId: {} }),
  }
}

/** A `fileUpload` service double recording the stock calls it receives. */
class FakeFileUpload {
  readonly uploadCalls: unknown[][] = []
  readonly uploadImageCalls: unknown[][] = []
  uploadResult: unknown = { ok: true, value: { receiptId: 'stock-receipt', file: { attachmentId: 'stock-file' } } }
  uploadImageResult: unknown = { ok: true, value: { receiptId: 'stock-image-receipt', image: { mediaType: 'image/png' } } }

  async upload(...args: unknown[]): Promise<unknown> {
    this.uploadCalls.push(args)
    return this.uploadResult
  }

  async uploadImage(...args: unknown[]): Promise<unknown> {
    this.uploadImageCalls.push(args)
    return this.uploadImageResult
  }
}

/** A recording host API double for the three subagent endpoints. */
function apiDouble(overrides: Partial<HostsApi> = {}) {
  const calls: {
    staged: Array<{ localSessionId: string; type: string; data: string; name?: string; mediaType?: string }>
    associated: Array<{ localSessionId: string; requestId: string; parts: readonly { index: number; receiptId: string }[] }>
    discarded: Array<{ localSessionId: string; requestId: string }>
  } = { staged: [], associated: [], discarded: [] }
  const api = {
    async stageSubagentAttachment(localSessionId: string, type: 'file' | 'image', data: string, name?: string, mediaType?: string) {
      calls.staged.push({
        localSessionId, type, data,
        ...name === undefined ? {} : { name },
        ...mediaType === undefined ? {} : { mediaType },
      })
      return type === 'image'
        ? { handled: true as const, value: { receiptId: 'img-receipt', image: { attachmentId: 'img-ref', mediaType: 'image/png' } } }
        : { handled: true as const, value: { receiptId: 'file-receipt', file: { attachmentId: 'file-ref', name: name ?? 'file', bytes: 1 } } }
    },
    async associateSubagentPromptParts(
      localSessionId: string,
      requestId: string,
      parts: readonly { index: number; receiptId: string }[],
    ) {
      calls.associated.push({ localSessionId, requestId, parts })
      return { handled: true }
    },
    async discardSubagentPromptParts(localSessionId: string, requestId: string) {
      calls.discarded.push({ localSessionId, requestId })
      return { handled: true }
    },
    ...overrides,
  } as unknown as HostsApi
  return { api, calls }
}

/** Wrap a raw object in a Cordis-shaped traceable proxy that refuses assignment. */
function cordisProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (object, key, receiver) => {
      if (key === Symbol.for('cordis.original')) return target
      const value: unknown = Reflect.get(object, key, receiver)
      if (typeof value === 'function') {
        return (...args: unknown[]) => (value as (...input: unknown[]) => unknown).apply(receiver, args)
      }
      return value
    },
    set: () => false,
  })
}

describe('wrapping Session.prompt for mirrored subagent continuations', () => {
  it('installs on the prototype when a Session is first retained and restores it on dispose', async () => {
    const originalPrototypePrompt = FakeSession.prototype.prompt
    const sessions = new FakeSessions()
    const { api } = apiDouble()
    const dispose = installSubagentPromptBridge(sessions, api)
    assert.equal(FakeSession.prototype.prompt, originalPrototypePrompt, 'no instance existed yet, so nothing is patched')
    const reference = sessions.retain('child-mirror')
    assert.notEqual(FakeSession.prototype.prompt, originalPrototypePrompt, 'the first retained Session patches the prototype')
    const session = reference.binding.session
    const result = await session.prompt([{ type: 'text', text: 'hi' }], 'queue')
    assert.deepEqual(result, { ok: true, value: { accepted: true } })
    assert.deepEqual(session.calls[0], { content: [{ type: 'text', text: 'hi' }], mode: 'queue', signal: undefined, requestId: undefined })
    const second = installSubagentPromptBridge(sessions, api)
    const another = new FakeSession('child-mirror')
    await another.prompt([{ type: 'text', text: 'one wrap' }], 'queue')
    assert.equal(another.calls.length, 1, 'a second install is a no-op, so the stock method is called once')
    second()
    dispose()
    assert.equal(FakeSession.prototype.prompt, originalPrototypePrompt)
  })

  it('patches an already-materialized Session found through list and binding', async () => {
    const originalPrototypePrompt = FakeSession.prototype.prompt
    const sessions = new FakeSessions()
    sessions.sessions.set('child-mirror', new FakeSession('child-mirror'))
    const { api } = apiDouble()
    const dispose = installSubagentPromptBridge(sessions, api)
    try {
      assert.notEqual(FakeSession.prototype.prompt, originalPrototypePrompt)
      assert.equal(sessions.retainCalls.length, 0, 'no retain hook is needed once an instance is observed')
    } finally {
      dispose()
    }
  })

  it('registers original indices, strips file parts, and passes the same request id to the stock prompt', async () => {
    const sessions = new FakeSessions()
    const { api, calls } = apiDouble()
    const dispose = installSubagentPromptBridge(sessions, api)
    try {
      const session = sessions.retain('child-mirror').binding.session
      const result = await session.prompt([
        { type: 'text', text: 'before' },
        { type: 'file', receiptId: 'receipt-a' },
        { type: 'image', data: 'AAAA', mediaType: 'image/png' },
        { type: 'file', receiptId: 'receipt-b' },
      ], 'queue', undefined, 'request-given')
      assert.deepEqual(result, { ok: true, value: { accepted: true } })
      assert.deepEqual(calls.associated, [{
        localSessionId: 'child-mirror',
        requestId: 'request-given',
        parts: [
          { index: 1, receiptId: 'receipt-a' },
          { index: 3, receiptId: 'receipt-b' },
        ],
      }])
      assert.deepEqual(session.calls[0], {
        content: [
          { type: 'text', text: 'before' },
          { type: 'image', data: 'AAAA', mediaType: 'image/png' },
        ],
        mode: 'queue',
        signal: undefined,
        requestId: 'request-given',
      })
      assert.deepEqual(calls.discarded, [])
    } finally {
      dispose()
    }
  })

  it('mints a request id and a text placeholder when the content is only files', async () => {
    const sessions = new FakeSessions()
    const { api, calls } = apiDouble()
    const dispose = installSubagentPromptBridge(sessions, api)
    try {
      const session = sessions.retain('child-mirror').binding.session
      await session.prompt([{ type: 'file', receiptId: 'receipt-a' }], 'steer')
      const associated = calls.associated[0]
      assert.ok(associated !== undefined)
      assert.notEqual(associated.requestId, '')
      assert.deepEqual(associated.parts, [{ index: 0, receiptId: 'receipt-a' }])
      assert.deepEqual(session.calls[0]?.content, [{ type: 'text', text: '' }])
      assert.equal(session.calls[0]?.requestId, associated.requestId)
    } finally {
      dispose()
    }
  })

  it('leaves ordinary Sessions and file-free prompts on the stock path', async () => {
    const sessions = new FakeSessions()
    const { api, calls } = apiDouble()
    const dispose = installSubagentPromptBridge(sessions, api)
    try {
      const ordinary = sessions.retain('session-ordinary').binding.session
      await ordinary.prompt([{ type: 'file', receiptId: 'receipt-a' }], 'queue', undefined, 'request-ordinary')
      assert.deepEqual(calls.associated, [])
      assert.deepEqual(ordinary.calls[0], {
        content: [{ type: 'file', receiptId: 'receipt-a' }],
        mode: 'queue',
        signal: undefined,
        requestId: 'request-ordinary',
      })
      const child = sessions.retain('child-mirror').binding.session
      await child.prompt([{ type: 'text', text: 'no files' }], 'queue')
      assert.deepEqual(calls.associated, [])
      assert.deepEqual(child.calls[0]?.content, [{ type: 'text', text: 'no files' }])
    } finally {
      dispose()
    }
  })

  it('falls back to the stock prompt for a native subagent or a failing registration', async () => {
    const sessions = new FakeSessions()
    const calls: unknown[] = []
    const api = {
      async associateSubagentPromptParts(localSessionId: string, requestId: string, parts: readonly unknown[]) {
        calls.push({ localSessionId, requestId, parts })
        if (localSessionId === 'child-native') return { handled: false }
        throw new Error('host route unavailable')
      },
      async discardSubagentPromptParts() { return { handled: true } },
    } as unknown as HostsApi
    const dispose = installSubagentPromptBridge(sessions, api)
    try {
      for (const id of ['child-native', 'child-mirror']) {
        const session = sessions.retain(id).binding.session
        const content = [{ type: 'file', receiptId: 'receipt-a' }]
        await session.prompt(content, 'queue', undefined, 'request-original')
        assert.deepEqual(session.calls[0], {
          content,
          mode: 'queue',
          signal: undefined,
          requestId: 'request-original',
        })
      }
      assert.equal(calls.length, 2)
    } finally {
      dispose()
    }
  })

  it('discards staged parts when the stock prompt answers a failure or throws', async () => {
    const sessions = new FakeSessions()
    const { api, calls } = apiDouble()
    const dispose = installSubagentPromptBridge(sessions, api)
    try {
      const session = sessions.retain('child-mirror').binding.session
      session.result = { ok: false, error: { code: 'subagent/not-resumable', message: 'no', details: {} } }
      const failed = await session.prompt([{ type: 'file', receiptId: 'receipt-a' }], 'queue', undefined, 'request-fail')
      assert.deepEqual(failed, { ok: false, error: { code: 'subagent/not-resumable', message: 'no', details: {} } })
      assert.deepEqual(calls.discarded, [{ localSessionId: 'child-mirror', requestId: 'request-fail' }])
      session.failure = new Error('transport failed')
      await assert.rejects(
        session.prompt([{ type: 'file', receiptId: 'receipt-b' }], 'queue', undefined, 'request-throw'),
        /transport failed/u,
      )
      assert.deepEqual(calls.discarded[1], { localSessionId: 'child-mirror', requestId: 'request-throw' })
    } finally {
      dispose()
    }
  })

  it('patches the raw service behind a Cordis-shaped proxy', async () => {
    const originalPrototypePrompt = FakeSession.prototype.prompt
    const raw = new FakeSessions()
    const { api } = apiDouble()
    const dispose = installSubagentPromptBridge(cordisProxy(raw), api)
    try {
      raw.retain('child-mirror')
      assert.notEqual(FakeSession.prototype.prompt, originalPrototypePrompt)
    } finally {
      dispose()
      assert.equal(FakeSession.prototype.prompt, originalPrototypePrompt)
    }
  })
})

describe('routing browser uploads for mirrored subagents', () => {
  it('stages a file upload as base64 and answers the staged receipt', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const { api, calls } = apiDouble()
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const bytes = new Uint8Array([1, 2, 3, 4])
      const result = await fileUpload.upload('child-mirror', bytes, 'notes.txt')
      assert.deepEqual(result, {
        ok: true,
        value: { receiptId: 'file-receipt', file: { attachmentId: 'file-ref', name: 'notes.txt', bytes: 1 } },
      })
      assert.deepEqual(calls.staged, [{
        localSessionId: 'child-mirror',
        type: 'file',
        data: Buffer.from(bytes).toString('base64'),
        name: 'notes.txt',
      }])
      assert.equal(fileUpload.uploadCalls.length, 0)
    } finally {
      dispose()
    }
  })

  it('accepts a Blob and a byte stream body', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const { api, calls } = apiDouble()
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const blobBytes = new Uint8Array([9, 8, 7])
      await fileUpload.upload('child-mirror', new Blob([blobBytes]), 'blob.bin')
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([5, 6]))
          controller.enqueue(new Uint8Array([7]))
          controller.close()
        },
      })
      await fileUpload.upload('child-mirror', stream, 'stream.bin')
      assert.deepEqual(calls.staged.map(call => call.data), [
        Buffer.from(blobBytes).toString('base64'),
        Buffer.from([5, 6, 7]).toString('base64'),
      ])
      assert.deepEqual(calls.staged.map(call => call.name), ['blob.bin', 'stream.bin'])
    } finally {
      dispose()
    }
  })

  it('routes uploadImage with its media type and name', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const { api, calls } = apiDouble()
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const bytes = new Uint8Array([137, 80, 78, 71])
      const result = await fileUpload.uploadImage('child-mirror', new Blob([bytes]), 'image/png', 'shot.png')
      assert.deepEqual(result, {
        ok: true,
        value: { receiptId: 'img-receipt', image: { attachmentId: 'img-ref', mediaType: 'image/png' } },
      })
      assert.deepEqual(calls.staged, [{
        localSessionId: 'child-mirror',
        type: 'image',
        data: Buffer.from(bytes).toString('base64'),
        name: 'shot.png',
        mediaType: 'image/png',
      }])
    } finally {
      dispose()
    }
  })

  it('keeps ordinary Sessions on the stock upload path', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const { api, calls } = apiDouble()
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const bytes = new Uint8Array([1])
      const result = await fileUpload.upload('session-ordinary', bytes, 'notes.txt')
      assert.deepEqual(result, { ok: true, value: { receiptId: 'stock-receipt', file: { attachmentId: 'stock-file' } } })
      assert.deepEqual(fileUpload.uploadCalls, [['session-ordinary', bytes, 'notes.txt']])
      assert.deepEqual(calls.staged, [])
    } finally {
      dispose()
    }
  })

  it('falls back to the stock upload when the Session is a native subagent, replaying a consumed stream', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const api = {
      async stageSubagentAttachment() { return { handled: false } },
    } as unknown as HostsApi
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const bytes = new Uint8Array([1, 2])
      await fileUpload.upload('child-native', bytes, 'notes.txt')
      assert.deepEqual(fileUpload.uploadCalls[0], ['child-native', bytes, 'notes.txt'])
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([3, 4]))
          controller.close()
        },
      })
      await fileUpload.upload('child-native', stream, 'replay.txt')
      const replayed = fileUpload.uploadCalls[1]?.[1]
      assert.ok(replayed instanceof ReadableStream)
      const reader = (replayed as ReadableStream<Uint8Array>).getReader()
      const chunks: number[] = []
      for (;;) {
        const item = await reader.read()
        if (item.done) break
        chunks.push(...item.value)
      }
      assert.deepEqual(chunks, [3, 4])
    } finally {
      dispose()
    }
  })

  it('refuses an oversized file before reading it or calling the host', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const { api, calls } = apiDouble()
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const oversized = new Uint8Array(MAX_FORWARDED_FILE_BYTES + 1)
      const result = await fileUpload.upload('child-mirror', oversized, 'huge.bin') as {
        ok: boolean
        error?: { code?: string; message?: string; ui?: unknown }
      }
      assert.equal(result.ok, false)
      assert.equal(result.error?.code, 'request/invalid')
      assert.match(result.error?.message ?? '', /forward limit/u)
      assert.deepEqual(result.error?.ui, {
        key: 'error.mirrorAttachmentTooLarge',
        params: { limit: MAX_FORWARDED_FILE_MB },
      })
      assert.deepEqual(calls.staged, [])
      assert.equal(fileUpload.uploadCalls.length, 0)
    } finally {
      dispose()
    }
  })

  it('maps a host staging refusal to the stock failure branch', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const api = {
      async stageSubagentAttachment() {
        throw new RemoteUiError('request/invalid', 'image type image/bmp is not accepted by this installation', {}, {
          key: 'error.mirrorImageMediaTypeMissing',
        })
      },
    } as unknown as HostsApi
    const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
    try {
      const result = await fileUpload.uploadImage('child-mirror', new Blob([new Uint8Array([1])]), 'image/bmp', 'bad.bmp')
      assert.deepEqual(result, {
        ok: false,
        error: {
          code: 'request/invalid',
          message: 'image type image/bmp is not accepted by this installation',
          details: {},
          ui: { key: 'error.mirrorImageMediaTypeMissing' },
        },
      })
      assert.equal(fileUpload.uploadImageCalls.length, 0)
    } finally {
      dispose()
    }
  })

  it('is idempotent, restores the stock methods, and stays inactive on an unexpected shape', async () => {
    const originalWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const sessions = new FakeSessions()
      const fileUpload = new FakeFileUpload()
      const { api } = apiDouble()
      const originalUpload = FakeFileUpload.prototype.upload
      const dispose = installSubagentUploadBridge(sessions, fileUpload, api)
      assert.notEqual(Object.getOwnPropertyDescriptor(fileUpload, 'upload')?.value, FakeFileUpload.prototype.upload)
      installSubagentUploadBridge(sessions, fileUpload, api)
      dispose()
      assert.equal(Object.getOwnPropertyDescriptor(fileUpload, 'upload'), undefined)
      assert.equal(fileUpload.upload, originalUpload)
      const inactive = installSubagentUploadBridge({ subagentAddress: () => undefined }, { upload: 'not a function' }, api)
      assert.equal(typeof inactive, 'function')
      assert.ok(warnings.some(line => line.includes('neither upload nor uploadImage')))
      warnings.length = 0
      const noSessions = installSubagentPromptBridge({}, api)
      noSessions()
      assert.ok(warnings.some(line => line.includes('does not expose subagentAddress')))
    } finally {
      console.warn = originalWarn
    }
  })

  it('wraps and restores upload methods behind a Cordis-shaped proxy', async () => {
    const raw = new FakeFileUpload()
    const sessions = new FakeSessions()
    const { api } = apiDouble()
    const original = FakeFileUpload.prototype.upload
    const dispose = installSubagentUploadBridge(sessions, cordisProxy(raw), api)
    try {
      assert.notEqual(raw.upload, original)
      const result = await raw.upload('child-mirror', new Uint8Array([1]), 'notes.txt')
      assert.equal((result as { ok: boolean }).ok, true)
    } finally {
      dispose()
      assert.equal(raw.upload, original)
    }
  })
})

describe('installing the bridges through the client context', () => {
  it('installs both bridges through scoped injects and disposes with their effects', async () => {
    const sessions = new FakeSessions()
    const fileUpload = new FakeFileUpload()
    const { api } = apiDouble()
    const disposers: Array<() => void> = []
    const ctx = {
      inject(keys: string[], callback: (scope: unknown) => void) {
        if (!keys.includes('sessions')) return
        if (keys.includes('fileUpload') && !(keys.length === 2)) return
        callback({
          get(name: string) {
            if (name === 'sessions') return sessions
            if (name === 'fileUpload') return fileUpload
            return undefined
          },
          effect(fn: () => unknown) {
            const value = fn()
            if (typeof value === 'function') disposers.push(value as () => void)
            return () => {}
          },
        })
      },
    }
    installSubagentAttachments(ctx as never, api)
    assert.equal(disposers.length, 2)
    const reference = sessions.retain('child-mirror')
    const session = reference.binding.session
    await session.prompt([{ type: 'file', receiptId: 'receipt-a' }], 'queue', undefined, 'request-ctx')
    assert.equal(session.calls.length, 1)
    assert.deepEqual(session.calls[0]?.content, [{ type: 'text', text: '' }])
    await fileUpload.upload('child-mirror', new Uint8Array([1]), 'notes.txt')
    assert.equal(fileUpload.uploadCalls.length, 0)
    for (const dispose of disposers.reverse()) dispose()
    assert.equal(Object.getOwnPropertyDescriptor(fileUpload, 'upload'), undefined)
  })
})
