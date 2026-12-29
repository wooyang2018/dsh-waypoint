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
 * @module scripts/acceptance/verbs/ui-verbs
 */
import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { exact, skipped } from '../checks.mjs'
import { redact } from '../redact.mjs'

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
  const index = typeof args.index === 'number' ? args.index : 0
  const pick = (/** @type {import('@playwright/test').Locator} */ locator) => index === -1 ? locator.last() : locator.nth(index)
  const selector = args.selector
  if (typeof selector === 'string' && selector !== '') return pick(page.locator(selector))
  const role = args.role
  if (typeof role !== 'string' || role === '') throw new Error('a ui verb needs args.role or args.selector')
  const names = isNameList(args.name) ? args.name : typeof args.name === 'string' ? [args.name] : []
  // `name` matches the **accessible name**, which for these controls comes from
  // `aria-label`. `hasText` reads the text content instead and finds nothing —
  // the first version of this file made exactly that mistake.
  const name = names.length === 0
    ? undefined
    : names.length === 1 ? names[0] : new RegExp(names.map(escapeRegExp).join('|'), 'u')
  return pick(page.getByRole(/** @type {any} */ (role), name === undefined ? {} : { name }))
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
        if (stillBlocking === 0) {
          // DSH 0.3 mounts the welcome notice after its settings load resolves,
          // so "no dialog yet" on the first scan is not the same as "no dialog".
          // Give a late one the same short window a person would wait in before
          // concluding the page is clear.
          // A scenario that reaches its first UI step only a moment after boot can
          // arrive before the notice mounts. `args.waitMs` lets it ask for a longer
          // settle window without putting a non-dismissal `ui.*` step in front of
          // this one, which the scenario contract forbids.
          const lateWaitMs = typeof context.args.waitMs === 'number' && context.args.waitMs > 600
            ? context.args.waitMs
            : 600
          const settleDeadline = Date.now() + lateWaitMs
          do {
            await page.waitForTimeout(150)
            if (await visibleDialogs(page) > 0) break
          } while (Date.now() < settleDeadline)
          if (await visibleDialogs(page) === 0) break
          dismissed.push('late overlay')
          continue
        }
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
    // On a timeout, say what *is* on screen in the region this target lives in.
    //
    // "not visible within 300000ms" is the one fact the reader already had. A wait for
    // `.dshwp-sync-line` that times out is either "the sync never finished" or "it
    // finished and the line renders elsewhere", and those need opposite fixes — so the
    // failure now carries the surrounding text.
    /** @type {string} */
    let observed = ''
    if (!appeared && context.page !== undefined) {
      // Read through the locator rather than a page-side `document` query: this module
      // is type-checked by the scripts project, which has no DOM library — and a
      // `evaluate` that reaches for `document` there is exactly the drift that project
      // exists to catch.
      observed = await context.page.locator('.dshwp-workspaces').first()
        .innerText({ timeout: 2_000 })
        .then(text => text.replace(/\s+/gu, ' ').trim().slice(0, 200))
        .catch(() => '')
    }
    exact(
      context.checks,
      `${context.step}.core.appeared`,
      state === 'visible' ? 'the target is visible' : `the target is ${state}`,
      appeared,
      appeared
        ? state
        : `not ${state} within ${String(timeoutMs)}ms${observed === '' ? '' : `; section read: ${observed}`}`,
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
    // Captured once so the closure below sees a non-optional page: the guard above
    // has already established it, and repeating that guard inside a polling closure
    // is a check the type checker cannot carry across the boundary.
    const page = context.page
    // A toast renders into a portal: DSH mounts it as a sibling of `body`, so
    // `innerText('body')` cannot see the sentence a refused action produced. That is
    // why "the model pick was refused" had no assertion path at all — the wording
    // existed, in a node the verb never read.
    //
    // Opt-in rather than always-on: a portal-hosted overlay can also carry text an
    // ordinary step should not match (a settings dialog left open behind the
    // composer), and silently widening every read is how a `contains` starts passing
    // for the wrong reason. A scenario that wants the toast asks for it.
    const includePortals = context.args.includePortals === true
    const readText = async () => {
      if (!includePortals) return (await page.innerText('body').catch(() => '')).slice(0, limit)
      // Portal text goes FIRST, and it is the reason this option exists. DSH mounts a
      // toast as a sibling of `body`, so `innerText('body')` never sees it — but
      // simply appending that sibling to the body text does not work either: a
      // composer page's body carries several kilobytes of script and inline state
      // before any visible copy, so a `limit` truncated the appended toast away and
      // the step read as "the sentence is not on screen" when it was.
      //
      // Reading the non-body roots first puts the transient, user-facing part of the
      // page where the limit cannot eat it.
      //
      // Two details are load-bearing, and both were measured on a real page:
      //
      // - **only rendered containers count.** `<head>` is a sibling of `<body>` too,
      //   and it sorts first, so "non-body children of `documentElement`" collected
      //   the stylesheet and every inline boot script ahead of the toast. A real run
      //   read `:root{color-scheme:light}body{...}` where the sentence should have
      //   been, and the limit truncated the rest. Script, style, link, meta, title and
      //   noscript roots are therefore skipped by tag, not by heuristics about their
      //   text.
      // - **`innerText`, not `textContent`.** The question this option answers is "is
      //   the sentence on screen", so a portal that is mounted but not rendered (a
      //   toast that already faded, a dialog behind the composer) must not satisfy it.
      //   `textContent` is non-empty for both.
      const portals = await page.evaluate(() => {
        /** @type {any} */
        const view = globalThis
        const roots = [...view.document.documentElement.children].filter(node =>
          node.tagName !== 'BODY' && node.tagName !== 'HEAD' && node.tagName !== 'SCRIPT'
          && node.tagName !== 'STYLE' && node.tagName !== 'LINK' && node.tagName !== 'META'
          && node.tagName !== 'TITLE' && node.tagName !== 'NOSCRIPT')
        return roots
          .map(node => (node.innerText ?? '').trim())
          .filter(text => text !== '')
          .join('\n')
      }).catch(() => '')
      const body = await page.innerText('body').catch(() => '')
      return `${portals}\n${body}`.slice(0, limit)
    }
    let text = await readText()
    const found = () => wanted.some(entry => text.includes(entry))
    // `args.reopen` re-opens a container during the wait.
    //
    // DSH's settings shell re-mounts this plugin's section (measured at 10–90 s
    // intervals, with no period), which folds an expanded host card and takes the
    // row this step is waiting for off screen. Re-opening once before the read does
    // not help when the fold lands *during* the wait: `host-node-probe` failed
    // exactly that way, having re-opened successfully and then folded while waiting
    // up to 60 s for the node-install line. Re-clicking the opener here is the same
    // allowance `ui.ensure` makes, applied to the wait rather than to the read.
    const reopen = context.args.reopen === undefined
      ? undefined
      : /** @type {Record<string, unknown>} */ (context.args.reopen)
    let reopened = 0
    /** @returns {Promise<void>} */
    const poll = async () => {
      text = await readText()
      if (reopen === undefined || found()) return
      const opener = target(context, reopen)
      // `isVisible` on a detached node resolves false rather than throwing, which is
      // the state a re-mount leaves behind.
      if (await opener.isVisible().catch(() => false)) {
        await opener.click({ timeout: 5_000 }).catch(() => {})
        reopened += 1
        await new Promise(done => setTimeout(done, 300))
        text = await readText()
      }
    }
    while (wanted.length > 0 && !found() && Date.now() < deadline) {
      await new Promise(done => setTimeout(done, 500))
      await poll()
    }
    return { text, contains: wanted.length === 0 ? false : found(), wanted, reopened }
  },

  /**
   * Make sure an element is on screen, clicking its opener at most `attempts` times.
   *
   * Written for one measured defect and useful past it. **DSH's settings shell
   * re-mounts this plugin's section**, which resets the panel's `useState` and
   * folds an expanded host card — measured at 10.6 s, 24.3 s, 44.6 s, 71.2 s and
   * 87.4 s after opening, with no period, and the section's own DOM node is
   * *replaced* each time (the surrounding dialog is not). So a scenario that
   * expands a card, waits for something asynchronous, then reads a row inside it
   * is reading a card that may have folded itself.
   *
   * The honest assertion is therefore "eventually visible, re-opening if the shell
   * folded it" — not "visible after one click", which fails for a reason that has
   * nothing to do with what the step is about, and not "assert it never folds",
   * which would be asserting a vendor defect out of existence.
   *
   * `args.target` is the element that must be present; `args.opener` is what to
   * click to bring it back. An opener that is already showing the target is not
   * clicked, so this is idempotent and safe to put before every read.
   */
  'ui.ensure': async context => {
    if (context.page === undefined) throw new Error('ui.ensure needs the ui driver')
    const targetArgs = /** @type {Record<string, unknown>} */ (context.args.target ?? {})
    const openerArgs = /** @type {Record<string, unknown>} */ (context.args.opener ?? {})
    if (Object.keys(targetArgs).length === 0) throw new Error('ui.ensure needs args.target')
    if (Object.keys(openerArgs).length === 0) throw new Error('ui.ensure needs args.opener')
    const attempts = typeof context.args.attempts === 'number' ? context.args.attempts : 3
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 15_000
    const present = target(context, targetArgs)
    let reopened = 0
    let visible = false
    for (let attempt = 0; attempt < attempts && !visible; attempt += 1) {
      visible = await present.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => true).catch(() => false)
      if (visible) break
      // The shell folded it (or it never opened): re-open and try again.
      reopened += 1
      await target(context, openerArgs).click({ timeout: 15_000 }).catch(() => {})
    }
    exact(
      context.checks,
      `${context.step}.core.present`,
      'the target is on screen, re-opening it after a shell re-mount if needed',
      visible,
      visible ? `visible after ${String(reopened)} re-open(s)` : `not visible after ${String(attempts)} attempt(s)`,
    )
    return { visible, reopened, attempts }
  },

  /**
   * Count the elements that are actually on screen.
   *
   * A count is the only way to assert an *absence* that is caused by a product
   * rule rather than by a slow render: waiting for something to become hidden
   * passes the moment a second element of the same kind appears, and waiting for
   * "nothing happened" passes instantly. Two shapes use it:
   *
   * - a dialog that a refusal must **not** open (`count === 0`), which is how a
   *   disconnected host's `+` is proven to have been refused rather than ignored;
   * - a list that must not have grown (session rows, published ports), where the
   *   background poll could otherwise be mistaken for the click's own effect.
   *
   * `args.state` defaults to `visible`, matching every other `ui` verb. The count
   * is taken after the optional `timeoutMs` has elapsed, so a step that expects
   * zero can be written to wait out the render it is ruling out.
   */
  'ui.count': async context => {
    if (context.page === undefined) throw new Error('ui.count needs the ui driver')
    const locator = target(context, context.args)
    const state = context.args.state === 'attached' || context.args.state === 'hidden' ? context.args.state : 'visible'
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const until = context.args.until !== undefined && typeof context.args.until === 'object' && context.args.until !== null
      ? /** @type {{ min?: number, max?: number }} */ (context.args.until)
      : undefined

    /** Recount what is visible; the two states differ only in that filter. */
    const measure = async () => {
      const attached = await locator.count().catch(() => 0)
      const shown = state === 'visible'
        ? await locator.evaluateAll(elements => elements.filter(element => element.getBoundingClientRect().width > 0).length).catch(() => 0)
        : attached
      return { attached, shown }
    }

    // `stableFor` answers the opposite question from `until`: not "has it arrived"
    // but "did it stay". A row that is supposed to be *unchanged* by an action has
    // no visual delta to observe, so asserting it once is the false pass this
    // repository has already been bitten by — the check passes simply because it ran
    // before anything happened, or after the page had already settled into either
    // outcome. Requiring the same measurement across a window is what turns "I did
    // not see a change" into "there was nothing to see for this long".
    //
    // It is still not proof on its own: a page that never reacted at all also stays
    // stable. So a scenario pairs it with a positive fact about the same moment —
    // "the archive was attempted and refused" — and only the pair means anything.
    const stableFor = typeof context.args.stableFor === 'number' && context.args.stableFor > 0
      ? context.args.stableFor
      : 0
    let count = 0
    let attached = 0
    let samples = 0
    if (stableFor > 0) {
      const deadline = Date.now() + stableFor
      /** @type {number | undefined} */
      let first
      for (;;) {
        const now = await measure()
        count = now.shown
        attached = now.attached
        samples += 1
        if (first === undefined) first = count
        const held = count === first
        if (!held || Date.now() >= deadline) break
        await new Promise(done => setTimeout(done, 500))
      }
      exact(
        context.checks,
        `${context.step}.core.stable`,
        `the count held at ${String(first)} for ${String(stableFor)}ms`,
        count === first,
        `${String(samples)} sample(s), started ${String(first)}, ended ${String(count)}`,
      )
    } else if (until !== undefined) {
      // Poll until the count satisfies `until`, which is what a scenario asserting a
      // row count actually means: "by now there are at least two" is a statement
      // about a render that is still happening, not about this instant.
      const deadline = Date.now() + Math.max(timeoutMs, 1)
      for (;;) {
        const now = await measure()
        count = now.shown
        attached = now.attached
        const ok = (until.min === undefined || count >= until.min)
          && (until.max === undefined || count <= until.max)
        if (ok || Date.now() >= deadline) break
        await new Promise(done => setTimeout(done, 500))
      }
    } else {
      // A count is a question about the page *now*; the wait is the caller saying
      // "give the render the same chance it would get from a visual check".
      if (timeoutMs > 0) await new Promise(done => setTimeout(done, timeoutMs))
      const now = await measure()
      count = now.shown
      attached = now.attached
    }
    exact(context.checks, `${context.step}.core.counted`, 'the target list was counted', true, `${String(count)} ${state}`)
    return { count, attached, state }
  },

  /**
   * Click a target and capture the window (or page) it opens.
   *
   * This is the only verb that can prove the browser-side half of a forwarded
   * dev-server link: the click resolves through a capture-phase listener into
   * either `sidebarRight.openTab` or a claimed `window.open`, and neither is
   * observable from the page that was clicked. A popup is — and its URL and body
   * are what say the forward actually carried bytes instead of a blank tab.
   *
   * Order matters and is the reason this cannot be two steps: `waitForEvent` has
   * to be armed **before** the click, or the popup lands while nothing is
   * listening and the step times out on a delivery that already happened.
   *
   * A carrier that opens a new window may hand it a blank placeholder before it
   * knows the address and steer it afterwards, so the returned URL is read after
   * the navigation lands. A carrier that has no popup — a sidebar iframe or the
   * desktop shell's external handoff — reports `delivered: "none"`; those carriers
   * have their own verbs (`ui.open-web-ui`) and are not judged here.
   *
   * The URL this click delivered is kept in `scratch.popupUrl`, so a second click
   * of the same link can assert `sameAsPrevious` without the scenario pinning the
   * random loopback port the plugin chose.
   */
  'ui.popup': async context => {
    if (context.page === undefined) throw new Error('ui.popup needs the ui driver')
    const page = context.page
    const locator = target(context, context.args)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 30_000
    const wanted = String(context.args.contains ?? '')
    const beforePages = new Set(context.browser?.contexts().flatMap(item => item.pages()) ?? [])

    /** @type {import('@playwright/test').Page | undefined} */
    let popup
    page.waitForEvent('popup', { timeout: timeoutMs }).then(opened => { popup = opened })
      .catch(() => {})

    const clicked = await locator.click({ timeout: 30_000 }).then(() => true).catch(error => {
      context.checks.push({
        id: `${context.step}.core.clicked`,
        kind: 'exact',
        assert: 'the target was clicked',
        status: 'fail',
        detail: redact(String(error)).slice(0, 300),
      })
      return false
    })
    if (!clicked) {
      return { clicked: false, delivered: 'none', url: '', text: '', contains: false, sameAsPrevious: false }
    }

    const deadline = Date.now() + timeoutMs
    /**
     * Whether a window's URL is the address this click delivered. A placeholder
     * (`about:blank`) and Chromium's own failure page (`chrome-error://…`) are
     * not: treating the failure page as an address made two failed deliveries
     * look like the same page.
     * @param {string} value
     * @returns {boolean}
     */
    const resolvedUrl = value => /^https?:\/\//iu.test(value)
    /** @type {import('@playwright/test').Page | undefined} */
    let targetPage
    /** @type {string} */
    let url = ''
    /** The last URL any candidate showed, even one that is not a delivery. */
    /** @type {string} */
    let observedUrl = ''
    /** @type {string} */
    let text = ''
    for (;;) {
      // A delivery this run did not open a popup for may have happened in a tab
      // the context already owned (a claimed window is reused on a second click).
      const fresh = context.browser === undefined
        ? []
        : context.browser.contexts().flatMap(item => item.pages())
          .filter(entry => !beforePages.has(entry))
      const candidates = popup === undefined ? fresh : [popup, ...fresh.filter(entry => entry !== popup)]
      const resolved = candidates.find(entry => resolvedUrl(entry.url()))
      if (resolved !== undefined) {
        targetPage = resolved
        url = resolved.url()
        observedUrl = url
        // Body text arrives after the address; wait for it only when the scenario
        // asked for a sentence, so a blank placeholder is not mistaken for the page.
        if (wanted === '') break
        text = (await resolved.innerText('body').catch(() => '')).slice(0, 4_000)
        if (text.includes(wanted)) break
      } else if (candidates.length > 0) {
        // Keep the placeholder as the page to report if no address ever lands.
        const fallback = candidates[0]
        if (fallback !== undefined) {
          targetPage = fallback
          observedUrl = fallback.url()
        }
      }
      if (Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 250))
    }
    const delivered = targetPage === undefined || !resolvedUrl(url) ? 'none' : 'window'
    if (delivered === 'window') {
      const previous = context.scratch.popupUrl
      context.scratch.popupUrl = url
      const sameAsPrevious = typeof previous === 'string' && previous !== '' && previous === url
      exact(
        context.checks,
        `${context.step}.core.delivered`,
        'the click delivered the address somewhere this run can observe',
        true,
        redact(url).slice(0, 200),
      )
      const contains = wanted !== '' && text.includes(wanted)
      if (wanted !== '') {
        exact(
          context.checks,
          `${context.step}.core.contains`,
          `the delivered page contains ${JSON.stringify(wanted)}`,
          contains,
          contains ? 'found' : `body did not contain it: ${JSON.stringify(text.slice(0, 200))}`,
        )
      }
      return { clicked, delivered, url, text, contains, sameAsPrevious }
    }
    exact(
      context.checks,
      `${context.step}.core.delivered`,
      'the click delivered the address somewhere this run can observe',
      false,
      observedUrl === ''
        ? 'no popup and no new page appeared'
        : `the window landed on ${JSON.stringify(observedUrl.slice(0, 200))}, not an http(s) address`,
    )
    return {
      clicked,
      delivered: 'none',
      url: observedUrl,
      text: '',
      contains: false,
      sameAsPrevious: false,
    }
  },

  /**
   * Read one attribute, or the text, of the first matching element.
   *
   * Settings controls that report state in `aria-expanded` / `aria-pressed` /
   * `title` have no visible text to assert on, and a screenshot of a toggle is
   * exactly the judgement a precise assertion should replace.
   */
  /**
   * Click the Session row a scenario created first, second, and so on.
   *
   * Rows are addressed by `data-row-key`, the only unambiguous handle: a freshly
   * mirrored Session has no title of its own, and the default workspace keeps a
   * blank row rendering the same "new Session" copy. `args.index` selects by
   * position among the Session rows currently rendered, which is the order the
   * sidebar shows and therefore the order a person would click.
   */
  'ui.sessionRow': async context => {
    if (context.page === undefined) throw new Error('ui.sessionRow needs the ui driver')
    const index = typeof context.args.index === 'number' ? context.args.index : 0
    const rows = context.page.locator('[data-row-key^="session:"]')
    const total = await rows.count()
    if (total <= index) {
      throw new Error(`ui.sessionRow asked for Session row ${String(index)} but the sidebar renders ${String(total)}`)
    }
    await rows.nth(index).click({ timeout: 15_000 })
    const key = await rows.nth(index).getAttribute('data-row-key')
    exact(context.checks, `${context.step}.core.clicked`, 'the Session row was clicked', true, String(key ?? ''))
    return { clicked: true, index, key: String(key ?? '') }
  },

  /**
   * Read the Session rows the sidebar has actually rendered.
   *
   * The remote catalog is not the sidebar: a row can exist on the host and still
   * fail to appear for the person looking at the mirror. `record: true` snaps the
   * visible `session:<local id>` keys before an action, `since: "recorded"` reports
   * the rows that were not in that snapshot, and `recordNew: true` stores the first
   * such local id for the mapping step. Only rendered rows count; a detached or
   * hidden node is not something the user can see.
   */
  'ui.sessionRows': async context => {
    if (context.page === undefined) throw new Error('ui.sessionRows needs the ui driver')
    const page = context.page
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const storedRows = context.scratch.visibleSessionRows
    const hasBaseline = Array.isArray(storedRows)
    const baseline = hasBaseline ? storedRows.map(String) : []
    const keys = async () => await page.locator('[data-row-key^="session:"]').evaluateAll((nodes) =>
      nodes
        .filter(node => node.getBoundingClientRect().width > 0)
        .map(node => String(node.getAttribute('data-row-key') ?? '')),
    ).catch(() => [])
    const sinceRecorded = context.args.since === 'recorded'
    const deadline = Date.now() + timeoutMs
    let current = await keys()
    while (sinceRecorded && hasBaseline && Date.now() < deadline && current.every(key => baseline.includes(key))) {
      await new Promise(done => setTimeout(done, 500))
      current = await keys()
    }
    const rows = current.filter(key => key.startsWith('session:'))
    const newRows = hasBaseline ? rows.filter(key => !baseline.includes(key)) : []
    const firstNew = newRows[0]
    const newLocalSessionId = firstNew === undefined ? '' : firstNew.slice('session:'.length)
    if (context.args.record === true) context.scratch.visibleSessionRows = rows
    if (context.args.recordNew === true && newLocalSessionId !== '') {
      context.scratch.newLocalSessionId = newLocalSessionId
    }
    exact(
      context.checks,
      `${context.step}.core.observed`,
      'the sidebar Session row keys were read',
      rows.length > 0 || !sinceRecorded,
      rows.join(', ') || 'no rendered Session rows',
    )
    return {
      rowCount: rows.length,
      newCount: newRows.length,
      newLocalSessionId,
    }
  },

  /**
   * Read which Session the app has open, and what the composer holds.
   *
   * The selection is the app's own answer, not a consequence of a click having
   * returned: a scenario that reads the composer without this cannot tell "the
   * draft is not shared" from "the switch never happened".
   */
  'ui.selected': async context => {
    if (context.page === undefined) throw new Error('ui.selected needs the ui driver')
    const read = await context.page.evaluate(() => {
      /** @type {any} */
      const view = globalThis
      const selected = [...view.document.querySelectorAll('[data-row-key][aria-selected="true"]')]
        .map(node => String(node.getAttribute('data-row-key') ?? ''))
      const editor = view.document.querySelector('textarea, [contenteditable="true"]')
      return {
        selected,
        composer: editor === null ? '' : String(editor.innerText ?? editor.value ?? ''),
      }
    })
    exact(
      context.checks,
      `${context.step}.core.selected`,
      'one Session row reports itself selected',
      read.selected.length === 1,
      read.selected.join(', ') || 'none',
    )

    // Which of the rows currently rendered is the selected one. A scenario that
    // types into row 0, switches to row 1 and reads back needs to say "I am
    // looking at row 1 now" — otherwise "the draft is gone" also fits "the click
    // never moved the selection", which is the ambiguity this verb exists to end.
    const wantIndex = context.args.selectedIndex
    if (typeof wantIndex === 'number') {
      const rows = await context.page.locator('[data-row-key^="session:"]').evaluateAll(
        (nodes) => nodes.map(node => String(node.getAttribute('data-row-key') ?? '')),
      )
      const at = rows.indexOf(read.selected[0] ?? '')
      exact(
        context.checks,
        `${context.step}.core.selectedIndex`,
        `Session row ${String(wantIndex)} is the selected one`,
        at === wantIndex,
        at < 0 ? 'the selection is not among the rendered Session rows' : `row ${String(at)}`,
      )
    }

    const contains = typeof context.args.composerContains === 'string' ? context.args.composerContains : ''
    const omits = typeof context.args.composerOmits === 'string' ? context.args.composerOmits : ''
    if (contains !== '') {
      exact(
        context.checks,
        `${context.step}.core.composerContains`,
        `the composer holds ${JSON.stringify(contains)}`,
        read.composer.includes(contains),
        read.composer === '' ? 'the composer is empty' : JSON.stringify(read.composer.slice(0, 80)),
      )
    }
    if (omits !== '') {
      exact(
        context.checks,
        `${context.step}.core.composerOmits`,
        `the composer does not hold ${JSON.stringify(omits)}`,
        !read.composer.includes(omits),
        read.composer === '' ? 'the composer is empty' : JSON.stringify(read.composer.slice(0, 80)),
      )
    }

    // Record the id the page opened. \`startBlankSession\` mints it inside the page and
    // \`openSession\` consumes it there, so nothing else in the run can name it — and a
    // scenario that cannot name the Session it created cannot tell a promotion from
    // an unchanged list.
    if (context.args.record === true) {
      const key = String(read.selected[0] ?? '')
      const id = key.startsWith('session:') ? key.slice('session:'.length) : ''
      if (id !== '') {
        context.scratch.openedLocalSessionId = id
        context.scratch.blankLocalSessionId = id
      }
      exact(
        context.checks,
        `${context.step}.core.recorded`,
        'the open Session was recorded',
        id !== '',
        id === '' ? 'no Session row is selected' : id,
      )
    }

    return { selected: read.selected, selectedKey: read.selected[0] ?? '', composer: read.composer }
  },

  /**
   * Read, record, or wait for the Session the conversation pane is showing.
   *
   * The sidebar's selected row is not a reliable identity for a blank draft:
   * a draft has no row, so the previous row can stay selected while the
   * conversation pane has already moved to the draft. DSH exposes the pane's
   * Session id on `[data-conversation-session]`; using it lets a scenario wait
   * for the navigation instead of typing into the composer of the old Session.
   */
  'ui.conversation-session': async context => {
    if (context.page === undefined) throw new Error('ui.conversation-session needs the ui driver')
    const page = context.page
    const read = async () => String(
      await page.getAttribute('[data-conversation-session]', 'data-conversation-session').catch(() => '')
      ?? '',
    )
    const before = typeof context.scratch.conversationSession === 'string'
      ? context.scratch.conversationSession
      : ''
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const deadline = Date.now() + timeoutMs
    let current = await read()
    if (context.args.changed === true) {
      while (Date.now() < deadline && (current === '' || current === before)) {
        await new Promise(done => setTimeout(done, 250))
        current = await read()
      }
    }
    if (context.args.record === true) context.scratch.conversationSession = current
    const changed = before !== '' && current !== '' && current !== before
    if (context.args.changed === true) {
      exact(
        context.checks,
        `${context.step}.core.changed`,
        'the conversation pane now shows a different Session',
        changed,
        current === '' ? 'no conversation session' : `${before || '<none>'} -> ${current}`,
      )
    }
    return { sessionId: current, changed }
  },

  'ui.attr': async context => {
    if (context.page === undefined) throw new Error('ui.attr needs the ui driver')
    const name = String(context.args.attr ?? '')
    const locator = target(context, context.args)
    const value = name === ''
      ? await locator.innerText({ timeout: 10_000 }).catch(() => '')
      : await locator.getAttribute(name, { timeout: 10_000 }).catch(() => null)
    exact(context.checks, `${context.step}.core.read`, `the element exposes ${name === '' ? 'its text' : name}`, value !== null, JSON.stringify(value ?? '').slice(0, 200))
    return { value: value ?? null, attr: name }
  },

  /**
   * Type into the focused element as **keystrokes**, not as one `fill`.
   *
   * `ui.type` fills, which is what a paste looks like and is right for the
   * composer. A terminal is the opposite: its xterm instance only forwards real
   * key events to the PTY, so a `fill` writes into a buffer the shell never sees
   * and the panel stays silent — a failure that reads as "the remote PTY is
   * broken". This verb presses each character, which is also what a person does.
   *
   * `args.enter` sends Return afterwards, because a shell prompt needs it and one
   * step that types and submits is easier to read than two.
   */
  'ui.keyboard': async context => {
    if (context.page === undefined) throw new Error('ui.keyboard needs the ui driver')
    const text = String(context.args.text ?? '')
    if (text === '' && context.args.enter !== true) throw new Error('ui.keyboard needs args.text or args.enter')
    if (context.args.selector !== undefined || context.args.role !== undefined) {
      await target(context, context.args).click({ timeout: 15_000 }).catch(() => {})
    }
    // Replacing what is already in the field is what a person does, and it is the only
    // way to reach a value a prefilled input cannot otherwise be given. The rename field
    // opens holding the current title so an edit starts from it; typing appends, which
    // produced `title + new name` and read as a broken rename. `ui.type` fills and so
    // would replace, but it sets the value in one shot and this field's Enter handler
    // reads React state, so a fill that lands before the state catches up submits the
    // previous value — which is why this verb types instead.
    if (context.args.clear === true) {
      await context.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => {})
    }
    /** @type {string} */
    let failure = ''
    const typed = await context.page.keyboard.type(text, { delay: 30 }).then(() => true).catch(error => {
      failure = redact(String(error)).slice(0, 200)
      return false
    })
    if (typed && context.args.enter === true) {
      await context.page.keyboard.press('Enter').catch(() => {})
    }
    exact(context.checks, `${context.step}.core.typed`, 'the keystrokes were sent', typed, typed ? `${String(text.length)} keys` : failure)
    return { typed, length: text.length, entered: typed && context.args.enter === true }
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
    // Dispatching the events is not the same as the composer taking the file, and
    // that difference is what a whole investigation once lost: `dropped: true` only
    // said Playwright dispatched three events.
    //
    // **What proves intake, measured on native3 (2026-12-12):** the attachment card
    // itself. `data-composer-chip` is written only by Lexical's inline chip nodes
    // (`chip-node.tsx` sets it to the chip's `source`), so it marks an `@` reference
    // or a `/` command sitting **in the text line** — the attachment card is a
    // sibling element outside the editor and never carries it. Reading the chip
    // attribute here reported `intake: false` on a run whose own screenshot showed
    // `attachment.txt · TXT 82B` in the composer, so that reading was wrong about
    // this surface rather than the drop being refused.
    //
    // The card's accessible text is the observable that was actually there, so that
    // is what this asserts: the edit surface or the composer card must name the file.
    // A drop that DSH's intake ignored leaves neither.
    /** @type {boolean} */
    let intake = false
    /** @type {string} */
    let intakeDetail = 'nothing names the dropped file: the drop was dispatched but not taken'
    for (let attempt = 0; attempt < 20 && !intake; attempt += 1) {
      intake = await page.evaluate((wanted) => {
        /** @type {any} */
        const view = globalThis
        const scope = view.document.querySelector('[data-composer-card]') ?? view.document.body
        const text = scope?.innerText ?? ''
        // The card shows the file's own name; the editor text does not (a reference
        // chip renders decoratively), so searching the card's text asks the question
        // "is there a card for this file" rather than "does the draft mention it".
        if (!text.includes(wanted)) return false
        // An upload card names the file and its size; a bare mention in prose does not.
        return /\d+\s*(B|KB|MB)\b/u.test(text)
      }, name).catch(() => false)
      if (!intake) {
        intakeDetail = `no attachment card naming ${name}`
        await page.waitForTimeout(250)
      }
    }
    exact(
      context.checks,
      `${context.step}.core.intake`,
      'the composer shows a card for the dropped file, rather than only receiving the events',
      intake,
      intake ? `${name} card present` : intakeDetail,
    )
    return { dropped, intake, name, path: filePath }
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
  /**
   * Get back to the plugin's Settings page after the window was replaced.
   *
   * A scenario that delivers an address twice has to say how it got back, and that
   * is a fact about this scenario rather than something a verb should guess: the
   * commands to reach Settings are DSH's own labels, and pinning them here keeps
   * the sequence visible next to the steps that need it.
   *
   * It re-attaches first when the previous step closed the page, then replays the
   * four controls (account menu → Settings → Remote development) and waits for the
   * connected host dot.
   */
  'ui.reopen-settings-page': async context => {
    if (context.page === undefined) throw new Error('ui.reopen-settings-page needs the ui driver')
    const page = context.reattach !== undefined && context.page.isClosed()
      ? await context.reattach()
      : context.page

    // A successful delivery in this carrier launches a real browser, which takes
    // the foreground away from the application. The menu below is a click target
    // in a window that is no longer frontmost, so the first attempt is to bring it
    // back — a person would click the window before clicking inside it.
    await page.bringToFront().catch(() => {})

    // If the settings surface is already on screen (the delivery did not navigate
    // anywhere), there is nothing to replay. Checking first is what keeps this verb
    // honest for both outcomes instead of assuming the page was replaced.
    // "Present in the DOM" is not the bar: a selector can match a detached or
    // covered node, and the next step then fails to click it with a message that
    // blames the row. What matters is that the row's action is visible and
    // actionable, so that is what this waits for.
    const actionReady = await page.getByRole('button', { name: /打开远端 Web UI|Open remote Web UI/u })
      .first().isVisible().catch(() => false)
    if (actionReady) {
      exact(context.checks, `${context.step}.core.settings`, 'the Remote development page is on screen', true,
        'the Web UI action is visible; no navigation replayed')
      return { appeared: true, replayed: false }
    }

    /**
     * Replay the four controls, tolerating a menu that needs a moment.
     *
     * @param {'button' | 'menuitem'} role
     * @param {RegExp} name
     * @returns {Promise<boolean>}
     */
    const clicked = async (role, name) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const ok = await page.getByRole(role, { name }).first()
          .click({ timeout: 10_000 }).then(() => true).catch(() => false)
        if (ok) return true
        await page.bringToFront().catch(() => {})
        await page.waitForTimeout(500)
      }
      return false
    }
    const openedMenu = await clicked('button', /账号菜单|Account menu/u)
    const choseSettings = openedMenu && await clicked('menuitem', /设置|Settings/u)
    const choseSection = choseSettings && await clicked('button', /远程开发|Remote development/u)
    const appeared = await page.waitForSelector('.dshwp-dot-connected', { timeout: 60_000 })
      .then(() => true).catch(() => false)
    exact(context.checks, `${context.step}.core.settings`, 'the Remote development page is back on screen',
      appeared,
      appeared
        ? 'replayed account menu -> Settings -> Remote development'
        : `menu=${String(openedMenu)} settings=${String(choseSettings)} section=${String(choseSection)}`)
    return { appeared, replayed: true, openedMenu, choseSettings, choseSection }
  },

  /**
   * Read what the composer holds, and say which branch the attachment took.
   *
   * In the desktop application a picked non-image file becomes an `@<path>`
   * reference, because the preload exposes `__DSH_HOST_PATHS__.pathFor(file)` and
   * the composer prefers a path when that bridge answers. In `dsh web` the same
   * pick becomes an uploaded chip. The two are distinguishable from the product's
   * own marker (`data-composer-chip`), which beats guessing from text: a
   * reference renders as a decorator chip, so no `@` appears in `innerText` at all.
   *
   * The pick itself is not driven here and cannot be: `getPathForFile` answers
   * only for a file the operating system handed the application, so a synthetic
   * `File` takes the upload branch. That is why the scenario using this verb
   * stops at a gate for a person to pick the file.
   */
  'ui.composer': async context => {
    if (context.page === undefined) throw new Error('ui.composer needs the ui driver')
    const basename = String(context.args.basename ?? '')
    const read = await context.page.evaluate((wanted) => {
      /** @type {any} */
      const view = globalThis
      const editor = view.document.querySelector('textarea, [contenteditable="true"]')
      if (editor === null) return { missing: true, text: '', html: '', chips: [], pathSegments: [] }
      const chips = [...editor.querySelectorAll('[data-composer-chip]')].map((chip) => ({
        kind: chip.getAttribute('data-composer-chip') ?? '',
        title: chip.querySelector('[title]')?.getAttribute('title') ?? chip.getAttribute('title') ?? '',
      }))
      const text = editor.innerText ?? ''
      const html = (editor.innerHTML ?? '').slice(0, 800)
      const pathSegments = [...text.matchAll(/@([^\s@]+)/gu)].map((match) => match[1] ?? '')
      return { missing: false, text, html, chips, pathSegments, wanted }
    }, basename)
    exact(context.checks, `${context.step}.core.editor`, 'the composer is on screen', read.missing !== true,
      read.missing === true ? 'no textarea or [contenteditable]' : `${String(read.text.length)} chars`)

    const referenceChips = read.chips.filter((chip) => chip.kind === 'reference')
    const reference = referenceChips.some((chip) => basename === '' || chip.title.includes(basename))
      || (read.pathSegments.length > 0 && (basename === '' || read.pathSegments.some((segment) => segment.includes(basename))))
    // Anything in the attribute that is not `reference` is the upload branch.
    const chip = read.chips.some((c) => c.kind !== 'reference')
    exact(
      context.checks,
      `${context.step}.core.reference`,
      'the composer holds an @ reference',
      reference,
      reference ? `reference chip${basename === '' ? '' : ` naming ${basename}`}` : `chips=${JSON.stringify(read.chips).slice(0, 200)}`,
    )
    exact(
      context.checks,
      `${context.step}.core.no-upload`,
      'the composer did not take the upload branch',
      !chip,
      chip ? 'an upload chip is present, so the preload bridge did not answer' : 'no upload chip',
    )
    return { reference, chip, text: read.text.slice(0, 400), html: read.html, chips: read.chips, pathSegments: read.pathSegments }
  },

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

  /**
   * Click a host row's **Open remote Web UI** action and report how it arrived.
   *
   * This is the verb the `desktop` driver exists for. The action resolves a
   * tunnelled URL over the Host channel and then has to put it somewhere, and the
   * two carriers answer differently:
   *
   * - a browser opens a window, which Playwright can see as a popup;
   * - the DSH desktop shell **refuses every `window.open`** and turns an http(s)
   *   navigation into `shell.openExternal`, which is a window this process cannot
   *   see at all.
   *
   * So the verb asserts the *observable consequence of each carrier* rather than
   * "a tab appeared": for `desktop` it requires that a navigation was requested
   * with the right URL, for `web` it requires a popup and forbids a navigation.
   * Asserting the carrier rather than sniffing keeps the expectation in the
   * scenario, where a reader can argue with it.
   *
   * The delivery is observed **without launching anything**. The renderer's
   * `Page.frameRequestedNavigation` is emitted when the client asks to navigate,
   * which is before the main process's `will-navigate` decides what to do with
   * it: that event carries the full address, and it is the last moment this
   * process can see the URL at all.
   *
   * Nothing here starts a browser: `launchedExternalBrowser` reports what this
   * verb *asked for* — `external` is the shell's delivery decision, evidenced
   * by the requested navigation — and never spawns one. Counting OS browser
   * processes would also be weaker (Chrome hands the address to its running
   * instance and exits) and would point the operator's own signed-in browser
   * at a loopback origin that dies when the run tears its tunnel down.
   */
  'ui.open-web-ui': async context => {
    if (context.page === undefined) throw new Error('ui.open-web-ui needs the ui driver')
    // A previous step may have delivered an address, which in this carrier replaces
    // the window the run drives (the shell hands it to the OS browser). Asking the
    // driver for a fresh window is cheaper and more honest than asserting on a
    // closed target — and it is why a scenario may call this verb twice.
    const page = context.reattach !== undefined && context.page.isClosed()
      ? await context.reattach()
      : context.page
    const hostLabel = String(context.args.hostLabel ?? '')
    const expectCarrier = String(context.args.expectCarrier ?? context.carrier ?? '')
    if (expectCarrier !== 'web' && expectCarrier !== 'desktop') {
      throw new Error(`ui.open-web-ui needs expectCarrier "web" or "desktop", got ${JSON.stringify(expectCarrier)}`)
    }
    const modifier = context.args.modifier === 'ctrl'
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 30_000

    // How the shell's delivery is observed. The client calls `location.assign(url)`;
    // the main window's `will-navigate` cancels the navigation and calls
    // `shell.openExternal`, so nothing durable is left inside this process: no
    // request event, no popup, no closed page.
    //
    // The renderer's `Page.frameRequestedNavigation` is emitted when the client
    // asks to navigate, before the main process decides, carrying the full
    // address. `Page.enable` is what turns it on. Counting OS browser processes
    // would be weaker (Chrome hands the address to its running instance and
    // exits) and would point the operator's own signed-in browser at a loopback
    // origin that dies when the run tears its tunnel down.
    //
    // The browser-side observers stay for the `web` carrier and for the negative
    // half of the shell assertion ("no popup, no navigation" is what proves the
    // delivery did not take a carrier this host lacks).
    /** @type {string[]} */
    const attemptedNavigations = []
    /** @type {string[]} */
    const attemptedPopups = []
    /** @type {import('@playwright/test').Page[]} */
    const popupPages = []
    /** @type {string[]} */
    const requestedNavigations = []
    /** URLs the opened window navigated through, in arrival order. */
    /** @type {string[]} */
    const popupNavigations = []
    let pageClosed = false
    page.on('request', request => {
      const url = request.url()
      // Any 127/8 loopback endpoint, not only the shared 127.0.0.1: the plugin
      // publishes each tunnel on its own alias so cookies stay isolated.
      if (!/^http:\/\/127\.\d+\.\d+\.\d+:\d+\//.test(url)) return
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) attemptedNavigations.push(url)
    })
    page.on('popup', popup => {
      attemptedPopups.push(popup.url())
      popupPages.push(popup)
      // A successful launch is a chain: the claimed window loads the plugin's
      // same-host handoff document, which navigates to `/?token=…`, which
      // redirects to `/`. The token is in the handoff URL's fragment and in
      // the token request, never in the final address, so the chain is
      // collected as it happens.
      popup.on('framenavigated', frame => {
        if (frame === popup.mainFrame()) popupNavigations.push(frame.url())
      })
      popup.on('request', request => {
        try {
          if (request.isNavigationRequest()) popupNavigations.push(request.url())
        } catch {
          // A popup requested before its frame exists has no frame to ask
          // about; its later navigations arrive through the frame event.
        }
      })
    })
    page.on('close', () => { pageClosed = true })
    let cdp = null
    try {
      cdp = await page.context().newCDPSession(page)
      cdp.on('Page.frameRequestedNavigation', (event) => { requestedNavigations.push(String(event.url ?? '')) })
      await cdp.send('Page.enable')
    } catch {
      cdp = null
    }

    /** The row's globe button is named by the plugin's own locale entry. */
    const names = ['Open remote Web UI', '打开远端 Web UI']
    let clicked = false
    let failure = ''
    let busySeen = false
    for (const name of names) {
      const candidate = hostLabel === ''
        ? page.getByRole('button', { name }).first()
        : page.locator('[data-dshwp-host]', { hasText: hostLabel }).getByRole('button', { name }).first()
      if (!await candidate.isVisible().catch(() => false)) continue

      // Dispatch the gesture on the node instead of driving the pointer at a
      // coordinate: a shell delivery cancels the navigation this click starts,
      // so a completion-oriented click can wait forever, and the element may
      // not even have a box while the OS browser owns the foreground.
      // `dispatchEvent` runs the listeners the component registered, with the
      // modifiers on the event. The web carrier needs a *trusted* gesture: the
      // handler claims the tab with `window.open` before its first await, and a
      // synthetic DOM click is not user activation.
      const deliveredClick = expectCarrier === 'web'
        ? await candidate.click({
          timeout: 15_000,
          noWaitAfter: true,
          modifiers: modifier ? ['Control'] : [],
        }).then(() => true).catch((error) => {
          failure = redact(String(error)).slice(0, 200)
          return false
        })
        : await candidate.dispatchEvent('click', modifier
          ? { ctrlKey: true, metaKey: true }
          : {}).then(() => true).catch((error) => {
        failure = redact(String(error)).slice(0, 200)
        return false
      })
      clicked = deliveredClick

      // Sample the busy marker immediately: the action sets it synchronously in the
      // click handler and clears it when the Host call settles, so a later check
      // sees nothing even when the handler ran. Reading it here is what separates
      // "the handler fired and the delivery failed" from "the handler never ran".
      busySeen = await page.evaluate(() => /** @type {any} */ (globalThis).document
        .querySelector('.dshwp-icon-spin') !== null).catch(() => false)
      if (clicked) break
    }
    exact(context.checks, `${context.step}.core.reachable`, 'the Web UI action is on a host row', clicked,
      clicked ? (modifier ? 'ctrl-click' : 'click') : failure || 'no host row offered the action')

    // Poll for the carrier's effect. A page that closed is tolerated: outside the
    // shell that *is* how a browser delivery can end, and treating it as failure
    // would report the working case as broken.
    const deadline = Date.now() + timeoutMs
    for (;;) {
      // A browser popup opens as `about:blank` (the claimed window) and is steered
      // to its address after the host lookup answers. Waiting for the popup event
      // alone read the placeholder URL (`about:blank`); the address is observable
      // only once the steer lands.
      const popupReady = popupPages.some(popup => {
        const address = popup.url()
        return address !== '' && address !== 'about:blank'
      })
      if (attemptedNavigations.length > 0 || (attemptedPopups.length > 0 && popupReady)
        || requestedNavigations.length > 0) break
      if (expectCarrier !== 'desktop' && page.isClosed()) {
        pageClosed = true
        break
      }
      if (Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 250))
    }
    // Named for what it reports: the shell's *decision* to hand the address to an
    // external carrier, evidenced by the renderer asking for that navigation. This
    // verb launches no browser — see the header for why that changed.
    const launchedExternalBrowser = expectCarrier === 'desktop' && requestedNavigations.length > 0

    const navigation = attemptedNavigations.at(-1) ?? ''
    // Re-read now that the steer has had time to land. `attemptedPopups` holds the
    // address at popup-open time, which is the placeholder.
    const landedPopup = popupPages.at(-1)
    const popup = landedPopup === undefined ? (attemptedPopups.at(-1) ?? '') : landedPopup.url()
    // Whatever the shell claims, only the renderer's navigation request is
    // observable here: a browser popup's `request` event is the counterpart.
    const requested = requestedNavigations.at(-1) ?? ''
    const deliveredAddress = expectCarrier === 'desktop' ? requested : (popup !== '' ? popup : navigation)
    // The web carrier opens a real popup, so read what actually loaded: an
    // address can carry the token while the page is a fence or sign-in screen.
    let popupText = ''
    let popupTitle = ''
    if (landedPopup !== undefined && expectCarrier === 'web') {
      // The window may still be showing the handoff document when this reads,
      // so wait until it has reached the DSH root without a token query.
      await landedPopup.waitForURL(url =>
        url.pathname === '/' && !url.searchParams.has('token'), { timeout: timeoutMs })
        .catch(() => {})
      await landedPopup.waitForLoadState('domcontentloaded', { timeout: timeoutMs }).catch(() => {})
      popupText = await landedPopup.innerText('body').catch(async () => await landedPopup.content().catch(() => ''))
      popupTitle = await landedPopup.title().catch(() => '')
    }
    // A `forbidden` body (DSH's cross-site fence) and the remote sign-in page
    // both arrive with a non-empty body on a URL that looks right; only the
    // application's own copy distinguishes them from the loaded UI.
    const uiText = /新会话|New session|工作区|Workspace|选择一个工作区|Select a workspace|探索未至之境/u
    const loaded = expectCarrier === 'desktop'
      ? null
      : landedPopup !== undefined && popupText !== ''
        && !/431\b|Request Header Fields Too Large/u.test(popupText)
        && !/Connect to this Host|dsh web authentication required/u.test(popupText)
        && (uiText.test(popupText) || popupTitle === 'DeepSeek Harness')
    // The remote Web UI is reached on the tunnel's own loopback authority.
    const tunnelHost = (() => {
      try { return new URL(deliveredAddress).hostname } catch { return '' }
    })()
    const dedicatedLoopback = /^127\.\d+\.\d+\.\d+$/u.test(tunnelHost) && tunnelHost !== '127.0.0.1'
      || tunnelHost === 'localhost'
    // The web carrier's final URL is `/`: the handoff and the token exchange
    // consume the token, so the navigation chain is the evidence.
    const tokenEvidence = expectCarrier === 'desktop'
      ? deliveredAddress
      : [deliveredAddress, ...popupNavigations].join(' ')
    const carriesToken = tokenEvidence !== ''
      ? /[?&]token=/u.test(tokenEvidence)
        || popupNavigations.some(url => {
          try { return new URL(url).hash.includes('token=') } catch { return false }
        })
      : null
    const delivered = expectCarrier === 'desktop'
      ? (launchedExternalBrowser ? 'external' : 'none')
      : (popup !== '' ? 'window' : 'none')

    exact(
      context.checks,
      `${context.step}.core.carrier`,
      `the address was delivered the way the ${expectCarrier} carrier requires`,
      delivered === (expectCarrier === 'desktop' ? 'external' : 'window'),
      `carrier=${expectCarrier} delivered=${delivered}`
      + ` requested=${requested.slice(0, 60)} nav=${navigation.slice(0, 40)} popup=${popup.slice(0, 40)}`,
    )
    // The shell's delivery is only *proved* when the cancelling half can be seen
    // too: a renderer navigation request plus a page that did not follow it is the
    // shape of "handed to the OS browser", while a request the page followed would
    // be the application having navigated away — the one outcome this must not do.
    if (expectCarrier === 'desktop') {
      exact(
        context.checks,
        `${context.step}.core.not-navigated`,
        'the application itself did not follow the address',
        !pageClosed && !attemptedNavigations.includes(requested),
        `pageClosed=${String(pageClosed)} navApplied=${String(attemptedNavigations.includes(requested))}`,
      )
    }
    // The negative half: the shell must not have opened a popup it cannot open,
    // and the browser must not have navigated itself away from the application.
    exact(
      context.checks,
      `${context.step}.core.no-wrong-carrier`,
      'no delivery happened through a carrier this host does not have',
      expectCarrier === 'desktop' ? popup === '' : navigation === '',
      `nav=${navigation !== ''} popup=${popup !== ''}`,
    )
    // Skipped rather than failed when the address left this process **and** the
    // request that carried it is not observable: on the shell the renderer's
    // request now names it, so the check is exact there; a carrier that delivered
    // without a navigation this process can read leaves nothing to inspect. The
    // action's own result is asserted by `core.carrier`; this one would be
    // guessing at a value no observer holds.
    if (carriesToken === null) {
      skipped(context.checks, `${context.step}.core.token`,
        'the delivered address carries the browser token',
        'the address left this process without a navigation this run could read,'
        + ' so the URL is not observable here')
    } else {
      exact(
        context.checks,
        `${context.step}.core.token`,
        'the delivered address carries the browser token',
        carriesToken,
        carriesToken ? 'token present' : `no token= in ${JSON.stringify(deliveredAddress.slice(0, 80))}`,
      )
    }
    // Only the web carrier has a landed page this process can read. On the shell
    // the address is handed to the OS browser and leaves the process; the
    // scenario's desktop expectation does not ask for `loaded`.
    if (expectCarrier === 'web') {
      exact(
        context.checks,
        `${context.step}.core.loaded`,
        'the opened page loaded the remote UI rather than an HTTP 431/error',
        loaded === true,
        popupText === '' ? 'popup loaded no readable text' : popupText.slice(0, 120),
      )
    }
    return {
      carrier: expectCarrier,
      delivered,
      launchedExternalBrowser,
      navigation,
      requested,
      popup,
      carriesToken,
      dedicatedLoopback,
      loaded,
      popupText: popupText.slice(0, 200),
      popupTitle: popupTitle.slice(0, 120),
      // Origins and paths only: the token lives in a query or fragment, and an
      // observation is persisted.
      navigationChain: popupNavigations.map(url => {
        try {
          const parsed = new URL(url)
          return `${parsed.origin}${parsed.pathname}`
        } catch {
          return 'invalid'
        }
      }),
      busySeen,
      pageClosed,
      modifiers: modifier ? ['Control'] : [],
    }
  },
}
