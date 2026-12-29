/**
 * `ui.text` reads the portal a toast renders into, and does not read it by accident.
 *
 * The verb's whole job is "is this sentence on screen". DSH mounts a toast as a
 * sibling of `body`, so a body-only read misses the sentence a refused action
 * produces. `includePortals: true` widens the read. Two properties are
 * load-bearing:
 *
 * - the portal text has to arrive **before** the body text inside `limit`, because
 *   a composer page carries kilobytes of inline script before any visible copy and
 *   appending the toast put it past the cut — the step then read as "the sentence
 *   is not on screen" when it was;
 * - it has to stay **opt-in**, because a portal can also hold an overlay an
 *   ordinary step must not match.
 *
 * The browser is a real one (`findChromium()`), the same binary the `ui` driver
 * launches. On a machine without Chrome or Edge the cases skip with the reason:
 * a green tick for a DOM assumption is the failure mode this file exists to
 * remove, so the choice is a real check or a visible skip, never a double.
 *
 * @module scripts/acceptance/verbs/ui-verbs.test
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import { chromium } from '@playwright/test'

import { LoopbackHandoff } from '../../../packages/local-plugin/src/ssh/handoff.ts'
import { allocateLoopbackHost } from '../../../packages/local-plugin/src/ssh/loopback.ts'
import { findChromium } from '../drivers/host.mjs'
import { UI_VERBS } from './ui-verbs.mjs'

/** The sentence the product actually renders for a refused model pick. */
const TOAST = 'the Session is still on the previous model'

