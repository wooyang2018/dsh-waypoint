/**
 * Put a page on a started DSH host, whichever carrier that host speaks.
 *
 * The acceptance harness had one host driver and one way to reach it: boot
 * `dsh web`, launch Chrome, navigate to the tokenized URL. That coupling is why
 * the desktop shell was never covered — `run.mjs` read `page` off the web host,
 * so "which driver" and "which carrier renders the page" were the same question,
 * and answering it differently meant rewriting the host lifecycle.
 *
 * This module keeps the lifecycle where it is and parameterizes the last step.
 * `web` is the existing path, unchanged. `desktop` attaches to a real Electron
 * window over the DevTools protocol, which is the only way to drive a shell whose
 * capabilities differ from a browser's — see `docs/contributing/adapting-to-dsh-releases.md` §7
 * for the table and why it matters.
 *
 * Both carriers hand back the same shape, so every `ui.*` verb works on either
 * without knowing which one it got. That property is the point: a verb asserts a
 * user-visible fact, and the carrier decides whether the fact is achievable.
 *
 * @module scripts/acceptance/drivers/page
 */
import { chromium } from '@playwright/test'
import { connectDesktop, DEFAULT_ENDPOINT } from '../desktop.mjs'
import { findChromium } from './host.mjs'

/**
 * @typedef {import('@playwright/test').Browser} Browser
 * @typedef {import('@playwright/test').Page} Page
 */

/**
 * The carriers a host page can be rendered in.
 *
 * @typedef {'web' | 'desktop'} CarrierKind
 */

/**
 * One attached page plus the teardown for whatever it is attached to.
 *
 * @typedef {object} AttachedPage
 * @property {Page} page Authenticated page on the host under test.
 * @property {Browser} browser The Playwright handle, for `close`.
 * @property {CarrierKind} carrier Which host rendered it.
 * @property {string} url What the page was opened at (blank for desktop).
 * @property {{ kind: string, text: string }[]} consoleMessages What the page
 *   reported about itself: `console.error`, `console.warning`, `pageerror` and
 *   `requestfailed`, in arrival order. Bounded by the driver. A client-side throw
 *   leaves no trace in the DOM and no line in either side's log, so this is the
 *   only place a rejected submit shows up.
 * @property {() => Promise<void>} close Detach. For a desktop carrier this
 *   leaves the application running: the driver that started it owns its life.
 */

/**
 * Collect what a page says about itself.
 *
 * The harness read only the DOM, so a client-side exception was invisible: the
 * attachment defect turned out to be a `throw` inside DSH's own `sendSession`,
 * raised before any request left the browser and logged nowhere the runner
 * looked. Both sides were then reported as silent, which was true of the two logs
 * being read and false of the run.
 *
 * One implementation for both carriers, because the two hosts fail differently and
 * a second copy would drift into reporting only one of them.
 *
 * @param {Page} page - page to watch.
 * @returns {{ kind: string, text: string }[]} The collected messages, live.
 */
function collectPageMessages(page) {
  /** @type {{ kind: string, text: string }[]} */
  const messages = []
  // Bounded: a busy page can log thousands of lines, and an unbounded array turns a
  // diagnostic into a memory leak across a long scenario.
  const LIMIT = 300
  /** @param {string} kind @param {string} text */
  const record = (kind, text) => {
    if (messages.length >= LIMIT) return
    messages.push({ kind, text: text.slice(0, 600) })
  }
  page.on('console', message => {
    // `error`/`warning` only: a scenario does not care about the page's debug
    // chatter, and these two are the levels a failure hides in.
    const type = message.type()
    if (type !== 'error' && type !== 'warning') return
    record(`console.${type}`, message.text())
  })
  page.on('pageerror', error => record('pageerror', String(error?.stack ?? error)))
  // A request that never completes is how a rejected upload looks from here; the
  // response status alone would not say the browser gave up on it.
  page.on('requestfailed', request => {
    record('requestfailed', `${request.method()} ${request.url()} — ${request.failure()?.errorText ?? 'unknown'}`)
  })
  return messages
}

/**
 * Attach a page to a host that is already up.
 *
 * @param {CarrierKind} carrier - which host renders the page.
 * @param {object} options - carrier-specific facts.
 * @param {string} [options.url] Tokenized Web UI URL; required for `web`.
 * @param {string} [options.endpoint] DevTools endpoint; defaults for `desktop`.
 * @param {number} [options.timeoutMs] How long the desktop window may take.
 * @returns {Promise<AttachedPage>} The attached page.
 */
export async function connectPage(carrier, options = {}) {
  if (carrier === 'desktop') {
    const app = await connectDesktop({
      endpoint: options.endpoint ?? process.env.DSH_WAYPOINT_DESKTOP_ENDPOINT ?? DEFAULT_ENDPOINT,
      timeoutMs: options.timeoutMs ?? 120_000,
    })
    return {
      page: app.page,
      browser: app.browser,
      carrier,
      url: app.url,
      consoleMessages: collectPageMessages(app.page),
      // `close` on a CDP connection detaches from the app; it does not quit it.
      close: app.close,
    }
  }
  if (carrier !== 'web') throw new Error(`connectPage: unknown carrier ${JSON.stringify(carrier)}`)
  const url = options.url
  if (typeof url !== 'string' || url === '') throw new Error('connectPage: the web carrier needs a URL')
  const browser = await chromium.launch({ executablePath: findChromium(), headless: true })
  // Clipboard APIs are how `ui.clipboard` reads what a menu action copied, and a
  // stock context denies the read. The grant is best-effort on purpose: a carrier
  // that cannot grant it should fail the step that needs the clipboard, not the
  // run that boots, so every other `ui` scenario keeps working there.
  const context = await browser.newContext()
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {})
  const page = await context.newPage()
  const consoleMessages = collectPageMessages(page)
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  return {
    page,
    browser,
    carrier,
    url,
    consoleMessages,
    close: async () => { await browser.close().catch(() => {}) },
  }
}

/**
 * Whether this carrier's page is served by the DSH desktop shell.
 *
 * A scenario uses this to decide whether a verb's expectation is reachable at
 * all: the shell refuses every `window.open`, so a step that expects a popup can
 * only pass on `web`, and a step that expects an external hand-off can only pass
 * on `desktop`. Asserting the carrier rather than sniffing the page keeps the
 * decision visible in the scenario, where a reader can argue with it.
 *
 * @param {string | undefined} carrier - the run's carrier.
 * @returns {boolean}
 */
export function isDesktopCarrier(carrier) {
  return carrier === 'desktop'
}
