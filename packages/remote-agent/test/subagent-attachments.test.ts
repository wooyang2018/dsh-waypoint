/**
 * File bytes crossing the subagent start route, on the host that admits them.
 *
 * A start used to be text-only because this route had no staging step: the
 * prompt route's upload admission was the only way bytes could enter this
 * host's attachment store, and `startActivation` did not go through it. So a
 * caller's file was refused rather than dropped — honest, but it meant a
 * forwarded subagent could be handed a document only by describing it.
 *
 * What this route needs is *not* the receipt the prompt route cites. A child's
 * first message is a durable `ContentBlock`, and a `file` block names a
 * content-addressed attachment; a receipt is wire-level authority that
 * `sessionController.prompt` resolves. So the admission here answers with the
 * stored reference, and these cases pin that difference: the bytes are admitted
 * exactly as a prompt's are, and what reaches DSH is a reference, never base64.
 *
 * Driven through the real HTTP handler and the real `RemoteAgentService`, with
 * only `fileUploads` and `subagents` supplied by hand. A test that stubbed
 * `startForwardedSubagent` would pass with the route still refusing bytes.
 *
 * @module test/subagent-attachments
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { AGENT_PROMPT_BODY_BYTES, PROTOCOL_VERSION } from '@dsh-waypoint/protocol'

import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'
import { listenReachable } from '../../../scripts/test/listen.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * The minimum Host a forwarded start needs, with recording stubs.
 *
 * `staged` stands in for `fileUploads`'s per-Agent staging table and `stored`
 * for the content-addressed object it wrote: the two are different things and
 * the route must hand DSH the second. `startActivation` records the prompt it
 * was given so a case can prove a *reference* reached it.
 */
