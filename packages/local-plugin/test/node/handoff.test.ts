/**
 * The handoff listener is the one local server this plugin runs for the Web UI
 * action, so its surface is pinned here: what it serves, what it refuses, and
 * where the destination can point.
 *
 * The page's browser-side effect (a same-site hop DSH admits) is proven with a
 * real browser in `scripts/acceptance/verbs/ui-verbs.test.mjs`, and the end-to-end
 * open is a real-host scenario. This file pins the server contract both rely
 * on.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LoopbackHandoff, handoffDocument } from '../../src/ssh/handoff.ts'
import { allocateLoopbackHost } from '../../src/ssh/loopback.ts'
import { hostServiceFixture } from '../support/host-service-fixture.ts'

describe('handoff document', () => {
  it('embeds the allowed origin and nothing request-supplied', () => {
    const document = handoffDocument('http://127.9.8.7:49001')
    assert.match(document, /const allowed = "http:\/\/127\.9\.8\.7:49001";/u)
    assert.equal(document.includes('127.0.0.1'), false, 'the page names only the tunnel origin it was built for')
    assert.match(document, /location\.replace\(target\.href\)/u)
  })

  it('serves only the page, without caching or a referrer', async t => {
    const host = await allocateLoopbackHost()
    if (host === undefined) {
      t.skip('this machine cannot bind a non-127.0.0.1 loopback address')
      return
    }
    const handoff = await LoopbackHandoff.start({ host, allowedOrigin: `http://${host}:49001` })
    try {
      const page = await fetch(`${handoff.origin}/handoff`)
      assert.equal(page.status, 200)
      assert.equal(page.headers.get('cache-control'), 'no-store')
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
      assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8')
      assert.match(await page.text(), /Opening remote Web UI/u)

      // The token is never in a request: it lives in the fragment, which the
      // browser does not send. A query the page does not serve is a 404.
      const missing = await fetch(`${handoff.origin}/?token=secret`)
      assert.equal(missing.status, 404)
      assert.equal((await missing.text()).includes('secret'), false)
      const other = await fetch(`${handoff.origin}/handoff/extra`)
      assert.equal(other.status, 404)
      const post = await fetch(`${handoff.origin}/handoff`, { method: 'POST' })
      assert.equal(post.status, 405)
    } finally {
      await handoff.stop()
    }
  })

  it('puts the destination in the fragment and refuses a path that is not root-relative', async t => {
    const host = await allocateLoopbackHost()
    if (host === undefined) {
      t.skip('this machine cannot bind a non-127.0.0.1 loopback address')
      return
    }
    const handoff = await LoopbackHandoff.start({ host, allowedOrigin: `http://${host}:49001` })
    try {
      const url = new URL(handoff.entryUrl('/?token=abc'))
      assert.equal(url.origin, handoff.origin)
      assert.equal(url.pathname, '/handoff')
      assert.equal(url.search, '')
      assert.equal(url.hash, '#/?token=abc')
      // A fragment never reaches the helper's request line: the token is only
      // after `#`, while the request the server sees is `/handoff` with no query.
      assert.equal(url.href.indexOf('?token=') > url.href.indexOf('#'), true)
      for (const bad of ['', 'http://127.9.8.7:1/?token=x', '//evil.example/', '/#x', '/\n', 'relative']) {
        assert.throws(() => handoff.entryUrl(bad), /root-relative/u)
      }
      assert.throws(() => handoff.entryUrl('/?token=one&token=two'), /one non-empty launch token/u)
      for (const missing of ['/', '/?token=']) {
        assert.throws(() => handoff.entryUrl(missing), /one non-empty launch token/u)
      }
    } finally {
      await handoff.stop()
    }
  })

  it('refuses a non-loopback host or an origin that is not that host', async () => {
    await assert.rejects(
      LoopbackHandoff.start({ host: 'example.com', allowedOrigin: 'http://example.com:49001' }),
      /must be loopback/u,
    )
    await assert.rejects(
      LoopbackHandoff.start({ host: '127.9.8.7', allowedOrigin: 'http://127.9.8.8:49001' }),
      /must be http:\/\/127\.9\.8\.7:<port>/u,
    )
  })
})

describe('webUrl handoff', () => {
  it('returns a handoff address on the tunnel host, and the page is served until disconnect', async () => {
    const fixture = await hostServiceFixture()
    try {
      await fixture.service.connect(fixture.hostId)
      const answer = await fixture.service.webUrl(fixture.hostId)
      assert.deepEqual(Object.keys(answer), ['url'], 'the answer is only the address to open')
      const entry = new URL(answer.url)
      assert.equal(entry.pathname, '/handoff')
      assert.equal(entry.search, '')
      assert.equal(entry.hash, '#/?token=fixture-token', 'the launch token travels in the fragment')

      const page = await fetch(entry.href)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /Opening remote Web UI/u)
      // The helper is on the same host as the tunnel; the tunnel's own path is
      // what the page navigates to.
      assert.equal(entry.hostname, new URL(fixture.agentUrl).hostname)

      // Asking again reuses the listener rather than trading it for another.
      const second = await fixture.service.webUrl(fixture.hostId)
      assert.equal(new URL(second.url).port, entry.port)

      await fixture.service.disconnect(fixture.hostId)
      await assert.rejects(fetch(entry.href), /fetch failed|ECONNREFUSED/u)
    } finally {
      await fixture.close()
    }
  })

  it('refuses a remote answer without a launch token', async () => {
    const fixture = await hostServiceFixture({ webUrl: { path: '/?token=' } })
    try {
      await fixture.service.connect(fixture.hostId)
      await assert.rejects(fixture.service.webUrl(fixture.hostId), /unexpected response shape/u)
    } finally {
      await fixture.close()
    }
  })

  it('maps an unpublished launch link to a localized refusal', async () => {
    const fixture = await hostServiceFixture({
      webUrlError: { code: 'web/launch-url-unavailable', message: 'no launch link' },
    })
    try {
      await fixture.service.connect(fixture.hostId)
      await assert.rejects(
        fixture.service.webUrl(fixture.hostId),
        (error: unknown) => {
          const failure = error as { code?: string; ui?: { key?: string } }
          return failure.code === 'web/launch-url-unavailable'
            && failure.ui?.key === 'error.webLaunchUnavailable'
        },
      )
    } finally {
      await fixture.close()
    }
  })
})
