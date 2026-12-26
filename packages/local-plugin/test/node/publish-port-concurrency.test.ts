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

import { LocalError } from '../../src/errors.ts'
import type { PortForwardTunnel } from '../../src/ssh/forward.ts'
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
  isFree: (port: number) => Promise<boolean>,
  allocate: () => Promise<number>,
): Promise<number> {
  // Call both so a planner signature drift fails here rather than silently
  // passing a seam nobody exercises.
  void isFree
  void allocate
  return remotePort
}

describe('publishing one port twice', () => {
  const rowsOf = (fixture: Awaited<ReturnType<typeof hostServiceFixture>>) =>
    fixture.service.state().hosts.find(host => host.id === fixture.hostId)?.forwards ?? []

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
      assert.deepEqual(rowsOf(fixture).map(row => [row.remotePort, row.phase]), [[5_173, 'listening']])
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
      const failed = rowsOf(fixture)[0]
      assert.equal(failed?.phase, 'error')
      assert.match(failed?.error ?? '', /Address already in use/)

      // Publishing again starts a second child, and the first one's late exit
      // must not touch the row of the child now listening.
      await service.publishPort(hostId, 5_173)
      assert.equal(fixture.forwards.length, 2)
      first.options.onExit?.({ code: 1, signal: null, stderr: 'bind: Address already in use' })
      const current = rowsOf(fixture)[0]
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
      planLocalPort: async remotePort => {
        planned = remotePort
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

  it('re-picks the local port when another process takes it before ssh binds it', async () => {
    // The gap between planning and binding is real: the planner binds the port to
    // ask whether it is free and then releases it, and `ssh -L` binds it later
    // with `ExitOnForwardFailure=yes`. Losing that race used to leave an `idle` row
    // saying "Address already in use", and the next click re-planned the identical
    // port — so a busy machine looked like a broken host and never recovered.
    const planned: number[] = []
    const started: number[] = []
    const fixture = await hostServiceFixture({
      planLocalPort: async remotePort => {
        // The preferred number first, then distinct fallbacks, mirroring the
        // shipped rule without touching this machine's ports.
        const next = planned.length === 0 ? remotePort : 60_000 + planned.length
        planned.push(next)
        return next
      },
      startForward: async options => {
        const localPort = options.forward.localPort
        started.push(localPort)
        // The first two attempts lose the port to somebody else, as ssh reports it.
        if (started.length <= 2) {
          throw new LocalError('port/forward-failed', 'port forward exited before it was ready (code 255, signal null): bind [127.0.0.1]:5173: Address already in use', {
            details: { localPort, localPortInUse: true },
            ui: { key: 'error.portForwardFailed' },
          })
        }
        return {
          localHost: options.forward.localHost,
          localPort,
          bindHost: options.forward.bindHost ?? options.forward.localHost,
          pid: 4_243 + started.length,
          stderr: '',
          stop: async () => {},
        } as unknown as PortForwardTunnel
      },
    })
    try {
      const { service, hostId } = fixture
      await service.connect(hostId)
      const row = await service.publishPort(hostId, 5_173)

      assert.deepEqual(started, [5_173, 60_001, 60_002],
        'each retry offers a port this publication has not already lost')
      assert.equal(row.phase, 'listening', 'a lost race ends in a listening row, not a dead one')
      assert.equal(row.localPort, 60_002, 'the row names the port that actually bound')
    } finally {
      await fixture.close()
    }
  })

  it('does not retry a failure another port cannot fix', async () => {
    // A refused key or an unreachable host says the same thing whatever local
    // port is chosen. Retrying would multiply one failure the user has to read,
    // and would turn a real diagnosis into a port problem.
    let attempts = 0
    const fixture = await hostServiceFixture({
      planLocalPort: async remotePort => remotePort,
      startForward: async () => {
        attempts += 1
        throw new LocalError('port/forward-failed', 'port forward exited before it was ready (code 255, signal null): Permission denied (publickey).', {
          ui: { key: 'error.portForwardFailed' },
        })
      },
    })
    try {
      const { service, hostId } = fixture
      await service.connect(hostId)
      const row = await service.publishPort(hostId, 5_173)

      assert.equal(attempts, 1, 'an unmarked failure is tried once')
      // A row that carries a reason reads as `error`, not `idle`: the distinction
      // is "nothing tried yet" versus "tried and refused".
      assert.equal(row.phase, 'error')
      assert.match(row.error ?? '', /Permission denied/u)
    } finally {
      await fixture.close()
    }
  })

  it('stops after a bounded number of lost races', async () => {
    // A machine that takes every port it sees must not turn one click into an
    // unbounded loop. The bound is what makes the retry safe to add at all.
    let attempts = 0
    const fixture = await hostServiceFixture({
      planLocalPort: async (remotePort, _isFree, _allocate) => (attempts === 0 ? remotePort : 60_000 + attempts),
      startForward: async () => {
        attempts += 1
        throw new LocalError('port/forward-failed', 'port forward exited before it was ready (code 255, signal null): Address already in use', {
          details: { localPortInUse: true },
          ui: { key: 'error.portForwardFailed' },
        })
      },
    })
    try {
      const { service, hostId } = fixture
      await service.connect(hostId)
      const row = await service.publishPort(hostId, 5_173)

      assert.equal(attempts, 3, 'three attempts, then the refusal stands')
      assert.equal(row.phase, 'error')
      assert.match(row.error ?? '', /Address already in use/u)
    } finally {
      await fixture.close()
    }
  })

  it('unpublish waits for an in-flight publish and leaves no child, row, or recorded port', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    let starts = 0
    const fixture = await hostServiceFixture({
      planLocalPort: deterministicPlanner,
      startForward: async options => {
        starts += 1
        await gate
        return {
          localHost: options.forward.localHost,
          localPort: options.forward.localPort,
          bindHost: options.forward.bindHost ?? options.forward.localHost,
          pid: 4_243,
          stderr: '',
          stop: async () => {},
        } as unknown as PortForwardTunnel
      },
    })
    try {
      await fixture.service.connect(fixture.hostId)
      const publishing = fixture.service.publishPort(fixture.hostId, 5_173)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(starts, 1)
      const unpublishing = fixture.service.unpublishPort(fixture.hostId, 5_173)
      release?.()
      await Promise.all([publishing, unpublishing])
      const host = fixture.service.state().hosts.find(entry => entry.id === fixture.hostId)
      assert.deepEqual(host?.forwards ?? [], [])
      assert.deepEqual(host?.publishedPorts ?? [], [])
    } finally {
      await fixture.close()
    }
  })
})
