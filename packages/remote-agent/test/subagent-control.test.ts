/**
 * Forwarded subagent control: prompt and interrupt over the agent routes.
 *
 * A mirrored child's queue and turn live in the process that owns the parent
 * Session, so both verbs travel as their own routes under the parent. The host's
 * own `subagents` service validates the child and admits image bytes; this suite
 * pins that the request arrives whole, that a wrong parent is refused before the
 * host is called, and that the host's refusals keep the codes the browser
 * branches on.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  sessionSubagentPromptPath,
  sessionSubagentInterruptPath,
  type SubagentPromptRequest,
} from '@dsh-waypoint/protocol'
import { asSubagentPromptRequest } from '../src/http-bodies.ts'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService, interruptForwardedSubagent, promptForwardedSubagent, selectForwardedSubagentModel } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

/** One child header as DSH stores it. */
function childHeader(parentSession: string | undefined) {
  return {
    id: 'child-1',
    ...parentSession === undefined ? {} : { parentSession },
  }
}

/**
 * A host context whose `subagents` service records every call.
 *
 * `live` holds the children DSH's Session store knows about; a child absent from
 * it and unknown to persistence is the "unavailable" answer the adapter must
 * refuse before calling the service.
 */
function host(options: {
  readonly live?: Readonly<Record<string, { readonly parentSession?: string }>>
  readonly persisted?: Readonly<Record<string, { readonly header: { readonly parentSession?: string } }>>
  readonly withoutService?: boolean
  readonly withoutPrompt?: boolean
  readonly withoutInterrupt?: boolean
  readonly withoutModel?: boolean
  readonly refuse?: { readonly code: string; readonly message: string }
  readonly receipt?: { readonly messageId: string }
} = {}) {
  const promptCalls: Array<Record<string, unknown>> = []
  const interruptCalls: string[] = []
  const modelCalls: Array<Record<string, unknown>> = []
  const services = new Map<string, unknown>()
  const runtime: Record<string, unknown> = {}
  if (options.withoutPrompt !== true) {
    runtime.prompt = async (request: Record<string, unknown>, signal?: AbortSignal) => {
      promptCalls.push({ ...request, signal })
      if (options.refuse !== undefined) throw refuseError(options.refuse.code, options.refuse.message)
      return options.receipt ?? { messageId: 'message-1' }
    }
  }
  if (options.withoutInterrupt !== true) {
    runtime.interruptByUser = (childId: string) => {
      interruptCalls.push(childId)
      if (options.refuse !== undefined) throw refuseError(options.refuse.code, options.refuse.message)
      return { accepted: true as const }
    }
  }
  if (options.withoutService !== true) {
    runtime.startActivation = async () => { throw new Error('startActivation is not exercised by control tests') }
  }
  if (options.withoutModel !== true) {
    runtime.selectModelByUser = async (request: Record<string, unknown>, signal?: AbortSignal) => {
      modelCalls.push({ ...request, signal })
      if (options.refuse !== undefined) throw refuseError(options.refuse.code, options.refuse.message)
      return { selected: { provider: 'canonical', model: 'small' } }
    }
  }
  if (options.withoutService !== true) services.set('subagents', runtime)
  services.set('sessions', {
    get: (id: string) => {
      const header = options.live?.[id]
      return header === undefined ? undefined : { header }
    },
  })
  services.set('sessionPersistence', {
    stat: async (id: string) => options.persisted?.[id],
  })
  const ctx = { get: (name: string) => services.get(name) } as unknown as Context
  return { ctx, promptCalls, interruptCalls, modelCalls }
}

/** One error the host's own Remote layer raises, as the adapter reads it. */
function refuseError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'RemoteError', isDSHRemoteError: true, code })
}

const liveChild = { 'child-1': { parentSession: 'parent-1' } }

const REQUEST: SubagentPromptRequest = {
  requestId: 'request-1',
  delivery: 'steer',
  content: [
    { type: 'text', text: 'keep going' },
    { type: 'image', data: 'AAAA', mediaType: 'image/png', name: 'shot.png' },
  ],
  clientTimeZone: 'Asia/Shanghai',
}