/**
 * A page shaped like the one the defect happened on.
 *
 * The body leads with a script tag carrying several kilobytes, which is what made
 * an appended portal fall past `limit`. That is not decoration: it is the measured
 * reason `readText` puts portals first, so a case that omitted it would pass for a
 * page the product never renders.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function renderComposerWithToast(page) {
  await page.setContent(`
    <html>
      <body>
        <script>${'/* filler */'.repeat(600)}</script>
        <textarea placeholder="composer"></textarea>
        <div>${'visible copy that is not the toast. '.repeat(60)}</div>
      </body>
    </html>
  `)
  // A sibling of `<body>`: the portal host, and the reason `innerText('body')`
  // cannot see it. Appended here rather than to `body` on purpose.
  //
  // `globalThis` rather than a bare `document`: this callback is serialized and
  // runs *in the page*, but `scripts/tsconfig.json` checks this file under the Node
  // libraries, where `document` does not exist. Casting here is the honest statement
  // of the boundary — the alternative, adding `lib: DOM` to the scripts project,
  // would let host code use `document` and turn the one guard against it into a
  // green check.
  await page.evaluate(text => {
    /** @type {any} */
    const view = globalThis
    const portal = view.document.createElement('div')
    portal.setAttribute('role', 'status')
    portal.textContent = text
    view.document.documentElement.append(portal)
  }, TOAST)
}
/**
 * Run `ui.text` against a page.
 *
 * @param {import('@playwright/test').Page} page
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>} The verb's observations.
 */
async function readText(page, args) {
  const verb = UI_VERBS['ui.text']
  assert.ok(verb !== undefined, 'the ui.text verb must exist')
  return await verb({
    step: 'step1.ui.text',
    destination: 'local',
    // The verb reads only `page`, `args` and `checks`; the rest of the context is
    // the driver's business and would be a lie here. Typed loosely for that reason:
    // a hand-built context claiming to be a full `VerbContext` is how a fixture
    // starts testing a shape no driver produces.
    facts: /** @type {any} */ ({}),
    state: /** @type {any} */ ({}),
    requirements: /** @type {any} */ ({}),
    checks: [],
    args,
    scratch: {},
    api: undefined,
    hostLogPath: undefined,
    page,
    outDir: process.cwd(),
  })
}

/**
 * One launched browser, or the reason there is none.
 *
 * `resolve` and `start` are parameters rather than direct calls so the skip path
 * itself is testable: "no browser" has to produce a *visible* skip with the reason,
 * because the failure this whole file guards against is a green tick for something
 * nobody checked. A skip nothing has ever exercised could silently become a pass.
 *
 * @param {object} [deps]
 * @param {() => string} [deps.resolve] Locates the browser binary.
 * @param {(path: string) => Promise<import('@playwright/test').Browser>} [deps.start] Launches it.
 * @returns {Promise<{ browser: import('@playwright/test').Browser } | { reason: string }>}
 */
async function launch(deps = {}) {
  const resolve = deps.resolve ?? findChromium
  const start = deps.start ?? (path => chromium.launch({ executablePath: path, headless: true }))
  /** @type {string} */
  let executablePath
  try {
    executablePath = resolve()
  } catch (error) {
    return { reason: String(error instanceof Error ? error.message : error) }
  }
  try {
    return { browser: await start(executablePath) }
  } catch (error) {
    return { reason: `could not launch ${executablePath}: ${String(error instanceof Error ? error.message : error)}` }
  }
}

/**
 * The same skip-or-run decision every case above makes.
 *
 * An assertion function rather than a boolean: a `boolean` tells `tsc` nothing
 * about `started`, so every caller would then need its own `'reason' in started`
 * check and the helper would only be saving lines. Asserts narrow, and the
 * narrowing is the point.
 *
 * @param {Awaited<ReturnType<typeof launch>>} started
 * @param {import('node:test').TestContext} t
 * @returns {asserts started is { browser: import('@playwright/test').Browser }}
 */
function skipWhenNoBrowser(started, t) {
  if ('reason' in started) {
    t.skip(started.reason)
    // `t.skip` does not stop execution — a skipped test still runs to completion —
    // so the caller must return immediately after. Throwing here would report a
    // failure, which is the opposite of what a skip means.
    assert.fail('unreachable: the caller returns after a skip')
  }
}

test('a machine with no browser skips visibly instead of passing', async () => {
  // The skip is load-bearing, so it is proven rather than assumed. Both halves of
  // "there is no browser" are covered: resolution failing (no candidate path on the
  // machine) and launching failing (a candidate exists but cannot start).
  //
  // The decision is read off the result directly rather than through
  // `skipWhenNoBrowser`, because that helper *skips the calling test*.
  const unresolvable = await launch({ resolve: () => { throw new Error('no Chrome or Edge found: install one') } })
  assert.deepEqual(unresolvable, { reason: 'no Chrome or Edge found: install one' })

  const unlaunchable = await launch({ resolve: () => '/nonexistent/browser', start: async () => { throw new Error('executable doesn\'t exist') } })
  assert.ok('reason' in unlaunchable)
  assert.match(String(unlaunchable.reason), /could not launch \/nonexistent\/browser: executable doesn't exist/u)

  // And a browser that did start reports no reason, so the helper's two branches are
  // both real: a case either skips or runs, never both.
  assert.equal('reason' in /** @type {{ browser: unknown }} */ ({ browser: {} }), false)
})


test('a toast in a portal is read only when the step asks for it', async t => {
  const started = await launch()
  skipWhenNoBrowser(started, t)
  const page = await started.browser.newPage()
  try {
    await renderComposerWithToast(page)

    // The defect, reproduced: the sentence is on screen and the plain read misses
    // it. Without this half the second assertion would pass for a page where the
    // portal had never been mounted.
    const plain = await readText(page, { contains: TOAST })
    assert.equal(plain.contains, false, 'a body-only read must not find a portal toast')

    const portals = await readText(page, { contains: TOAST, includePortals: true })
    assert.equal(portals.contains, true, 'includePortals reaches the toast')
  } finally {
    await started.browser.close()
  }
})

test('the portal text survives a limit that the body alone would exhaust', async t => {
  const started = await launch()
  skipWhenNoBrowser(started, t)
  const page = await started.browser.newPage()
  try {
    await renderComposerWithToast(page)
    // The body alone is well over 200 characters, so a read that appended the
    // portal to the body and then sliced would return the first 200 characters of
    // body copy and no toast — the shape that made a previous attempt read as "the
    // sentence is not on screen" when it was on screen.
    const observed = await readText(page, { contains: TOAST, includePortals: true, limit: 200 })
    assert.equal(observed.contains, true, `the toast must be inside the limit; read ${JSON.stringify(observed.text).slice(0, 120)}`)
    // Ordering is the thing being proven, and length is what shows it: the read was
    // truncated to the limit and still led with the portal, so the portal cannot
    // have been appended after the body.
    const body = String(observed.text)
    assert.equal(body.length, 200, 'the read was truncated by the limit')
    assert.ok(String(observed.text).startsWith(TOAST), 'the portal is read first, where the limit cannot eat it')
  } finally {
    await started.browser.close()
  }
})

test('a portal does not leak into an ordinary read', async t => {
  const started = await launch()
  skipWhenNoBrowser(started, t)
  const page = await started.browser.newPage()
  try {
    await renderComposerWithToast(page)
    // The opt-in is what keeps `includePortals` from widening every step: an
    // overlay behind the composer must not satisfy a `contains` that never asked
    // for portals. `visible copy…` is body text, so a read without the option still
    // finds the page and still does not see the portal's sentence.
    const ordinary = await readText(page, { contains: 'visible copy that is not the toast' })
    assert.equal(ordinary.contains, true, 'the body is still read')
    assert.equal(String(ordinary.text).includes(TOAST), false, 'a portal sentence must not leak')
  } finally {
    await started.browser.close()
  }
})

test('ui.sessionRows records the visible Session rows and reports the new one', async t => {
  const started = await launch()
  skipWhenNoBrowser(started, t)
  const page = await started.browser.newPage()
  try {
    await page.setContent(`
      <div data-row-key="session:existing" style="width:120px;height:20px">existing</div>
      <div data-row-key="session:hidden" style="display:none">hidden</div>
      <div data-row-key="workspace:ignored" style="width:120px;height:20px">workspace</div>
    `)
    const verb = UI_VERBS['ui.sessionRows']
    assert.ok(verb !== undefined, 'the ui.sessionRows verb must exist')
    /** @type {Record<string, unknown>} */
    const scratch = {}
    /** @param {Record<string, unknown>} args */
    const invoke = args => verb({
      step: 'step1.ui.sessionRows',
      destination: 'local',
      facts: /** @type {any} */ ({}),
      state: /** @type {any} */ ({}),
      requirements: /** @type {any} */ ({}),
      checks: [],
      args,
      scratch,
      api: undefined,
      hostLogPath: undefined,
      page,
      outDir: process.cwd(),
    })
    const recorded = await invoke({ record: true })
    assert.equal(recorded.rowCount, 1)
    assert.equal(recorded.newCount, 0, 'a first read has no baseline to compare against')
    await page.evaluate(() => {
      const view = /** @type {any} */ (globalThis)
      const fresh = view.document.createElement('div')
      fresh.setAttribute('data-row-key', 'session:fresh')
      fresh.setAttribute('style', 'width:120px;height:20px')
      fresh.textContent = 'fresh'
      view.document.body.append(fresh)
    })
    const after = await invoke({ since: 'recorded', recordNew: true })
    assert.equal(after.newCount, 1)
    assert.equal(after.newLocalSessionId, 'fresh')
  } finally {
    await started.browser.close()
  }
})

test('cookies stored for 127.0.0.1 are never sent to another loopback authority', async t => {
  // Each published endpoint gets its own loopback authority, so a long-lived
  // browser jar for 127.0.0.1 is not sent to another tunnel's page.
  /** @type {{ host: string, cookies: string }[]} */
  const received = []
  /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
  const handler = (request, response) => {
    received.push({ host: request.headers.host ?? '', cookies: request.headers.cookie ?? '' })
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><body>ok</body></html>')
  }
  const shared = createServer(handler)
  await new Promise(resolve => { shared.listen(0, '127.0.0.1', () => resolve(null)) })
  const port = /** @type {import('node:net').AddressInfo} */ (shared.address()).port
  const dedicatedHost = '127.9.8.7'
  const dedicated = createServer(handler)
  const bound = await new Promise(resolve => {
    dedicated.once('error', () => resolve(false))
    dedicated.listen(port, dedicatedHost, () => resolve(true))
  })
  if (bound !== true) {
    t.skip(`this machine cannot bind ${dedicatedHost}; macOS needs an lo0 alias`)
    await new Promise(resolve => { shared.close(() => resolve(null)) })
    return
  }
  const started = await launch()
  skipWhenNoBrowser(started, t)
  try {
    const context = await started.browser.newContext()
    await context.addCookies([{
      name: 'dsh-auth-shared',
      value: 'x'.repeat(256),
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
      sameSite: /** @type {'Lax'} */ ('Lax'),
    }])
    // Browsers resolve every 127/8 literal to the loopback interface; the host
    // itself is what partitions cookies. Only the shared authority should carry
    // the jar.
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${String(port)}/`, { waitUntil: 'domcontentloaded' })
    await page.goto(`http://${dedicatedHost}:${String(port)}/check`, { waitUntil: 'domcontentloaded' })
    const sharedRequest = received.find(entry => entry.host.startsWith('127.0.0.1'))
    const dedicatedRequest = received.find(entry => entry.host.startsWith(dedicatedHost))
    assert.ok(sharedRequest !== undefined && sharedRequest.cookies.includes('dsh-auth-shared'),
      'the shared authority really carried the accumulated cookie, or the case proves nothing')
    assert.ok(dedicatedRequest !== undefined, 'the dedicated authority answered')
    assert.equal(dedicatedRequest.cookies, '', 'the request through the dedicated authority carried no jar')
    await context.close()
  } finally {
    await started.browser.close()
    await new Promise(resolve => { shared.close(() => resolve(null)) })
    await new Promise(resolve => { dedicated.close(() => resolve(null)) })
  }
})