function host(options: {
  readonly withoutAttachments?: boolean
  readonly withoutPrompt?: boolean
  /** Error the attachment admission throws, when the case measures a refusal. */
  readonly refuseImage?: Error
  /** Stored headers for child Sessions a continuation case addresses. */
  readonly headers?: Readonly<Record<string, { readonly origin?: string; readonly parentSession?: string }>>
} = {}) {
  const starts: Array<{ readonly prompt: readonly Record<string, unknown>[] }> = []
  const promptCalls: Array<Record<string, unknown>> = []
  const uploadedFiles: Array<{ readonly sessionId: string; readonly data: string; readonly name?: string }> = []
  const admittedImages: Array<readonly Record<string, unknown>[]> = []
  const staged = new Map<string, unknown>()
  let receiptSeq = 0

  const parentAgent = { id: 'agent-remote', session: { id: 'session-remote' } }

  const fileUploads = {
    async uploadStream(request: {
      readonly sessionId: string
      readonly data: AsyncIterable<Uint8Array>
      readonly name?: string
    }) {
      const chunks: Uint8Array[] = []
      for await (const chunk of request.data) chunks.push(chunk)
      const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
      uploadedFiles.push({
        sessionId: request.sessionId,
        data: bytes.toString('base64'),
        ...request.name === undefined ? {} : { name: request.name },
      })
      receiptSeq += 1
      const receiptId = `receipt-${String(receiptSeq)}`
      // A content-addressed reference, as the real store answers: the id is the
      // digest of exactly these bytes, which is what makes it durable enough for
      // a ContentBlock and portable enough to need no mapping table.
      const file = {
        attachmentId: `sha256:${String(receiptSeq).repeat(64).slice(0, 64)}`,
        name: request.name ?? 'file',
        bytes: bytes.byteLength,
      }
      staged.set(receiptId, { type: 'file', attachment: file })
      return { receiptId, file }
    },
  }

  const subagents = {
    getProvider: () => ({ name: 'fork' }),
    async startActivation(spec: { readonly prompt: readonly Record<string, unknown>[] }) {
      starts.push({ prompt: spec.prompt })
      return {
        childId: 'session-child',
        name: 'agent-1',
        messageId: 'message-1',
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
    ...options.withoutPrompt === true ? {} : {
      async prompt(request: Record<string, unknown>) {
        promptCalls.push({ ...request })
        return { messageId: 'message-1' }
      },
    },
    interruptByUser: () => ({ accepted: true as const }),
  }

  const attachments = {
    async admitPromptContent(content: readonly Record<string, unknown>[]) {
      if (options.refuseImage !== undefined) throw options.refuseImage
      admittedImages.push(content)
      return content.map((part, index) => {
        if (part.type !== 'image') return part
        const bytes = Buffer.from(String(part.data), 'base64').byteLength
        return {
          type: 'image',
          attachment: {
            attachmentId: `sha256:${String(index + 1).repeat(64).slice(0, 64)}`,
            mediaType: part.mediaType,
            bytes,
            width: 1,
            height: 1,
            ...typeof part.name === 'string' ? { name: part.name } : {},
          },
        }
      })
    },
  }

  const session = { id: 'session-remote', append() {}, header: { cwd: '/srv' } }
  const sessions = {
    get: (id: string) => {
      if (id === session.id) return session
      const header = options.headers?.[id]
      return header === undefined ? undefined : { header }
    },
  }
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  // `resolveLiveAgent` looks the parent up through `ctx.get('sessionController')`,
  // so this double has to be reachable both as a property and through `get` —
  // exactly as the real composition exposes it. Keying `agents` by the *Agent* id
  // would let the text path pass while the resolve path stayed untested.
  const agents = { get: (id: string) => id === session.id ? parentAgent : undefined }
  const sessionController = {
    async resolveAgent() {
      return { agent: parentAgent }
    },
  }
  const ctx = {
    fileUploads,
    subagents,
    sessions,
    agents,
    sessionController,
    workspaceRegistry: { list: () => [] },
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      if (key === 'webServer') return webServer
      if (key === 'fileUploads') return fileUploads
      if (key === 'subagents') return subagents
      if (key === 'sessions') return sessions
      if (key === 'agents') return agents
      if (key === 'sessionController') return sessionController
      if (key === 'attachments' && options.withoutAttachments !== true) return attachments
      return undefined
    },
    webServer,
  }

  return { ctx, starts, promptCalls, uploadedFiles, staged, admittedImages }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-subagent-files-'))
  tempDirs.push(dir)
  return await RemoteAgentService.create(h.ctx as never, { stateFile: join(dir, 'agent.json') })
}

/** One served handler on loopback, so the request parser is under test too. */
async function serve(service: RemoteAgentService, ctx: unknown) {
  const server = createServer((req, res) => {
    void handleAgentRequest(ctx as never, service, req, res).catch((error: unknown) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  const port = await listenReachable(server)
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => { await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    }) },
  }
}

async function startSubagent(base: string, token: string, body: unknown): Promise<Response> {
  return fetch(`${base}/dsh-waypoint-agent/api/v1/sessions/session-remote/subagents`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
    body: JSON.stringify(body),
  })
}

/** Shorthand for one start request whose only prompt content is `prompt`. */
function request(prompt: unknown[]): unknown {
  return { provider: 'fork', label: 'Handoff document', prompt, delivery: 'caller' }
}

