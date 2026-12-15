/**
 * A connect that overlaps a dispose must not leave an orphan ssh behind.
 *
 * `dispose` clears every table, but `#doConnect` only checked `#disposed` at its
 * entry. A connect resumed after `Tunnel.start` or the agent health check wrote
 * the child, the client and a health timer back into the cleared service, and
 * nothing ever stopped them: the local port stayed bound and the timer kept
 * running against a plugin that no longer exists.
 *
 * `dispose` still does not wait for in-flight connects — provisioning can take
 * minutes and uninstalling must not block on it — so the connect cleans up after
 * itself at a checkpoint instead.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Tunnel } from '../../src/ssh/tunnel.ts'
import { hostServiceFixture } from '../support/host-service-fixture.ts'

describe('connect racing dispose', () => {
  it('closes the tunnel it built and registers nothing', async () => {
    const control: { service?: { dispose(): Promise<void> }; agentUrl?: string } = {}
    let stops = 0
    const fixture = await hostServiceFixture({
      startTunnel: async () => {
        // Lands between `Tunnel.start` resolving and the registration below.
        await control.service!.dispose()
        return {
          localUrl: control.agentUrl!,
          localHost: '127.0.0.1',
          bindHost: '127.0.0.1',
          localPort: 51_000,
          pid: 4_242,
          stderr: '',
          stop: async () => { stops += 1 },
        } as unknown as Tunnel
      },
    })
    control.service = fixture.service
    control.agentUrl = fixture.agentUrl
    try {
      await assert.rejects(
        fixture.service.connect(fixture.hostId),
        (error: unknown) => (error as { code?: string }).code === 'internal',
      )
      assert.equal(stops, 1, 'the child that was built after the dispose is closed')
      assert.deepEqual(fixture.service.list(), [], 'no runtime row survives the dispose')
    } finally {
      await fixture.close()
    }
  })

  it('still stops the tunnel of a host that connected before the dispose', async () => {
    const fixture = await hostServiceFixture()
    try {
      await fixture.service.connect(fixture.hostId)
      assert.equal(fixture.tunnels.length, 1)
      assert.equal(fixture.tunnels[0]!.stopCount(), 0)
      await fixture.service.dispose()
      assert.equal(fixture.tunnels[0]!.stopCount(), 1)
    } finally {
      await fixture.close()
    }
  })
})