describe('forwarded subagent prompt', () => {
  it('forwards the whole request and answers the inbox message id', async () => {
    const h = host({ live: liveChild })
    const receipt = await promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST)
    assert.deepEqual(receipt, { messageId: 'message-1' })
    assert.equal(h.promptCalls.length, 1)
    const call = h.promptCalls[0] as Record<string, unknown>
    assert.equal(call.childSessionId, 'child-1')
    assert.equal(call.requestId, 'request-1')
    assert.equal(call.delivery, 'steer')
    assert.equal(call.clientTimeZone, 'Asia/Shanghai')
    assert.deepEqual(call.content, REQUEST.content)
    assert.ok(call.signal instanceof AbortSignal, 'the host receives a signal')
  })

  it('passes the caller signal through', async () => {
    const h = host({ live: liveChild })
    const controller = new AbortController()
    await promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST, controller.signal)
    assert.equal(h.promptCalls[0]?.signal, controller.signal)
  })

  it('reads a cold child from persistence without resuming it', async () => {
    const h = host({ persisted: { 'child-1': { header: childHeader('parent-1') } } })
    await promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST)
    assert.equal(h.promptCalls.length, 1)
  })

  it('refuses a child the host cannot find', async () => {
    const h = host()
    await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/not-resumable')
      return true
    })
    assert.deepEqual(h.promptCalls, [], 'the host is not asked about a child this route cannot verify')
  })

  it('refuses a child whose durable parent is another Session', async () => {
    for (const live of [{ 'child-1': { parentSession: 'parent-2' } }, { 'child-1': {} }]) {
      const h = host({ live })
      await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'subagent/unauthorized')
        return true
      })
      assert.deepEqual(h.promptCalls, [])
    }
  })

  it('admits a file part through the caller and sends the stored reference', async () => {
    const h = host({ live: liveChild })
    const request: SubagentPromptRequest = {
      ...REQUEST,
      content: [
        { type: 'text', text: 'read this' },
        { type: 'file', data: 'AAAA', name: 'notes.txt' },
      ],
    }
    const admitted: Array<{ sessionId: string; data: string; name?: string }> = []
    await promptForwardedSubagent(
      h.ctx,
      'parent-1',
      'child-1',
      request,
      undefined,
      async (sessionId, data, name) => {
        admitted.push({ sessionId, data, ...name === undefined ? {} : { name } })
        return { attachmentId: 'sha256:abc', name: name ?? 'file', bytes: 3 }
      },
    )
    assert.deepEqual(admitted, [{ sessionId: 'parent-1', data: 'AAAA', name: 'notes.txt' }])
    const call = h.promptCalls[0] as Record<string, unknown>
    assert.deepEqual(call.content, [
      { type: 'text', text: 'read this' },
      { type: 'file', attachment: { attachmentId: 'sha256:abc', name: 'notes.txt', bytes: 3 } },
    ])
  })

  it('refuses a file part when the caller cannot admit one', async () => {
    const h = host({ live: liveChild })
    const request: SubagentPromptRequest = {
      ...REQUEST,
      content: [{ type: 'file', data: 'AAAA', name: 'notes.txt' }],
    }
    await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', request), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unsupported')
      return true
    })
    assert.deepEqual(h.promptCalls, [])
  })

  it('refuses a malformed file part before calling the host', async () => {
    const h = host({ live: liveChild })
    const request = {
      ...REQUEST,
      content: [{ type: 'file', data: 5, name: 'notes.txt' }],
    } as unknown as SubagentPromptRequest
    await assert.rejects(
      promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', request, undefined, async () => ({ attachmentId: 'sha256:abc' })),
      (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'request/invalid')
        assert.match(error.message, /file part/u)
        return true
      },
    )
    assert.deepEqual(h.promptCalls, [])
  })

  it('reports a host that cannot prompt as subagent/unsupported', async () => {
    for (const options of [{ withoutService: true }, { withoutPrompt: true }]) {
      const h = host(options)
      await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'subagent/unsupported')
        return true
      })
    }
  })

  for (const [hostCode, protocolCode, status] of [
    ['subagent/not-resumable', 'subagent/not-resumable', 409],
    ['subagent/unauthorized', 'subagent/unauthorized', 403],
    ['subagent/delivery-unavailable', 'subagent/delivery-unavailable', 409],
    ['subagent/attachment-invalid', 'subagent/attachment-invalid', 400],
    ['subagent/invalid-time-zone', 'subagent/invalid-time-zone', 400],
  ] as const) {
    it(`keeps the host's ${hostCode} refusal and its message`, async () => {
      const h = host({ live: liveChild, refuse: { code: hostCode, message: 'host sentence' } })
      await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, protocolCode)
        assert.equal(error.httpStatus, status)
        assert.equal(error.message, 'host sentence')
        return true
      })
    })
  }

  it('maps a host validation refusal to request/invalid', async () => {
    const h = host({ live: liveChild, refuse: { code: 'gateway/bad-request', message: 'bad payload' } })
    await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      assert.equal(error.message, 'bad payload')
      return true
    })
  })

  it('reports a genuine host fault as internal with its sentence', async () => {
    const h = host({ live: liveChild, refuse: { code: 'boom', message: 'backend is closed' } })
    await assert.rejects(promptForwardedSubagent(h.ctx, 'parent-1', 'child-1', REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'internal')
      assert.equal(error.message, 'backend is closed')
      return true
    })
  })
})

