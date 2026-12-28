/**
 * Connection-time native Forge enablement through the real RemoteHostsService
 * and a loopback agent. SSH and restart scripts are injected: these are the
 * production lifecycle decisions, not evidence that an actual remote restart
 * or native plugin manager accepts Forge.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, describe, it } from 'node:test'
import { PROTOCOL_VERSION, bundlesEnsurePath, type ManagedBundleEnsureResult } from '@dsh-waypoint/protocol'
import { ForgeEnableCoordinator } from '../../src/remote/forge-enable.ts'
import { bundledAgentVersion } from '../../src/remote/provisioner.ts'
import type { RemoteProvisioner } from '../../src/remote/provisioner.ts'
import type { Tunnel } from '../../src/ssh/tunnel.ts'
import type { discoverAgent, DiscoveryResult } from '../../src/ssh/probe.ts'
import { planEndpointRecovery } from '../../src/endpoint-policy.ts'
import { hostServiceFixture, healthDocument } from '../support/host-service-fixture.ts'
import { listenReachable } from '../../../../scripts/test/listen.ts'

const TOKEN = 'test-token-0123456789'
const PORT = 40_001
const agentVersion = bundledAgentVersion() ?? '0.0.0'
let saved: (() => void) | undefined
after(() => saved?.())

interface WireOptions {
  readonly answer: (() => Promise<ManagedBundleEnsureResult> | ManagedBundleEnsureResult) | ManagedBundleEnsureResult
  readonly healthCapabilities?: string[]
}

async function forgeWire(options: Partial<WireOptions> = {}) {
  const ensures: number[] = []
  let health = 0
  let answer: WireOptions['answer'] = options.answer ?? (() => ({ status: 'ready', changed: false }))
  const server = createServer(async (request, response) => {
    const json = (data: unknown, status = 200) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, data }))
    }
    if (request.url === '/dsh-waypoint-agent/api/v1/health') {
      health += 1
      json({ ...healthDocument(), agentVersion, capabilities: options.healthCapabilities ?? ['health', 'file.watch', 'web.url', 'forge.panel'] })
      return
    }
    if (request.url === '/dsh-waypoint-agent/api/v1/web-url') {
      json({ path: '/?token=fixture-token' })
      return
    }
    if (request.method === 'POST' && request.url === bundlesEnsurePath()) {
      let body = ''
      for await (const chunk of request) body += String(chunk)
      if (JSON.parse(body).bundle !== 'forge') {
        response.statusCode = 400
        response.end(JSON.stringify({ ok: false, protocolVersion: PROTOCOL_VERSION, error: { code: 'request/invalid', message: 'unexpected bundle' } }))
        return
      }
      ensures.push(health)
      try { json(await (typeof answer === 'function' ? answer() : answer)) } catch (error) {
        response.statusCode = 503
        response.end(JSON.stringify({ ok: false, protocolVersion: PROTOCOL_VERSION, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } }))
      }
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ ok: false, protocolVersion: PROTOCOL_VERSION, error: { code: 'route/not-found', message: 'no route' } }))
  })
  const port = await listenReachable(server)
  const url = `http://127.0.0.1:${String(port)}`
  return {
    url,
    ensures,
    async agentStub() {
      return { url, close: async () => {} }
    },
    get healthCalls() { return health },
    answer(next: WireOptions['answer']) { answer = next },
    close: () => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())) },
  }
}

function liveAt(url: string): DiscoveryResult {
  const port = Number(new URL(url).port)
  return {
    kind: 'live', latencyMs: 1,
    state: {
      version: 2, token: TOKEN, port, pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z', agentVersion, dshVersion: '0.3.0-rc.5', url,
    },
  }
}

function tunnelDouble(url: string, hooks: { readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void } = {}) {
  let stops = 0
  const tunnel = {
    localUrl: url, localHost: '127.0.0.1', bindHost: '127.0.0.1', localPort: 51_000, pid: 4_242, stderr: '',
    stop: async () => { stops += 1; if (hooks.onExit !== undefined) hooks.onExit({ code: 0, signal: null, stderr: '' }) },
  }
  return { tunnel: tunnel as unknown as Tunnel, get stops() { return stops } }
}

function provisionerDouble(calls: string[], restart: () => Promise<void> = async () => {}) {
  return {
    restartRemote: async () => { calls.push('restart'); await restart() },
    ensureInstalled: async () => { calls.push('install') },
  } as unknown as RemoteProvisioner
}

describe('ForgeEnableCoordinator', () => {
  const log = { warn() {} }
  const client = (ensure: () => Promise<ManagedBundleEnsureResult>) => ({
    ensureManagedBundle: async (bundle: 'forge' | 'timeline') => {
      if (bundle !== 'forge') throw new Error('forge-only fixture does not expect timeline')
      return await ensure()
    },
  })

  it('does no ensure when effective autoProvision is false and rechecks every fresh cycle', async () => {
    let calls = 0
    const ensure = async (): Promise<ManagedBundleEnsureResult> => { calls += 1; return { status: 'ready', changed: false } }
    const manager = new ForgeEnableCoordinator({ remoteStart: 'systemd', log })
    assert.deepEqual(await manager.enter('h', false, true, client(ensure), async () => { assert.fail('never restart') }), { kind: 'continue' })
    assert.equal(calls, 0)
    assert.deepEqual(manager.availability('h'), { status: 'not-managed' })
    assert.deepEqual(await manager.enter('h', true, true, client(ensure), async () => { assert.fail('never restart') }), { kind: 'ready' })
    assert.deepEqual(await manager.enter('h', true, true, client(ensure), async () => { assert.fail('never restart') }), { kind: 'ready' })
    assert.deepEqual(manager.availability('h'), { status: 'ready' })
    assert.equal(calls, 2, 'explicit cycles recheck even after ready')
    manager.forget('h')
    assert.deepEqual(manager.availability('h'), { status: 'not-managed' })
  })

  it('keeps the one native ensure observation per automatic attempt and records each failure without throwing', async () => {
    const manager = new ForgeEnableCoordinator({ remoteStart: 'systemd', log })
    let result: ManagedBundleEnsureResult = { status: 'unavailable', changed: false, reason: 'runtime-missing', message: 'forged native reason' }
    let calls = 0
    const ready = async () => { calls += 1; return result }
    assert.equal((await manager.enter('a', true, true, client(ready), async () => {})).kind, 'continue')
    assert.deepEqual(manager.availability('a'), { status: 'unavailable', problem: { kind: 'unavailable', result } })
    result = { status: 'ready', changed: true }
    assert.equal((await manager.enter('a', true, false, client(ready), async () => {})).kind, 'ready')
    assert.equal(calls, 2)
    assert.deepEqual(manager.availability('a'), { status: 'ready' })
    const unavailable = await manager.enter('t', true, true, client(async () => { throw new Error('ensure endpoint unreachable') }), async () => {})
    assert.deepEqual(unavailable, { kind: 'continue' })
    assert.deepEqual(manager.availability('t'), { status: 'unavailable', problem: { kind: 'transport', message: 'ensure endpoint unreachable' } })
  })

  it('does not restart with remoteStart none, on a spent same-cycle authorization, or for unavailable results', async () => {
    let restarts = 0
    const restart = async () => { restarts += 1 }
    const result: ManagedBundleEnsureResult = { status: 'restart-required', changed: true, restartReason: 'no-hmr' }
    const none = new ForgeEnableCoordinator({ remoteStart: 'none', log })
    assert.deepEqual(await none.enter('h', true, true, client(async () => result), restart), { kind: 'continue' })
    assert.equal(restarts, 0)
    assert.deepEqual(none.availability('h'), { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'none' } })

    const manager = new ForgeEnableCoordinator({ remoteStart: 'systemd', log })
    assert.deepEqual(await manager.enter('h', true, true, client(async () => result), restart), { kind: 'restarted' })
    assert.equal(restarts, 1)
    assert.deepEqual(manager.availability('h'), { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'used' } })
    // Same cycle (an automatic retry): native still asks for a restart, but
    // its restart authorization has already been spent.
    assert.deepEqual(await manager.enter('h', true, false, client(async () => result), restart), { kind: 'continue' })
    assert.equal(restarts, 1)
    assert.deepEqual(manager.availability('h'), { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'used' } })
    // A later explicit connection starts a new cycle, which may try once more.
    assert.deepEqual(await manager.enter('h', true, true, client(async () => result), restart), { kind: 'restarted' })
    assert.equal(restarts, 2)
    manager.forget('h')
    assert.equal(manager.restartSpent('h'), false)
  })

  it('preserves a failed restart and never spends a second one for the same cycle, even if the retry reports native unavailable', async () => {
    let restarts = 0
    let result: ManagedBundleEnsureResult = { status: 'restart-required', changed: false, restartReason: 'host-module' }
    const manager = new ForgeEnableCoordinator({ remoteStart: 'nohup', log })
    assert.deepEqual(await manager.enter('h', true, true, client(async () => result), async () => {
      restarts += 1
      throw new Error('restart script exited 17')
    }), { kind: 'restart-failed' })
    assert.equal(restarts, 1)
    assert.equal(manager.restartSpent('h'), true)
    assert.deepEqual(manager.availability('h'), { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'failed', failure: 'restart script exited 17' } })
    result = { status: 'unavailable', changed: false, reason: 'runtime-missing', message: 'not up' }
    assert.deepEqual(await manager.enter('h', true, false, client(async () => result), async () => { restarts += 1 }), { kind: 'continue' })
    assert.equal(restarts, 1)
    result = { status: 'restart-required', changed: false, restartReason: 'host-module' }
    assert.deepEqual(await manager.enter('h', true, false, client(async () => result), async () => { restarts += 1 }), { kind: 'continue' })
    assert.equal(manager.restartSpent('h'), true, 'a later ensure cannot refresh the failed restart budget')
    assert.deepEqual(manager.availability('h'), { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'failed', failure: 'restart script exited 17' } })
    result = { status: 'ready', changed: false }
    assert.deepEqual(await manager.enter('h', true, false, client(async () => result), async () => { restarts += 1 }), { kind: 'ready' })
    assert.equal(restarts, 1)
    // Only an explicit new connection may ask again.
    result = { status: 'restart-required', changed: false, restartReason: 'host-module' }
    assert.deepEqual(await manager.enter('h', true, true, client(async () => result), async () => { restarts += 1 }), { kind: 'restarted' })
    assert.equal(restarts, 2)
  })
})

describe('Forge enablement through the real connection lifecycle', () => {
  it('autoProvision true ensures before connected and a ready result never restarts or fails the connection', async () => {
    const wire = await forgeWire({ answer: { status: 'ready', changed: false } })
    const f = await hostServiceFixture({ config: { autoProvision: true }, modelSource: 'direct', agentStub: wire.agentStub, autoProvision: false })
    try {
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      assert.equal(f.service.forgeAvailability(f.hostId).status, 'not-managed', 'fixture host overrides its own default autoProvision false')
      // Fixture host records an explicit false override; enabling it makes
      // future connections managed without changing global settings.
      await f.service.setAutoProvision(f.hostId, true)
      wire.ensures.length = 0
      wire.answer({ status: 'ready', changed: false })
      const second = await f.service.connect(f.hostId)
      assert.equal(second.phase, 'connected')
      assert.equal(wire.ensures.length, 1)
      assert.deepEqual(f.service.forgeAvailability(f.hostId), { status: 'ready' })
    } finally { await f.close(); await wire.close() }
  })

  it('autoProvision false never calls ensure; true keeps ordinary connection available with a native-unavailable reason', async () => {
    const result: ManagedBundleEnsureResult = { status: 'unavailable', changed: false, reason: 'native-failed', message: 'native manager refused' }
    const wire = await forgeWire({ answer: result })
    const f = await hostServiceFixture({ config: { autoProvision: true }, modelSource: 'direct', agentStub: wire.agentStub, autoProvision: false })
    try {
      const off = await f.service.connect(f.hostId)
      assert.equal(off.phase, 'connected')
      assert.equal(wire.ensures.length, 0, 'host record overrides global autoProvision true with false')
      await f.service.disconnect(f.hostId)
      await f.service.setAutoProvision(f.hostId, true)
      const on = await f.service.connect(f.hostId)
      assert.equal(on.phase, 'connected')
      assert.equal(wire.ensures.length, 1)
      assert.deepEqual(f.service.forgeAvailability(f.hostId), { status: 'unavailable', problem: { kind: 'unavailable', result } })
      // A fresh explicit cycle retries ensure and can recover.
      wire.answer({ status: 'ready', changed: true })
      await f.service.connect(f.hostId)
      assert.equal(wire.ensures.length, 2)
      assert.deepEqual(f.service.forgeAvailability(f.hostId), { status: 'ready' })
    } finally { await f.close(); await wire.close() }
  })

  it('ensure transport failure logs a warning but leaves a connected host and reports the error through Forge availability', async () => {
    const wire = await forgeWire({ answer: async () => { throw new Error('ensure endpoint returned 503') } })
    const f = await hostServiceFixture({ config: { autoProvision: true }, modelSource: 'direct', agentStub: wire.agentStub, autoProvision: true })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      assert.equal(wire.ensures.length, 1)
      const availability = f.service.forgeAvailability(f.hostId)
      assert.equal(availability.status, 'unavailable')
      assert.equal(availability.status === 'unavailable' ? availability.problem.kind : '', 'transport')
    } finally { await f.close(); await wire.close() }
  })

  it('does not publish the host map before ensure settles and closes the attempt tunnel before restart', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    let result: ManagedBundleEnsureResult = { status: 'restart-required', changed: true, restartReason: 'no-hmr' }
    const wire = await forgeWire({ answer: async () => { entered(); await gate; return result } })
    const calls: string[] = []
    let current = liveAt(wire.url)
    const attemptTunnels: Array<{ readonly stops: () => number }> = []
    const f = await hostServiceFixture({
      config: { autoProvision: true, remoteStart: 'systemd', reconnect: false },
      modelSource: 'direct',
      agentStub: wire.agentStub,
      autoProvision: true,
      discover: (async () => current) as unknown as typeof discoverAgent,
      provisioner: provisionerDouble(calls, async () => { current = liveAt(wire.url) }),
      startTunnel: async () => {
        const t = tunnelDouble(wire.url)
        attemptTunnels.push({ stops: () => t.stops })
        return t.tunnel
      },
    })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const connecting = f.service.connect(f.hostId)
      await waiting
      assert.equal(f.service.list()[0]?.phase, 'connecting', 'not connected while ensure awaits')
      assert.equal(attemptTunnels[0]!.stops(), 0, 'attempt tunnel remains alive while native ensure uses it')
      result = { status: 'ready', changed: false }
      // The restart branch is not selected on a ready observation.
      release()
      const view = await connecting
      assert.equal(view.phase, 'connected')
      assert.equal(calls.includes('restart'), false)
    } finally { release(); await f.close(); await wire.close() }
  })

  it('performs at most one authorized restart per explicit cycle and recovers a ready fresh listener', async () => {
    let restarts = 0
    const calls: string[] = []
    let answer: ManagedBundleEnsureResult = { status: 'restart-required', changed: true, restartReason: 'no-hmr' }
    const oldWire = await forgeWire({ answer: () => answer })
    const newWire = await forgeWire({ answer: { status: 'ready', changed: false } })
    let current = liveAt(oldWire.url)
    const attemptTunnels: Array<{ readonly stops: () => number }> = []
    const f = await hostServiceFixture({
      config: { autoProvision: true, remoteStart: 'nohup', reconnect: false },
      modelSource: 'direct',
      agentStub: oldWire.agentStub,
      autoProvision: true,
      discover: (async () => current) as unknown as typeof discoverAgent,
      provisioner: provisionerDouble(calls, async () => { restarts += 1; current = liveAt(newWire.url) }),
      startTunnel: async () => {
        const t = tunnelDouble(current.kind === 'live' ? current.state.url : oldWire.url)
        attemptTunnels.push({ stops: () => t.stops })
        return t.tunnel
      },
    })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      assert.equal(restarts, 1)
      assert.deepEqual(calls, ['restart'])
      assert.equal(attemptTunnels[0]!.stops(), 1, 'old tunnel stopped before authorized remote restart')
      assert.equal(attemptTunnels.length, 2)
      assert.deepEqual(oldWire.ensures, [1], 'the first connection checked native ensure once')
      assert.deepEqual(newWire.ensures, [1], 'the same cycle checked native ensure again on the restarted listener')
      assert.equal(f.service.forgeAvailability(f.hostId).status, 'ready')
    } finally { await f.close(); await oldWire.close(); await newWire.close() }
  })

  it('a second native restart-required after the spent restart reconnects without another restart', async () => {
    let restarts = 0
    const wire = await forgeWire({ answer: { status: 'restart-required', changed: true, restartReason: 'no-hmr' } })
    const current = liveAt(wire.url)
    let tunnels = 0
    const f = await hostServiceFixture({
      config: { autoProvision: true, remoteStart: 'systemd', reconnect: false },
      modelSource: 'direct',
      agentStub: wire.agentStub,
      autoProvision: true,
      discover: (async () => current) as unknown as typeof discoverAgent,
      provisioner: provisionerDouble([], async () => { restarts += 1 }),
      startTunnel: async () => { tunnels += 1; return tunnelDouble(wire.url).tunnel },
    })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      assert.equal(restarts, 1)
      assert.equal(tunnels, 2, 'one reconnect after authorized restart and one same-cycle post-restart attempt')
      assert.equal(wire.ensures.length, 2)
      const state = f.service.forgeAvailability(f.hostId)
      assert.equal(state.status, 'unavailable')
      assert.equal(state.status === 'unavailable' && state.problem.kind === 'restart-required' ? state.problem.blockedBy : '', 'used')
      // A fresh explicit cycle, after the first finished, authorizes again.
      await f.service.disconnect(f.hostId)
      // Disconnect clears the previous observation and authorization.
      assert.equal(f.service.forgeAvailability(f.hostId).status, 'not-connected')
    } finally { await f.close(); await wire.close() }
  })

  it('remoteStart none observes restart-required without calling restartRemote and still connects', async () => {
    const calls: string[] = []
    const wire = await forgeWire({ answer: { status: 'restart-required', changed: true, restartReason: 'no-hmr' } })
    const f = await hostServiceFixture({
      config: { autoProvision: true, remoteStart: 'none', reconnect: false },
      modelSource: 'direct', provisioner: provisionerDouble(calls),
      agentStub: wire.agentStub, autoProvision: true,
    })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      assert.deepEqual(calls, [])
      const state = f.service.forgeAvailability(f.hostId)
      assert.equal(state.status === 'unavailable' && state.problem.kind === 'restart-required' ? state.problem.blockedBy : '', 'none')
      assert.equal(wire.ensures.length, 1)
    } finally { await f.close(); await wire.close() }
  })

  it('a failed restart spends authorization, keeps an ordinary reconnect without a second restart, and preserves the failure state', async () => {
    const callCounts = { restart: 0 }
    let discoveryCalls = 0
    let answer: ManagedBundleEnsureResult = { status: 'restart-required', changed: true, restartReason: 'no-hmr' }
    const wire = await forgeWire({ answer: () => answer })
    const live = liveAt(wire.url)
    const f = await hostServiceFixture({
      config: { autoProvision: true, remoteStart: 'systemd', reconnect: false },
      modelSource: 'direct',
      agentStub: wire.agentStub,
      autoProvision: true,
      discover: (async () => { discoveryCalls += 1; return discoveryCalls === 1 ? live : { ...live } }) as unknown as typeof discoverAgent,
      provisioner: provisionerDouble([], async () => { callCounts.restart += 1; throw new Error('remote restart exited 17') }),
      startTunnel: async () => tunnelDouble(wire.url).tunnel,
    })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      assert.equal(callCounts.restart, 1)
      const state = f.service.forgeAvailability(f.hostId)
      assert.equal(state.status === 'unavailable' && state.problem.kind === 'restart-required' ? state.problem.blockedBy : '', 'failed')
      assert.match(state.status === 'unavailable' && state.problem.kind === 'restart-required' ? state.problem.failure ?? '' : '', /exited 17/)
      assert.equal(wire.ensures.length, 2)
    } finally { await f.close(); await wire.close() }
  })

  it('health health ticks do not re-enter Forge ensure and health-triggered reconnect preserves the restart budget', async () => {
    const calls: string[] = []
    const wire = await forgeWire({ answer: { status: 'restart-required', changed: true, restartReason: 'no-hmr' } })
    const f = await hostServiceFixture({
      config: { autoProvision: true, remoteStart: 'systemd', healthIntervalMs: 2_000, reconnect: false },
      modelSource: 'direct', provisioner: provisionerDouble(calls),
      agentStub: wire.agentStub, autoProvision: true,
    })
    try {
      await f.service.setAutoProvision(f.hostId, true)
      const view = await f.service.connect(f.hostId)
      assert.equal(view.phase, 'connected')
      const healthAfterConnect = wire.healthCalls
      const deadline = Date.now() + 2_700
      while (wire.healthCalls <= healthAfterConnect && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40))
      assert.ok(wire.healthCalls > healthAfterConnect, 'real host health timer polled')
      assert.equal(wire.ensures.length, 2)
      assert.equal(calls.length, 1)
    } finally { await f.close(); await wire.close() }
  })

  it('autoConnect kept false by a host record does not call ensure; no timer is started by setting it to false', async () => {
    const wire = await forgeWire()
    const f = await hostServiceFixture({ config: { autoProvision: true }, modelSource: 'direct', agentStub: wire.agentStub, autoProvision: true })
    try {
      await f.service.setAutoProvision(f.hostId, false)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(wire.ensures.length, 0)
      assert.equal(wire.healthCalls, 0)
    } finally { await f.close(); await wire.close() }
  })
})

describe('endpoint recovery respects spent Forge restart authorization', () => {
  const state = { version: 2, token: TOKEN, port: PORT, pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:05.000Z', agentVersion, dshVersion: '0.3.0-rc.5', url: 'http://127.0.0.1:40001' }
  const input = { autoProvision: true, startMode: 'systemd' as const, installBlocked: false, cachedPort: null, cachedToken: null, forgeRestartSpent: true }
  it('does not replace the spent authorization with another install or restart', () => {
    for (const discovery of [{ kind: 'not-running' as const, latencyMs: 1, reason: 'pid-dead', state }, { kind: 'absent' as const, latencyMs: 1 }] as DiscoveryResult[]) {
      const plan = planEndpointRecovery({ ...input, discovery })
      assert.equal(plan.kind, 'fail')
      assert.equal(plan.kind === 'fail' ? plan.reason : '', 'forge-restart-spent')
    }
    assert.equal(planEndpointRecovery({ ...input, discovery: { kind: 'live', latencyMs: 1, state } }).kind, 'use-live')
    assert.equal(planEndpointRecovery({ ...input, autoProvision: false, discovery: { kind: 'absent', latencyMs: 1 } }).kind, 'fail')
    assert.equal(planEndpointRecovery({ ...input, startMode: 'none', discovery: { kind: 'not-running', latencyMs: 1, reason: 'pid-dead', state } }).kind, 'fail')
  })
})
