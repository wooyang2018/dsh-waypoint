/**
 * The recovery table: every discovery result maps to exactly one action, and
 * the slow probe asks the same table whether a host is worth connecting.
 *
 * @module test/endpoint-recovery
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { planEndpointRecovery, planSlowProbe } from '../../src/endpoint-policy.ts'
import type { DiscoveryResult } from '../../src/ssh/probe.ts'

const state = {
  version: 2,
  token: 'a'.repeat(64),
  port: 41_234,
  pid: 4_242,
  startedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:05.000Z',
  agentVersion: '2.2.3',
  dshVersion: '0.3.0-rc.2',
  url: 'http://127.0.0.1:41234',
} as const

const live: DiscoveryResult = { kind: 'live', state, latencyMs: 1 }
const notRunning: DiscoveryResult = { kind: 'not-running', state, latencyMs: 1, reason: 'pid-dead' }
const absent: DiscoveryResult = { kind: 'absent', latencyMs: 1 }
const unreadable: DiscoveryResult = { kind: 'unreadable', latencyMs: 1, reason: 'bad shape' }

const base = {
  autoProvision: true,
  startMode: 'systemd' as const,
  installBlocked: false,
  cachedPort: null,
  cachedToken: null,
}

describe('planEndpointRecovery', () => {
  it('uses a live endpoint as discovered', () => {
    const plan = planEndpointRecovery({ ...base, discovery: live })
    assert.deepEqual(plan, { kind: 'use-live', port: 41_234, token: 'a'.repeat(64) })
  })

  it('installs only for absent when provisioning is allowed and not blocked', () => {
    assert.deepEqual(planEndpointRecovery({ ...base, discovery: absent }), { kind: 'install' })
    const blocked = planEndpointRecovery({ ...base, discovery: absent, installBlocked: true })
    assert.equal(blocked.kind, 'fail')
    assert.equal(blocked.kind === 'fail' ? blocked.reason : '', 'install-blocked')

    const off = planEndpointRecovery({ ...base, discovery: absent, autoProvision: false })
    assert.equal(off.kind, 'fail')
    assert.equal(off.kind === 'fail' ? off.code : '', 'agent/unavailable')
  })

  it('restarts a not-running host except when provisioning is off or start mode is none', () => {
    assert.deepEqual(planEndpointRecovery({ ...base, discovery: notRunning }), { kind: 'restart' })
    assert.deepEqual(
      planEndpointRecovery({ ...base, discovery: notRunning, startMode: 'nohup' }),
      { kind: 'restart' },
    )

    const none = planEndpointRecovery({ ...base, discovery: notRunning, startMode: 'none' })
    assert.equal(none.kind, 'fail')
    assert.equal(none.kind === 'fail' ? none.code : '', 'agent/not-running')
    assert.equal(none.kind === 'fail' ? none.reason : '', 'start-mode-none')

    const manual = planEndpointRecovery({ ...base, discovery: notRunning, autoProvision: false })
    assert.equal(manual.kind, 'fail')
    assert.equal(manual.kind === 'fail' ? manual.code : '', 'agent/not-running')
    assert.equal(manual.kind === 'fail' ? manual.reason : '', 'auto-provision-off')
  })

  it('uses the cached endpoint for an unreadable record only when both port and token exist', () => {
    const cached = planEndpointRecovery({
      ...base,
      discovery: unreadable,
      cachedPort: 43_210,
      cachedToken: 'b'.repeat(32),
    })
    assert.equal(cached.kind, 'use-cache')
    assert.equal(cached.kind === 'use-cache' ? cached.port : 0, 43_210)

    const half = planEndpointRecovery({ ...base, discovery: unreadable, cachedPort: 43_210, cachedToken: null })
    assert.equal(half.kind, 'fail')
    assert.equal(half.kind === 'fail' ? half.code : '', 'agent/state-unreadable')
  })
})

describe('planSlowProbe', () => {
  it('connects to a live host regardless of provisioning settings', () => {
    assert.equal(planSlowProbe(live, { autoProvision: false, startMode: 'none' }), 'connect')
  })

  it('connects for absent/not-running only when auto provisioning can act', () => {
    assert.equal(planSlowProbe(notRunning, { autoProvision: true, startMode: 'systemd' }), 'connect')
    assert.equal(planSlowProbe(notRunning, { autoProvision: true, startMode: 'none' }), 'wait')
    assert.equal(planSlowProbe(notRunning, { autoProvision: false, startMode: 'systemd' }), 'wait')
    assert.equal(planSlowProbe(absent, { autoProvision: true, startMode: 'systemd' }), 'connect')
    assert.equal(planSlowProbe(absent, { autoProvision: true, startMode: 'none' }), 'wait')
    assert.equal(planSlowProbe(absent, { autoProvision: false, startMode: 'systemd' }), 'wait')
    assert.equal(planSlowProbe(unreadable, { autoProvision: true, startMode: 'systemd' }), 'wait')
  })
})
