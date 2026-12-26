/**
 * Recovery paths driven through the real RemoteHostsService with an injected
 * discovery probe and a recording provisioner.
 *
 * These cases pin the behavior the pure table cannot: which provisioner method
 * is called, which error code reaches the card, and that a `waiting` host is
 * picked back up by the slow probe.
 *
 * @module test/endpoint-recovery-service
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LocalError } from '../../src/errors.ts'
import { bundledAgentVersion } from '../../src/remote/provisioner.ts'
import type { RemoteProvisioner } from '../../src/remote/provisioner.ts'
import type { discoverAgent, DiscoveryResult } from '../../src/ssh/probe.ts'
import { hostServiceFixture } from '../support/host-service-fixture.ts'

const TOKEN = 'test-token-0123456789'
const PORT = 40_001
const agentVersion = bundledAgentVersion() ?? '0.0.0'

const live = (): DiscoveryResult => ({
  kind: 'live',
  latencyMs: 1,
  state: {
    version: 2,
    token: TOKEN,
    port: PORT,
    pid: process.pid,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    agentVersion,
    dshVersion: '0.3.0-rc.2',
    url: `http://127.0.0.1:${String(PORT)}`,
  },
})

const notRunning = (): DiscoveryResult => ({
  kind: 'not-running',
  latencyMs: 1,
  reason: 'pid-dead',
  state: {
    version: 2,
    token: TOKEN,
    port: PORT,
    pid: 9_999_999,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    agentVersion,
    dshVersion: '0.3.0-rc.2',
    url: `http://127.0.0.1:${String(PORT)}`,
  },
})

const absent = (): DiscoveryResult => ({ kind: 'absent', latencyMs: 1 })

function discoverReturning(current: () => DiscoveryResult): typeof discoverAgent {
  return (async () => current()) as unknown as typeof discoverAgent
}

function fakeProvisioner(hooks: {
  readonly onRestart?: () => void
  readonly onInstall?: () => void
} = {}) {
  const calls: string[] = []
  const provisioner = {
    restartRemote: async () => {
      calls.push('restart')
      hooks.onRestart?.()
    },
    ensureInstalled: async () => {
      calls.push('install')
      hooks.onInstall?.()
    },
  }
  return { calls, provisioner: provisioner as unknown as RemoteProvisioner }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`condition not met within ${String(timeoutMs)}ms`)
}

const isNotRunning = (reason: string) => (error: unknown): boolean =>
  error instanceof LocalError
  && error.code === 'agent/not-running'
  && error.details.reason === reason

describe('endpoint recovery through the host service', () => {
  it('restarts a not-running host and connects once the host reports live', async () => {
    let current: DiscoveryResult = notRunning()
    const fake = fakeProvisioner({ onRestart: () => { current = live() } })
    const fixture = await hostServiceFixture({
      provisioner: fake.provisioner,
      agentVersion,
      discover: discoverReturning(() => current),
    })
    try {
      await fixture.service.setAutoProvision(fixture.hostId, true)
      const view = await fixture.service.connect(fixture.hostId)
      assert.equal(view.phase, 'connected')
      assert.deepEqual(fake.calls, ['restart'])
    } finally {
      await fixture.close()
    }
  })

  it('remoteStart none reports not-running and never calls restartRemote', async () => {
    const fake = fakeProvisioner()
    const fixture = await hostServiceFixture({
      provisioner: fake.provisioner,
      config: { remoteStart: 'none' },
      discover: discoverReturning(() => notRunning()),
    })
    try {
      await fixture.service.setAutoProvision(fixture.hostId, true)
      await assert.rejects(fixture.service.connect(fixture.hostId), isNotRunning('start-mode-none'))
      assert.deepEqual(fake.calls, [])
      assert.equal(fixture.service.view(fixture.hostId).errorCode, 'agent/not-running')
    } finally {
      await fixture.close()
    }
  })

  it('autoProvision off reports not-running without writing to the host', async () => {
    const fake = fakeProvisioner()
    const fixture = await hostServiceFixture({
      provisioner: fake.provisioner,
      discover: discoverReturning(() => notRunning()),
    })
    try {
      await assert.rejects(fixture.service.connect(fixture.hostId), isNotRunning('auto-provision-off'))
      assert.deepEqual(fake.calls, [])
      assert.equal(fixture.service.view(fixture.hostId).errorCode, 'agent/not-running')
    } finally {
      await fixture.close()
    }
  })

  it('installs only for absent and connects once the install reports live', async () => {
    let current: DiscoveryResult = absent()
    const fake = fakeProvisioner({ onInstall: () => { current = live() } })
    const fixture = await hostServiceFixture({
      provisioner: fake.provisioner,
      agentVersion,
      discover: discoverReturning(() => current),
    })
    try {
      await fixture.service.setAutoProvision(fixture.hostId, true)
      const view = await fixture.service.connect(fixture.hostId)
      assert.equal(view.phase, 'connected')
      assert.deepEqual(fake.calls, ['install'])
    } finally {
      await fixture.close()
    }
  })

  it('remoteStart none installs an absent host once and reports not-running without reinstalling', async () => {
    const fake = fakeProvisioner()
    const fixture = await hostServiceFixture({
      provisioner: fake.provisioner,
      config: { remoteStart: 'none' },
      discover: discoverReturning(() => absent()),
    })
    try {
      await fixture.service.setAutoProvision(fixture.hostId, true)
      await assert.rejects(fixture.service.connect(fixture.hostId), isNotRunning('start-mode-none'))
      assert.deepEqual(fake.calls, ['install'])
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.deepEqual(fake.calls, ['install'], 'no reconnect loop may reinstall the host')
    } finally {
      await fixture.close()
    }
  })

  it('slow probe picks up a waiting host whose agent is not running and restarts it', async () => {
    let current: DiscoveryResult = notRunning()
    let restarted = false
    const fake = fakeProvisioner({
      onRestart: () => {
        restarted = true
        current = live()
      },
    })
    const fixture = await hostServiceFixture({
      provisioner: fake.provisioner,
      agentVersion,
      config: { reconnectWindowMs: 1, maxReconnectDelayMs: 1_000 },
      discover: discoverReturning(() => current),
    })
    try {
      await assert.rejects(fixture.service.connect(fixture.hostId), isNotRunning('auto-provision-off'))
      await waitFor(() => fixture.service.view(fixture.hostId).phase === 'waiting', 4_000)
      await fixture.service.setAutoProvision(fixture.hostId, true)
      await waitFor(() => fixture.service.view(fixture.hostId).phase === 'connected', 5_000)
      assert.equal(restarted, true)
      assert.deepEqual(fake.calls, ['restart'])
    } finally {
      await fixture.close()
    }
  })
})
