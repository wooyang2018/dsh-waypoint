/**
 * Native worktree UI bridge against a real RemoteAgentService, with a stubbed
 * native gateway. Proves the wire arguments, owner peer, native-failure
 * preservation, first-pull-before-headers rule, and capability gating. Whether
 * the real native `worktreeUi` controller authorizes the owner peer on a live
 * DSH Host is a real-host question, not something this double can prove.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { worktreeUiCallPath, worktreeUiWatchPath } from '@dsh-waypoint/protocol'
import { RemoteAgentService } from '../src/service.ts'
import { asWorktreeUiRequest } from '../src/worktree.ts'
import { WORKTREE_UI_METHODS } from '@dsh-waypoint/protocol'

const tempDirs: string[] = []
after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

interface NativeCall {
  readonly kind: 'invoke' | 'stream'
  readonly request: Record<string, unknown>
}

function context(options: { worktreeUi?: boolean, connection?: boolean, gateway?: unknown, logger?: { warn: (...args: unknown[]) => void } } = {}) {
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const services: Record<string, unknown> = {
    webServer,
    workspaceRegistry: { list: () => [] },
    connection: options.connection === false ? {} : { browserPeer: { signal: new AbortController().signal, principal: { kind: 'owner' } } },
  }
  if (options.worktreeUi !== false) services.worktreeUi = {}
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
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-worktree-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(ctx as never, { stateFile: join(dir, 'agent.json') })
}

describe('NativeWorktreeUiBridge service presence and owner-peer calls', () => {
  it('requires the controller, gateway and owner peer to advertise session.worktree', async () => {
    const noGateway = await service(context({ worktreeUi: true }))
    try {
      assert.equal(noGateway.hostInfo('h').capabilities.includes('session.worktree'), false, 'a controller without a gateway is not usable')
      assert.equal(noGateway.worktreeUi.available(), false)
    } finally { await noGateway.dispose() }
    const noPeer = await service(context({ gateway: {}, connection: false }))
    try { assert.equal(noPeer.hostInfo('h').capabilities.includes('session.worktree'), false, 'no owner peer means no bridge') } finally { await noPeer.dispose() }
    const noController = await service(context({ gateway: {}, worktreeUi: false }))
    try { assert.equal(noController.hostInfo('h').capabilities.includes('session.worktree'), false) } finally { await noController.dispose() }
  })

  it('advertises session.worktree with the three services and resolves the native service per call', async () => {
    const calls: NativeCall[] = []
    let value: unknown = { state: 'ready' }
    const gateway = {
      invoke: async (request: Record<string, unknown>) => { calls.push({ kind: 'invoke', request }); return value },
      stream: async (request: Record<string, unknown>) => { calls.push({ kind: 'stream', request }); return (async function* () { yield { directory: '/s' } })() },
    }
    const ctx = context({ gateway })
    const agent = await service(ctx)
    try {
      assert.equal(agent.hostInfo('h').capabilities.includes('session.worktree'), true)
      assert.deepEqual(await agent.worktreeUi.call('remote-1', { method: 'requestWorktree', args: { from: null, name: 'feature' } }), { ok: true, value })
      assert.deepEqual(calls[0], {
        kind: 'invoke',
        request: {
          namespace: 'worktreeUi', method: 'requestWorktree',
          args: { from: null, name: 'feature', sessionId: 'remote-1' },
          peer: { signal: calls[0]?.request && (calls[0].request as { peer?: { signal?: AbortSignal } }).peer?.signal, principal: { kind: 'owner' } },
        },
      })
      // worktreeCleanup is sessionId-addressed natively: the route still fills it from the path
      assert.deepEqual(await agent.worktreeUi.call('remote-1', { method: 'worktreeCleanup', args: { revision: null } }), { ok: true, value })
      assert.deepEqual((calls[1]?.request as { args?: unknown }).args, { revision: null, sessionId: 'remote-1' })
      const streamed = await agent.worktreeUi.watch('remote-1', { method: 'follow', args: {} }, new AbortController().signal)
      assert.equal(streamed.kind, 'frames')
      if (streamed.kind === 'frames') {
        const frames: unknown[] = []
        for await (const frame of streamed.frames) frames.push(frame)
        assert.deepEqual(frames, [{ directory: '/s' }])
      }
      assert.equal((calls[2]?.request as { namespace?: string }).namespace, 'worktreeUi')
      assert.deepEqual((calls[2]?.request as { args?: unknown }).args, { sessionId: 'remote-1' })
      // A value that cannot cross JSON is a waypoint failure, not silently mangled.
      value = () => {}
      await assert.rejects(() => agent.worktreeUi.call('remote-1', { method: 'revisit', args: {} }), /cannot cross the wire/)
      await assert.rejects(() => agent.worktreeUi.call('remote-1', { method: 'follow', args: {} } as never), /not a call method/)
    } finally { await agent.dispose() }
  })

  it('returns a native failure as an outcome, without rewriting its code or dropping details', async () => {
    const native = Object.assign(new Error('The new branch name is invalid'), {
      name: 'RemoteError', isDSHRemoteError: true, code: 'worktreeUi/invalid-name', details: { field: 'name' },
    })
    const gateway = { invoke: async () => { throw native }, stream: async () => { throw new Error('unused') } }
    const agent = await service(context({ gateway }))
    try {
      assert.deepEqual(await agent.worktreeUi.call('s1', { method: 'requestWorktree', args: { from: null, name: 'bad' } }), {
        ok: false, error: { code: 'worktreeUi/invalid-name', message: 'The new branch name is invalid', details: { field: 'name' } },
      })
    } finally { await agent.dispose() }
  })

  it('keeps a non-native transport error a protocol error, rejects wrong carriers, and fails unavailable without a controller', async () => {
    const gateway = { invoke: async () => { throw new Error('socket closed') }, stream: async () => { throw new Error('socket closed') } }
    const agent = await service(context({ gateway }))
    try {
      await assert.rejects(() => agent.worktreeUi.call('s1', { method: 'revisit', args: {} }), /socket closed/)
      await assert.rejects(async () => {
        const result = await agent.worktreeUi.watch('s1', { method: 'revisit', args: {} } as never, new AbortController().signal)
        if (result.kind === 'frames') for await (const _ of result.frames) {}
      }, /not a stream method/)
    } finally { await agent.dispose() }
    const missing = await service(context({ worktreeUi: false }))
    try {
      await assert.rejects(() => missing.worktreeUi.call('s1', { method: 'revisit', args: {} }), (error: unknown) => {
        const failure = error as { code?: string }
        return failure.code === 'worktree/unavailable'
      })
    } finally { await missing.dispose() }
  })

  it('treats a watch first-pull native failure as an outcome and a later thrown error as a dropped stream', async () => {
    let mode: 'first' | 'later' = 'first'
    const native = Object.assign(new Error('The Session has other work'), { isDSHRemoteError: true, code: 'worktreeUi/session-busy', details: {} })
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
      const refused = await agent.worktreeUi.watch('s1', { method: 'follow', args: {} }, new AbortController().signal)
      assert.deepEqual(refused, { kind: 'refused', error: { code: 'worktreeUi/session-busy', message: 'The Session has other work', details: {} } })
      mode = 'later'
      const open = await agent.worktreeUi.watch('s1', { method: 'follow', args: {} }, new AbortController().signal)
      assert.equal(open.kind, 'frames')
      if (open.kind === 'frames') {
        const frames: unknown[] = []
        await assert.rejects(async () => { for await (const frame of open.frames) frames.push(frame) }, /native stream stopped/)
        assert.deepEqual(frames, [{ n: 1 }], 'the first frame is delivered, not discarded, before the later failure')
      }
    } finally { await agent.dispose() }
  })
})

describe('worktreeUi request envelope and wire table', () => {
  it('enforces the table, the carrier, and a leading-sessionId-free args record', () => {
    assert.equal(WORKTREE_UI_METHODS.length, 10)
    assert.equal(WORKTREE_UI_METHODS.filter(spec => spec.mode === 'stream').map(spec => spec.name).join(','), 'follow')
    assert.ok(asWorktreeUiRequest({ method: 'revisit', args: {} }, 'call'))
    assert.ok(asWorktreeUiRequest({ method: 'follow', args: {} }, 'stream'))
    assert.throws(() => asWorktreeUiRequest({ method: 'follow', args: {} }, 'call'), /not a call method/)
    assert.throws(() => asWorktreeUiRequest({ method: 'revisit', args: {} }, 'stream'), /not a stream method/)
    assert.throws(() => asWorktreeUiRequest({ method: 'nope', args: {} }, 'call'), /listed worktreeUi method/)
    assert.throws(() => asWorktreeUiRequest({ method: 'revisit', args: { sessionId: 's' } }, 'call'), /no sessionId in args/)
    assert.throws(() => asWorktreeUiRequest({ method: 'revisit', args: { big: (1n as unknown as number) } }, 'call'), /listed worktreeUi method|no sessionId|body/)
  })

  it('exposes the two new routes', () => {
    assert.equal(worktreeUiCallPath('s1'), '/dsh-waypoint-agent/api/v1/sessions/s1/worktree/call')
    assert.equal(worktreeUiWatchPath('s1'), '/dsh-waypoint-agent/api/v1/sessions/s1/worktree/watch')
  })
})