describe('forwarded subagent interrupt', () => {
  it('interrupts the child and reports the accepted receipt', async () => {
    const h = host({ live: liveChild })
    assert.deepEqual(await interruptForwardedSubagent(h.ctx, 'parent-1', 'child-1'), { accepted: true })
    assert.deepEqual(h.interruptCalls, ['child-1'])
  })

  it('refuses a child the route cannot verify and a missing service', async () => {
    const unknown = host()
    await assert.rejects(interruptForwardedSubagent(unknown.ctx, 'parent-1', 'child-1'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/not-resumable')
      return true
    })
    assert.deepEqual(unknown.interruptCalls, [])

    const missing = host({ live: liveChild, withoutInterrupt: true })
    await assert.rejects(interruptForwardedSubagent(missing.ctx, 'parent-1', 'child-1'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unsupported')
      return true
    })
  })

  it('reports a host refusal as internal with its sentence', async () => {
    const h = host({ live: liveChild, refuse: { code: 'gateway/internal', message: 'interrupt failed' } })
    await assert.rejects(interruptForwardedSubagent(h.ctx, 'parent-1', 'child-1'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'internal')
      assert.equal(error.message, 'interrupt failed')
      return true
    })
  })
})

describe('subagent prompt body', () => {
  it('accepts text and image parts and keeps the zone', () => {
    assert.deepEqual(asSubagentPromptRequest({
      requestId: 'r1',
      delivery: 'queue',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', data: 'AAAA', mediaType: 'image/png', name: 'shot.png' },
      ],
      clientTimeZone: 'UTC',
    }), {
      requestId: 'r1',
      delivery: 'queue',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', data: 'AAAA', mediaType: 'image/png', name: 'shot.png' },
      ],
      clientTimeZone: 'UTC',
    })
  })

  it('infers an image media type when the body omits it', () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).toString('base64')
    const parsed = asSubagentPromptRequest({
      requestId: 'r1',
      delivery: 'queue',
      content: [{ type: 'image', data: png }],
    })
    assert.deepEqual(parsed.content, [{ type: 'image', data: png, mediaType: 'image/png' }])
  })

  it('accepts a file part with its bytes and optional name', () => {
    assert.deepEqual(asSubagentPromptRequest({
      requestId: 'r1',
      delivery: 'queue',
      content: [{ type: 'file', data: 'AAAA', name: 'notes.txt' }],
    }), {
      requestId: 'r1',
      delivery: 'queue',
      content: [{ type: 'file', data: 'AAAA', name: 'notes.txt' }],
    })
  })

  for (const [label, body] of [
    ['empty requestId', { requestId: '', delivery: 'queue', content: [] }],
    ['unknown delivery', { requestId: 'r1', delivery: 'push', content: [] }],
    ['missing content', { requestId: 'r1', delivery: 'queue' }],
    ['unknown part type', { requestId: 'r1', delivery: 'queue', content: [{ type: 'audio', data: 'AA' }] }],
    ['text without text', { requestId: 'r1', delivery: 'queue', content: [{ type: 'text' }] }],
    ['file without data', { requestId: 'r1', delivery: 'queue', content: [{ type: 'file', name: 'notes.txt' }] }],
    ['non-string zone', { requestId: 'r1', delivery: 'queue', content: [], clientTimeZone: 5 }],
  ] as const) {
    it(`refuses ${label}`, () => {
      assert.throws(() => asSubagentPromptRequest(body), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'request/invalid')
        return true
      })
    })
  }
})

