/**
 * A published port outlives the tunnel, and can be taken back.
 *
 * The live tunnel is an `ssh` child and nothing about it can survive a
 * reconnect — but *which ports the user published* is a preference, and the
 * record used to refuse to hold it. That decision cost the user every published
 * row on each reconnect, and `autoProvision` reconnects on most connects. The
 * intent now lives on the record; the tunnels are still rebuilt, never restored.
 *
 * The other half matters as much: a rebuilt port the user cannot remove would be
 * permanent, and the record would re-create it after every restart. `unpublish`
 * is what makes the feature safe to have.
 *
 * @module test/mirror-published-ports
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { hostServiceFixture } from '../support/host-service-fixture.ts'

/** A planner that answers without touching this machine's loopback ports. */
async function planner(remotePort: number): Promise<number> {
  return remotePort
}

/** One fixture, connected, with its record readable. */
async function mounted() {
  const fixture = await hostServiceFixture({ planLocalPort: planner })
  await fixture.service.connect(fixture.hostId)
  return fixture
}

describe('a published port across a reconnect', () => {
  it('is recorded once the tunnel listens, so a reconnect can rebuild it', async () => {
    const fixture = await mounted()
    try {
      const row = await fixture.service.publishPort(fixture.hostId, 5_173)
      assert.equal(row.phase, 'listening')
      const record = fixture.service.state().hosts.find(host => host.id === fixture.hostId)
      assert.deepEqual(record?.publishedPorts, [5_173],
        'the intent is on the record; the child is not')
    } finally {
      await fixture.close()
    }
  })

  it('is not recorded when the tunnel failed, so one busy local port is not forever', async () => {
    const fixture = await mounted()
    try {
      // A publish that cannot listen answers an `idle` row with the reason rather
      // than throwing; that row must not become a reconnect's instruction.
      await fixture.service.disconnect(fixture.hostId)
      const row = await fixture.service.publishPort(fixture.hostId, 5_174).catch(() => undefined)
      assert.ok(row === undefined || row.phase !== 'listening')
      const record = fixture.service.state().hosts.find(host => host.id === fixture.hostId)
      assert.deepEqual(record?.publishedPorts ?? [], [], 'nothing to rebuild')
    } finally {
      await fixture.close()
    }
  })

  it('is removed from the record by unpublish, so a reconnect stops rebuilding it', async () => {
    const fixture = await mounted()
    try {
      await fixture.service.publishPort(fixture.hostId, 5_173)
      const before = fixture.service.state().hosts.find(host => host.id === fixture.hostId)
      assert.deepEqual(before?.publishedPorts, [5_173])

      await fixture.service.unpublishPort(fixture.hostId, 5_173)

      const after = fixture.service.state().hosts.find(host => host.id === fixture.hostId)
      assert.deepEqual(after?.publishedPorts ?? [], [],
        'a port the user removed must not be rebuilt on the next connect')
      assert.deepEqual(fixture.service.forwards(fixture.hostId), [],
        'and its row is gone from the card')
    } finally {
      await fixture.close()
    }
  })

  it('rebuilds a recorded port when the card asks for the rows', async () => {
    const fixture = await mounted()
    try {
      await fixture.service.publishPort(fixture.hostId, 5_173)
      // Simulate a reconnect: every child is stopped, and the record is what is
      // left. `forwards()` is the card's read, which is where the rebuild happens.
      await fixture.service.disconnect(fixture.hostId)
      await fixture.service.connect(fixture.hostId)
      assert.deepEqual(fixture.service.forwards(fixture.hostId), [],
        'nothing is rebuilt merely by connecting')

      // The read schedules the restore; the next read sees it.
      fixture.service.forwards(fixture.hostId)
      await new Promise(resolve => setTimeout(resolve, 50))
      const rows = fixture.service.forwards(fixture.hostId)
      assert.deepEqual(rows.map(row => row.remotePort), [5_173],
        'the recorded port came back when the card looked at its rows')
    } finally {
      await fixture.close()
    }
  })
})
