import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MAX_FORWARDS } from '../../src/ssh/forward.ts'
import { hostServiceFixture } from '../support/host-service-fixture.ts'

describe('per-host published port limit', () => {
  it('accepts MAX_FORWARDS ports and refuses the next one', async () => {
    const fixture = await hostServiceFixture({
      // Keep local ports deterministic and out of the ephemeral range.
      planLocalPort: async remotePort => 25_000 + (remotePort - 5_000),
    })
    try {
      await fixture.service.connect(fixture.hostId)
      for (let index = 0; index < MAX_FORWARDS; index += 1) {
        await fixture.service.publishPort(fixture.hostId, 5_000 + index)
      }
      assert.equal(fixture.forwards.length, MAX_FORWARDS)
      await assert.rejects(
        fixture.service.publishPort(fixture.hostId, 5_000 + MAX_FORWARDS),
        (error: { code?: string; message?: string }) =>
          error.code === 'port/invalid' && /at most 32/u.test(error.message ?? ''),
      )
      assert.equal(fixture.forwards.length, MAX_FORWARDS)
      assert.equal(fixture.service.view(fixture.hostId).forwards.length, MAX_FORWARDS)
    } finally {
      await fixture.close()
    }
  })
})
