import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_MODEL_SOURCE, idleRuntime, toHostView, type HostRecord } from '../../src/hosts/types.ts'
import { isHostRecord } from '../../src/hosts/store.ts'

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

describe('model credential source', () => {
  it('uses the hardcoded proxy default when a record never chose', () => {
    assert.equal(DEFAULT_MODEL_SOURCE, 'proxy')
    assert.equal(toHostView(record(), idleRuntime()).modelSource, 'proxy')
    assert.equal(toHostView(record({ modelSource: null }), idleRuntime()).modelSource, 'proxy')
  })

  it('keeps an explicit host choice over the hardcoded default', () => {
    assert.equal(toHostView(record({ modelSource: 'proxy' }), idleRuntime()).modelSource, 'proxy')
    assert.equal(toHostView(record({ modelSource: 'direct' }), idleRuntime()).modelSource, 'direct')
  })

  it('round-trips a chosen source through the registry validator', () => {
    // Persisted records are revalidated on load; a chosen source must survive.
    assert.equal(isHostRecord(record({ modelSource: 'proxy' })), true)
    assert.equal(isHostRecord(record({ modelSource: 'direct' })), true)
    assert.equal(isHostRecord(record()), true, 'absent must stay valid for old records')
    assert.equal(isHostRecord(record({ modelSource: null })), true)
    // A hand-edited registry must not introduce a third state.
    assert.equal(isHostRecord({ ...record(), modelSource: 'bogus' }), false)
  })
})
