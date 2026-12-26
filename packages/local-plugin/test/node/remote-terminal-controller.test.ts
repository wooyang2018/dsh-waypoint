import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteTerminalController, PATCHED_TERMINAL_METHODS } from '../../src/remote/terminal-controller.ts'
import { checkStockShape, TERMINAL_CONTROLLER_METHOD_SIGNATURES } from '../../src/remote/patch-contract.ts'

const localInfo = {
  id: 't1', title: 'T', shell: { path: '/bin/bash', name: 'bash', args: [] },
  cwd: '/local', cols: 80, rows: 24, state: 'running' as const, exitCode: null,
  origin: 'user' as const, control: 'user' as const,
}
const remoteInfo = {
  id: 't1', title: 'T', shell: { path: '/bin/bash', name: 'Remote Bash', args: [] },
  cwd: '/remote', cols: 80, rows: 24, state: 'running' as const, exitCode: null,
  origin: 'user' as const, control: 'user' as const,
}

function fakeController() {
  const calls: string[] = []
  const controller: any = {
    ctx: {},
    environment(agent: any) {
      calls.push(`local:environment:${agent.id}`)
      return { cwd: '/local', maxInputBytes: 1, maxBufferedBytes: 1, maxCols: 80, maxRows: 24, scrollback: 0 }
    },
    shells() { calls.push('local:shells'); return Promise.resolve([]) },
    list() { calls.push('local:list'); return [] },
    watch(sessionId: string) {
      calls.push(`local:watch:${sessionId}`)
      return (async function* () { yield [] })()
    },
    create() { calls.push('local:create'); return Promise.resolve(localInfo) },
    retain() { calls.push('local:retain'); return (async function* () { yield { type: 'retained' } })() },
    attach() { calls.push('local:attach'); return (async function* () { yield { type: 'state', sequence: 0, info: localInfo, writable: true } })() },
    rename() { calls.push('local:rename') },
    close() { calls.push('local:close'); return Promise.resolve() },
    handBack() { calls.push('local:handBack'); return Promise.resolve('returned' as const) },
    openForAgent() { calls.push('local:openForAgent'); return Promise.resolve({ id: 'local-agent' }) },
    readScreen() { calls.push('local:readScreen'); return Promise.resolve({ text: 'local screen', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }) },
    inspectActivity() { calls.push('local:inspectActivity'); return Promise.resolve('idle' as const) },
  }
  return { controller, calls }
}

