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
 * The pointer button a click step uses.
 *
 * A right click is how a scenario reaches the context menu a row owns, and the
 * menu is the only surface the Session-level copy actions live on. The default
 * stays `left` so no existing step changes meaning.
 *
 * @param {Record<string, unknown>} args Scenario arguments.
 * @returns {'left' | 'right' | 'middle'}
 */
function pointerButton(args) {
  if (args.button === 'right') return 'right'
  if (args.button === 'middle') return 'middle'
  return 'left'
}

/**
 * One line saying what the clipboard held when it held the wrong thing.
 *
 * Session ids are short opaque strings, so quoting them is enough to tell "the
 * other id" — the interesting failure, where the two copy actions were swapped —
 * from "nothing was copied at all".
 *
 * @param {string} text What was read.
 * @param {string} expected The id the step asked for.
 * @returns {string}
 */
function heldAgainst(text, expected) {
  const held = text === '' ? '(empty)' : JSON.stringify(text.slice(0, 80))
  return `held ${held}, expected ${JSON.stringify(expected.slice(0, 80))}`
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
  const row = args.row
  if (row !== undefined) {
    if (row !== 'created' && row !== 'blank') {
      throw new Error(`a ui verb does not know row ${JSON.stringify(row)}; expected "created" or "blank"`)
    }
    const id = row === 'created' ? context.scratch.localSessionId : context.scratch.blankLocalSessionId
    if (typeof id !== 'string' || id === '') {
      throw new Error(`a ui verb asked for the ${row} Session row, but no preceding step created one`)
    }
    // `data-row-key="session:<local id>"` is the only unambiguous handle a row
    // offers: a freshly mirrored Session has no title yet, the default workspace
    // keeps a blank row rendering the same "new Session" copy, and the id is what
    // the step that created it already knows.
    return page.locator(`[data-row-key="session:${id}"]`).first()
  }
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

/**
 * How many dialogs are visibly covering the page.
 *
 * A `[role="dialog"]` that is present but has no box (a closed modal left in the
 * DOM) intercepts nothing, so the count is by bounding box rather than by node.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<number>}
 */
async function visibleDialogs(page) {
  return await page.locator('[role="dialog"]').evaluateAll(elements => elements
    .filter(element => element.getBoundingClientRect().width > 0).length).catch(() => 0)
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
        const stillBlocking = await visibleDialogs(page)
        if (stillBlocking === 0) break
        dismissed.push('Escape')
        continue
      }
    }
    // Measured again, not remembered: the loop's own count only ever described the
    // last pass that clicked nothing, and a pass that dismissed something left it
    // stale. The check used to assert `true` regardless, so a modal that outlived
    // all eight passes reported "ready" and every later click timed out behind it.
    const blocking = await visibleDialogs(page)
    const ready = blocking === 0
    exact(
      context.checks,
      `${context.step}.core.ready`,
      'no first-run overlay intercepts the page',
      ready,
      ready
        ? dismissed.join(', ') || 'none present'
        : `${String(blocking)} dialog(s) still cover the page after ${String(dismissed.length)} dismissal(s)`,
    )
    return { dismissed, blocking }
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
    const button = pointerButton(context.args)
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
      const clicked = await locator.click({ button, timeout: 15_000 }).then(() => true).catch(() => false)
      exact(context.checks, `${context.step}.core.retried`, 'the optional target was clicked', clicked, clicked ? `${button} click` : 'present but not clickable')
      return { clicked, present: true, button }
    }
    /** @type {string} */
    let failure = ''
    const clicked = await locator.click({ button, timeout: 30_000 }).then(() => true).catch((error) => {
      failure = redact(String(error)).slice(0, 300)
      return false
    })
    exact(context.checks, `${context.step}.core.clicked`, 'the target was clicked', clicked, clicked ? `${button} click` : failure)
    return { clicked, button }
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
   * Read what a click left on the page's clipboard, and say which id it is.
   *
   * The two copy actions exist to hand a caller one of two ids — the id this
   * machine stores the row under, and the one the **host** answers to — and
   * neither is on screen. The clipboard is the only place the assertion can look.
   *
   * `args.compare: "created"` compares what it read against the ids a preceding
   * `session.create` left in scratch, which is the comparison a scenario cannot
   * state itself: `expect` sees a verb's observations, never scratch values. That
   * is the same reason `mirror.lookup` answers `matchesCreated`.
   *
   * `args.want` (`"remote"` or `"local"`) is the id the step is waiting for. The
   * write happens in a click handler and resolves a moment later, so the read
   * polls until the clipboard holds it — or until the timeout says it never did.
   */
  'ui.clipboard': async context => {
    if (context.page === undefined) throw new Error('ui.clipboard needs the ui driver')
    const compare = String(context.args.compare ?? 'none')
    if (compare !== 'none' && compare !== 'created') {
      throw new Error(`ui.clipboard does not know compare ${JSON.stringify(compare)}; expected "none" or "created"`)
    }
    const remoteSessionId = compare === 'created' ? String(context.scratch.remoteSessionId ?? '') : ''
    const localSessionId = compare === 'created' ? String(context.scratch.localSessionId ?? '') : ''
    if (compare === 'created' && remoteSessionId === '') {
      throw new Error('ui.clipboard compare:"created" needs a preceding session.create')
    }
    // `mode` is the word the step used; `want` is the id it is waiting for. Keeping
    // them apart matters: comparing the id against "local" silently selected the
    // remote one and made the native copy look wrong.
    const mode = context.args.want === 'local' ? 'local' : 'remote'
    const want = mode === 'local' ? localSessionId : remoteSessionId
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 10_000
    const deadline = Date.now() + timeoutMs
    let text = ''
    let failure = ''
    for (;;) {
      failure = ''
      text = await context.page.evaluate(async () => {
        // The page context is the browser's, not this process's: `scripts/` is
        // type-checked without the DOM library, so the global is read as data.
        /** @type {any} */
        const host = globalThis
        const clipboard = host.navigator?.clipboard
        if (clipboard === undefined) throw new Error('this page has no navigator.clipboard')
        return await clipboard.readText()
      }).then(value => String(value ?? '')).catch((error) => {
        failure = redact(String(error)).slice(0, 300)
        return ''
      })
      if (failure !== '' || want === '' || text === want || Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 250))
    }
    exact(
      context.checks,
      `${context.step}.core.readable`,
      'the page clipboard could be read',
      failure === '',
      failure === '' ? `${String(text.length)} chars` : failure,
    )
    const equalsRemote = remoteSessionId !== '' && text === remoteSessionId
    const equalsLocal = localSessionId !== '' && text === localSessionId
    // Only the id the step is *waiting for* is asserted here. The other one is an
    // observation the scenario compares through `expect` — a copy action that
    // correctly leaves the other id behind must not fail its own check.
    if (want !== '') {
      exact(
        context.checks,
        `${context.step}.core.id`,
        `the clipboard holds the ${mode} Session id`,
        text === want,
        text === want ? want : heldAgainst(text, want),
      )
    }
    return {
      text,
      equalsRemote,
      equalsLocal,
      differsFromRemote: !equalsRemote,
      differsFromLocal: !equalsLocal,
      want,
      mode,
    }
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
    // Let the next frame paint before capturing. A popup fades in over ~40ms, so a
    // capture taken the instant its DOM nodes exist produced a screenshot of an
    // empty rounded box — the assertion above it had already matched the item, which
    // is what made the blank image look impossible.
    await context.page.evaluate(() => new Promise((done) => {
      /** @type {any} */
      const view = globalThis
      view.requestAnimationFrame(() => view.requestAnimationFrame(() => { done(null) }))
    })).catch(() => {})
    await context.page.screenshot({ path, type: 'png', fullPage: false })
    exact(context.checks, `${context.step}.core.captured`, 'the page was captured', true, path)
    return { path, captured: true }
  },
}
