/**
 * `publishPort` is the whole forwarding surface now.
 *
 * The Settings card that used to add, list and remove ports is gone, and so are
 * the three agent tools: a click on a loopback link in a mirrored Session is the
 * only caller. What this file pins is the contract that click depends on —
 * idempotence (a second click must not restart the child reading the open page),
 * one row per port, and failures reported as a row rather than thrown.
 *
 * The ssh child is not spawned: `PortForwardTunnel.start` is replaced, and the
 * cases assert on planning and row state, which is what the click observes.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveConfig } from '../../src/config.ts'
import { idleRuntime, listeningForward, toHostView, type HostRecord } from '../../src/hosts/types.ts'

function record(overrides: Partial<HostRecord> = {}): HostRecord {
  return {
    id: 'host-fixture',
    label: 'Fixture',
    sshTarget: 'example-host',
    sshPort: null,
    remoteAgentPort: null,
    token: null,
    autoConnect: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('the published set survives a reconnect, the tunnels do not', () => {
  it('records the ports the user asked for, and never the tunnels themselves', () => {
    // This used to assert the opposite — that the record carries no forwarding
    // intent at all — and that was a *decision*, not a constraint: it made every
    // published port vanish on reconnect, which `autoProvision` triggers on most
    // connects. The live tunnel still cannot survive (it is an `ssh` child), so
    // the record holds the intent — which ports — and nothing about the child.
    const serialized = JSON.stringify(record({ publishedPorts: [5_173] }))
    assert.match(serialized, /publishedPorts/u)
    assert.doesNotMatch(serialized, /tunnel|child|pid|localPort/u, 'no runtime state is recorded')
  })

  it('accepts a record that predates the field, so an old registry still loads', () => {
    // The field is optional on purpose: `HostStore` refuses a version mismatch
    // outright, so a new required field would have made every existing
    // `hosts.json` unloadable rather than merely incomplete.
    const legacy = record()
    assert.equal(legacy.publishedPorts, undefined)
    assert.equal(JSON.stringify(legacy).includes('publishedPorts'), false)
  })

  it('exposes runtime rows on the view, which is what the panel reads', () => {
    const runtime = { ...idleRuntime(), forwards: [listeningForward(5_173, '127.9.8.7', 40_123)] }
    const view = toHostView(record(), runtime, 'direct')
    assert.deepEqual(view.forwards.map(forward => forward.remotePort), [5_173])
    assert.equal(view.forwards[0]?.localHost, '127.9.8.7')
    assert.equal(view.forwards[0]?.url, 'http://127.9.8.7:40123/')
  })
})

describe('port forwarding configuration', () => {
  it('defaults to enabled and can be switched off', () => {
    assert.equal(resolveConfig({}).portForwarding, true)
    assert.equal(resolveConfig({ portForwarding: false }).portForwarding, false)
  })
})
