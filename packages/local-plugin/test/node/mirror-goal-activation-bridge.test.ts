import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { GoalActivationBridge } from '../../src/mirror/goal-activation-bridge.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import type { HostView } from '../../src/hosts/types.ts'
import type { MirrorRecord } from '../../src/mirror/types.ts'

const host = { id: 'host-1' } as HostView
const record = { localSessionId: 'local-1', hostId: 'host-1', remoteSessionId: 'remote-1' } as MirrorRecord

function fixture(frames: readonly unknown[], capabilities: readonly string[] = ['session.goal-events']) {
  const emitted: Array<{ name: string; payload: unknown }> = []
  const ctx = {
    logger: { debug() {}, warn() {}, error() {}, info() {} },
    emit(name: string, payload: unknown) { emitted.push({ name, payload }) },
  }
  const hosts = {
    supportsAgent: (_id: string, capability: string) => capabilities.includes(capability),
    followGoalActivationEvents: async function* (_id: string, signal: AbortSignal) {
      for (const frame of frames) {
        if (signal.aborted) return
        yield frame
      }
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
  } as unknown as RemoteHostsService
  const bridge = new GoalActivationBridge({
    ctx: ctx as never,
    hosts,
    recordFor: (hostId, remoteSessionId) =>
      hostId === 'host-1' && remoteSessionId === 'remote-1' ? record : undefined,
  })
  return { bridge, emitted }
}

/** Let the stream's async loop consume the queued frames. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 15))
}

describe('goal activation bridge', () => {
  it('forwards a remote activation edge with the local mirror Session id', async () => {
    const { bridge, emitted } = fixture([
      { type: 'ready' },
      { type: 'activation', change: { sessionId: 'remote-1', goal: { id: 'g', revision: 3, activation: 'armed' } } },
    ])
    try {
      bridge.ensureStream(host)
      await settle()
      const changes = emitted.filter(item => item.name === 'goal/activation-changed').map(item => item.payload)
      assert.deepEqual(changes, [{ sessionId: 'local-1', goal: { id: 'g', revision: 3, activation: 'armed' } }])
    } finally {
      bridge.dispose()
    }
  })

  it('forwards a cleared activation (no goal) with the local id only', async () => {
    const { bridge, emitted } = fixture([
      { type: 'activation', change: { sessionId: 'remote-1' } },
    ])
    try {
      bridge.ensureStream(host)
      await settle()
      assert.deepEqual(emitted.map(item => item.payload), [{ sessionId: 'local-1' }])
    } finally {
      bridge.dispose()
    }
  })

  it('ignores changes for a remote Session this host does not mirror', async () => {
    const { bridge, emitted } = fixture([
      { type: 'activation', change: { sessionId: 'remote-other', goal: { id: 'g', revision: 1, activation: 'disarmed' } } },
    ])
    try {
      bridge.ensureStream(host)
      await settle()
      assert.deepEqual(emitted, [])
    } finally {
      bridge.dispose()
    }
  })

  it('does not open a stream for an agent without session.goal-events', async () => {
    let opened = 0
    const hosts = {
      supportsAgent: () => false,
      followGoalActivationEvents: async function* () { opened += 1 },
    } as unknown as RemoteHostsService
    const ctx = { logger: { debug() {}, warn() {}, error() {}, info() {} }, emit() {} }
    const bridge = new GoalActivationBridge({ ctx: ctx as never, hosts, recordFor: () => record })
    try {
      bridge.ensureStream(host)
      assert.equal(opened, 0)
    } finally {
      bridge.dispose()
    }
  })

  it('dispose aborts an open stream and removes the host subscription', async () => {
    let observedSignal: AbortSignal | undefined
    const hosts = {
      supportsAgent: () => true,
      followGoalActivationEvents: async function* (_id: string, signal: AbortSignal) {
        observedSignal = signal
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    } as unknown as RemoteHostsService
    const ctx = { logger: { debug() {}, warn() {}, error() {}, info() {} }, emit() {} }
    const bridge = new GoalActivationBridge({ ctx: ctx as never, hosts, recordFor: () => record })
    bridge.ensureStream(host)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(observedSignal?.aborted, false)
    bridge.dispose()
    assert.equal(observedSignal?.aborted, true)
  })
})
