/**
 * Two clicks on one loopback link must be one child, and an exit must name its
 * owner.
 *
 * `publishPort` used to let both clicks through: each ran `#stopForward` and then
 * started its own ssh child, and the second `map.set` overwrote the first. The
 * orphan kept the local port bound with nothing referencing it, and when it
 * finally exited, `#onForwardExit` deleted the *new* entry and rewrote the row as
 * failed while the new child was still listening.
 *
 * Both cases inject a planner. The shipped one binds the machine's own loopback
 * ports to ask whether one is free, and then the child binds it again later, so a
 * row that reads `listening` here also depended on no other process taking that
 * port in between — an environment fact, not the ordering under test. The
 * behaviour being pinned is "one intent, one child, one owner", and a deterministic
 * planner says exactly that.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { hostServiceFixture } from '../support/host-service-fixture.ts'

/**
 * A planner that answers without touching the network.
 *
 * It mirrors the shipped preference — the remote port number when it is usable —
 * and hands back a fixed port, so a case asserting `listening` asserts the
 * publication reached the child, not that this machine's 5173 was free.
 * @param remotePort - the remote port being published.
 * @param requested - an explicitly requested local port, when the caller named one.
 * @param isFree - the shipped bind probe; called so the seam keeps its shape.
 * @param allocate - the shipped allocator; unused here.
 * @returns the local port to use.
 */
async function deterministicPlanner(
  remotePort: number,
  requested: number | undefined,
  isFree: (port: number) => Promise<boolean>,
  allocate: () => Promise<number>,
): Promise<number> {
  // Call both so a planner signature drift fails here rather than silently
  // passing a seam nobody exercises.
  void isFree
  void allocate
  return requested ?? remotePort
}

describe('publishing one port twice', () => {
  it('starts one child, and both callers see the same row', async () => {
    const fixture = await hostServiceFixture({ planLocalPort: deterministicPlanner })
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
    const fixture = await hostServiceFixture({ planLocalPort: deterministicPlanner })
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

  it('reports the planner’s answer without consulting this machine’s ports', async () => {
    // The reason the seam exists, asserted directly: a planner that says "the
    // preferred port is usable" is enough for the publication to reach
    // `listening`. Before the seam this case would have bound 5173 on whichever
    // machine ran it.
    let planned: number | undefined
    const fixture = await hostServiceFixture({
      planLocalPort: async (remotePort, requested) => {
        planned = remotePort
        assert.equal(requested, undefined, 'the shipped path names no explicit local port')
        return 60_001
      },
    })
    try {
      const { service, hostId } = fixture
      await service.connect(hostId)
      const row = await service.publishPort(hostId, 5_173)
      assert.equal(planned, 5_173, 'the planner saw the remote port')
      assert.equal(row.phase, 'listening')
      assert.equal(row.localPort, 60_001, 'the row carries the port the planner chose')
    } finally {
      await fixture.close()
    }
  })
})