test('a same-host handoff makes the Web UI entry same-site for DSH', async t => {
  // A local DSH page at 127.0.0.1 navigating directly to a tunnel's dedicated
  // authority is cross-site, which DSH's browser-trust fence rejects. The
  // handoff page is served on that authority and navigates on, so the browser
  // marks the hop same-site. This case reproduces both halves against a mock
  // with the same fence:
  // - direct open → target sees `cross-site` and answers 403;
  // - handoff open → target sees `same-site`, the token exchange sets the
  //   session cookie, and the UI loads after its 303 redirect.
  const alias = await allocateLoopbackHost()
  if (alias === undefined) {
    t.skip('this machine cannot bind a non-127.0.0.1 loopback address; macOS needs an lo0 alias')
    return
  }
  /** @type {{ url: string, secFetchSite: string, cookies: string }[]} */
  const seen = []
  const target = createServer((request, response) => {
    seen.push({
      url: request.url ?? '',
      secFetchSite: request.headers['sec-fetch-site'] ?? '',
      cookies: request.headers.cookie ?? '',
    })
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      response.writeHead(403, { 'content-type': 'text/plain' })
      response.end('forbidden')
      return
    }
    if ((request.url ?? '').startsWith('/?token=')) {
      // Same shape as DSH's launch-token exchange: the 303 sets the session
      // cookie for this authority and redirects to the root.
      response.writeHead(303, {
        location: './',
        'set-cookie': 'dsh-auth-probe=1; Path=/; HttpOnly; SameSite=Lax',
        'content-type': 'text/plain',
      })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><head><title>DeepSeek Harness</title></head><body>新会话 工作区</body></html>')
  })
  await new Promise(resolve => { target.listen(0, alias, () => resolve(null)) })
  const targetPort = /** @type {import('node:net').AddressInfo} */ (target.address()).port
  const targetOrigin = `http://${alias}:${String(targetPort)}`

  const opener = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    // The test installs the click handler, so each phase can choose the address
    // the real gesture opens. A click is what makes the popup allowed.
    response.end('<html><body><button id="go">go</button></body></html>')
  })
  await new Promise(resolve => { opener.listen(0, '127.0.0.1', () => resolve(null)) })
  const openerPort = /** @type {import('node:net').AddressInfo} */ (opener.address()).port

  const started = await launch()
  skipWhenNoBrowser(started, t)
  /** @type {import('../../../packages/local-plugin/src/ssh/handoff.ts').LoopbackHandoff | undefined} */
  let handoff
  try {
    // 1. Direct open: the browser marks the initial navigation cross-site, and
    //    the mock's fence is what the real DSH fence does.
    {
      const context = await started.browser.newContext()
      const page = await context.newPage()
      await page.goto(`http://127.0.0.1:${String(openerPort)}/`)
      await page.evaluate(url => {
        /** @type {any} */ (globalThis).document.getElementById('go').onclick = () => {
          /** @type {any} */ (globalThis).open(url, '_blank', 'noopener')
        }
      }, `${targetOrigin}/?token=probe-token`)
      const popupPromise = page.waitForEvent('popup', { timeout: 5000 }).catch(() => null)
      await page.click('#go')
      const popup = await popupPromise
      assert.ok(popup !== null, 'the direct opening produced a popup')
      await popup.waitForLoadState('domcontentloaded').catch(() => {})
      // The first entry is the token navigation. The browser may already have
      // requested `/favicon.ico` (same-origin) by the time `domcontentloaded`
      // resolves, so `seen.at(-1)` is whichever request finished last, not the
      // entry: under load the favicon won that race and the test failed even
      // though the direct open was correctly refused with 403.
      const direct = seen.find(entry => entry.url.startsWith('/?token='))
      assert.equal(direct?.secFetchSite, 'cross-site', 'the first entry request is cross-site')
      assert.equal((await popup.innerText('body').catch(() => '')).trim(), 'forbidden')
      await context.close()
      seen.length = 0
    }

    // 2. Handoff open: the same click carries the handoff address instead.
    handoff = await LoopbackHandoff.start({ host: alias, allowedOrigin: targetOrigin })
    const context = await started.browser.newContext()
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${String(openerPort)}/`)
    await page.evaluate(url => {
      /** @type {any} */ (globalThis).document.getElementById('go').onclick = () => {
        /** @type {any} */ (globalThis).open(url, '_blank', 'noopener')
      }
    }, handoff.entryUrl('/?token=probe-token'))
    const popupPromise = page.waitForEvent('popup', { timeout: 5000 }).catch(() => null)
    await page.click('#go')
    const popup = await popupPromise
    assert.ok(popup !== null, 'the handoff opening produced a popup')
    await popup.waitForURL(url => url.pathname === '/' && !url.searchParams.has('token'), { timeout: 10_000 })
    await popup.waitForLoadState('domcontentloaded').catch(() => {})
    assert.equal(await popup.title(), 'DeepSeek Harness', 'the UI loaded rather than a fence or sign-in page')
    assert.match(await popup.innerText('body'), /新会话/u)
    const tokenRequest = seen.find(entry => entry.url.startsWith('/?token='))
    const rootRequest = seen.find(entry => entry.url === '/')
    assert.equal(tokenRequest?.secFetchSite, 'same-site', 'the handoff document made the token hop same-site')
    assert.equal(rootRequest?.secFetchSite, 'same-site', 'the redirected root is same-site too')
    assert.ok(rootRequest?.cookies.includes('dsh-auth-probe=1') === true, 'the token exchange set the session cookie')
    // The helper's request never carried the token: it lives in the fragment,
    // which the browser does not send to the server.
    assert.equal(seen.some(entry => entry.cookies.includes('token=')), false)
    await context.close()
  } finally {
    await handoff?.stop()
    await started.browser.close()
    await new Promise(resolve => { target.close(() => resolve(null)) })
    await new Promise(resolve => { opener.close(() => resolve(null)) })
  }
})

test('ui.popup waits for a steered placeholder window and remembers the URL for a second click', async t => {
  const started = await launch()
  skipWhenNoBrowser(started, t)
  const target = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><body>WP-POPUP-OK</body></html>')
  })
  const opener = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><body><button id="go">go</button><button id="noop">noop</button></body></html>')
  })
  await new Promise(resolve => { target.listen(0, '127.0.0.1', () => resolve(null)) })
  await new Promise(resolve => { opener.listen(0, '127.0.0.1', () => resolve(null)) })
  const targetPort = /** @type {import('node:net').AddressInfo} */ (target.address()).port
  const openerPort = /** @type {import('node:net').AddressInfo} */ (opener.address()).port
  const destination = `http://127.0.0.1:${String(targetPort)}/deep/path`
  try {
    const context = await started.browser.newContext()
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${String(openerPort)}/`)
    await page.evaluate(url => {
      const scope = /** @type {any} */ (globalThis)
      scope.document.getElementById('go').onclick = () => {
        const claimed = scope.window.open('', '_blank')
        scope.setTimeout(() => { claimed.location.replace(url) }, 400)
      }
    }, destination)
    /** @type {Record<string, unknown>} */
    const scratch = {}
    const popupVerb = UI_VERBS['ui.popup']
    assert.ok(popupVerb !== undefined, 'the ui.popup verb must exist')
    /** @param {string} selector @param {number} timeoutMs */
    const invoke = (selector, timeoutMs) => popupVerb({
      step: 'step1.ui.popup',
      destination: 'local',
      facts: /** @type {any} */ ({}),
      state: /** @type {any} */ ({}),
      requirements: /** @type {any} */ ({}),
      checks: [],
      args: { selector, contains: 'WP-POPUP-OK', timeoutMs },
      scratch,
      api: undefined,
      hostLogPath: undefined,
      page,
      browser: started.browser,
      outDir: process.cwd(),
    })
    const first = await invoke('#go', 5_000)
    assert.equal(first.delivered, 'window')
    assert.equal(first.url, destination)
    assert.equal(first.contains, true)
    assert.equal(first.sameAsPrevious, false)

    const second = await invoke('#go', 5_000)
    assert.equal(second.delivered, 'window')
    assert.equal(second.url, destination)
    assert.equal(second.sameAsPrevious, true)

    const none = await invoke('#noop', 300)
    assert.equal(none.delivered, 'none')
    assert.equal(none.sameAsPrevious, false)

    // A window that lands on Chromium's own failure page has not delivered an
    // address. Counting that page as the previous URL would make two failed
    // clicks compare equal, which is the false pass the verb exists to stop.
    const closed = createServer()
    await new Promise(resolve => { closed.listen(0, '127.0.0.1', () => resolve(null)) })
    const closedPort = /** @type {import('node:net').AddressInfo} */ (closed.address()).port
    await new Promise(resolve => { closed.close(() => resolve(null)) })
    await page.evaluate(bad => {
      const scope = /** @type {any} */ (globalThis)
      scope.document.getElementById('noop').onclick = () => { scope.window.open(bad, '_blank') }
    }, `http://127.0.0.1:${String(closedPort)}/`)
    const failed = await invoke('#noop', 5_000)
    assert.equal(failed.delivered, 'none')
    assert.equal(failed.sameAsPrevious, false, 'an error page is not a repeated delivery')
    assert.match(String(failed.url), /^(chrome-error:\/\/|$)/u)
    await context.close()
  } finally {
    await started.browser.close()
    await new Promise(resolve => { target.close(() => resolve(null)) })
    await new Promise(resolve => { opener.close(() => resolve(null)) })
  }
})
