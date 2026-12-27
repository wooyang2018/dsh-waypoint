/**
 * Native Forge bridge against a real RemoteAgentService and HTTP dispatcher,
 * with a stubbed native gateway/manager. These prove the wire arguments,
 * owner peer, native-failure preservation, first-pull-before-headers rule and
 * manager result classification. Whether real native services behave this way
 * is a real-host question, not something this double can prove.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { AGENT_ROUTES, FORGE_BUNDLE, forgePanelCallPath, forgePanelWatchPath, type ForgeEnsureResult } from '@dsh-waypoint/protocol'
import { RemoteAgentService } from '../src/service.ts'
import { handleAgentRequest } from '../src/http.ts'
import { asForgePanelRequest, NativeForgeBridge } from '../src/forge.ts'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const tempDirs: string[] = []
after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

interface NativeCall {
  readonly kind: 'invoke' | 'stream'
  readonly request: Record<string, unknown>
}

function context(options: { panel?: boolean, connection?: boolean, worktrees?: boolean, manager?: unknown, gateway?: unknown, logger?: { warn: (...args: unknown[]) => void } } = {}) {
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const services: Record<string, unknown> = {
    webServer,
    workspaceRegistry: { list: () => [] },
    connection: options.connection === false ? {} : { browserPeer: { signal: new AbortController().signal, principal: { kind: 'owner' } } },
  }
  if (options.panel !== false) services.forgePanel = {}
  if (options.worktrees === true) services.worktrees = {}
  if (options.manager !== undefined) services.pluginManager = options.manager
  if (options.gateway !== undefined) services.typertGateway = options.gateway
  return {
    webServer,
    workspaceRegistry: { list: () => [] },
    logger: { info() {}, warn(...args: unknown[]) { options.logger?.warn(...args) }, error() {}, debug() {} },
    get: (key: string) => services[key],
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
  }
}

async function service(ctx: unknown): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-forge-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(ctx as never, { stateFile: join(dir, 'agent.json') })
}

describe('NativeForgeBridge service presence and owner-peer calls', () => {
  it('requires the panel, gateway and owner peer to advertise forge.panel', async () => {
    const noGateway = await service(context({ panel: true }))
    try {
      assert.equal(noGateway.hostInfo('h').capabilities.includes('forge.panel'), false, 'a panel without a gateway is not usable')
      assert.equal(noGateway.forge.available(), false)
    } finally { await noGateway.dispose() }
    const noPeer = await service(context({ gateway: {}, connection: false }))
    try { assert.equal(noPeer.hostInfo('h').capabilities.includes('forge.panel'), false, 'no owner peer means no bridge') } finally { await noPeer.dispose() }
    const noPanel = await service(context({ gateway: {}, panel: false }))
    try { assert.equal(noPanel.hostInfo('h').capabilities.includes('forge.panel'), false) } finally { await noPanel.dispose() }
  })

  it('advertises forge.panel with the three services and resolves the native service per call', async () => {
    const calls: NativeCall[] = []
    let value: unknown = { directory: '/remote/project' }
    const gateway = {
      invoke: async (request: Record<string, unknown>) => { calls.push({ kind: 'invoke', request }); return value },
      stream: async (request: Record<string, unknown>) => { calls.push({ kind: 'stream', request }); return (async function* () { yield { directory: '/s' } })() },
    }
    const ctx = context({ gateway })
    const agent = await service(ctx)
    try {
      assert.equal(agent.hostInfo('h').capabilities.includes('forge.panel'), true)
      assert.deepEqual(await agent.forge.call('remote-1', { method: 'requestWorktree', args: { from: null, name: 'feature' } }), { ok: true, value })
      assert.deepEqual(calls[0], {
        kind: 'invoke',
        request: {
          namespace: 'forgePanel', method: 'requestWorktree',
          args: { from: null, name: 'feature', sessionId: 'remote-1' },
          peer: { signal: calls[0]?.request && (calls[0].request as { peer?: { signal?: AbortSignal } }).peer?.signal, principal: { kind: 'owner' } },
        },
      })
      const streamed = await agent.forge.watch('remote-1', { method: 'follow', args: {} }, new AbortController().signal)
      assert.equal(streamed.kind, 'frames')
      if (streamed.kind === 'frames') {
        const frames: unknown[] = []
        for await (const frame of streamed.frames) frames.push(frame)
        assert.deepEqual(frames, [{ directory: '/s' }])
      }
      assert.equal((calls[1]?.request as { namespace?: string }).namespace, 'forgePanel')
      assert.deepEqual((calls[1]?.request as { args?: unknown }).args, { sessionId: 'remote-1' })
      // A value that cannot cross JSON is a waypoint failure, not silently mangled.
      value = { big: 10n }
      await assert.rejects(() => agent.forge.call('remote-1', { method: 'follow', args: {} } as never), /not a call method/)
      value = () => {}
      await assert.rejects(() => agent.forge.call('remote-1', { method: 'refresh', args: {} }), /cannot cross the wire/)
    } finally { await agent.dispose() }
  })

  it('returns a native failure as an outcome, without rewriting its code or dropping details', async () => {
    const native = Object.assign(new Error('The new branch name is invalid'), {
      name: 'RemoteError', isDSHRemoteError: true, code: 'forgePanel/invalid-name', details: { field: 'name' },
    })
    const gateway = { invoke: async () => { throw native }, stream: async () => { throw new Error('unused') } }
    const agent = await service(context({ gateway }))
    try {
      assert.deepEqual(await agent.forge.call('s1', { method: 'requestWorktree', args: { from: null, name: 'bad' } }), {
        ok: false, error: { code: 'forgePanel/invalid-name', message: 'The new branch name is invalid', details: { field: 'name' } },
      })
    } finally { await agent.dispose() }
  })

  it('keeps a non-native transport error a protocol error and rejects wrong method carriers', async () => {
    const gateway = { invoke: async () => { throw new Error('socket closed') }, stream: async () => { throw new Error('socket closed') } }
    const agent = await service(context({ gateway }))
    try {
      await assert.rejects(() => agent.forge.call('s1', { method: 'refresh', args: {} }), /socket closed/)
      await assert.rejects(() => agent.forge.call('s1', { method: 'follow', args: {} } as never), /not a call method/)
      await assert.rejects(async () => {
        const result = await agent.forge.watch('s1', { method: 'refresh', args: {} } as never, new AbortController().signal)
        if (result.kind === 'frames') for await (const _ of result.frames) {}
      }, /not a stream method/)
    } finally { await agent.dispose() }
    const missing = await service(context({ panel: false }))
    try {
      await assert.rejects(() => missing.forge.call('s1', { method: 'refresh', args: {} }), (error: unknown) => {
        const failure = error as { code?: string, toFailure?: () => { code?: string } }
        return failure.toFailure?.().code === 'forge/unavailable'
      })
    } finally { await missing.dispose() }
  })

  it('treats a watch first-pull native failure as an outcome and a later thrown error as a dropped stream', async () => {
    let mode: 'first' | 'later' = 'first'
    const native = Object.assign(new Error('The Session cannot be followed'), { isDSHRemoteError: true, code: 'forgePanel/session-busy', details: {} })
    const gateway = {
      invoke: async () => undefined,
      stream: async () => {
        if (mode === 'first') throw native
        return (async function* () {
          yield { n: 1 }
          throw new Error('native stream stopped')
        })()
      },
    }
    const agent = await service(context({ gateway }))
    try {
      const refused = await agent.forge.watch('s1', { method: 'follow', args: {} }, new AbortController().signal)
      assert.deepEqual(refused, { kind: 'refused', error: { code: 'forgePanel/session-busy', message: 'The Session cannot be followed', details: {} } })
      mode = 'later'
      const open = await agent.forge.watch('s1', { method: 'follow', args: {} }, new AbortController().signal)
      assert.equal(open.kind, 'frames')
      if (open.kind === 'frames') {
        const frames: unknown[] = []
        await assert.rejects(async () => { for await (const frame of open.frames) frames.push(frame) }, /native stream stopped/)
        assert.deepEqual(frames, [{ n: 1 }], 'the first frame is delivered, not discarded, before the later failure')
      }
    } finally { await agent.dispose() }
  })
})

describe('ensureForgeBundle uses the native manager result without restarting or editing profile files', () => {
  function manager(options: {
    list?: () => Promise<unknown>
    set?: (name: string, enabled: boolean) => Promise<unknown>
  }) {
    const calls: string[] = []
    return {
      calls,
      value: {
        listBundles: async (query?: unknown) => { calls.push(`list:${JSON.stringify(query)}`); return await (options.list === undefined ? [{ name: FORGE_BUNDLE, enabled: false, availability: 'installation', official: true }] : await options.list()) },
        setBundleEnabled: async (name: string, enabled: boolean) => {
          calls.push(`set:${name}:${String(enabled)}`)
          return await (options.set === undefined ? { changed: true, application: 'restart-required', restartReason: 'no-hmr' } : await options.set(name, enabled))
        },
      },
    }
  }
  async function ensured(m: ReturnType<typeof manager>, ready = false): Promise<{ result: ForgeEnsureResult, calls: string[] }> {
    const gateway = { invoke: async () => undefined, stream: async () => (async function* () {})() }
    const ctx = context({ gateway, manager: m.value, worktrees: ready })
    const agent = await service(ctx)
    try { return { result: await agent.forge.ensureBundle(), calls: m.calls } } finally { await agent.dispose() }
  }

  it('fast-paths an enabled bundle whose native services already serve, without calling the setter', async () => {
    const m = manager({ list: async () => [{ name: FORGE_BUNDLE, enabled: true, availability: 'installation', official: true }] })
    const gateway = { invoke: async () => undefined, stream: async () => (async function* () {})() }
    const ctx = context({ gateway, manager: m.value, worktrees: true })
    const agent = await service(ctx)
    try {
      assert.deepEqual(await agent.forge.ensureBundle(), { status: 'ready', changed: false })
      assert.deepEqual(m.calls, [`list:{"names":["${FORGE_BUNDLE}"]}`])
    } finally { await agent.dispose() }
  })

  it('asks the manager to enable an unselected bundle and reports restart-required without restarting', async () => {
    const m = manager({ set: async () => ({ changed: true, application: 'restart-required', restartReason: 'no-hmr' }) })
    const { result, calls } = await ensured(m)
    assert.deepEqual(result, { status: 'restart-required', changed: true, restartReason: 'no-hmr' })
    assert.deepEqual(calls, [`list:{"names":["${FORGE_BUNDLE}"]}`, `set:${FORGE_BUNDLE}:true`])
  })

  it('does not trust enabled alone: selected but not serving goes through the native setter', async () => {
    const m = manager({ list: async () => [{ name: FORGE_BUNDLE, enabled: true, availability: 'installation', official: true }], set: async () => ({ changed: false, application: 'restart-required', restartReason: 'host-module' }) })
    const { result, calls } = await ensured(m)
    assert.deepEqual(result, { status: 'restart-required', changed: false, restartReason: 'host-module' })
    assert.equal(calls.length, 2)
  })

  it('reports runtime-missing when an applied answer left no live Forge panel or worktree service', async () => {
    const m = manager({ set: async () => ({ changed: true, application: 'applied' }) })
    const { result } = await ensured(m, false)
    assert.equal(result.status, 'unavailable')
    if (result.status === 'unavailable') {
      assert.equal(result.reason, 'runtime-missing')
      assert.match(result.message, /not serving yet/i)
    }
  })

  it('classifies missing, incompatible and native failures with actionable reasons', async () => {
    const reasonOf = async (m: ReturnType<typeof manager>) => {
      const { result, calls } = await ensured(m)
      assert.equal(result.status, 'unavailable')
      return { reason: result.status === 'unavailable' ? result.reason : '', message: result.status === 'unavailable' ? result.message : '', calls }
    }
    const missing = await reasonOf(manager({ list: async () => [] }))
    assert.equal(missing.reason, 'bundle-missing')
    assert.equal(missing.calls.length, 1)
    const incompatible = await reasonOf(manager({ set: async () => ({ changed: false, application: 'failed', error: { code: 'incompatible-version', diagnostic: 'requires rc5' } }) }))
    assert.equal(incompatible.reason, 'bundle-incompatible')
    assert.equal(incompatible.message, 'requires rc5')
    const platform = await reasonOf(manager({ list: async () => [{ name: FORGE_BUNDLE, enabled: false, availability: 'installation', official: true, error: { code: 'unsupported-platform' } }] }))
    assert.equal(platform.reason, 'bundle-incompatible')
    assert.equal(platform.calls.length, 1, 'a bundle already refused by the list is not handed to the setter')
    const failed = await reasonOf(manager({ set: async () => { throw new Error('lock busy') } }))
    assert.equal(failed.reason, 'native-failed')
    assert.match(failed.message, /lock busy/)
    const none = await reasonOf({ calls: [], value: undefined as never })
    assert.equal(none.reason, 'manager-unavailable')
    const noList = await reasonOf({ calls: [], value: { listBundles: 1, setBundleEnabled: 1 } as never })
    assert.equal(noList.reason, 'manager-unavailable')
  })
})

describe('HTTP Forge routes', () => {
  it('commits a JSON refusal for a failed first pull, SSE frames after a successful first pull, and keeps errors and invalid bodies as waypoint failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-forge-http-'))
    tempDirs.push(dir)
    let mode: 'refused' | 'frames' | 'late' = 'refused'
    const warnings: string[] = []
    const gateway = {
      invoke: async () => ({ directory: '/r' }),
      stream: async () => {
        if (mode === 'refused') throw Object.assign(new Error('Worktree creation is running'), { isDSHRemoteError: true, code: 'forgePanel/session-busy', details: {} })
        return (async function* () {
          yield { directory: '/a' }
          if (mode === 'frames') await new Promise<void>(resolve => setTimeout(resolve, 300))
          throw Object.assign(new Error('late native error'), { isDSHRemoteError: true, code: 'forgePanel/diff-failed', details: {} })
        })()
      },
    }
    const ctx = context({ gateway, worktrees: true, manager: { listBundles: async () => [], setBundleEnabled: async () => ({ changed: false }) }, logger: { warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } } })
    const agent = await service(ctx)
    const info = await agent.hostInfo('h')
    assert.equal(info.capabilities.includes('forge.panel'), true)
    const server: Server = createServer((req, res) => { void handleAgentRequest(ctx as never, agent, req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const state = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: agent.token }
    const post = (path: string, body: unknown, signal?: AbortSignal) => fetch(`${state.url}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${state.token}`, 'x-dsh-waypoint-protocol': '2', 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal === undefined ? {} : { signal }),
    })
    try {
      const refused = await post(forgePanelWatchPath('s1'), { method: 'follow', args: {} })
      assert.equal(refused.status, 200)
      assert.match(refused.headers.get('content-type') ?? '', /^application\/json/)
      assert.deepEqual(await refused.json(), { ok: false, error: { code: 'forgePanel/session-busy', message: 'Worktree creation is running', details: {} } })
      // Read the first SSE frame, then cancel the request. The server must close without a native abort.
      mode = 'frames'
      const abort = new AbortController()
      const streaming = await post(forgePanelWatchPath('s1'), { method: 'follow', args: {} }, abort.signal)
      assert.equal(streaming.status, 200)
      assert.match(streaming.headers.get('content-type') ?? '', /^text\/event-stream/)
      assert.match(streaming.headers.get('cache-control') ?? '', /no-store/)
      const reader = streaming.body!.getReader()
      let firstText = ''
      while (!firstText.includes('event: frame')) firstText += new TextDecoder().decode((await reader.read()).value)
      assert.match(firstText, /event: frame\ndata: \{"directory":"\/a"\}/)
      abort.abort()
      await reader.cancel().catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 50))
      // Flush a late native error: headers already committed, body closes with no error frame.
      mode = 'late'
      const later = await post(forgePanelWatchPath('s1'), { method: 'follow', args: {} })
      assert.equal(later.status, 200)
      const body = await later.text()
      assert.match(body, /event: frame\ndata: \{"directory":"\/a"\}/)
      assert.doesNotMatch(body, /late native error|forgePanel\/diff-failed/, 'a failure after headers is a dropped stream, never a JSON or frame error')
      assert.ok(warnings.some(line => line.includes('late native error')))
      const called = await post(forgePanelCallPath('remote-9'), { method: 'refresh', args: {} })
      assert.equal(called.status, 200)
      const calledBody = await called.json() as { ok: boolean, data: unknown }
      assert.equal(calledBody.ok, true)
      assert.deepEqual(calledBody.data, { ok: true, value: { directory: '/r' } })
      const wrongCarrier = await post(forgePanelCallPath('s1'), { method: 'follow', args: {} })
      assert.equal(wrongCarrier.status, 400)
      const replaced = await post(forgePanelCallPath('s1'), { method: 'refresh', args: { sessionId: 'other' } })
      assert.equal(replaced.status, 400)
      const unknown = await post(forgePanelWatchPath('s1'), { method: 'providerHosts', args: {} })
      assert.equal(unknown.status, 400)
      const ensured = await post(AGENT_ROUTES.forgeEnsure, {})
      assert.equal(ensured.status, 200)
      const ensureBody = await ensured.json() as { ok: boolean, data: ForgeEnsureResult }
      assert.equal(ensureBody.ok, true)
      assert.equal(ensureBody.data.status === 'unavailable' && ensureBody.data.reason, 'bundle-missing')
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await agent.dispose()
    }
  })
})

describe('asForgePanelRequest', () => {
  it('enforces the table and separates call from stream bodies', () => {
    assert.deepEqual(asForgePanelRequest({ method: 'refresh', args: {} }, 'call'), { method: 'refresh', args: {} })
    assert.equal(asForgePanelRequest({ method: 'follow', args: {} }, 'stream').method, 'follow')
    assert.throws(() => asForgePanelRequest({ method: 'refresh', args: {} }, 'stream'), /not a stream method/)
    assert.throws(() => asForgePanelRequest({ method: 'follow', args: {} }, 'call'), /not a call method/)
    assert.throws(() => asForgePanelRequest({ method: 'refresh', args: { sessionId: 'other' } }, 'call'), /no sessionId/)
    assert.throws(() => asForgePanelRequest({ method: 'refresh' }, 'call'), /body must be/)
    assert.equal(new NativeForgeBridge(context({}) as never).available(), false)
  })
})