describe('forwarding a file into a subagent start', () => {
  it('admits the bytes and hands the child a durable reference, not base64', async () => {
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      // Comfortably over the 256 KiB default POST cap, so this also proves the
      // route reads the same ceiling the prompt route does.
      const bytes = Buffer.alloc(1024 * 1024, 7)
      const response = await startSubagent(base, service.token, request([
        { type: 'text', text: 'read the attachment' },
        { type: 'file', data: bytes.toString('base64'), name: 'spec.txt' },
      ]))
      assert.equal(
        response.status,
        200,
        `expected 200, got ${String(response.status)}: ${await response.clone().text()}`,
      )

      assert.equal(h.uploadedFiles.length, 1, 'the bytes must be admitted through the upload service')
      assert.equal(h.uploadedFiles[0]?.data, bytes.toString('base64'), 'the exact bytes travel')
      assert.equal(h.uploadedFiles[0]?.name, 'spec.txt')

      const prompt = h.starts[0]?.prompt ?? []
      assert.deepEqual(prompt.map(block => block.type), ['text', 'file'], 'the child gets both blocks')
      const file = prompt.find(block => block.type === 'file')
      assert.ok(file !== undefined)
      // A `file` ContentBlock names a stored object. The receipt is wire-level
      // authority the prompt route resolves; a child message must not carry one.
      assert.equal(file.receiptId, undefined, 'the receipt is not part of the durable message')
      const attachment = file.attachment as { attachmentId?: unknown; name?: unknown; bytes?: unknown }
      assert.equal(typeof attachment?.attachmentId, 'string')
      assert.equal(attachment.name, 'spec.txt')
      assert.equal(attachment.bytes, bytes.byteLength)
      // And the receipt really was minted, so the two consumers of one admission
      // are both satisfied rather than one replacing the other.
      assert.equal(h.staged.size, 1)
    } finally {
      await stop()
    }
  })

  it('keeps a text-only start working exactly as before', async () => {
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await startSubagent(base, service.token, request([
        { type: 'text', text: 'write the handoff document' },
      ]))
      assert.equal(
        response.status,
        200,
        `expected 200, got ${String(response.status)}: ${await response.clone().text()}`,
      )
      assert.deepEqual(h.uploadedFiles, [], 'no file means no admission round trip')
      assert.deepEqual(h.starts[0]?.prompt, [{ type: 'text', text: 'write the handoff document' }])
    } finally {
      await stop()
    }
  })

  it('refuses an oversized file with the same ceiling the prompt route enforces', async () => {
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const huge = Buffer.alloc(AGENT_PROMPT_BODY_BYTES + 1024, 1).toString('base64')
      const response = await startSubagent(base, service.token, request([
        { type: 'text', text: 'read the attachment' },
        { type: 'file', data: huge, name: 'huge.bin' },
      ]))
      assert.equal(response.status, 413, 'the prompt ceiling, not a literal of this route')
      const body = await response.json() as { error?: { code?: string; message?: string } }
      assert.equal(body.error?.code, 'request/too-large')
      // The sentence names the ceiling, and naming it is what makes this case
      // measure the route's limit rather than merely "some body was too big":
      // the 256 KiB default would also answer 413, but it would say "256 KiB",
      // and a file the prompt route still forwards would be refused here.
      assert.match(
        String(body.error?.message),
        new RegExp(`${String(Math.round(AGENT_PROMPT_BODY_BYTES / 1024))} KiB`, 'u'),
        'the refusal must name the prompt body cap this route reads',
      )
      assert.deepEqual(h.uploadedFiles, [], 'nothing is admitted for a refused body')
      assert.deepEqual(h.starts, [])
    } finally {
      await stop()
    }
  })

  it('advertises file and image admission when this host composes both services', async () => {
    const h = host()
    const service = await agentFor(h)
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.files'))
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.images'))
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.start'))
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.control'))
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.receipt-lifecycle'))
  })

  it('advertises image admission only when the attachment service can admit images', async () => {
    const h = host({ withoutAttachments: true })
    const service = await agentFor(h)
    assert.equal(service.hostInfo('h').capabilities.includes('subagent.images'), false)
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.start'), 'a start without images still works')
    assert.ok(service.hostInfo('h').capabilities.includes('subagent.files'), 'file admission is independent')
  })

  it('advertises continuation file admission only when prompting and both stores exist', async () => {
    for (const [options, expected] of [
      [{}, true],
      [{ withoutAttachments: true }, false],
      [{ withoutPrompt: true }, false],
    ] as ReadonlyArray<[Parameters<typeof host>[0], boolean]>) {
      const h = host(options)
      const service = await agentFor(h)
      const capabilities = service.hostInfo('h').capabilities
      assert.equal(capabilities.includes('subagent.prompt-files'), expected, JSON.stringify(options))
      assert.ok(capabilities.includes('subagent.files'), 'start file admission is independent')
    }
  })
})

