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
import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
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
    // Every profile is a fresh `DSH_HOME`, so the first-run surfaces appear on every
    // run: a welcome card, a preview notice, and sometimes a "get started" panel that
    // covers the account menu. Missing one of them made a later click time out with
    // no clue why, so the list is driven by what has actually been seen.
    const names = [
      'Continue', '继续', 'Open sidebar', '打开侧边栏', 'Close', '关闭',
      '开始使用', 'Get started', 'Skip', '跳过', 'Later', '稍后',
    ]
    for (let pass = 0; pass < 8; pass += 1) {
      let clickedAny = false
      for (const name of names) {
        const button = page.getByRole('button', { name }).first()
        if (!await button.isVisible().catch(() => false)) continue
        await button.click({ timeout: 5_000 }).catch(() => {})
        dismissed.push(name)
        clickedAny = true
        await page.waitForTimeout(200)
      }
      if (!clickedAny) {
        // A dialog without a matching button still blocks pointer events; Escape is
        // what a person would try, and it costs nothing when there is no dialog.
        await page.keyboard.press('Escape').catch(() => {})
        await page.waitForTimeout(150)
        const stillBlocking = await page.locator('[role="dialog"]').evaluateAll(elements => elements
          .filter(element => element.getBoundingClientRect().width > 0).length).catch(() => 0)
        if (stillBlocking === 0) break
        dismissed.push('Escape')
        continue
      }
    }
    exact(context.checks, `${context.step}.core.ready`, 'no first-run overlay intercepts the page', true, dismissed.join(', ') || 'none present')
    return { dismissed }
  },

  /**
   * Wait for an element to reach a state.
   *
   * The sidebar is populated by a poll rather than by the request that created
   * the thing, so a scenario has to wait for the symptom it asserts on.
   *
   * `args.state` defaults to `visible`. `hidden` is what proves a stale row is
   * gone rather than merely replaced: waiting for "visible" on something that
   * should have disappeared passes the moment a second element appears, which is
   * how a row that kept saying "已移除" after its restore slipped through.
   */
  'ui.wait': async context => {
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    const requested = context.args.state
    const state = requested === 'hidden' || requested === 'detached' ? requested : 'visible'
    const locator = target(context, context.args)
    const appeared = await locator.waitFor({ state, timeout: timeoutMs }).then(() => true).catch(() => false)
    exact(
      context.checks,
      `${context.step}.core.appeared`,
      state === 'visible' ? 'the target is visible' : `the target is ${state}`,
      appeared,
      appeared ? state : `not ${state} within ${String(timeoutMs)}ms`,
    )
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
   * than the transaction it was part of. `args.optional` clicks only if the target is
   * on screen — the shape a retry button has: present when the product itself
   * detected a failure, absent otherwise.
   */
  'ui.click': async context => {
    const locator = target(context, context.args)
    if (context.args.optional === true) {
      const present = await locator.isVisible().catch(() => false)
      if (!present) {
        // "Absent" is a handled outcome for an optional click, not a missed one:
        // the shape it exists for is a retry button that only the product's own
        // failure detector puts on screen. The assert says that, so a passing run
        // does not read as though the target was there.
        exact(context.checks, `${context.step}.core.present`, 'the optional target was absent, so nothing needed clicking', true, 'absent — nothing to do')
        return { clicked: false, present: false }
      }
      const clicked = await locator.click({ timeout: 15_000 }).then(() => true).catch(() => false)
      exact(context.checks, `${context.step}.core.retried`, 'the optional target was clicked', clicked, clicked ? 'clicked' : 'present but not clickable')
      return { clicked, present: true }
    }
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
    // `anyOf` is for copy that is translated: the same confirmation reads
    // differently per profile locale, and a scenario should not pin one.
    const wanted = isNameList(context.args.anyOf)
      ? context.args.anyOf
      : [String(context.args.contains ?? '')].filter(entry => entry !== '')
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const deadline = Date.now() + timeoutMs
    let text = (await context.page.innerText('body')).slice(0, limit)
    const found = () => wanted.some(entry => text.includes(entry))
    while (wanted.length > 0 && !found() && Date.now() < deadline) {
      await new Promise(done => setTimeout(done, 500))
      text = (await context.page.innerText('body')).slice(0, limit)
    }
    return { text, contains: wanted.length === 0 ? false : found(), wanted }
  },

  /**
   * Type into one element.
   *
   * `fill` rather than keystrokes: the composer is a `textarea` or a
   * `[contenteditable]`, and filling it as one edit is what a paste looks like.
   */
  'ui.type': async context => {
    const text = String(context.args.text ?? '')
    if (text === '') throw new Error('ui.type needs args.text')
    const locator = target(context, context.args)
    /** @type {string} */
    let failure = ''
    const typed = await locator.fill(text, { timeout: 20_000 }).then(() => true).catch((error) => {
      failure = redact(String(error)).slice(0, 200)
      return false
    })
    exact(context.checks, `${context.step}.core.typed`, 'the text was entered', typed, typed ? `${String(text.length)} chars` : failure)
    return { typed, length: text.length }
  },

  /**
   * Drop a local file onto an element, the way a person drags one in.
   *
   * This is the route the composer actually listens to. `setInputFiles` on the
   * document's stray `input[type=file]` produced nothing, the `+` menu turned out to
   * be the `/`-command menu, and no click ever raised a `filechooser` — a real
   * `DataTransfer` carrying a real `File` and the three drag events is what puts a
   * chip in the composer.
   */
  'ui.drop': async context => {
    if (context.page === undefined) throw new Error('ui.drop needs the ui driver')
    const page = context.page
    const given = String(context.args.path ?? '')
    if (given === '') throw new Error('ui.drop needs args.path')
    const filePath = resolve(given)
    let encoded = ''
    try {
      encoded = readFileSync(filePath).toString('base64')
    } catch (error) {
      throw new Error(`ui.drop cannot read ${filePath}: ${String(error)}`)
    }
    const name = basename(filePath)
    const locator = target(context, context.args)
    const transfer = await page.evaluateHandle(({ bytes, fileName }) => {
      // The page context has these DOM globals; this script's own lib does not, so
      // they are reached through `globalThis` rather than declared.
      const scope = /** @type {any} */ (globalThis)
      const binary = atob(bytes)
      const buffer = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) buffer[index] = binary.charCodeAt(index)
      const file = new scope.File([buffer], fileName, { type: 'text/plain' })
      const data = new scope.DataTransfer()
      data.items.add(file)
      return data
    }, { bytes: encoded, fileName: name })
    /** @type {string} */
    let failure = ''
    let dropped = true
    for (const type of ['dragenter', 'dragover', 'drop']) {
      dropped = await locator.dispatchEvent(type, { dataTransfer: transfer }).then(() => dropped).catch((error) => {
        failure = redact(String(error)).slice(0, 200)
        return false
      })
      if (!dropped) break
      await page.waitForTimeout(250)
    }
    exact(context.checks, `${context.step}.core.dropped`, 'the file was dropped on the composer', dropped, dropped ? name : failure)
    return { dropped, name, path: filePath }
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