function fakeTerminals(overrides: {
  input?: (sessionId: string, id: string, attachment: string, commands: any[]) => Promise<void>
  attach?: (sessionId: string, id: string, attachment: string, signal: AbortSignal, window?: any) => AsyncIterable<any>
} = {}) {
  const calls: string[] = []
  const inputs: { sessionId: string; id: string; attachment: string; commands: any[] }[] = []
  const terminals: any = {
    isMirrored: (id: string) => id === 'mirror',
    environment: (agent: any) => {
      calls.push(`remote:environment:${agent.id}`)
      return { cwd: '/remote', maxInputBytes: 2048, maxBufferedBytes: 4096, maxCols: 120, maxRows: 40, scrollback: 500 }
    },
    shells: async (sessionId: string) => { calls.push(`remote:shells:${sessionId}`); return [{ path: '/bin/bash', name: 'Remote Bash', args: [] }] },
    list: async (sessionId: string) => { calls.push(`remote:list:${sessionId}`); return [remoteInfo] },
    create: async (sessionId: string, request: any) => { calls.push(`remote:create:${sessionId}:${request.id}`); return remoteInfo },
    input: async (sessionId: string, id: string, attachment: string, commands: any[]) => {
      calls.push(`remote:input:${sessionId}:${id}:${attachment}`)
      inputs.push({ sessionId, id, attachment, commands })
      if (overrides.input !== undefined) await overrides.input(sessionId, id, attachment, commands)
    },
    rename: async (sessionId: string, id: string, title: string) => { calls.push(`remote:rename:${sessionId}:${id}:${title}`) },
    close: async (sessionId: string, id: string) => { calls.push(`remote:close:${sessionId}:${id}`) },
    readScreen: async (sessionId: string, id: string) => {
      calls.push(`remote:readScreen:${sessionId}:${id}`)
      return { text: 'remote screen', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
    },
    inspectActivity: async (sessionId: string, id: string) => { calls.push(`remote:inspectActivity:${sessionId}:${id}`); return 'busy' as const },
    handBack: async (sessionId: string, id: string, confirmed: boolean) => {
      calls.push(`remote:handBack:${sessionId}:${id}:${String(confirmed)}`)
      return 'returned' as const
    },
    async *watch(sessionId: string, signal: AbortSignal) {
      calls.push(`remote:watch:${sessionId}`)
      yield [remoteInfo]
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
    async *retain(sessionId: string, id: string, signal: AbortSignal) {
      calls.push(`remote:retain:${sessionId}:${id}`)
      yield { type: 'retained' as const }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
    attach: (sessionId: string, id: string, attachment: string, signal: AbortSignal, window?: any) => {
      calls.push(`remote:attach:${sessionId}:${id}:${attachment}${window === undefined ? '' : `:window=${window.maxBytes}`}`)
      if (overrides.attach !== undefined) return overrides.attach(sessionId, id, attachment, signal, window)
      return (async function* () {
        yield { type: 'snapshot', sequence: 0, screen: 'PS> ', info: remoteInfo, writable: true }
        // Give the input pump a deterministic moment to deliver the browser command.
        const deadline = Date.now() + 500
        while (inputs.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2))
        yield { type: 'ack', sequence: 1 }
      })()
    },
  }
  return { terminals, calls, inputs }
}

function invocation(commands: any[], window?: { maxBytes: number; frameOverheadBytes: number }) {
  return {
    ctx: {
      invocation: {
        uplink: () => (async function* () { yield* commands })(),
        ...(window === undefined ? {} : { uplinkWindow: window }),
      },
    },
  }
}

describe('gateway terminal routing', () => {
  it('routes mirrored Sessions to the remote terminal bridge and keeps local Sessions local', async () => {
    const { controller, calls: localCalls } = fakeController()
    const { terminals, calls: remoteCalls, inputs } = fakeTerminals()
    const ctx = { logger: { warn() {} } }
    const restore = installRemoteTerminalController(ctx as never, controller as never, terminals as never)
    const signal = new AbortController().signal
    const mirror = { id: 'mirror' }
    const local = { id: 'local' }

    assert.equal(controller.environment(mirror, signal).cwd, '/remote')
    assert.deepEqual(await controller.shells(mirror, signal), [{ path: '/bin/bash', name: 'Remote Bash', args: [] }])
    assert.deepEqual(await controller.list('mirror'), [remoteInfo])
    assert.deepEqual(await controller.create(mirror, { id: 't1', cols: 80, rows: 24 }, signal), remoteInfo)

    const retention = new AbortController()
    const retainIterator = controller.retain('mirror', 't1', retention.signal)[Symbol.asyncIterator]()
    assert.deepEqual((await retainIterator.next()).value, { type: 'retained' })
    retention.abort()
    assert.equal((await retainIterator.next()).done, true)

    Object.assign(controller, invocation([{ type: 'write', sequence: 1, data: 'x', typed: true }], { maxBytes: 1024, frameOverheadBytes: 12 }))
    const frames: any[] = []
    for await (const frame of controller.attach(mirror, 't1', signal)) frames.push(frame)
    assert.deepEqual(frames.map(frame => frame.type), ['snapshot', 'ack'])
    assert.equal(frames[0].screen, 'PS> ')
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0]!.sessionId, 'mirror')
    assert.equal(inputs[0]!.id, 't1')
    assert.match(inputs[0]!.attachment, /^[0-9a-f-]{36}$/u)
    assert.deepEqual(inputs[0]!.commands, [{ type: 'write', sequence: 1, data: 'x', typed: true }])
    assert.ok(remoteCalls.includes(`remote:attach:mirror:t1:${inputs[0]!.attachment as string}:window=1024`))

    await controller.rename(mirror, 't1' as never, 'renamed')
    assert.deepEqual(await controller.readScreen(mirror, 't1' as never, { offset: 0, count: 10, maxBytes: 100 } as never), { text: 'remote screen', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false })
    assert.equal(await controller.inspectActivity(mirror, 't1' as never), 'busy')
    assert.equal(await controller.handBack(mirror, 't1' as never, true), 'returned')
    await controller.close(mirror, 't1' as never)

    assert.deepEqual(remoteCalls, [
      'remote:environment:mirror',
      'remote:shells:mirror',
      'remote:list:mirror',
      'remote:create:mirror:t1',
      'remote:retain:mirror:t1',
      `remote:attach:mirror:t1:${inputs[0]!.attachment as string}:window=1024`,
      `remote:input:mirror:t1:${inputs[0]!.attachment as string}`,
      'remote:rename:mirror:t1:renamed',
      'remote:readScreen:mirror:t1',
      'remote:inspectActivity:mirror:t1',
      'remote:handBack:mirror:t1:true',
      'remote:close:mirror:t1',
    ])

    assert.deepEqual(controller.environment(local, signal).cwd, '/local')
    assert.deepEqual(await controller.shells(local, signal), [])
    assert.deepEqual(controller.list('local'), [])
    const localFrames = []
    for await (const frame of controller.watch('local', new AbortController().signal)) localFrames.push(frame)
    assert.deepEqual(localFrames, [[]])
    assert.deepEqual(localCalls, ['local:environment:local', 'local:shells', 'local:list', 'local:watch:local'])

    restore()
    assert.deepEqual(controller.environment(local, signal).cwd, '/local')
  })

  it('routes the mirrored roster stream through the native bridge and ends it on abort', async () => {
    const { controller } = fakeController()
    const { terminals, calls: remoteCalls } = fakeTerminals()
    const restore = installRemoteTerminalController({ logger: { warn() {} } } as never, controller as never, terminals as never)
    const mirror = new AbortController()
    const iterator = controller.watch('mirror', mirror.signal)[Symbol.asyncIterator]()
    assert.deepEqual((await iterator.next()).value, [remoteInfo])
    mirror.abort()
    assert.equal((await iterator.next()).done, true)
    assert.deepEqual(remoteCalls, ['remote:watch:mirror'])
    restore()
  })

  it('refuses locally-initiated Agent terminals for mirrors and proxies the other Agent methods', async () => {
    const { controller, calls: localCalls } = fakeController()
    const { terminals, calls: remoteCalls } = fakeTerminals()
    const restore = installRemoteTerminalController({ logger: { warn() {} } } as never, controller as never, terminals as never)
    const signal = new AbortController().signal
    const mirror = { id: 'mirror' }
    const local = { id: 'local' }

    await assert.rejects(
      controller.openForAgent(mirror, { title: 'build', cols: 100, rows: 30, policy: 'danger-full-access', preferredShells: [] } as never, signal),
      (error: { code?: string, details?: { reason?: string } }) =>
        error.code === 'terminal/unavailable' && error.details?.reason === 'remote-agent-terminal-unavailable',
    )

    assert.equal(await controller.inspectActivity(mirror, 't1' as never), 'busy')
    assert.equal(await controller.handBack(mirror, 't1' as never, false), 'returned')
    assert.equal((await controller.readScreen(mirror, 't1' as never, { offset: 0, count: 10, maxBytes: 100 } as never)).text, 'remote screen')

    // Local Sessions keep every stock behaviour.
    await controller.openForAgent(local, { title: 'x', cols: 80, rows: 24 } as never, signal)
    assert.equal(await controller.inspectActivity(local, 't1' as never), 'idle')
    assert.equal((await controller.readScreen(local, 't1' as never, { offset: 0, count: 1, maxBytes: 64 } as never)).text, 'local screen')
    assert.equal(await controller.handBack(local, 't1' as never, false), 'returned')
    assert.deepEqual(localCalls.filter(call => /openForAgent|readScreen|inspectActivity|handBack/u.test(call)), [
      'local:openForAgent',
      'local:inspectActivity',
      'local:readScreen',
      'local:handBack',
    ])
    assert.deepEqual(remoteCalls, [
      'remote:inspectActivity:mirror:t1',
      'remote:handBack:mirror:t1:false',
      'remote:readScreen:mirror:t1',
    ])
    restore()
  })

  it('batches commands that arrive while a POST is in flight and keeps sequence and typed fields', async () => {
    const gates: (() => void)[] = []
    const { controller } = fakeController()
    const { terminals, inputs } = fakeTerminals({
      input: async () => { await new Promise<void>(resolve => { gates.push(resolve) }) },
      attach: async function* (_s, _id, _att, signal) {
        yield { type: 'snapshot', sequence: 0, screen: '', info: remoteInfo, writable: true }
        while (inputs.length < 2 && !signal.aborted) await new Promise(resolve => setTimeout(resolve, 2))
        yield { type: 'ack', sequence: 1 }
        yield { type: 'ack', sequence: 2 }
        yield { type: 'ack', sequence: 3 }
      },
    })
    installRemoteTerminalController({ logger: { warn() {} } } as never, controller as never, terminals as never)
    const commands = [
      { type: 'write', sequence: 1, data: 'a', typed: true },
      { type: 'write', sequence: 2, data: 'b' },
      { type: 'resize', sequence: 3, cols: 100, rows: 30 },
    ]
    Object.assign(controller, invocation(commands))
    const iterator = controller.attach({ id: 'mirror' }, 't1' as never, new AbortController().signal)[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value.type, 'snapshot')
    while (inputs.length < 1) await new Promise(resolve => setTimeout(resolve, 2))
    assert.equal(inputs.length, 1, 'first command flushes immediately')
    assert.deepEqual(inputs[0]!.commands, [commands[0]])
    // Let the reader drain the remaining uplink items while the first POST is in flight.
    await new Promise(resolve => setTimeout(resolve, 20))
    gates.shift()?.()
    while (inputs.length < 2) await new Promise(resolve => setTimeout(resolve, 2))
    assert.deepEqual(inputs[1]!.commands, [commands[1], commands[2]], 'commands arriving during the POST become one ordered batch')
    gates.shift()?.()
    const acks = []
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) break
      if (next.value.type === 'ack') acks.push(next.value.sequence)
    }
    assert.deepEqual(acks, [1, 2, 3])
    assert.equal(inputs.length, 2, 'no replay after success')
  })

  it('aborts the attachment on an input failure without retrying the command', async () => {
    const warnings: string[] = []
    let attempts = 0
    const { controller } = fakeController()
    let aborted = false
    const { terminals } = fakeTerminals({
      input: async () => { attempts += 1; throw new Error('tunnel down') },
      attach: async function* (_s, _id, _att, signal) {
        signal.addEventListener('abort', () => { aborted = true }, { once: true })
        yield { type: 'snapshot', sequence: 0, screen: '', info: remoteInfo, writable: true }
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    })
    installRemoteTerminalController({ logger: { warn: (...args: unknown[]) => warnings.push(args.join(' ')) } } as never, controller as never, terminals as never)
    Object.assign(controller, invocation([{ type: 'write', sequence: 1, data: 'a', typed: true }]))
    const ac = new AbortController()
    const iterator = controller.attach({ id: 'mirror' }, 't1' as never, ac.signal)[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value.type, 'snapshot')
    while (!aborted) await new Promise(resolve => setTimeout(resolve, 2))
    const next = await iterator.next()
    assert.equal(next.done, true, 'the attachment ends so the browser can reconnect with a fresh sequence')
    assert.equal(attempts, 1, 'a failed command is never replayed')
    assert.ok(warnings.some(line => line.includes('tunnel down')), warnings.join('\n'))
  })
})

