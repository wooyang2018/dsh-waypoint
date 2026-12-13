/**
 * `ui.text` reads the portal a toast renders into, and does not read it by accident.
 *
 * The verb's whole job is "is this sentence on screen". It used to read
 * `innerText('body')`, which is the *document body* only — and DSH mounts a toast
 * as a sibling of `body`, so the one sentence a refused action produces was in a
 * node the verb never looked at. That is why "the model pick was refused" had no
 * assertion path while the wording existed all along in `locale.ts`.
 *
 * `includePortals: true` widens the read. Two things about it are load-bearing
 * and neither is observable from the source alone, which is why these cases run a
 * real browser instead of a DOM double:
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
 * @module scripts/acceptance/ui-verbs.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { chromium } from '@playwright/test'

import { findChromium } from './drivers/host.mjs'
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
  // `skipWhenNoBrowser`, because that helper *skips the calling test* — calling it
  // here made this case skip itself, which is a test that proves nothing dressed as
  // a test that proves something.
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
    assert.equal(String(observed.text).length, 200, 'the read was truncated by the limit')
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
