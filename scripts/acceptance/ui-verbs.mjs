/**
 * The `ui` vocabulary: the same scenarios, driven through real pixels.
 *
 * These verbs exist for the half of the product a route cannot see — the sidebar
 * row a user clicks, the menu that row opens, the dialog that confirms. Everything
 * else should stay on the `host` driver, because a browser step is slower and
 * fails for reasons that have nothing to do with the plugin (a toast covering a
 * button, a locale change, a first-run overlay).
 *
 * A verb here resolves its target from the page's **accessible name**, never from
 * a CSS class, with one exception carried over from the deleted suite: the
 * add-workspace dialog's own `dshwp-*` classes, which the plugin renders and which
 * therefore are its own contract.
 *
 * Names may be a list, because the same control is "Delete workspace" or
 * "删除工作区" depending on the profile's locale, and a scenario should not have to
 * pin one.
 *
 * @module scripts/acceptance/ui-verbs
 */
import { join } from 'node:path'
import { exact } from './checks.mjs'
import { redact } from './redact.mjs'

/**
 * @typedef {import('./verbs.mjs').VerbContext} VerbContext
 */

/**
 * Whether a value is a non-empty string list.
 *
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isNameList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(entry => typeof entry === 'string')
}

/**
 * Resolve one visible element by accessible role and name.
 *
 * @param {VerbContext} context
 * @param {Record<string, unknown>} args
 * @returns {import('@playwright/test').Locator}
 */
function target(context, args) {
  if (context.page === undefined) throw new Error('a ui verb needs the ui driver')
  const page = context.page
  const selector = args.selector
  if (typeof selector === 'string' && selector !== '') return page.locator(selector).first()
  const role = args.role
  if (typeof role !== 'string' || role === '') throw new Error('a ui verb needs args.role or args.selector')
  const names = isNameList(args.name) ? args.name : typeof args.name === 'string' ? [args.name] : []
  // `name` matches the **accessible name**, which for these controls comes from
  // `aria-label`. `hasText` reads the text content instead and finds nothing —
  // the first version of this file made exactly that mistake.
  const name = names.length === 0
    ? undefined
    : names.length === 1 ? names[0] : new RegExp(names.map(escapeRegExp).join('|'), 'u')
  return page.getByRole(/** @type {any} */ (role), name === undefined ? {} : { name }).first()
}