describe('forwarding a file into a subagent continuation', () => {
  it('stages the bytes under the ordinary ancestor and hands the child a stored reference', async () => {
    const h = host({
      headers: {
        'child-mid': { origin: 'subagent', parentSession: 'session-remote' },
        'child-nested': { origin: 'subagent', parentSession: 'child-mid' },
      },
    })
    const service = await agentFor(h)
    const receipt = await service.promptSubagent('child-mid', 'child-nested', {
      requestId: 'request-1',
      delivery: 'steer',
      content: [
        { type: 'text', text: 'read the attachment' },
        { type: 'file', data: 'AAAA', name: 'notes.txt' },
      ],
    })
    assert.deepEqual(receipt, { messageId: 'message-1' })
    assert.equal(h.uploadedFiles.length, 1)
    assert.equal(h.uploadedFiles[0]?.sessionId, 'session-remote', 'base64 is staged under the ordinary ancestor')
    assert.equal(h.uploadedFiles[0]?.data, 'AAAA')
    const call = h.promptCalls[0] as Record<string, unknown>
    assert.equal(call.childSessionId, 'child-nested')
    const content = call.content as readonly Record<string, unknown>[]
    assert.deepEqual(content.map(part => part.type), ['text', 'file'])
    const file = content[1]
    assert.ok(file !== undefined)
    assert.equal('data' in file, false, 'the child never receives base64')
    assert.equal(file.receiptId, undefined, 'a continuation message cites the stored attachment, not a receipt')
    const attachment = file.attachment as { attachmentId?: unknown; name?: unknown; bytes?: unknown }
    assert.equal(typeof attachment.attachmentId, 'string')
    assert.equal(attachment.name, 'notes.txt')
    assert.equal(attachment.bytes, 3)
  })

  it('refuses a file when the host cannot prompt', async () => {
    const h = host({ withoutPrompt: true })
    const service = await agentFor(h)
    await assert.rejects(service.promptSubagent('parent-1', 'child-1', {
      requestId: 'request-1',
      delivery: 'steer',
      content: [{ type: 'file', data: 'AAAA', name: 'notes.txt' }],
    }), (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, 'subagent/unsupported')
      return true
    })
    assert.deepEqual(h.uploadedFiles, [])
  })
})

describe('forwarding an image into a subagent start', () => {
  it('admits the encoded image and hands the child a normalized reference', async () => {
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
      const response = await startSubagent(base, service.token, request([
        { type: 'text', text: 'look at the screenshot' },
        { type: 'image', data: bytes.toString('base64'), mediaType: 'image/png', name: 'shot.png' },
      ]))
      assert.equal(
        response.status,
        200,
        `expected 200, got ${String(response.status)}: ${await response.clone().text()}`,
      )
      assert.deepEqual(h.admittedImages, [[
        { type: 'image', data: bytes.toString('base64'), mediaType: 'image/png', name: 'shot.png' },
      ]], 'base64 bytes reach the attachment admission, not the upload service')
      assert.deepEqual(h.uploadedFiles, [], 'the file upload path is not used for an image')
      const prompt = h.starts[0]?.prompt ?? []
      assert.deepEqual(prompt.map(block => block.type), ['text', 'image'])
      const image = prompt.find(block => block.type === 'image')
      assert.ok(image !== undefined)
      const attachment = image.attachment as {
        attachmentId?: unknown
        mediaType?: unknown
        bytes?: unknown
        name?: unknown
      }
      assert.equal(typeof attachment.attachmentId, 'string')
      assert.equal(attachment.mediaType, 'image/png')
      assert.equal(attachment.bytes, bytes.byteLength)
      assert.equal(attachment.name, 'shot.png')
      assert.equal('data' in image, false, 'the child never receives the encoded bytes')
    } finally {
      await stop()
    }
  })

  it('turns an admission refusal into a named protocol error without starting a child', async () => {
    const h = host({
      refuseImage: Object.assign(new Error('Image upload is not canonical base64.'), {
        code: 'INVALID_IMAGE_BASE64',
      }),
    })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await startSubagent(base, service.token, request([
        { type: 'image', data: '!!!!!!!!', mediaType: 'image/png' },
      ]))
      assert.equal(response.status, 400)
      const body = await response.json() as { error?: { code?: string; message?: string } }
      assert.equal(body.error?.code, 'request/invalid')
      assert.match(String(body.error?.message), /canonical base64/u)
      assert.deepEqual(h.starts, [], 'the child is not started when its image is refused')
    } finally {
      await stop()
    }
  })
})
