/**
 * `listenReachable` must actually avoid the ports `fetch` refuses.
 *
 * The helper exists because a suite that binds hundreds of ports failed about once
 * every twenty runs with `Error: bad port`, on a different test each time. This is
 * the check that the fix is a fix and not a retry that happens to look green: it
 * drives the real `listen(0)` / `fetch` interaction rather than asserting the list
 * against itself.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'

import { isBlockedPort, listenReachable } from './listen.ts'

describe('binding a port fetch will reach', () => {
  it('names the ports that break a test when they are picked', () => {
    // The ones measured as actually being handed out by `listen(0)` on this
    // machine. A list that missed these would still let the flake through.
    for (const port of [5060, 5061, 6000, 6665, 6666, 6667, 6668, 6669, 10080]) {
      assert.equal(isBlockedPort(port), true, `${String(port)} must be recognised as blocked`)
    }
    for (const port of [3000, 8080, 42999, 51234]) {
      assert.equal(isBlockedPort(port), false, `${String(port)} is ordinary and must be usable`)
    }
  })

  it('returns a port fetch can actually connect to', async () => {
    const server = createServer((_request, response) => { response.end('ok') })
    try {
      const port = await listenReachable(server)
      assert.equal(isBlockedPort(port), false)
      // The claim this whole module makes: not "the number looks fine" but "fetch
      // reaches it". A blocked port would throw before any response.
      const response = await fetch(`http://127.0.0.1:${String(port)}/`)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'ok')
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  })

  it('gives up rather than looping when every bind is blocked', async () => {
    // A server double that always reports a blocked port. Without a bound on the
    // loop this would hang the suite instead of failing it, which is the failure
    // mode a retry helper is most likely to introduce.
    let binds = 0
    const alwaysBlocked = {
      listen(_port: number, _host: string, callback: () => void) { binds += 1; callback() },
      close(callback: (error?: Error) => void) { callback() },
      address() { return { port: 6666 } },
    }
    await assert.rejects(
      () => listenReachable(alwaysBlocked, 3),
      /could not bind a port fetch is willing to reach in 3 attempts/u,
    )
    assert.equal(binds, 3, 'the loop is bounded by the attempt count')
  })
})
