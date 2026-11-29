/**
 * Connect to the running DSH Desktop app and read its composer.
 *
 * The desktop carrier differs from `dsh web` in one way that matters here: a picked
 * non-image file becomes an `@<path>` reference instead of an upload, because the
 * preload exposes `__DSH_HOST_PATHS__.pathFor(file)` and the composer prefers a path
 * when that bridge answers. That bridge only answers for a **real** file the OS
 * handed to the app, so a synthetic `File` (`setInputFiles`) yields no path and takes
 * the upload branch — which means the desktop half cannot be driven from Node at all;
 * the native dialog is part of the check.
 *
 * What this module does provide is the other half: read what the composer actually
 * holds, and hand back a page for the harness. The pick itself is done by a person
 * or by the desktop-automation tools, and the assertion is made afterwards.
 *
 * @module scripts/acceptance/desktop
 */
import { chromium } from '@playwright/test'

/** Where the app's DevTools endpoint listens when it is launched with the flag. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222'

/**
 * A connected desktop app.
 *
 * @typedef {object} DesktopApp
 * @property {import('@playwright/test').Browser} browser
 * @property {import('@playwright/test').Page} page
 * @property {string} url
 * @property {() => Promise<void>} close
 */

/**
 * Wait for the app's DevTools endpoint, then attach to its window.
 *
 * A desktop app is not something a test can boot: it is already running, or the
 * operator is still starting it. Retrying until a deadline is what makes "restart it
 * with the flag and tell me" a workable instruction rather than a race.
 *
 * @param {{ endpoint?: string, timeoutMs?: number, pollMs?: number }} [options]
 * @returns {Promise<DesktopApp>} The attached app.
 */
export async function connectDesktop(options = {}) {
  const endpoint = options.endpoint ?? process.env.DSH_WAYPOINT_DESKTOP_ENDPOINT ?? DEFAULT_ENDPOINT
  const timeoutMs = options.timeoutMs ?? 90_000
  const pollMs = options.pollMs ?? 1_000
  const deadline = Date.now() + timeoutMs
  /** @type {string} */
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const browser = await chromium.connectOverCDP(endpoint)
      const page = pickWindow(browser)
      if (page === undefined) {
        await browser.close().catch(() => {})
        lastError = 'connected, but the app has no window yet'
      } else {
        return {
          browser,
          page,
          url: page.url(),
          // `close` on a CDP connection detaches; it does not quit the app. Saying so
          // matters because the caller is about to drive somebody's running editor.
          close: async () => { await browser.close().catch(() => {}) },
        }
      }
    } catch (error) {
      lastError = String(error).slice(0, 200)
    }
    await new Promise(done => setTimeout(done, pollMs))
  }
  throw new Error(
    `no DSH Desktop window answered at ${endpoint} within ${String(timeoutMs)}ms (${lastError || 'no error'}).`
    + ' Start it with --remote-debugging-port=9222.',
  )
}

/**
 * The app's own window, not a DevTools page or a blank tab.
 *
 * @param {import('@playwright/test').Browser} browser
 * @returns {import('@playwright/test').Page | undefined}
 */
function pickWindow(browser) {
  const pages = browser.contexts().flatMap(context => context.pages())
  const usable = pages.filter(page => {
    const url = page.url()
    return url.startsWith('http') || url.startsWith('dsh-app:') || url.startsWith('file:')
  })
  return usable.find(page => /dsh|harness/i.test(page.url())) ?? usable[0]
}

/**
 * What the composer currently holds.
 *
 * Returns the raw text plus the two facts the desktop check needs: does it look like
 * an `@` reference, and does any chip/attachment name appear instead. A reference
 * means the preload bridge answered (desktop behaviour); a chip means it did not and
 * the composer took the upload branch (web behaviour).
 *
 * @param {import('@playwright/test').Page} page
 * @param {{ basename?: string }} [options]
 * @returns {Promise<{ text: string, reference: boolean, chip: boolean, pathSegments: string[] }>}
 */
export async function readComposer(page, options = {}) {
  const text = await page.locator('textarea, [contenteditable="true"]').first().innerText().catch(() => '')
  const name = options.basename ?? ''
  // A reference is `@` followed by a path, optionally wrapped by the composer.
  const pathSegments = [...text.matchAll(/@([^\s@]+)/gu)].map(match => match[1] ?? '')
  const reference = pathSegments.length > 0 && (name === '' || pathSegments.some(segment => segment.includes(name)))
  const chip = name !== '' && !reference && text.includes(name)
  return { text, reference, chip, pathSegments }
}
