/**
 * Jump from the plugin's own surfaces into DSH's Settings panel.
 *
 * DSH hands a client plugin no service for this. The panel's open state and its
 * selected section live in the `sidebar.settings` occupant's own store, and the
 * one public seam — the `settings.launcher` slot — is a **single** seat that
 * `dsh-client-ui-settings-account` already occupies, so a second registration
 * throws instead of composing. What is left is the shell's own DOM, reached the
 * way `workspace-add.ts` already reaches the sidebar's add button: by
 * localized accessible name.
 *
 * Two shapes are probed, because both ship:
 *
 * - the **account menu** (every composition that registers the launcher) — a
 *   `menu` trigger whose item carries the account namespace's Settings label;
 * - the shell's own **trigger button**, rendered only when nothing occupies the
 *   launcher seat (`aria-haspopup="dialog"`, labelled with the shell's Settings
 *   text).
 *
 * Every step fails soft. DSH may rename either label, drop the section from the
 * navigation, or move Settings out of the menu entirely; the sequence then
 * answers `false` and the caller tells the user the manual path, rather than
 * clicking a control that merely looks like Settings. That is also why a label
 * the locale service cannot resolve is never guessed: an absent label means
 * this build's DOM is not the one this module knows.
 *
 * @module dsh-waypoint/client/settings-link
 */

/** How long a click may take to render what it opens, in milliseconds. */
const OPEN_TIMEOUT_MS = 2_000

/** Poll interval while waiting for DSH to render, in milliseconds. */
const POLL_MS = 50

/** The settings panel's own marker; the shell sets it on the dialog element. */
const PANEL_SELECTOR = '[data-shortcut-modal="settings"]'

/** Settings navigation rows, whichever element the shell uses for them. */
const NAV_ROW_SELECTOR = 'nav button, nav [role="tab"]'

/** Menu containers the account entry can render inside. */
const MENU_SCOPE_SELECTOR = '[role="menu"], [role="listbox"]'

/** The clickable ancestor of a menu item's text node. */
const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="option"], button, li'

/**
 * DSH's own labels, read from its locale service.
 *
 * Each is `undefined` when this build does not register the text — a renamed
 * key, an unloaded plugin, or a namespace that never existed. The caller must
 * treat that as "cannot navigate", never as "match anything".
 */
export interface SettingsJumpLabels {
  /** Accessible name of the shell's own Settings button (`settings` → `trigger`). */
  readonly trigger: string | undefined
  /** Accessible name of the account menu button (`settings.account` → `menu`). */
  readonly accountMenu: string | undefined
  /** Label of the account menu's Settings entry (`settings.account` → `settings`). */
  readonly accountSettings: string | undefined
}

/**
 * Read one key out of any registered namespace.
 *
 * The locale service resolves a key it has no text for to the key itself, so a
 * reader answers anything at all for a namespace it cannot reach — resolving
 * that, rather than the read, is this module's job.
 */
export type CopyReader = (namespace: string, key: string) => string | undefined

/** Normalize a resolved text: an empty string is as good as no text at all. */
function present(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Resolve one label, treating both a miss and an echo of the key as absent.
 *
 * @param copy - reader for DSH's namespaces; usually wraps `ctx.locale.bind`.
 * @param namespace - the namespace the label belongs to.
 * @param key - the key within it.
 * @returns the label, or undefined when this build has no text for it.
 */
function label(copy: CopyReader, namespace: string, key: string): string | undefined {
  const text = present(copy(namespace, key))
  return text === key ? undefined : text
}

/**
 * Resolve the three labels this module navigates by.
 *
 * @param copy - reader for DSH's namespaces; usually wraps `ctx.locale.bind`.
 * @returns the labels, with an unresolved or empty text left `undefined`.
 */
export function readSettingsJumpLabels(copy: CopyReader): SettingsJumpLabels {
  return {
    trigger: label(copy, 'settings', 'trigger'),
    accountMenu: label(copy, 'settings.account', 'menu'),
    accountSettings: label(copy, 'settings.account', 'settings'),
  }
}

/**
 * Open Settings on one section, best effort.
 *
 * @param section - the section's navigation label, as the registrant localizes it.
 * @param labels - DSH's own labels; see {@link readSettingsJumpLabels}.
 * @returns whether the panel is open with that section selected.
 */
export async function openSettingsSection(section: string, labels: SettingsJumpLabels): Promise<boolean> {
  if (typeof document === 'undefined') return false
  const opened = await openPanel(labels)
  if (opened === undefined) return false
  return selectSection(opened, section)
}

/** The open settings panel, if the shell has rendered one. */
function panel(): HTMLElement | undefined {
  const element = document.querySelector(PANEL_SELECTOR)
  return element instanceof HTMLElement ? element : undefined
}

/** Poll `probe` until it answers or the timeout expires. */
async function waitFor<T>(probe: () => T | undefined): Promise<T | undefined> {
  const deadline = Date.now() + OPEN_TIMEOUT_MS
  for (;;) {
    const found = probe()
    if (found !== undefined) return found
    if (Date.now() >= deadline) return undefined
    await new Promise<void>(resolve => { window.setTimeout(resolve, POLL_MS) })
  }
}

/** Every button that opens something, reduced to its popup kind. */
function popupButtons(kind: 'dialog' | 'menu'): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>(`button[aria-haspopup="${kind}"]`)]
}

