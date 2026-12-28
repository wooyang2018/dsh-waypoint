/**
 * Local Forge adapter over the real protocol client and a loopback HTTP
 * transport. The server is a wire double, not a native Forge controller: the
 * native bridge and controller are verified on a real host. These cases prove
 * the local adapter's routing, error shape and stream ownership.
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { describe, it } from 'node:test'
import { format } from 'node:util'
import {
  FORGE_PANEL_METHODS,
  PROTOCOL_VERSION,
  RemoteAgentClient,
  RemoteProtocolError,
  bundlesEnsurePath,
  forgePanelCallPath,
  forgePanelWatchPath,
  type ManagedBundleEnsureResult,
  type ForgePanelFailure,
  type ForgePanelOutcome,
  type ForgePanelRequest,
  type ForgeWaypointUnavailableReason,
  type HostInfo, type AgentCapability,
} from '@dsh-waypoint/protocol'
import { LocalError, ForgeUnavailableError, isForgeUnavailableError } from '../../src/errors.ts'
import { RemoteForgePanels, type ForgeAvailability } from '../../src/remote/forge.ts'
import { listenReachable } from '../../../../scripts/test/listen.ts'

interface CallRecord {
  readonly sessionId: string
  readonly path: string
  readonly body: ForgePanelRequest | unknown
}

type Handler = (request: ForgePanelRequest, sessionId: string, response: ServerResponse, requestObject: IncomingMessage) => void | Promise<void>

async function agentDouble(options: {
  readonly call?: Handler
  readonly watch?: Handler
  readonly ensure?: (bundle?: string) => Promise<ManagedBundleEnsureResult>
  readonly capabilities?: readonly string[]
} = {}) {
  const calls: CallRecord[] = []
  const server = createServer(async (request, response) => {
    const send = (data: unknown, status = 200) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, data }))
    }
    const fail = (code: string, message: string, status = 500) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ ok: false, protocolVersion: PROTOCOL_VERSION, error: { code, message } }))
    }
    if (request.method === 'GET' && request.url === '/dsh-waypoint-agent/api/v1/health') {
      const info: HostInfo = {
        hostId: 'local', hostname: 'fake', platform: 'linux', arch: 'x64', dshVersion: '0.3.0-rc.5',
        agentVersion: '2.2.3', home: '/home/test', loginShell: '/bin/bash', startedAt: '2026-01-01T00:00:00.000Z',
        protocolVersion: PROTOCOL_VERSION, capabilities: (options.capabilities ?? ['health', 'forge.panel']) as readonly AgentCapability[], workspaceCount: 0, modelRouteIds: [],
      }
      send(info)
      return
    }
    if (request.method !== 'POST') { fail('request/invalid', 'POST expected', 400); return }
    let raw = ''
    for await (const chunk of request) raw += String(chunk)
    const body = JSON.parse(raw) as unknown
    if (request.url === bundlesEnsurePath()) {
      const requested = (body as { bundle?: string }).bundle
      const answer = await (options.ensure?.(requested) ?? Promise.resolve({ status: 'ready' as const, changed: false }))
      send(answer)
      return
    }
    const match = /^\/dsh-waypoint-agent\/api\/v1\/sessions\/([^/]+)\/forge-panel\/(call|watch)$/u.exec(request.url ?? '')
    if (match === null) { fail('route/not-found', 'no route', 404); return }
    const sessionId = decodeURIComponent(match[1]!)
    calls.push({ sessionId, path: request.url ?? '', body })
    const value = body as ForgePanelRequest
    if (match[2] === 'call') {
      const handler = options.call
      if (handler === undefined) { send({ ok: true, value: { sessionId, method: value.method, args: value.args } }); return }
      await handler(value, sessionId, response, request)
    } else {
      const handler = options.watch
      if (handler === undefined) { fail('route/not-found', 'no watch handler', 404); return }
      await handler(value, sessionId, response, request)
    }
  })
  const port = await listenReachable(server)
  const baseUrl = `http://127.0.0.1:${String(port)}`
  const client = new RemoteAgentClient({ baseUrl, token: 'test-token-0123456789', hostId: 'host-test' })
  return {
    client, calls, baseUrl,
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function mirrorDouble(overrides: {
  readonly active?: { hostId: string; remoteSessionId: string }
  readonly receipt?: { hostId: string; remoteSessionId: string }
  readonly materialize?: (id: string) => Promise<string>
} = {}) {
  let active = overrides.active
  const materializations: string[] = []
  let pending: Promise<string> | undefined
  return {
    mirrorFor: (id: string) => id === 'local-mirror-id' ? active : undefined,
    forgeArchiveReceipt: (id: string) => id === 'archived-local-id' ? overrides.receipt : undefined,
    async remoteSessionForForgePanel(id: string) {
      assert.equal(id, 'local-mirror-id')
      // Join one in-flight materialization as the real single-flight does. A
      // wire double must not accidentally turn each caller into a new create.
      if (pending === undefined) {
        materializations.push(id)
        pending = overrides.materialize?.(id) ?? Promise.resolve('remote-created-id')
      }
      const created = await pending
      active = { hostId: 'host-test', remoteSessionId: created }
      return created
    },
    materializations,
    setActive(next: typeof active) { active = next },
  }
}

interface HostShape {
  readonly command: 'host-test'
  readonly capabilities: readonly string[]
  readonly availability: ForgeAvailability | 'throw'
  readonly agent?: RemoteAgentClient
  readonly calls?: string[]
}

function ctxDouble(locale?: string, throws = false) {
  const logger = {
    warnings: [] as string[],
    warn(...args: unknown[]) { logger.warnings.push(format(...args)) },
  }
  const settings = locale === undefined ? undefined : {
    describe(options: { readonly redactSecrets?: boolean }) {
      assert.equal(options.redactSecrets, true)
      return [{ ns: 'locale', value: { preference: locale } }]
    },
  }
  return {
    logger,
    get: (name: string) => {
      if (throws) throw new Error('settings failed')
      return name === 'settings' ? settings : undefined
    },
  }
}

function adapter(options: {
  readonly host?: Partial<HostShape>
  readonly mirrors?: ReturnType<typeof mirrorDouble>
  readonly locale?: string
  readonly settingsThrow?: boolean
} = {}) {
  const hosts: HostShape = {
    command: 'host-test', capabilities: ['forge.panel'], availability: { status: 'not-managed' }, calls: [], ...options.host,
  }
  const ctx = ctxDouble(options.locale, options.settingsThrow)
  const mirrors = options.mirrors ?? mirrorDouble({ active: { hostId: 'host-test', remoteSessionId: 'remote-active-id' } })
  const service = {
    supportsAgent(_id: string, capability: string) { hosts.calls!.push(`supports:${capability}`); return hosts.capabilities.includes(capability) },
    agentFor(id: string) {
      hosts.calls!.push(`agent:${id}`)
      if (hosts.command === 'host-test') {
        if (hosts.agent === undefined) throw new LocalError('host/not-connected', 'not connected in test')
        return hosts.agent
      }
      throw new LocalError('host/not-connected', 'not connected in test')
    },
    forgeAvailability(id: string) {
      hosts.calls!.push(`availability:${id}`)
      if (hosts.availability === 'throw') throw new Error('availability broke')
      return hosts.availability
    },
  }
  const panels = new RemoteForgePanels(ctx as never, service, mirrors)
  return { panels, mirrors, hosts, ctx, service }
}

async function refusal(promise: () => unknown, reason: ForgeWaypointUnavailableReason, expected: RegExp): Promise<ForgeUnavailableError> {
  let caught: unknown
  try { await promise() } catch (error) { caught = error }
  assert.ok(isForgeUnavailableError(caught), 'waypoint, not native, owns this refusal')
  assert.equal(caught.code, 'waypoint/forge-unavailable')
  assert.equal(caught.name, 'RemoteError')
  assert.equal(caught.isDSHRemoteError, true)
  assert.equal(caught.details.reason, reason)
  assert.equal(typeof caught.details.retryable, 'boolean')
  assert.match(caught.message, expected)
  assert.notEqual(caught.code.startsWith('forgePanel/'), true)
  return caught
}

describe('local Forge adapter, real protocol client to a loopback agent', () => {
  it('forwards every table method using the remote id, table wire fields and unchanged JSON values', async () => {
    const wire = await agentDouble()
    try {
      const test = adapter({ host: { agent: wire.client } })
      for (const spec of FORGE_PANEL_METHODS) {
        if (spec.mode !== 'call') continue
        const args: Record<string, unknown> = { sessionId: 'caller-attempt', unknown: null }
        for (const field of spec.fields) args[field] = { opaque: field, values: [false, null, ''] }
        const signal = new AbortController().signal
        const result = await test.panels.call('local-mirror-id', spec.name, args, signal)
        const sent = wire.calls.at(-1)!
        assert.equal(sent.sessionId, 'remote-active-id')
        assert.equal(sent.path, forgePanelCallPath('remote-active-id'))
        // Wire fields including caller's rejected sessionId key are unchanged;
        // only the agent route supplies the owning target Session id.
        assert.deepEqual(sent.body, { method: spec.name, args })
        assert.deepEqual(result, { sessionId: 'remote-active-id', method: spec.name, args })
      }
      assert.equal(wire.calls.length, FORGE_PANEL_METHODS.filter(spec => spec.mode === 'call').length)
      assert.ok(wire.calls.every(sent => sent.sessionId !== 'local-mirror-id'))
    } finally { await wire.close() }
  })

  it('preserves native ok:true without value versus value:null and native failures with original code/message/details', async () => {
    const failure = { code: 'forgePanel/branch-exists', message: 'already exists: 分支', details: { branch: 'x', nested: [null, false, 0] } } as ForgePanelFailure
    let outcome: ForgePanelOutcome = { ok: true }
    const wire = await agentDouble({ call: (_req, _id, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, data: outcome }))
    } })
    try {
      const test = adapter({ host: { agent: wire.client } })
      assert.equal(await test.panels.call('local-mirror-id', 'refresh', {}), undefined)
      outcome = { ok: true, value: null }
      assert.equal(await test.panels.call('local-mirror-id', 'refresh', {}), null)
      outcome = { ok: false, error: failure }
      let caught: any
      try { await test.panels.call('local-mirror-id', 'requestWorktree', { from: null, name: 'x' }) } catch (error) { caught = error }
      assert.equal(caught.name, 'RemoteError')
      assert.equal(caught.isDSHRemoteError, true)
      assert.equal(caught.code, failure.code)
      assert.equal(caught.message, failure.message)
      assert.deepEqual(caught.details, failure.details)
      assert.equal(caught instanceof ForgeUnavailableError, false)
      assert.equal(caught instanceof RemoteProtocolError, false)
    } finally { await wire.close() }
  })

  it('checks every capability and ensure state before routing and never calls ensure or materializes unavailable drafts', async () => {
    const test = adapter({
      host: { availability: { status: 'not-connected' } },
      mirrors: mirrorDouble({ materialize: async () => { throw new Error('must not materialize') } }),
    })
    for (const method of ['follow', 'refresh', 'requestWorktree', 'cancelWorktree', 'worktreeCleanup'] as const) {
      await refusal(() => test.panels.call('local-mirror-id', method, {}), 'not-connected', /not connected/i)
    }
    assert.deepEqual(test.mirrors.materializations, [])
    const missing = adapter({ host: { capabilities: [], availability: { status: 'not-managed' } } })
    await refusal(() => missing.panels.call('local-mirror-id', 'follow', {}), 'capability-missing', /Forge/)
    for (const reason of ['manager-unavailable', 'bundle-missing', 'bundle-incompatible', 'native-failed', 'runtime-missing'] as const) {
      const unavailable = adapter({ host: { availability: { status: 'unavailable', problem: { kind: 'unavailable', result: {
        status: 'unavailable', changed: false, reason, message: `native detail ${reason}`,
      } } } } })
      const caught = await refusal(() => unavailable.panels.call('local-mirror-id', 'follow', {}), 'ensure-not-ready', /Forge is not ready/i)
      assert.match(caught.message, new RegExp(`native detail ${reason}`))
      assert.equal((caught.details as { hostId?: unknown }).hostId, 'host-test')
    }
    for (const blockedBy of ['none', 'used', 'failed'] as const) {
      const unavailable = adapter({ host: { availability: { status: 'unavailable', problem: {
        kind: 'restart-required', result: { status: 'restart-required', changed: true, restartReason: 'no-hmr' }, blockedBy,
        ...(blockedBy === 'failed' ? { failure: 'restart script failed' } : {}),
      } } } })
      const caught = await refusal(() => unavailable.panels.call('local-mirror-id', 'follow', {}), 'ensure-not-ready', /restart/i)
      assert.match(caught.message, /no-hmr/)
      if (blockedBy === 'failed') assert.match(caught.message, /restart script failed/)
    }
    const transport = adapter({ host: { availability: { status: 'unavailable', problem: { kind: 'transport', message: 'ensure timed out' } } } })
    await refusal(() => transport.panels.call('local-mirror-id', 'follow', {}), 'ensure-not-ready', /ensure timed out/)
    // The loopback stub records no ensure request because the adapter only reads
    // the current connection's observation; it never performs enable itself.
    assert.equal(test.ctx.logger.warnings.length, 0)
  })

  it('uses Chinese copy only from an explicit Host locale preference; a missing or failed settings read falls back to English', async () => {
    for (const locale of ['zh', 'zh-CN', 'ZH', 'en', 'en-US'] as const) {
      const test = adapter({ host: { availability: { status: 'not-connected' } }, locale })
      const caught = await refusal(() => test.panels.call('local-mirror-id', 'follow', {}), 'not-connected', /./)
      assert.match(caught.message, locale.toLowerCase().startsWith('zh') ? /远端主机/ : /remote host/i)
    }
    for (const settingsThrow of [false, true]) {
      const test = adapter({ host: { availability: { status: 'not-connected' } }, settingsThrow })
      await refusal(() => test.panels.call('local-mirror-id', 'follow', {}), 'not-connected', /remote host/i)
    }
  })

  it('materializes a draft once before forwarding and rechecks the mapping under concurrent calls', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const mirrors = mirrorDouble({
      materialize: async () => { entered(); await gate; return 'remote-created-id' },
    })
    const wire = await agentDouble({ watch: (_req, _id, response) => {
      response.statusCode = 200
      response.setHeader('content-type', 'text/event-stream')
      response.end('event: frame\ndata: {"directory":"/srv/project"}\n\n')
    } })
    mirrors.setActive({ hostId: 'host-test', remoteSessionId: '' })
    const test = adapter({ host: { agent: wire.client }, mirrors })
    const stream = test.panels.watch('local-mirror-id', 'follow', {}, new AbortController().signal)
    let next: ReturnType<typeof stream.next> | undefined
    try {
      const first = test.panels.call('local-mirror-id', 'refresh', {})
      first.catch(() => {})
      await waiting
      // A second call sees the pending mapping but must also join the same one
      // materialization and forward only after it completes.
      const second = test.panels.call('local-mirror-id', 'revisit', {})
      second.catch(() => {})
      await Promise.resolve()
      next = stream.next()
      next.catch(() => {})
      // A concurrent call sees the pending mapping but the adapter must not
      // forward either until the one materialization has completed.
      await Promise.resolve()
      assert.equal(mirrors.materializations.length, 1)
      assert.equal(wire.calls.length, 0)
      release()
      assert.deepEqual(await first, { sessionId: 'remote-created-id', method: 'refresh', args: {} })
      assert.deepEqual(await second, { sessionId: 'remote-created-id', method: 'revisit', args: {} })
      assert.deepEqual((await next).value, { directory: '/srv/project' })
      assert.ok(wire.calls.every(call => call.sessionId === 'remote-created-id'))
      assert.equal(mirrors.materializations.length, 1)
      // A later call on the now-active mirror does not materialize again.
      await test.panels.call('local-mirror-id', 'refresh', {})
      assert.equal(mirrors.materializations.length, 1)
      assert.equal(wire.calls.length, 4)
    } finally {
      release()
      await next?.catch(() => undefined)
      await wire.close()
    }
  })

  it('does not create an empty remote Session when ensure is unavailable', async () => {
    const wire = await agentDouble()
    try {
      let materialized = 0
      const mirrors = mirrorDouble({ active: { hostId: 'host-test', remoteSessionId: '' }, materialize: async () => { materialized += 1; throw new Error('must not run') } })
      const test = adapter({ host: { agent: wire.client, availability: { status: 'unavailable', problem: { kind: 'transport', message: 'ensure failed' } } }, mirrors })
      await refusal(() => test.panels.watch('local-mirror-id', 'follow', {}, new AbortController().signal).next(), 'ensure-not-ready', /ensure failed/)
      assert.equal(materialized, 0)
      assert.deepEqual(mirrors.materializations, [])
      assert.equal(wire.calls.length, 0)
      assert.equal(await wire.client.ensureManagedBundle('timeline').then(result => result.status), 'ready')
      assert.deepEqual(await wire.client.ensureManagedBundle('forge'), { status: 'ready', changed: false })
    } finally { await wire.close() }
  })

  it('fails a draft materialization with readable waypoint code and reason, without a native code', async () => {
      const test = adapter({
      host: { agent: undefined },
      mirrors: mirrorDouble({ active: { hostId: 'host-test', remoteSessionId: '' }, materialize: async () => { throw new Error('the draft became unavailable') } }),
    })
    const caught = await refusal(() => test.panels.call('local-mirror-id', 'refresh', {}), 'materialize-failed', /draft became unavailable/)
    assert.match(caught.message, /could not be created/)
    assert.equal(caught.details.retryable, true)
  })

  it('keeps the local safety boundary on unknown Sessions and single-method archive receipts', async () => {
    const wire = await agentDouble()
    try {
      const mirrors = mirrorDouble()
      const test = adapter({ host: { agent: wire.client }, mirrors })
      for (const method of ['follow', 'refresh'] as const) {
        assert.equal(test.panels.owns('archived-local-id', method), false)
        await refusal(() => test.panels.watch('archived-local-id', 'follow', {}, new AbortController().signal).next(), 'not-connected', /./)
        assert.equal(test.panels.owns('no-such-session', method), false)
        await refusal(() => test.panels.call('archived-local-id', method, {}), 'not-connected', /./)
      }
      assert.equal(mirrors.materializations.includes('archived-local-id'), false)
      assert.equal(test.panels.owns('archived-local-id', 'worktreeCleanup'), false)
      mirrors.mirrorFor = () => undefined
      const receiptMirrors = mirrorDouble({ receipt: { hostId: 'host-test', remoteSessionId: 'remote-archived-id' } })
      receiptMirrors.mirrorFor = () => undefined
      const archived = adapter({ host: { agent: wire.client, capabilities: [] }, mirrors: receiptMirrors })
      assert.equal(archived.panels.owns('archived-local-id', 'worktreeCleanup'), true)
      assert.equal(archived.panels.owns('archived-local-id', 'follow'), false)
      // Receipt routing needs a genuinely connected agent. Capability on health
      // is not re-advertised by the archive hook.
      assert.deepEqual(await archived.panels.call('archived-local-id', 'worktreeCleanup', { revision: null }), { sessionId: 'remote-archived-id', method: 'worktreeCleanup', args: { revision: null } })
      assert.deepEqual(wire.calls.at(-1), { sessionId: 'remote-archived-id', path: forgePanelCallPath('remote-archived-id'), body: { method: 'worktreeCleanup', args: { revision: null } } })
      const disconnected = adapter({ host: { agent: undefined }, mirrors: receiptMirrors })
      await refusal(() => disconnected.panels.call('archived-local-id', 'worktreeCleanup', { revision: null }), 'not-connected', /not connected/i)
    } finally { await wire.close() }
  })

  it('does not turn native, malformed or dropped transport failures into a different native code', async () => {
    let mode: 'json' | 'bad-envelope' | 'express-json' | 'drop' = 'json'
    const wire = await agentDouble({
      call: (_req, _id, response) => {
        if (mode === 'json') {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, data: { ok: false, error: { code: 'forgePanel/conflict', message: 'kept exactly' } } }))
        } else if (mode === 'bad-envelope') {
          response.setHeader('content-type', 'application/json')
          response.end('not-json')
        } else if (mode === 'drop') {
          response.destroy(new Error('socket reset'))
        } else if (mode === 'express-json') {
          response.statusCode = 200
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ ok: false, error: { code: 'forge/unavailable', message: 'native unavailable json', retryable: false } }))
        }
      },
    })
    try {
      const test = adapter({ host: { agent: wire.client } })
      const call = () => test.panels.call('local-mirror-id', 'refresh', {})
      await assert.rejects(call, (error: any) => error.isDSHRemoteError === true && error.code === 'forgePanel/conflict' && error.message === 'kept exactly')
      mode = 'bad-envelope'
      await assert.rejects(call, (error: any) => error instanceof RemoteProtocolError && error.code === 'request/invalid')
      mode = 'drop'
      test.ctx.logger.warnings.length = 0
      const dropped = await refusal(call, 'transport-failed', /socket reset|fetch failed|closed|ECONN|terminated/i)
      assert.equal(dropped.details.retryable, true)
      assert.equal(dropped.code.startsWith('forgePanel/'), false)
      assert.equal(dropped.cause instanceof Error, true)
      assert.ok(test.ctx.logger.warnings.every(line => !line.includes('test-token-0123456789')))
      assert.ok(test.ctx.logger.warnings.some(line => line.includes('forgePanel/refresh') && line.includes('host-test')))
      assert.equal(test.ctx.logger.warnings.some(line => line.includes('local-mirror-id')), false)
      mode = 'express-json'
      await assert.rejects(call, (error: any) => {
        assert.equal(error instanceof RemoteProtocolError, true)
        assert.equal(error.name, 'RemoteProtocolError')
        assert.notEqual(error.isDSHRemoteError, true)
        // The protocol client keeps an HTTP 200 native-shaped refusal as an
        // unrecognized outcome, not a native failure. It remains a protocol error.
        assert.equal(error.code, 'request/invalid')
        return true
      })
      mode = 'json'
      await assert.rejects(call, (error: any) => error.code === 'forgePanel/conflict')
    } finally { await wire.close() }
  })

  it('does not invent path or checkout state, and a caller cancel is not rewritten to a transport failure', async () => {
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    let serverClosed!: () => void
    const closed = new Promise<void>(resolve => { serverClosed = resolve })
    const wire = await agentDouble({
      call: async (_req, _id, response) => {
        entered()
        response.on('close', () => serverClosed())
        await new Promise<void>(() => {})
      },
      watch: async (_req, _id, response) => {
        response.statusCode = 200
        response.setHeader('content-type', 'text/event-stream')
        response.write('event: frame\ndata: {"frame":1}\n\n')
        await new Promise<void>(resolve => { response.on('close', resolve) })
      },
    })
    try {
      const test = adapter({ host: { agent: wire.client } })
      const controller = new AbortController()
      const pending = test.panels.call('local-mirror-id', 'refresh', {}, controller.signal)
      await waiting
      controller.abort()
      await assert.rejects(pending, (error: any) => !isForgeUnavailableError(error))
      await closed
      // Native cancellation: no synthetic frames, no cancelWorktree/stopCreation sent.
      const streamController = new AbortController()
      const iterable = test.panels.watch('local-mirror-id', 'changesLens', { request: { page: 1 } }, streamController.signal)
      assert.deepEqual((await iterable.next()).value, { frame: 1 })
      streamController.abort()
      assert.equal((await iterable.next()).done, true)
      assert.deepEqual(wire.calls.map(call => (call.body as ForgePanelRequest).method), ['refresh', 'changesLens'])
      assert.equal(wire.calls.some(call => (call.body as ForgePanelRequest).method === 'cancelWorktree' || (call.body as ForgePanelRequest).method === 'stopCreation'), false)
    } finally { await wire.close() }
  })

  it('a native watch refusal is preserved before any frame, while a failure after frames only closes the stream', async () => {
    const reason = { code: 'forgePanel/session-busy', message: 'the Session is busy: 原生', details: { active: true, rev: 3 } }
    let mode: 'refused' | 'before-drop' | 'after-first' | 'after-native' = 'refused'
    let serverRequests = 0
    let serverClosings = 0
    const wire = await agentDouble({ watch: (_req, _id, response) => {
      serverRequests += 1
      response.on('close', () => { serverClosings += 1 })
      if (mode === 'refused') {
        response.statusCode = 200
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ ok: false, error: reason }))
        return
      }
      if (mode === 'before-drop') {
        response.statusCode = 200
        response.setHeader('content-type', 'text/event-stream')
        response.write(': heartbeat\n\n')
        response.destroy(new Error('before first byte frame'))
        return
      }
      response.statusCode = 200
      response.setHeader('content-type', 'text/event-stream')
      response.write(`event: frame\ndata: ${JSON.stringify({ directory: '/srv/project', count: 1 })}\n\n`)
      if (mode === 'after-native') {
        response.end(JSON.stringify({ ok: false, error: reason }))
      } else {
        // A wire-level drop after the first valid frame, not an invented state.
        setTimeout(() => response.destroy(new Error('watch connection died')), 40)
      }
    } })
    try {
      const test = adapter({ host: { agent: wire.client } })
      const signal = new AbortController().signal
      let caught: any
      try { await test.panels.watch('local-mirror-id', 'follow', {}, signal).next() } catch (error) { caught = error }
      assert.equal(caught.name, 'RemoteError')
      assert.equal(caught.isDSHRemoteError, true)
      assert.equal(caught.code, reason.code)
      assert.equal(caught.message, reason.message)
      assert.deepEqual(caught.details, reason.details)
      assert.equal(caught instanceof ForgeUnavailableError, false)

      mode = 'before-drop'
      test.ctx.logger.warnings.length = 0
      await refusal(() => test.panels.watch('local-mirror-id', 'follow', {}, signal).next(), 'transport-failed', /./)
      assert.ok(test.ctx.logger.warnings.some(line => line.includes('forgePanel/follow') && line.includes('host-test')))
      assert.equal(test.ctx.logger.warnings.some(line => line.includes('local-mirror-id') || line.includes('test-token-0123456789')), false)

      mode = 'after-first'
      const frames: unknown[] = []
      const stream = test.panels.watch('local-mirror-id', 'follow', {}, signal)
      try {
        for await (const frame of stream) frames.push(frame)
      } catch (error) {
        assert.fail(`an established stream must only end, not throw a synthetic frame or failure: ${String(error)}`)
      }
      assert.deepEqual(frames, [{ directory: '/srv/project', count: 1 }], 'no synthetic error or completion frame was written')

      mode = 'after-native'
      const nativeAfter: unknown[] = []
      for await (const frame of test.panels.watch('local-mirror-id', 'follow', {}, signal)) nativeAfter.push(frame)
      assert.deepEqual(nativeAfter, [{ directory: '/srv/project', count: 1 }])
      // Every watch used the real remote target and only the existing allowed method.
      assert.equal(wire.calls.length, 4)
      assert.ok(wire.calls.every(call => call.sessionId === 'remote-active-id' && call.path === forgePanelWatchPath('remote-active-id')))
      assert.ok(wire.calls.every(call => (call.body as ForgePanelRequest).method === 'follow'))
    } finally {
      await wire.close()
    }
    assert.equal(serverRequests, 4)
    // The aborted/ended consumer closed its upstream; we never POST cancel remotely.
    assert.equal(serverClosings >= 1, true)
  })
})