describe('subagent control routes', () => {
  async function serve(service: RemoteAgentService, ctx: Context) {
    const server = createServer((req, res) => {
      void handleAgentRequest(ctx, service, req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return { base, stop: () => new Promise<void>(resolve => server.close(() => resolve())) }
  }

  function services(options: Parameters<typeof host>[0] = {}): { ctx: Context; host: ReturnType<typeof host> } {
    const h = host(options)
    const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
    const context = {
      ...h.ctx,
      webServer,
      workspaceRegistry: { list: () => [] },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      effect(fn: () => unknown) {
        const dispose = fn()
        return () => { if (typeof dispose === 'function') (dispose as () => void)() }
      },
      on() { return () => {} },
      off() {},
      get: (name: string) => name === 'webServer' ? webServer
        : name === 'workspaceRegistry' ? { list: () => [] }
          : (h.ctx as unknown as { get(name: string): unknown }).get(name),
    }
    return { ctx: context as unknown as Context, host: h }
  }

  it('prompts a child over the route and answers its message id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-subagent-'))
    tempDirs.push(dir)
    const { ctx, host: h } = services({ live: liveChild })
    const service = await RemoteAgentService.create(ctx, { stateFile: join(dir, 'agent.json') })
    const { base, stop } = await serve(service, ctx)
    try {
      const response = await fetch(`${base}${sessionSubagentPromptPath('parent-1', 'child-1')}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${service.token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...REQUEST, signal: undefined }),
      })
      assert.equal(response.status, 200, await response.clone().text())
      assert.deepEqual((await response.json() as { data: unknown }).data, { messageId: 'message-1' })
      assert.equal(h.promptCalls.length, 1)
      assert.equal(h.promptCalls[0]?.clientTimeZone, 'Asia/Shanghai')
    } finally {
      await stop()
    }
  })

  it('interrupts a child over the route', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-subagent-'))
    tempDirs.push(dir)
    const { ctx, host: h } = services({ live: liveChild })
    const service = await RemoteAgentService.create(ctx, { stateFile: join(dir, 'agent.json') })
    const { base, stop } = await serve(service, ctx)
    try {
      const response = await fetch(`${base}${sessionSubagentInterruptPath('parent-1', 'child-1')}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${service.token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(response.status, 200, await response.clone().text())
      assert.deepEqual((await response.json() as { data: unknown }).data, { accepted: true })
      assert.deepEqual(h.interruptCalls, ['child-1'])
    } finally {
      await stop()
    }
  })

  it('advertises each control capability only when the host has its method', async () => {
    for (const [options, expected] of [
      [{ live: liveChild }, ['subagent.prompt', 'subagent.interrupt']],
      [{ live: liveChild, withoutPrompt: true }, ['subagent.interrupt']],
      [{ live: liveChild, withoutInterrupt: true }, ['subagent.prompt']],
      [{ live: liveChild, withoutService: true }, []],
      [{ live: liveChild, withoutModel: true }, ['subagent.prompt', 'subagent.interrupt']],
    ] as ReadonlyArray<[Parameters<typeof host>[0], readonly string[]]>) {
      const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-subagent-'))
      tempDirs.push(dir)
      const { ctx } = services(options)
      const service = await RemoteAgentService.create(ctx, { stateFile: join(dir, 'agent.json') })
      const capabilities = service.hostInfo('h').capabilities
      for (const capability of ['subagent.prompt', 'subagent.interrupt'] as const) {
        assert.equal(
          capabilities.includes(capability),
          expected.includes(capability),
          `${capability} under ${JSON.stringify(options)}`,
        )
      }
      assert.equal(capabilities.includes('subagent.start'), options?.withoutService !== true)
      assert.equal(capabilities.includes('subagent.control'), options?.withoutService !== true)
      assert.equal(capabilities.includes('subagent.receipt-lifecycle'), options?.withoutService !== true)
      assert.equal(capabilities.includes('subagent.model-selection'),
        options?.withoutService !== true && options?.withoutModel !== true)
    }
  })
})

describe('forwarded subagent model selection', () => {
  it('calls user-authority selectModelByUser with the exact child and returns its normalized choice', async () => {
    const h = host({ live: liveChild })
    const controller = new AbortController()
    const receipt = await selectForwardedSubagentModel(
      h.ctx, 'parent-1', 'child-1', { provider: 'chosen', model: 'large', reasoningEffort: 'high' }, controller.signal,
    )
    assert.deepEqual(receipt, { selected: { provider: 'canonical', model: 'small' } })
    assert.equal(h.modelCalls.length, 1)
    const call = h.modelCalls[0] as Record<string, unknown>
    assert.equal(call.childSessionId, 'child-1')
    assert.equal(call.provider, 'chosen')
    assert.equal(call.model, 'large')
    assert.equal(call.reasoningEffort, 'high')
    assert.equal(call.signal, controller.signal)
    assert.deepEqual(h.promptCalls, [], 'a model pick is not a prompt')
    assert.deepEqual(h.interruptCalls, [], 'a model pick does not interrupt')
  })

  it('checks a persisted child and calls an unhosted method with a signal, never a generic controller', async () => {
    const h = host({ persisted: { 'child-1': { header: childHeader('parent-1') } } })
    await selectForwardedSubagentModel(h.ctx, 'parent-1', 'child-1', { provider: 'p', model: 'm' })
    assert.equal(h.modelCalls.length, 1)
    assert.ok(h.modelCalls[0]?.signal instanceof AbortSignal)
    assert.equal('reasoningEffort' in (h.modelCalls[0] ?? {}), false)
  })

  it('refuses a missing child, a foreign parent, and a runtime without user-authority selection without calling it', async () => {
    for (const [options, code] of [
      [{}, 'subagent/not-resumable'],
      [{ live: { 'child-1': { parentSession: 'parent-2' } } }, 'subagent/unauthorized'],
      [{ live: liveChild, withoutService: true }, 'subagent/unsupported'],
      [{ live: liveChild, withoutModel: true }, 'subagent/unsupported'],
    ] as const) {
      const h = host(options)
      await assert.rejects(selectForwardedSubagentModel(h.ctx, 'parent-1', 'child-1', { provider: 'p', model: 'm' }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteProtocolError)
          assert.equal(error.code, code)
          return true
        })
      assert.deepEqual(h.modelCalls, [])
    }
  })

  for (const [hostCode, protocolCode, status, retryable] of [
    ['subagent/model-selection-unconfirmed', 'subagent/model-unconfirmed', 409, false],
    ['subagent/model-unavailable', 'subagent/model-unavailable', 400, false],
    ['subagent/model-selection-unavailable', 'subagent/model-selection-unavailable', 400, false],
    ['subagent/unauthorized', 'subagent/unauthorized', 403, false],
    ['subagent/not-resumable', 'subagent/not-resumable', 409, false],
  ] as const) {
    it(`preserves DSH's ${hostCode} refusal and never makes uncertainty retryable`, async () => {
      const h = host({ live: liveChild, refuse: { code: hostCode, message: 'host sentence' } })
      await assert.rejects(selectForwardedSubagentModel(h.ctx, 'parent-1', 'child-1', { provider: 'p', model: 'm' }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteProtocolError)
          assert.equal(error.code, protocolCode)
          assert.equal(error.httpStatus, status)
          assert.equal(error.message, 'host sentence')
          assert.equal(error.retryable, retryable)
          return true
        })
    })
  }

  it('turns DSH cancellation into request/invalid, but keeps unconfirmed precedence over cancellation', async () => {
    for (const code of ['gateway/cancelled', 'gateway/bad-request']) {
      const h = host({ live: liveChild, refuse: { code, message: 'host sentence' } })
      await assert.rejects(selectForwardedSubagentModel(h.ctx, 'parent-1', 'child-1', { provider: 'p', model: 'm' }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteProtocolError)
          assert.equal(error.code, 'request/invalid')
          return true
        })
    }
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = host({ live: liveChild, refuse: { code: 'gateway/cancelled', message: 'host sentence' } })
    await assert.rejects(selectForwardedSubagentModel(cancelled.ctx, 'parent-1', 'child-1', { provider: 'p', model: 'm' }, aborted.signal),
      (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'request/invalid')
        return true
      })
    assert.equal(cancelled.modelCalls.length, 1, 'DSH owns cancellation and its own persistence precedence');
    assert.equal(cancelled.modelCalls[0]?.signal, aborted.signal, 'DSH owns cancellation precedence')
    const h = host({ live: liveChild, refuse: { code: 'subagent/model-selection-unconfirmed', message: 'may have landed' } })
    await assert.rejects(selectForwardedSubagentModel(h.ctx, 'parent-1', 'child-1', { provider: 'p', model: 'm' }, aborted.signal),
      (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'subagent/model-unconfirmed')
        return true
      })
  })
})