/** The button whose accessible name is exactly `label`. */
function labelled(buttons: readonly HTMLButtonElement[], label: string | undefined): HTMLButtonElement | undefined {
  if (label === undefined) return undefined
  return buttons.find(button => button.getAttribute('aria-label') === label)
}

/**
 * Open the settings panel through whichever control this build renders.
 *
 * The panel is returned rather than assumed: a trigger that opened something
 * else (a session menu, say) leaves `panel()` empty and the next shape is tried.
 */
async function openPanel(labels: SettingsJumpLabels): Promise<HTMLElement | undefined> {
  const already = panel()
  if (already !== undefined) return already

  const trigger = labelled(popupButtons('dialog'), labels.trigger)
  if (trigger !== undefined) {
    trigger.click()
    const opened = await waitFor(panel)
    if (opened !== undefined) return opened
  }

  const launcher = labelled(popupButtons('menu'), labels.accountMenu)
  if (launcher === undefined) return undefined
  launcher.click()
  // The item list is portalled and arrives on its own render, so it is polled
  // for rather than queried once.
  const item = await waitFor(() => menuItem(labels.accountSettings))
  if (item === undefined) return undefined
  item.click()
  return waitFor(panel)
}

/**
 * The menu entry whose visible text is `label`.
 *
 * Menus put their label in a leaf (an icon span beside a text span), so the leaf
 * is matched and the item is its nearest clickable ancestor. Matching the item
 * itself by `textContent` would also match a container that happens to read
 * "Settings" because it holds nothing else.
 */
function menuItem(label: string | undefined): HTMLElement | undefined {
  if (label === undefined) return undefined
  for (const scope of document.querySelectorAll<HTMLElement>(MENU_SCOPE_SELECTOR)) {
    const leaf = [...scope.querySelectorAll('*')]
      .find(node => node.children.length === 0 && node.textContent?.trim() === label)
    if (leaf === undefined) continue
    const target = leaf.closest<HTMLElement>(MENU_ITEM_SELECTOR) ?? undefined
    if (target !== undefined) return target
  }
  return undefined
}

/** One navigation row, addressed by the label its registrant renders. */
function navRow(container: HTMLElement, section: string): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>(NAV_ROW_SELECTOR)]
    .find(row => row.textContent?.trim() === section)
}

/**
 * Select one section and report whether the shell accepted it.
 *
 * The row may already be selected (the user opened Settings first), in which
 * case clicking would be a no-op; the check is `aria-current`, which the shell
 * puts on the active row, so it proves the panel really is on this section.
 */
async function selectSection(container: HTMLElement, section: string): Promise<boolean> {
  const row = await waitFor(() => navRow(container, section))
  if (row === undefined) return false
  // A real click moves focus to the row; `click()` does not, and the panel's own
  // autofocus already ran when it mounted on the default section. Without this
  // the next Tab starts from a row the user is no longer on.
  row.focus()
  if (row.getAttribute('aria-current') !== 'true') row.click()
  const selected = await waitFor(() => {
    const current = navRow(container, section)
    return current?.getAttribute('aria-current') === 'true' ? true : undefined
  })
  return selected === true
}
