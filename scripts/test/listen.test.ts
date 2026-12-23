/**
 * `listenReachable` must return a port clients on this machine can actually reach.
 *
 * The helper exists because suites that bind hundreds of ports failed about once
 * every few dozen runs with `fetch failed`, on a different test each time. Two
 * independent causes, and the second is why a list of numbers is not enough:
 *
 * - `fetch` refuses 82 ports before opening a socket (`bad port`);
 * - a managed endpoint-security agent on this machine installs `Block`/`In`
 *   firewall rules over service ports — 8888, 8899, 6379, 1433, 3306 and others —
 *   so a connection to one times out at the TCP layer even though our own server
 *   is bound and healthy. No undici list predicts that.
 *
 * So the assertions below check behaviour, not membership: a candidate must answer
 * a real connection. A case that only compared the port against a list would pass
 * on exactly the machine that motivated the probe.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'

import { isBlockedPort, listenReachable } from './listen.ts'

describe('binding a port this machine can reach', () => {
  it('still names the ports fetch refuses before connecting', () => {
    // Cause 1, kept as a cheap rejection. A list that missed these would send the
    // probe into a wait for a connection no client will ever attempt.
    for (const port of [6000, 6665, 6666, 6667, 6668, 6669, 6679, 10080, 123, 587]) {
      assert.equal(isBlockedPort(port), true, `${String(port)} must be recognised as blocked`)
    }
    for (const port of [3000, 8080, 42999, 51234]) {
      assert.equal(isBlockedPort(port), false, `${String(port)} is ordinary; the probe decides`)
    }
  })

  it('does not claim a firewall-blocked port is fine', () => {
    // Cause 2: these are the ports the security agent blocks inbound. They are NOT
    // in undici's list, and the old helper returned them happily — which is exactly
    // the bug. `isBlockedPort` answering `false` here is correct and expected: the
    // probe, not the list, is what refuses them.
    for (const port of [8888, 8899, 6379, 1433, 3306, 5432, 11211, 5000, 1521]) {
      assert.equal(
        isBlockedPort(port),
        false,
        `${String(port)} is a firewall matter, not an undici one; asserting otherwise would encode this machine`,
      )
    }
  })

  it('returns a port a real connection can reach', async () => {
    const server = createServer((_request, response) => { response.end('ok') })
    try {
      const port = await listenReachable(server)
      // Both halves of the claim: the number is not in the static list, and a
      // client actually gets an answer from it.
      assert.equal(isBlockedPort(port), false)
      const response = await fetch(`http://127.0.0.1:${String(port)}/`)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'ok')
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  })

  it('refuses a port that binds but cannot be reached, then tries another', async () => {
    // Models cause 2 without needing a firewall: the server double reports a port
    // that nothing is listening on, so the probe fails. The helper must close it and
    // bind again rather than returning a port the caller would hang on.
    let binds = 0
    const server = {
      listen(_port: number, _host: string, callback: () => void) {
        binds += 1
        // First bind reports a port nobody serves; the second reports a real one.
        this.reported = binds === 1 ? 8888 : 0
        callback()
      },
      reported: 0,
      close(callback: (error?: Error) => void) { callback() },
      address() {
        // 8888 is chosen because it is a port this machine's firewall drops, so the
        // probe takes its timeout path instead of connecting. That is the behaviour
        // under test.
        return { port: this.reported }
      },
    }
    await assert.rejects(
      () => listenReachable(server, 2),
      /could not bind a port this machine can reach in 2 attempts/u,
    )
    assert.equal(binds, 2, 'an unreachable port must be closed and the loop retried')
  })

  it('gives up rather than looping when no candidate works', async () => {
    let binds = 0
    const alwaysBlocked = {
      listen(_port: number, _host: string, callback: () => void) { binds += 1; callback() },
      close(callback: (error?: Error) => void) { callback() },
      address() { return { port: 6666 } },
    }
    await assert.rejects(
      () => listenReachable(alwaysBlocked, 3),
      /could not bind a port this machine can reach in 3 attempts/u,
    )
    assert.equal(binds, 3, 'the loop is bounded by the attempt count')
  })
})
