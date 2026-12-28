/**
 * Unified managed-bundle coordinator and forwarded Timeline edit behavior
 * against the real coordinator and bridge with a wire double for the agent.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  ManagedBundleEnsureResult,
  ManagedBundleId,
  RemoteTimelineEditResult,
} from '@dsh-waypoint/protocol'
import {
  ManagedBundleEnableCoordinator,
} from '../../src/remote/bundle-enable.ts'
import { forwardTimelineEdit, type HostTimelinePort } from '../../src/remote/timeline-bridge.ts'

function client(ensure: (bundle: ManagedBundleId) => Promise<ManagedBundleEnsureResult>) {
  const calls: ManagedBundleId[] = []
  return {
    calls,
    value: {
      ensureManagedBundle: async (bundle: ManagedBundleId) => {
        calls.push(bundle)
        return await ensure(bundle)
      },
    },
  }
}

describe('ManagedBundleEnableCoordinator', () => {
  const log = { warn() {} }
  const ready = async (): Promise<ManagedBundleEnsureResult> => ({ status: 'ready', changed: false })

  it('does no ensure when effective autoProvision is false and rechecks every explicit cycle', async () => {
    const c = client(ready)
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log })
    assert.deepEqual(await coordinator.reconcile('h', false, true, c.value, ['forge', 'timeline'], async () => { assert.fail('never restart') }), { kind: 'continue' })
    assert.equal(c.calls.length, 0)
    assert.equal(coordinator.bundleAvailability('h', 'timeline').status, 'not-managed')
    assert.deepEqual(await coordinator.reconcile('h', true, true, c.value, ['forge', 'timeline'], async () => { assert.fail('never restart') }), { kind: 'ready' })
    assert.deepEqual(c.calls, ['forge', 'timeline'])
    assert.equal(coordinator.bundleAvailability('h', 'timeline').status, 'ready')
    await coordinator.reconcile('h', true, true, c.value, ['forge', 'timeline'], async () => { assert.fail('never restart') })
    assert.deepEqual(c.calls, ['forge', 'timeline', 'forge', 'timeline'])
    coordinator.forget('h')
    assert.equal(coordinator.bundleAvailability('h', 'forge').status, 'not-managed')
  })

  it('observes one timeline reconcile per connection attempt and records failures without throwing', async () => {
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log })
    let answer: ManagedBundleEnsureResult = { status: 'unavailable', changed: false, reason: 'runtime-missing', message: 'not serving' }
    let calls = 0
    assert.equal((await coordinator.reconcile('a', true, true, client(async () => { calls += 1; return answer }).value, ['forge', 'timeline'], async () => {})).kind, 'continue')
    const first = coordinator.bundleAvailability('a', 'timeline')
    assert.equal(first.status === 'unavailable' && first.problem.kind === 'unavailable' ? first.problem.result.reason : '', 'runtime-missing')
    answer = { status: 'ready', changed: true }
    assert.equal((await coordinator.reconcile('a', true, false, client(async () => { calls += 1; return answer }).value, ['forge', 'timeline'], async () => {})).kind, 'ready')
    assert.equal(calls, 4)
    const t = await coordinator.reconcile('b', true, true, client(async () => { throw new Error('ensure endpoint unreachable') }).value, ['forge'], async () => {})
    assert.deepEqual(t, { kind: 'continue' })
    const state = coordinator.bundleAvailability('b', 'forge')
    assert.equal(state.status === 'unavailable' && state.problem.kind === 'transport' ? state.problem.message : '', 'ensure endpoint unreachable')
  })

  it('respects a remote manual disable recorded for the cycle without retrying any setter', async () => {
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log })
    const manual: ManagedBundleEnsureResult = { status: 'manually-disabled', changed: false, site: 'bundle', message: 'turned off in the remote DSH' }
    const c = client(async () => manual)
    assert.equal((await coordinator.reconcile('h', true, true, c.value, ['timeline'], async () => {})).kind, 'continue')
    const state = coordinator.bundleAvailability('h', 'timeline')
    assert.equal(state.status === 'unavailable' && state.problem.kind === 'manually-disabled' ? state.problem.result.message : '', 'turned off in the remote DSH')
    const onDemand = await coordinator.ensureOnDemand('h', 'timeline', c.value)
    assert.deepEqual(onDemand, { status: 'manually-disabled', site: 'bundle', message: 'turned off in the remote DSH' })
  })

  it('shares one restart budget across Forge and Timeline and never restarts more than once per explicit cycle', async () => {
    let restarts = 0
    const restart = async () => { restarts += 1 }
    const answer: Record<ManagedBundleId, ManagedBundleEnsureResult> = {
      forge: { status: 'restart-required', changed: true, restartReason: 'no-hmr' },
      timeline: { status: 'ready', changed: false },
    }
    const c = client(async id => answer[id])
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log })
    assert.equal((await coordinator.reconcile('h', true, true, c.value, ['forge', 'timeline'], restart)).kind, 'restarted')
    assert.equal(restarts, 1)
    assert.equal(c.calls.length, 1, 'the loop returns for the reconnect before touching Timeline in this attempt')
    // After reconnect, Forge is reported ready by the restarted listener and
    // Timeline then uses the same cycle. Its restart-required result cannot
    // spend a second restart.
    c.calls.length = 0
    answer.forge = { status: 'ready', changed: false }
    answer.timeline = { status: 'restart-required', changed: true, restartReason: 'no-hmr' }
    assert.equal((await coordinator.reconcile('h', true, false, c.value, ['forge', 'timeline'], restart)).kind, 'continue')
    assert.equal(restarts, 1)
    assert.deepEqual(c.calls, ['forge', 'timeline'])
    const state = coordinator.bundleAvailability('h', 'timeline')
    assert.equal(state.status === 'unavailable' && state.problem.kind === 'restart-required' ? state.problem.blockedBy : '', 'used')
    // A fresh explicit connect starts a new cycle.
    assert.equal((await coordinator.reconcile('h', true, true, c.value, ['timeline'], restart)).kind, 'restarted')
    assert.equal(restarts, 2)
    // A failed restart keeps the failed outcome and spends the cycle budget.
    let failures = 0
    const failed = new ManagedBundleEnableCoordinator({ remoteStart: 'nohup', log })
    const pending: ManagedBundleEnsureResult = { status: 'restart-required', changed: true, restartReason: 'host-module' }
    assert.deepEqual(await failed.reconcile('x', true, true, client(async () => pending).value, ['timeline'], async () => { failures += 1; throw new Error('exit 17') }), { kind: 'restart-failed' })
    assert.equal(failures, 1)
    const unavailable = failed.bundleAvailability('x', 'timeline')
    assert.equal(unavailable.status === 'unavailable' && unavailable.problem.kind === 'restart-required' ? unavailable.problem.blockedBy : '', 'failed')
    assert.match(unavailable.status === 'unavailable' && unavailable.problem.kind === 'restart-required' ? unavailable.problem.failure ?? '' : '', /exit 17/)
  })

  it('with remoteStart none reports restart-required without restarting, for either bundle', async () => {
    let restarts = 0
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'none', log })
    const answer: ManagedBundleEnsureResult = { status: 'restart-required', changed: true, restartReason: 'no-hmr' }
    assert.deepEqual(await coordinator.reconcile('h', true, true, client(async () => answer).value, ['timeline'], async () => { restarts += 1 }), { kind: 'continue' })
    assert.equal(restarts, 0)
    const state = coordinator.bundleAvailability('h', 'timeline')
    assert.equal(state.status === 'unavailable' && state.problem.kind === 'restart-required' ? state.problem.blockedBy : '', 'none')
  })
})

describe('on-demand Timeline ensure in the forwarded edit bridge', () => {
  const mirrors = { mirrorFor: (id: string) => id === 'local-mirror' ? { hostId: 'h', remoteSessionId: 'remote-id' } : undefined }

  function port(handlers: {
    readonly supports?: boolean
    readonly edits: RemoteTimelineEditResult[]
    readonly ensured?: () => Promise<Awaited<ReturnType<ManagedBundleEnableCoordinator['ensureOnDemand']>>>
  }) {
    const sent: Array<Record<string, unknown>> = []
    const hosts: HostTimelinePort = {
      supportsAgent: () => handlers.supports ?? true,
      agentFor: () => ({
        timelineEdit: async (payload: unknown) => {
          sent.push(payload as Record<string, unknown>)
          return handlers.edits.shift() ?? { ok: false, error: { code: 'timeline/request-failed', message: 'no answer' } }
        },
      }),
      ...handlers.ensured === undefined ? {} : { ensureTimeline: handlers.ensured },
    }
    return { sent, hosts }
  }

  it('ensures once when remote.capability is absent, then forwards only after the native bundle serves', async () => {
    const ensured: string[] = []
    const p = port({ supports: false, edits: [{ ok: true, value: { action: 'priority' } }], ensured: async () => { ensured.push('once'); return { status: 'ready' } } })
    const outcome = await forwardTimelineEdit({ sessionId: 'local-mirror', action: 'priority' }, mirrors, p.hosts)
    assert.equal(outcome.kind, 'answered')
    assert.deepEqual(outcome.kind === 'answered' ? outcome.result : undefined, { ok: true, value: { action: 'priority' } })
    assert.deepEqual(ensured, ['once'])
    assert.deepEqual(p.sent, [{ sessionId: 'remote-id', action: 'priority' }])
  })

  it('retries exactly once after a remote timeline/unavailable and uses the remote id each time', async () => {
    const unavailable: RemoteTimelineEditResult = { ok: false, error: { code: 'timeline/unavailable', message: 'Timeline is not enabled on the remote host' } }
    let ensureCalls = 0
    const p = port({ edits: [unavailable, { ok: true, value: { action: 'priority' } }], ensured: async () => { ensureCalls += 1; return { status: 'ready' } } })
    const outcome = await forwardTimelineEdit({ sessionId: 'local-mirror', action: 'priority', futureField: true }, mirrors, p.hosts)
    assert.deepEqual(outcome.kind === 'answered' ? outcome.result : undefined, { ok: true, value: { action: 'priority' } })
    assert.equal(ensureCalls, 1)
    assert.deepEqual(p.sent, [{ sessionId: 'remote-id', action: 'priority', futureField: true }, { sessionId: 'remote-id', action: 'priority', futureField: true }])
  })

  it('never mutates locally when the user manually disabled Timeline remotely', async () => {
    const unavailable: RemoteTimelineEditResult = { ok: false, error: { code: 'timeline/unavailable', message: 'Timeline is not enabled on the remote host' } }
    const p = port({ edits: [unavailable], ensured: async () => ({ status: 'manually-disabled', site: 'bundle', message: 'turned off in the remote DSH' }) })
    const outcome = await forwardTimelineEdit({ sessionId: 'local-mirror', action: 'priority' }, mirrors, p.hosts)
    assert.deepEqual(outcome.kind === 'answered' ? outcome.result : undefined, {
      ok: false, error: { code: 'timeline/unavailable', message: 'turned off in the remote DSH', details: { reason: 'manually-disabled', site: 'bundle' } },
    })
    assert.equal(p.sent.length, 1, 'the edit payload is not sent again after opt-out')
  })

  it('leaves a plain local session to its stock handler and does not ensure', async () => {
    let ensured = 0
    const p = port({ supports: false, edits: [], ensured: async () => { ensured += 1; return { status: 'ready' } } })
    const outcome = await forwardTimelineEdit({ sessionId: 'ordinary-local' }, mirrors, p.hosts)
    assert.deepEqual(outcome, { kind: 'not-mirror' })
    assert.equal(ensured, 0)
  })

  it('single-flights concurrent on-demand requests in one cycle and does not retry after a failed attempt', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    let nativeCalls = 0
    const c = client(async () => { nativeCalls += 1; await gate; return { status: 'ready', changed: true } })
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log: { warn() {} } })
    // Establish a managed cycle via a first reconcile path on another bundle.
    await coordinator.reconcile('h', true, true, client(async () => ({ status: 'manually-disabled', changed: false, site: 'bundle', message: 'off' })).value, ['forge'], async () => {})
    const first = coordinator.ensureOnDemand('h', 'timeline', c.value)
    const second = coordinator.ensureOnDemand('h', 'timeline', c.value)
    release?.()
    assert.deepEqual(await Promise.all([first, second]), [{ status: 'ready' }, { status: 'ready' }])
    assert.equal(nativeCalls, 1)
    // A fresh cycle that fails cannot be retried by repeated user clicks.
    const failed = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log: { warn() {} } })
    await failed.reconcile('h', true, true, client(async () => ({ status: 'manually-disabled', changed: false, site: 'bundle', message: 'off' })).value, ['forge'], async () => {})
    const cFail = client(async () => ({ status: 'restart-required', changed: true, restartReason: 'no-hmr' }))
    const a = await failed.ensureOnDemand('h', 'timeline', cFail.value)
    const b = await failed.ensureOnDemand('h', 'timeline', cFail.value)
    assert.equal(a.status, 'unavailable')
    assert.equal(a.status === 'unavailable' && a.reason, 'restart-required')
    assert.deepEqual(b, a)
    assert.equal(cFail.calls.length, 1, 'no second ensure for the same cycle')
  })

  it('does not ensure on demand without effective auto-provisioning authorization', async () => {
    let ensured = 0
    const coordinator = new ManagedBundleEnableCoordinator({ remoteStart: 'systemd', log: { warn() {} } })
    await coordinator.reconcile('h', false, true, client(async () => { assert.fail('must not call') }).value, ['timeline'], async () => {})
    const p = port({ supports: false, edits: [], ensured: async () => { ensured += 1; return { status: 'ready' } } })
    // Direct coordinator result is not-managed; bridge reserves its own call
    // to a wired coordinator which this test checks through the same seam.
    const outcome = await forwardTimelineEdit({ sessionId: 'local-mirror', action: 'priority' }, mirrors, {
      ...p.hosts,
      ensureTimeline: async () => coordinator.ensureOnDemand('h', 'timeline', client(async () => { assert.fail('must not call') }).value),
    })
    assert.equal(ensured, 0)
    assert.deepEqual(outcome.kind === 'answered' ? outcome.result : undefined, {
      ok: false,
      error: {
        code: 'timeline/unavailable',
        message: 'The remote agent does not offer Timeline edits (its host composes no writable Timeline); update the remote agent or enable Timeline on that host.',
        details: { reason: 'not-managed' },
      },
    })
  })
})
