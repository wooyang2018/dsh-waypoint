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

function rows(fixture: Awaited<ReturnType<typeof mounted>>) {
  return fixture.service.state().hosts.find(host => host.id === fixture.hostId)?.forwards ?? []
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
      assert.deepEqual(rows(fixture), [], 'and its row is gone from the card')
    } finally {
      await fixture.close()
    }
  })

  it('rebuilds a recorded port when the card asks for the rows', async () => {
    const fixture = await mounted()
    try {
      await fixture.service.publishPort(fixture.hostId, 5_173)
      // Simulate a reconnect: every child is stopped, and the record is what is
      // left. The card's state read is where the rebuild is triggered.
      await fixture.service.disconnect(fixture.hostId)
      await fixture.service.connect(fixture.hostId)
      const connected = fixture.service.view(fixture.hostId)
      assert.deepEqual(connected.forwards, [], 'nothing is rebuilt merely by connecting')

      // The panel's state read schedules the restore; polling sees it settle.
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const current = rows(fixture)
        if (current.length > 0) {
          assert.deepEqual(current.map(row => [row.remotePort, row.phase]), [[5_173, 'listening']])
          return
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.fail(
        'the recorded port came back when the card looked at its rows')
    } finally {
      await fixture.close()
    }
  })
})
