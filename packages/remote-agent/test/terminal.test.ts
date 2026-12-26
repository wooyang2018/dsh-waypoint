/**
 * NativeTerminalBridge: forwarding, acknowledgements and attachment routing.
 *
 * The bridge is exercised against a double of the carrier-independent gateway
 * and the native controller's direct methods. Real native frames (including
 * `ack` and a serialized snapshot) are produced by the DSH host itself; these
 * cases pin the proxy's routing, error translation and per-attachment uplink
 * isolation — the parts this repository still owns.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteTerminalFrame, RemoteTerminalInfo, RemoteTerminalInput } from '@dsh-waypoint/protocol'
import { NativeTerminalBridge, resolveLoginShell } from '../src/terminal.ts'

const shell = { path: '/bin/bash', name: 'bash', args: [] }
const info: RemoteTerminalInfo = {
  id: 't1', title: 'bash', shell, cwd: '/x', cols: 80, rows: 24,
  state: 'running', exitCode: null, origin: 'user', control: 'user',
}

interface Call { readonly kind: 'invoke' | 'stream'; readonly method: string; readonly args: Readonly<Record<string, unknown>>; readonly rest: Record<string, unknown> }

function harness(overrides: {
  invoke?: (method: string, args: Readonly<Record<string, unknown>>) => Promise<unknown>
  stream?: (method: string, args: Readonly<Record<string, unknown>>, request: Record<string, unknown>) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
  controller?: Record<string, (...args: any[]) => unknown>
  missing?: 'typertGateway' | 'connection' | 'terminalController'
} = {}) {
  const calls: Call[] = []
  const resolved: string[] = []
  const peer = { signal: new AbortController().signal, principal: { kind: 'owner' } }
  const gateway = {
    invoke(request: Record<string, any>) {
      calls.push({ kind: 'invoke', method: request.method, args: request.args, rest: request })
      return overrides.invoke?.(request.method, request.args) ?? Promise.resolve(undefined)
    },
    stream(request: Record<string, any>) {
      calls.push({ kind: 'stream', method: request.method, args: request.args, rest: request })
      return Promise.resolve(overrides.stream?.(request.method, request.args, request) ?? (async function* () {})())
    },
  }
  const controller = {
    readScreen: async () => ({ text: 'screen', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }),
    inspectActivity: async () => 'busy',
    handBack: async () => 'returned',
    ...overrides.controller,
  }
  const services: Record<string, unknown> = {
    typertGateway: gateway,
    connection: { browserPeer: peer },
    terminalController: controller,
  }
  if (overrides.missing !== undefined) delete services[overrides.missing]
  const ctx = { get: (key: string) => services[key] }
  const bridge = new NativeTerminalBridge(ctx as never, async sessionId => {
    resolved.push(sessionId)
    return { id: sessionId }
  })
  return { bridge, calls, resolved, peer, controller }
}

describe('native terminal bridge', () => {
  it('is available only when gateway, connection browserPeer and controller are all present', async () => {
    assert.equal(harness().bridge.available(), true)
    for (const missing of ['typertGateway', 'connection', 'terminalController'] as const) {
      assert.equal(harness({ missing }).bridge.available(), false, missing)
    }
    const { bridge, calls } = harness({ missing: 'terminalController' })
    await assert.rejects(() => bridge.list('s1'), (error: any) => error.code === 'terminal/unavailable')
    assert.equal(calls.length, 0)
  })

  it('forwards unary methods with the session and agent ids, resolving a live agent first', async () => {
    const { bridge, calls, resolved } = harness({
      invoke: async (method) => {
        if (method === 'list') return [info]
        if (method === 'shells') return [shell]
        if (method === 'environment') return { cwd: '/x', maxInputBytes: 10, maxBufferedBytes: 20, maxCols: 80, maxRows: 24, scrollback: 10 }
        if (method === 'create') return info
        return undefined
      },
    })
    assert.deepEqual(await bridge.list('s1'), [info])
    assert.deepEqual(await bridge.shells('s1'), [shell])
    assert.equal((await bridge.environment('s1')).cwd, '/x')
    assert.equal((await bridge.create('s1', { id: 't1', cols: 80, rows: 24 })).id, 't1')
    await bridge.rename('s1', 't1', 'renamed')
    await bridge.close('s1', 't1')
    const methods = calls.map(call => `${call.kind}:${call.method}:${JSON.stringify(call.args)}`)
    assert.ok(methods.includes('invoke:list:{"sessionId":"s1"}'), methods.join('\n'))
    for (const method of ['shells', 'environment', 'create']) {
      assert.ok(calls.some(call => call.method === method && call.args.agentId === 's1'), `${method} must carry agentId`)
    }
    assert.ok(calls.some(call => call.method === 'rename' && call.args.agentId === 's1' && call.args.id === 't1' && call.args.title === 'renamed'))
    assert.ok(calls.some(call => call.method === 'close' && call.args.agentId === 's1' && call.args.id === 't1'))
    assert.deepEqual(resolved, ['s1', 's1', 's1', 's1', 's1'])
  })

  it('calls the native controller directly for methods that are not Remote-exported', async () => {
    const seen: unknown[] = []
    const { bridge, calls } = harness({
      controller: {
        readScreen: async (...args: unknown[]) => {
          seen.push(['readScreen', ...args])
          return { text: 'hello', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
        },
        inspectActivity: async (...args: unknown[]) => { seen.push(['inspectActivity', ...args]); return 'idle' },
        handBack: async (...args: unknown[]) => { seen.push(['handBack', ...args]); return 'needs-confirmation' },
      },
    })
    assert.equal((await bridge.readScreen('s1', 't1', { offset: 0, count: 10, maxBytes: 100 })).text, 'hello')
    assert.equal(await bridge.inspectActivity('s1', 't1'), 'idle')
    assert.equal(await bridge.handBack('s1', 't1', true), 'needs-confirmation')
    assert.equal(calls.length, 0, 'direct controller calls must not go through gateway.invoke')
    assert.deepEqual(seen, [
      ['readScreen', { id: 's1' }, 't1', { offset: 0, count: 10, maxBytes: 100 }],
      ['inspectActivity', { id: 's1' }, 't1'],
      ['handBack', { id: 's1' }, 't1', true],
    ])
  })

  it('maps native errors into the wire vocabulary', async () => {
    const native = (code: string, details?: unknown) => Object.assign(new Error(`native ${code}`), { code, details })
    const { bridge } = harness({
      invoke: async (method) => {
        if (method === 'list') throw native('terminal/unavailable')
        if (method === 'environment') throw native('terminal/limit-reached', { limit: 8 })
        throw native('weird/failure')
      },
    })
    await assert.rejects(() => bridge.list('s1'), (error: any) => error.code === 'terminal/unavailable')
    await assert.rejects(() => bridge.environment('s1'), (error: any) => error.code === 'terminal/limit-reached' && error.details?.limit === 8)
    await assert.rejects(() => bridge.close('s1', 't1'), (error: any) => error.code === 'terminal/error')
  })

  it('keeps each attachment input queue isolated and forwards native frames verbatim', async () => {
    const received: RemoteTerminalInput[][] = []
    const { bridge, calls } = harness({
      stream: async (method, _args, request) => {
        if (method !== 'attach') return (async function* () {})()
        const uplink = (request.uplink as AsyncIterable<RemoteTerminalInput>)[Symbol.asyncIterator]()
        return (async function* () {
          yield { type: 'snapshot', sequence: 0, screen: 'PS> ', info, writable: true, inputWindow: { maxBytes: 1024, frameOverheadBytes: 12 } } satisfies RemoteTerminalFrame
          const batch: RemoteTerminalInput[] = []
          for (;;) {
            const next = await uplink.next()
            if (next.done === true) break
            batch.push(next.value)
            if (batch.length === 2) {
              received.push([...batch])
              yield { type: 'ack', sequence: batch[0]!.sequence } satisfies RemoteTerminalFrame
              yield { type: 'ack', sequence: batch[1]!.sequence, refusal: 'read-only' } satisfies RemoteTerminalFrame
              batch.length = 0
            }
          }
        })()
      },
    })
    const ac = new AbortController()
    const iterator = bridge.attach({
      sessionId: 's1', terminalId: 't1', attachmentId: 'att-1', signal: ac.signal,
      uplinkWindow: { maxBytes: 2048, frameOverheadBytes: 20 },
    })[Symbol.asyncIterator]()
    const first = await iterator.next()
    assert.equal((first.value as RemoteTerminalFrame).type, 'snapshot')
    assert.equal((first.value as any).screen, 'PS> ')
    const attachCall = calls.find(call => call.method === 'attach')!
    assert.deepEqual(attachCall.args, { agentId: 's1', id: 't1' })
    assert.deepEqual(attachCall.rest.uplinkWindow, { maxBytes: 2048, frameOverheadBytes: 20 })

    bridge.input('s1', 't1', 'att-1', [{ type: 'write', sequence: 1, data: 'x', typed: true } as any])
    assert.throws(
      () => bridge.input('s2', 't1', 'att-1', [{ type: 'write', sequence: 1, data: 'x' } as any]),
      (error: any) => error.code === 'terminal/unavailable',
    )
    assert.throws(
      () => bridge.input('s1', 't2', 'att-1', [{ type: 'write', sequence: 1, data: 'x' } as any]),
      (error: any) => error.code === 'terminal/unavailable',
    )
    bridge.input('s1', 't1', 'att-1', [{ type: 'resize', sequence: 2, cols: 100, rows: 30 } as any])
    const second = await iterator.next()
    const third = await iterator.next()
    assert.deepEqual(second.value, { type: 'ack', sequence: 1 })
    assert.deepEqual(third.value, { type: 'ack', sequence: 2, refusal: 'read-only' })
    assert.deepEqual(received, [[
      { type: 'write', sequence: 1, data: 'x', typed: true },
      { type: 'resize', sequence: 2, cols: 100, rows: 30 },
    ]])
    await iterator.return?.(undefined)
    assert.throws(
      () => bridge.input('s1', 't1', 'att-1', [{ type: 'write', sequence: 3, data: 'x' } as any]),
      (error: any) => error.code === 'terminal/unavailable',
    )
  })

  it('refuses a duplicate attachment id and bounds the input queue', async () => {
    let release: (() => void) | undefined
    const { bridge } = harness({
      stream: async () => (async function* () {
        yield { type: 'snapshot', sequence: 0, screen: '', info, writable: true }
        await new Promise<void>(resolve => { release = resolve })
      })(),
    })
    const ac = new AbortController()
    const iterator = bridge.attach({ sessionId: 's1', terminalId: 't1', attachmentId: 'att-1', signal: ac.signal })[Symbol.asyncIterator]()
    await iterator.next()
    const duplicate = bridge.attach({ sessionId: 's1', terminalId: 't1', attachmentId: 'att-1', signal: ac.signal })[Symbol.asyncIterator]()
    await assert.rejects(() => duplicate.next(), (error: any) => error.code === 'request/invalid')
    const many = Array.from({ length: 300 }, (_, index) => ({ type: 'resize', sequence: index + 1, cols: 80, rows: 24 } as any))
    assert.throws(
      () => bridge.input('s1', 't1', 'att-1', many),
      (error: any) => error.code === 'terminal/error' && error.httpStatus === 429,
    )
    ac.abort()
    release?.()
    await iterator.return?.(undefined)
  })

  it('dispose aborts active native streams and releases their queues', async () => {
    let captured: Record<string, any> | undefined
    const { bridge } = harness({
      stream: async (_method, _args, request) => {
        captured = request
        const signal = request.signal as AbortSignal
        return (async function* () {
          yield { type: 'snapshot', sequence: 0, screen: '', info, writable: true }
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        })()
      },
    })
    const iterator = bridge.attach({ sessionId: 's1', terminalId: 't1', attachmentId: 'att-1', signal: new AbortController().signal })[Symbol.asyncIterator]()
    await iterator.next()
    bridge.dispose()
    assert.equal(captured?.signal.aborted, true)
    assert.throws(
      () => bridge.input('s1', 't1', 'att-1', [{ type: 'write', sequence: 1, data: 'x' } as any]),
      (error: any) => error.code === 'terminal/unavailable',
    )
  })
})

describe('login shell identity', () => {
  it('prefers the passwd shell, then $SHELL, then bash', () => {
    const executable = (path: string): boolean => path === '/bin/zsh' || path === '/bin/bash' || path === '/usr/bin/fish'
    assert.equal(resolveLoginShell({ SHELL: '/usr/bin/fish' }, '/bin/zsh', executable), '/bin/zsh')
    assert.equal(resolveLoginShell({ SHELL: '/usr/bin/fish' }, '/missing/shell', executable), '/usr/bin/fish')
    assert.equal(resolveLoginShell({ SHELL: '/missing/shell' }, '/missing/zsh', executable), '/bin/bash')
  })
})