describe('terminal patch coverage', () => {
  it('replaces every method the Host exposes on the terminal Remote face', async () => {
    const face = await import('@deepseek-ai/dsh-api-terminal-controller/typert').then(
      module => (module as { TYPERT?: { model?: { services?: { members?: { name?: string }[] }[] } } }).TYPERT,
      () => undefined,
    )
    const members = face?.model?.services?.[0]?.members?.map(member => member.name).filter(
      (name): name is string => typeof name === 'string',
    )
    assert.ok(members !== undefined && members.length > 0, 'the Host must expose a terminal service model')
    const missing = members.filter(name => !(PATCHED_TERMINAL_METHODS as readonly string[]).includes(name))
    assert.deepEqual(missing, [], 'every Host terminal method must be patched')
  })

  it('declares the stock shapes of every patched terminal method', async () => {
    const module = await import('@deepseek-ai/dsh-api-terminal-controller').catch(() => undefined)
    const controller = module?.TerminalController
    assert.ok(controller !== undefined, 'the Host terminal controller must be importable for the shape check')
    const mismatches = checkStockShape(controller.prototype, TERMINAL_CONTROLLER_METHOD_SIGNATURES)
    assert.deepEqual(mismatches.map(item => `${item.method}: expected ${item.expected.arity} args and ${String(item.expected.returnsPromise)} async, found ${item.actual.arity} and ${item.actual.shape}`), [])
  })

  it('restores every patched method, so unloading cannot leave a stale route', async () => {
    const { controller } = fakeController()
    const { terminals } = fakeTerminals()
    const restore = installRemoteTerminalController({ logger: { warn() {} } } as never, controller as never, terminals as never)
    const patched = PATCHED_TERMINAL_METHODS.filter(
      name => typeof (controller as unknown as Record<string, unknown>)[name] === 'function',
    )
    assert.equal(patched.length, PATCHED_TERMINAL_METHODS.length, 'each declared method exists on the controller')
    const afterInstall = new Map(PATCHED_TERMINAL_METHODS.map(name => [name, (controller as unknown as Record<string, unknown>)[name]]))
    restore()
    const unpatched = PATCHED_TERMINAL_METHODS.filter(
      name => (controller as unknown as Record<string, unknown>)[name] === afterInstall.get(name),
    )
    assert.deepEqual(unpatched, [], 'every patched method must be restored')
  })
})
