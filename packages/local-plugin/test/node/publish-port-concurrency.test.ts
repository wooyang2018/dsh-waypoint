/**
 * Two clicks on one loopback link must be one child, and an exit must name its
 * owner.
 *
 * `publishPort` used to let both clicks through: each ran `#stopForward` and then
 * started its own ssh child, and the second `map.set` overwrote the first. The
 * orphan kept the local port bound with nothing referencing it, and when it
 * finally exited, `#onForwardExit` deleted the *new* entry and rewrote the row as
 * failed while the new child was still listening.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { hostServiceFixture } from '../support/host-service-fixture.ts'

describe('publishing one port twice', () => {
  it('starts one child, and both callers see the same row', async () => {
    const fixture = await hostServiceFixture()
    try {
      const { service, hostId } = fixture
      await service.connect(hostId)
      const [first, second] = await Promise.all([
        service.publishPort(hostId, 5_173),
        service.publishPort(hostId, 5_173),
      ])
      assert.equal(fixture.forwards.length, 1, 'two clicks are one intent, not two ssh children')
      assert.equal(first.phase, 'listening')
      assert.deepEqual(first, second)
      assert.deepEqual(service.forwards(hostId).map(row => [row.remotePort, row.phase]), [[5_173, 'listening']])
    } finally {
      await fixture.close()
    }
  })

  it('ignores the exit of a child that no longer owns the port', async () => {
    const fixture = await hostServiceFixture()
    try {
      const { service, hostId } = fixture
      await service.connect(hostId)
      await service.publishPort(hostId, 5_173)
      const first = fixture.forwards[0]!
      // The child that owns the port exits: its row becomes an error row.
      first.options.onExit?.({ code: 1, signal: null, stderr: 'bind: Address already in use' })
      const failed = service.forwards(hostId)[0]
      assert.equal(failed?.phase, 'error')
      assert.match(failed?.error ?? '', /Address already in use/)

      // Publishing again starts a second child, and the first one's late exit
      // must not touch the row of the child now listening.
      await service.publishPort(hostId, 5_173)
      assert.equal(fixture.forwards.length, 2)
      first.options.onExit?.({ code: 1, signal: null, stderr: 'bind: Address already in use' })
      const current = service.forwards(hostId)[0]
      assert.equal(current?.phase, 'listening', 'a superseded exit must not rewrite the live row')
      assert.notEqual(current?.url, null, 'the live child still advertises its forwarded URL')
    } finally {
      await fixture.close()
    }
  })
})