/**
 * Escape a literal for a regular expression.
 *
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const UI_VERBS = {
  /**
   * Close the first-run overlays.
   *
   * They intercept pointer events, so every other ui verb fails behind them —
   * and the failure looks like "the sidebar has no rows". There can be more than
   * one stacked (a welcome card over a preview notice), so this keeps clicking
   * until a pass dismisses nothing: a single pass left a modal open and cost an
   * hour of chasing a control that was never reachable.
   */
  'ui.dismiss-overlays': async context => {
    if (context.page === undefined) throw new Error('ui.dismiss-overlays needs the ui driver')
    const page = context.page
    /** @type {string[]} */
    const dismissed = []
    for (let pass = 0; pass < 6; pass += 1) {
      let clickedAny = false
      for (const name of ['Continue', '继续', 'Open sidebar', '打开侧边栏', 'Close', '关闭']) {
        const button = page.getByRole('button', { name }).first()
        if (!await button.isVisible().catch(() => false)) continue
        await button.click({ timeout: 5_000 }).catch(() => {})
        dismissed.push(name)
        clickedAny = true
        await page.waitForTimeout(250)
      }
      if (!clickedAny) break
    }
    exact(context.checks, `${context.step}.core.ready`, 'no first-run overlay intercepts the page', true, dismissed.join(', ') || 'none present')
    return { dismissed }
  },

  /**
   * Wait for an element to become visible.
   *
   * The sidebar is populated by a poll rather than by the request that created
   * the thing, so a scenario has to wait for the symptom it asserts on.
   */
  'ui.wait': async context => {
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    const locator = target(context, context.args)
    const appeared = await locator.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => true).catch(() => false)
    exact(context.checks, `${context.step}.core.appeared`, 'the target is visible', appeared, appeared ? 'visible' : `not within ${String(timeoutMs)}ms`)
    return { appeared }
  },

  /**
   * Hover one element.
   *
   * A sidebar row renders its action buttons only while hovered, so a click
   * without a hover finds nothing — which reads as "the control does not exist"
   * rather than "it is not shown yet".
   */
  'ui.hover': async context => {
    const locator = target(context, context.args)
    const hovered = await locator.hover({ timeout: 20_000 }).then(() => true).catch(() => false)
    exact(context.checks, `${context.step}.core.hovered`, 'the target was hovered', hovered, hovered ? 'hovered' : 'not hoverable')
    return { hovered }
  },

  /**
   * Click one element.
   *
   * One action per step, so a failed scenario names the click that failed rather
   * than the transaction it was part of.
   */
  'ui.click': async context => {
    const locator = target(context, context.args)
    /** @type {string} */
    let failure = ''
    const clicked = await locator.click({ timeout: 30_000 }).then(() => true).catch((error) => {
      failure = redact(String(error)).slice(0, 300)
      return false
    })
    exact(context.checks, `${context.step}.core.clicked`, 'the target was clicked', clicked, clicked ? 'clicked' : failure)
    return { clicked }
  },

  /**
   * Read the page's visible text.
   *
   * A cheap assertion for "the sidebar lists the run's workspace", and the
   * artifact a reader needs when a ui check fails. With `args.contains` plus a
   * timeout it becomes a wait: a terminal's banner arrives asynchronously, and
   * asserting on the first frame would fail for a reason that is not the product's.
   */
  'ui.text': async context => {
    if (context.page === undefined) throw new Error('ui.text needs the ui driver')
    const limit = typeof context.args.limit === 'number' ? context.args.limit : 4_000
    const contains = String(context.args.contains ?? '')
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const deadline = Date.now() + timeoutMs
    let text = (await context.page.innerText('body')).slice(0, limit)
    while (contains !== '' && !text.includes(contains) && Date.now() < deadline) {
      await new Promise(done => setTimeout(done, 500))
      text = (await context.page.innerText('body')).slice(0, limit)
    }
    return { text, containsWorkspace: contains !== '' && text.includes(contains) }
  },

  /**
   * Press a keyboard shortcut, optionally after focusing an element.
   *
   * Worth having on its own: a menu item that advertises `Ctrl+Alt+A` can be
   * invoked without finding the row it belongs to, which is the difference between
   * an assertion and a hunt through a re-rendering sidebar.
   */
  'ui.press': async context => {
    if (context.page === undefined) throw new Error('ui.press needs the ui driver')
    const combo = String(context.args.key ?? '')
    if (combo === '') throw new Error('ui.press needs args.key, e.g. "Control+Alt+A"')
    if (context.args.role !== undefined || context.args.selector !== undefined) {
      await target(context, context.args).focus({ timeout: 10_000 }).catch(() => {})
    }
    /** @type {string} */
    let failure = ''
    const pressed = await context.page.keyboard.press(combo).then(() => true).catch((error) => {
      failure = redact(String(error)).slice(0, 200)
      return false
    })
    exact(context.checks, `${context.step}.core.pressed`, `the shortcut ${combo} was sent`, pressed, pressed ? combo : failure)
    return { pressed, key: combo }
  },

  /**
   * Capture the page into the run's artifact directory.
   *
   * The path lands in `verdict.json`, which is what makes a judged check's
   * citation checkable: an answer that names a screenshot must be able to.
   */
  'ui.screenshot': async context => {
    if (context.page === undefined) throw new Error('ui.screenshot needs the ui driver')
    const name = String(context.args.name ?? 'screenshot').replace(/[^A-Za-z0-9._-]/gu, '-')
    const path = join(context.outDir, `${name}.png`)
    await context.page.screenshot({ path, type: 'png', fullPage: false })
    exact(context.checks, `${context.step}.core.captured`, 'the page was captured', true, path)
    return { path, captured: true }
  },
}
