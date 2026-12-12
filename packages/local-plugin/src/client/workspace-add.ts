/**
 * Codex-style unified workspace creation dialog for the sidebar + button.
 *
 * One modal owns the destination (local or a connected remote host), the
 * optional workspace name, and the source folder browser. It is intentionally
 * not a separate local/remote menu.
 *
 * Only a connected host can be a destination, so the location list ends with a
 * way out to the Settings page that connects one — see `settings-link.ts` for
 * why that is a DOM bridge rather than a slot.
 *
 * Two surfaces open this dialog. `workspace-flow.tsx` mounts it from DSH's
 * directory-flow slot occupants, where the host owns the flow conversation
 * (`open`/`busy`/`onPicked`/`onCancel`/`onError`); that is the primary route
 * because it needs no DOM matching at all. The capture listener in
 * `installWorkspaceAddMenu` is the fallback for the one case the slot cannot cover:
 * a composition where another plugin already holds the rank, so the trigger on
 * screen was drawn by something else. It looks for the sidebar "+" through
 * language-independent signals first — see {@link classifyAddTrigger}. A build that
 * declares no such hole is unsupported, and `workspace-flow.tsx` says so rather
 * than guessing at the DOM.
 *
 * @module dsh-waypoint/client/workspace-add
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostView } from '../hosts/types.ts'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'
import { localizedError } from './errors.ts'
import { openSettingsSection, readSettingsJumpLabels } from './settings-link.ts'
import { showToast } from './toast.ts'

/**
 * Translated labels of `workspace.add`, the LAST resort of the fallback matcher.
 *
 * DSH ships more languages than these two, and every new translation silently
 * falls out of this set, so it is only consulted after the language-independent
 * signals in {@link classifyAddTrigger} miss.
 */
const ADD_LABELS = new Set(['Add workspace', '添加工作区'])
/**
 * Prefix of the SVG symbol `IconProjectAddOutlineRegular` references.
 *
 * In the pinned DSH release the icon is `productIcon('project-add-outline',
 * weight)`, which renders `<svg data-icon="dsw-icon-project-add-outline-<weight>">
 * <use href="#…"/></svg>`; the artwork id is language- and size-independent.
 */
const ADD_ICON_SYMBOL_PREFIX = 'dsw-icon-project-add-outline'
/**
 * `aria-keyshortcuts` value of `workspace.add` is the chord with its final key
 * letter (e.g. `Control+O`, `Meta+O`); modifiers follow the platform and the
 * user's own binding, so only the trailing key is matched. `session.search`
 * shares the attribute with `K`, which is why presence alone is not enough.
 */
const ADD_SHORTCUT_KEY = /(?:^|\+)O$/iu
const NATIVE_CLICK_FLAG = 'dshrNativeClick'
const DIALOG_CLASS = 'dshwp-workspace-add-dialog'

/**
 * The four dialog classes an acceptance scenario selects, written out in full.
 *
 * They are also built below by interpolating `DIALOG_CLASS`, which is why the
 * scenario guard cannot find them from the code: `\`${DIALOG_CLASS}-button\`` is
 * not the string `dshwp-workspace-add-dialog-button` to a text search. Naming
 * them here is what `scripts/acceptance/scenarios.test.mjs` reads, so renaming
 * `DIALOG_CLASS` fails a test in CI instead of timing out a scenario on a real
 * host, in a file nobody was editing.
 *
 * The rest of the dialog's classes are not listed because no scenario waits on
 * them; add one here when a scenario starts selecting it.
 */
const DIALOG_CLASSES = {
  button: 'dshwp-workspace-add-dialog-button',
  primary: 'dshwp-workspace-add-dialog-primary',
  select: 'dshwp-workspace-add-dialog-select',
  destinationItem: 'dshwp-workspace-add-dialog-destination-item',
} as const
let closeDialog: (() => void) | undefined
let closeBrowser: (() => void) | undefined
let closeMenu: (() => void) | undefined

interface WorkspaceFlowContext {
  readonly ctx: Context
  readonly api: HostsApi
  readonly t: Translate
}

/**
 * The fields the folder browser actually reads.
 *
 * The browser never touches the Cordis context, so Settings can drive it
 * without holding one.
 */
type BrowserContext = Omit<WorkspaceFlowContext, 'ctx'>

type Destination = { readonly kind: 'local' } | { readonly kind: 'remote'; readonly host: HostView }

interface HostDirectoryPicker {
  pick(): Promise<
    | { readonly ok: true; readonly value: string | null }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
}

interface DesktopDirectoryPicker {
  pick(): Promise<string | null>
}

async function pickLocalDirectory(ctx: Context): Promise<string | null> {
  // DSH Desktop installs this bridge before the client mounts; the stock
  // native directory-flow plugin uses exactly the same entry point.
  const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: DesktopDirectoryPicker }).__DSH_DIRECTORY_PICKER__
  if (desktop !== undefined) return desktop.pick()
  const uiWorkspace = (ctx as unknown as { uiWorkspace?: { pickDirectory?: () => Promise<string | null> } }).uiWorkspace
  if (uiWorkspace?.pickDirectory !== undefined) return uiWorkspace.pickDirectory()
  // `ctx.get`, not `ctx.remote`: Cordis throws
  // `cannot get property "remote" without inject` for a service this plugin did
  // not declare, so the property read made every call to this function throw
  // rather than fall through to the "picker is unavailable" message. Reaching it
  // needs a click, so it did not take the plugin down — it just made the local
  // directory path fail wherever DSH offers no `uiWorkspace.pickDirectory`.
  const remote = ctx.get('remote') as { directoryPicker?: HostDirectoryPicker } | undefined
  if (remote?.directoryPicker === undefined) throw new Error('directory picker is unavailable')
  const result = await remote.directoryPicker.pick()
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

/**
 * Read one key of another plugin's locale namespace.
 *
 * The jump to Settings is addressed by DSH's own labels, so this dialog has to
 * read namespaces it does not own. What a miss looks like — the service answers
 * with the key itself — is `settings-link.ts`'s business; this only binds.
 */
function dshCopy(ctx: Context, namespace: string, key: string): string | undefined {
  const locale = (ctx as unknown as { locale?: { bind?: (ns: string) => (text: string) => string } }).locale
  if (typeof locale?.bind !== 'function') return undefined
  return locale.bind(namespace)(key)
}

interface DirectoryListing {
  readonly path: string
  readonly parent: string
  readonly entries: readonly { readonly name: string; readonly path: string }[]
  readonly truncated: boolean
}

/** Which signal identified the sidebar "+" button. */
export type AddTriggerSignal = 'shortcut' | 'icon' | 'label' | 'none'

/** The strings {@link classifyAddTrigger} compares against one button. */
export interface AddTriggerSignals {
  /** `aria-keyshortcuts`: generated from the shortcut catalog, never translated. */
  readonly ariaShortcuts: string | null
  /** `aria-label`: a translated string. */
  readonly ariaLabel: string
  /** `data-icon` attributes of the button's SVGs. */
  readonly iconIds: readonly string[]
  /** `href` targets of the button's SVG `<use>` references. */
  readonly iconHrefs: readonly string[]
}

/**
 * The slice of a DOM node the fallback matcher reads.
 *
 * Narrowed to what is actually touched so a test can supply a literal instead
 * of standing up a whole DOM: this module's fallback is the only place the
 * plugin guesses at DSH's markup, and it is the part most worth covering.
 */
export interface AddTriggerNode {
  getAttribute(name: string): string | null
}

/** The slice of a DOM element the fallback matcher reads. */
export interface AddTriggerElement extends AddTriggerNode {
  querySelectorAll(selectors: string): ArrayLike<AddTriggerNode>
}

/** Read one attribute from every matching descendant, skipping absent ones. */
function attributeValues(nodes: ArrayLike<AddTriggerNode>, name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    const value = nodes[index]?.getAttribute(name)
    if (value !== undefined && value !== null) values.push(value)
  }
  return values
}

/** Collect the signals one candidate button offers, in no particular order. */
export function readAddTriggerSignals(button: AddTriggerElement): AddTriggerSignals {
  return {
    ariaShortcuts: button.getAttribute('aria-keyshortcuts'),
    ariaLabel: button.getAttribute('aria-label') ?? '',
    iconIds: attributeValues(button.querySelectorAll('svg'), 'data-icon'),
    iconHrefs: attributeValues(button.querySelectorAll('svg use'), 'href'),
  }
}

/**
 * Decide whether one button is the sidebar "add workspace" trigger.
 *
 * Order matters — most stable first:
 * 1. `aria-keyshortcuts`: the shortcut catalog produces it, so it survives a
 *    language or icon change;
 * 2. the project-add icon: stable across every language, and the icon's class
 *    name would be enough except that DSH builds it from a symbol id;
 * 3. the translated `aria-label`: the last resort, covering only the languages
 *    this plugin happens to list.
 *
 * @param signals - the strings read off one candidate button.
 * @returns which layer matched, or `none`.
 */
export function classifyAddTrigger(signals: AddTriggerSignals): AddTriggerSignal {
  const shortcut = signals.ariaShortcuts?.trim() ?? ''
  if (shortcut !== '' && ADD_SHORTCUT_KEY.test(shortcut)) return 'shortcut'
  if (signals.iconIds.some(id => id.startsWith(ADD_ICON_SYMBOL_PREFIX))) return 'icon'
  if (signals.iconHrefs.some(href => href.includes(ADD_ICON_SYMBOL_PREFIX))) return 'icon'
  if (ADD_LABELS.has(signals.ariaLabel)) return 'label'
  return 'none'
}

/** Options of the capture-listener fallback. */
export interface WorkspaceAddMenuOptions {
  /**
   * Whether a directory-flow slot occupant already serves the sidebar "+".
   *
   * When it does, DSH's flow owns that click and this listener must stay out of
   * the way: intercepting it would open this dialog beside the slot-owned one.
   */
  readonly servesSidebarFlow?: () => boolean
}

/** Install the sidebar add-workspace fallback once per client mount. */
export function installWorkspaceAddMenu(
  ctx: Context,
  api: HostsApi,
  t: Translate,
  options: WorkspaceAddMenuOptions = {},
): void {
  if (typeof document === 'undefined') return
  ensureStyles()

  ctx.effect(() => {
    /**
     * Announced at most once per install.
     *
     * A fallback click leaves no other trace: it opens the same dialog the slot
     * route would, and no slot reports the difference. This line — naming which
     * signal matched — is therefore the only evidence outside a DOM (a log from
     * the user's machine, a support report) that the fallback fired at all. It
     * is also as fragile as what it reports: the `headerActions` ancestor,
     * `aria-keyshortcuts`, the icon symbol and the translated label are all DSH
     * markup, so an upgrade that changes one silences the line while the
     * sidebar "+" simply stops opening this dialog.
     */
    let announced = false
    const onClick = (event: MouseEvent): void => {
      // The slot occupant is the primary route and reports through the owner
      // contract; a second dialog from here would sit on top of it.
      if (options.servesSidebarFlow?.() === true) return
      const target = event.target
      if (!(target instanceof Element)) return
      const button = target.closest<HTMLButtonElement>('button')
      if (button === null) return
      if (button.closest('[class*="headerActions"]') === null) return
      const signal = classifyAddTrigger(readAddTriggerSignals(button))
      if (signal === 'none') return
      if (button.dataset[NATIVE_CLICK_FLAG] === '1') {
        delete button.dataset[NATIVE_CLICK_FLAG]
        return
      }
      if (signal === 'label') {
        // The remaining layer depends on DSH translations: say which one was
        // used, because a language outside `ADD_LABELS` is why this fallback exists.
        ctx.logger.warn('dsh-waypoint: add-workspace click matched only the translated label; the directory-flow slot is unavailable')
      } else {
        ctx.logger.debug('dsh-waypoint: add-workspace click matched the %s signal', signal)
      }
      if (!announced) {
        announced = true
        ctx.logger.info('dsh-waypoint: add-workspace fallback intercepted its first click (%s signal)', signal)
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      openCreateDialog({ ctx, api, t })
    }
    document.addEventListener('click', onClick, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      closeTransient()
    }
  }, 'dsh-waypoint: workspace add dialog')
}

/** The API subset the confirmation step needs; a test supplies its own. */
export type SubmissionApi = Pick<
  HostsApi,
  'createLocalWorkspace' | 'createWorkspace' | 'workspaces' | 'startBlankSession'
>

/** A confirmed destination, reduced to what the submission needs. */
export type SubmissionDestination =
  | { readonly kind: 'local' }
  | { readonly kind: 'remote'; readonly hostId: string }

/** What one confirmed dialog produced; the dialog layer decides how to report it. */
export type SubmissionOutcome =
  | { readonly kind: 'local-created'; readonly workspaceId: string }
  | { readonly kind: 'local-picked' }
  | { readonly kind: 'remote-created'; readonly localSessionId: string }
  | { readonly kind: 'failed'; readonly message: string }

/** How long to wait for a host workspace's local mirror row to appear. */
const MIRROR_POLL = { attempts: 40, intervalMs: 500 } as const

async function waitForLocalWorkspace(
  api: Pick<HostsApi, 'workspaces'>,
  hostId: string,
  workspaceId: string,
  poll: { readonly attempts: number; readonly intervalMs: number } = MIRROR_POLL,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < poll.attempts; attempt += 1) {
    const result = await api.workspaces(hostId)
    const workspace = result.workspaces.find(item => item.workspaceId === workspaceId)
    if (workspace?.localWorkspaceId !== undefined) return workspace.localWorkspaceId
    if (attempt + 1 < poll.attempts) await new Promise(resolve => setTimeout(resolve, poll.intervalMs))
  }
  return undefined
}

/**
 * Resolve one confirmed dialog into a single outcome, without touching the DOM.
 *
 * The dialog layer above only renders that outcome; keeping the host calls here
 * is what lets a test drive the two branches a click cannot reach without a
 * browser — a slot-owned local pick (`local-picked`, handed back to the flow
 * owner) and a remote create that fails or never mirrors.
 *
 * A remote workspace that exists on the host but has not appeared in the local
 * mirror yet answers `failed` with the sentence that says which of the two
 * happened: the flow contract allows exactly one report per open, and "created
 * but not visible yet" is a failure to adopt, not a success.
 *
 * @param options - the resolved fields, the API subset, and the mirror poll budget.
 * @returns the outcome; never throws.
 */
export async function runWorkspaceSubmission(options: {
  readonly api: SubmissionApi
  readonly t: Translate
  readonly destination: SubmissionDestination
  readonly path: string
  readonly title: string
  /**
   * True while a directory-flow slot owns the dialog: the owner creates the
   * workspace from a local path, so this layer must not create a second one.
   */
  readonly slotOwned: boolean
  /** Mirror poll budget override; production waits up to 20s for the row. */
  readonly mirrorPoll?: { readonly attempts: number; readonly intervalMs: number }
}): Promise<SubmissionOutcome> {
  const { api, t, destination, path, title } = options
  try {
    if (destination.kind === 'local') {
      if (options.slotOwned) return { kind: 'local-picked' }
      const local = await api.createLocalWorkspace({ path, title })
      return { kind: 'local-created', workspaceId: local.workspaceId }
    }
    const hostId = destination.hostId
    const workspace = await api.createWorkspace(hostId, { path, title })
    const localId = await waitForLocalWorkspace(api, hostId, workspace.workspaceId, options.mirrorPoll)
    if (localId === undefined) return { kind: 'failed', message: t('dialog.selectedFallback') }
    const session = await api.startBlankSession(hostId, { localWorkspaceId: localId })
    return { kind: 'remote-created', localSessionId: session.localSessionId }
  } catch (failure) {
    return { kind: 'failed', message: localizedError(t, failure, t('dialog.createFailed')) }
  }
}

/** The flow-owner conversation a slot-owned dialog reports into. */
export interface CreateDialogFlow {
  /** A local folder was confirmed: the slot owner creates the workspace. */
  readonly onLocalPick?: (path: string) => void
  /** A remote workspace was created and its Session opened; the flow is over. */
  readonly onRemoteSettled?: () => void
  /** The interaction failed; the slot owner renders its own error surface. */
  readonly onFailure?: (message: string) => void
  /** The operator dismissed the dialog. */
  readonly onDismiss?: () => void
}

/** Control surface for a dialog that is already on screen. */
export interface CreateDialogHandle {
  /** Detach the dialog without reporting an outcome. */
  close(): void
  /** Mirror the flow owner's busy flag onto the commit affordances. */
  setBusy(busy: boolean): void
}

/** The dialog internals that make exactly one outcome reach the owner. */
export interface DialogReport {
  /** Claims the one outcome this open is allowed; false when already claimed. */
  readonly settle: () => boolean
  /** Detaches the dialog without reporting. */
  readonly close: () => void
}

/**
 * Create the workspace a confirmed dialog describes, then report one outcome.
 *
 * The only step in the dialog that talks to the host, and it is outside the dialog's
 * construction on purpose: the create/cancel buttons have to be parked while it runs
 * — a second click would create a second workspace — and unparked on every failure
 * path, which is the same for a local folder and a remote directory.
 *
 * Exported for the claim it enforces rather than for reuse: `report.settle()` decides
 * whether this open may still report at all, and a dialog can be dismissed while the
 * host is still answering. A caller that ignores the `false` return reports a second,
 * terminal outcome for an interaction the user already left — which reached the flow
 * owner as a duplicate terminal callback and, on the ownerless path, opened a
 * Session nobody asked for.
 *
 * @param options - the resolved fields plus the controls whose state this owns.
 * @returns nothing; a failure leaves its message on screen and re-enables the button.
 */
export async function submitWorkspace(options: {
  readonly flow: WorkspaceFlowContext
  readonly destination: Destination
  readonly path: string
  readonly title: string
  readonly create: HTMLButtonElement
  readonly cancel: HTMLButtonElement
  readonly error: HTMLElement
  readonly report: DialogReport
  readonly refresh: () => void
  readonly owner: CreateDialogFlow | undefined
}): Promise<void> {
  const { flow, create, cancel, error, report, owner } = options
  const resume = (): void => {
    cancel.disabled = false
    create.textContent = flow.t('dialog.create')
    options.refresh()
  }
  create.disabled = true
  cancel.disabled = true
  create.textContent = flow.t('dialog.creating')
  const outcome = await runWorkspaceSubmission({
    api: flow.api,
    t: flow.t,
    destination: options.destination.kind === 'local'
      ? { kind: 'local' }
      : { kind: 'remote', hostId: options.destination.host.id },
    path: options.path,
    title: options.title,
    slotOwned: owner !== undefined,
  })
  switch (outcome.kind) {
    case 'local-created':
      // `settle()` claims the one outcome this open may report; false means the
      // dialog was already settled — by a cancel, or by a second completion of a
      // request that finished after the user gave up. Reporting anyway is how a
      // cancelled flow received a second `onCancel` and, on the ownerless path,
      // opened a Session for a workspace the user had walked away from.
      if (!report.settle()) return
      report.close()
      flow.ctx.uiWorkspace.startSession(outcome.workspaceId as never)
      return
    case 'local-picked':
      if (!report.settle()) return
      report.close()
      owner?.onLocalPick?.(options.path)
      return
    case 'remote-created':
      // Same claim as `local-picked`: the host answers a create that may already
      // have been abandoned (cancel stays available, and a poll can take longer
      // than the user's patience), so the outcome is only reported if this open
      // still owns it.
      if (!report.settle()) return
      report.close()
      // The flow contract ends the interaction here: a slot owner closes its own
      // surface, while the ownerless path opens the fresh Session itself.
      if (owner?.onRemoteSettled !== undefined) owner.onRemoteSettled()
      else flow.api.openSession(outcome.localSessionId)
      return
    case 'failed':
      if (owner?.onFailure !== undefined) {
        // The owner's error surface is the native one (retry/reopen included).
        if (report.settle()) {
          report.close()
          owner.onFailure(outcome.message)
        }
        return
      }
      error.textContent = outcome.message
      resume()
      return
  }
}

/**
 * Open the create-workspace dialog.
 *
 * Construction is synchronous so the caller can hold the returned handle from
 * the first frame; the host's destination list arrives later and only updates
 * the location menu.
 *
 * @param flow - context, API and translate function.
 * @param owner - present when a directory-flow slot owns the interaction; it
 *   then receives exactly one of the outcomes for this open.
 * @returns the handle the slot wrapper uses to mirror `busy` and clean up.
 */
export function openCreateDialog(
  flow: WorkspaceFlowContext,
  owner?: CreateDialogFlow,
): CreateDialogHandle {
  closeTransient()
  const overlay = document.createElement('div')
  overlay.className = `${DIALOG_CLASS}-overlay`
  overlay.setAttribute('role', 'presentation')
  const dialog = document.createElement('div')
  dialog.className = DIALOG_CLASS
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', flow.t('dialog.title'))

  const title = document.createElement('h2')
  title.className = `${DIALOG_CLASS}-title`
  title.textContent = flow.t('dialog.title')
  const header = document.createElement('div')
  header.className = `${DIALOG_CLASS}-header`
  const closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.className = `${DIALOG_CLASS}-close`
  closeButton.setAttribute('aria-label', flow.t('dialog.close'))
  closeButton.textContent = '×'
  header.append(title, closeButton)

  // Label + control pairs share one grid so every row lines up.
  const form = document.createElement('div')
  form.className = `${DIALOG_CLASS}-form`

  const nameId = `${DIALOG_CLASS}-name`
  const nameLabel = document.createElement('label')
  nameLabel.className = `${DIALOG_CLASS}-label`
  nameLabel.htmlFor = nameId
  nameLabel.textContent = flow.t('dialog.name')
  const nameInput = document.createElement('input')
  nameInput.id = nameId
  nameInput.className = `${DIALOG_CLASS}-control`
  nameInput.placeholder = flow.t('dialog.namePlaceholder')
  nameInput.autocomplete = 'off'

  const locationId = `${DIALOG_CLASS}-location`
  const locationLabel = document.createElement('label')
  locationLabel.className = `${DIALOG_CLASS}-label`
  locationLabel.htmlFor = locationId
  locationLabel.textContent = flow.t('dialog.location')
  // A button styled as a control, opening an anchored list of destinations.
  const locationButton = document.createElement('button')
  locationButton.type = 'button'
  locationButton.id = locationId
  locationButton.className = `${DIALOG_CLASS}-control ${DIALOG_CLASSES.select}`
  locationButton.setAttribute('aria-haspopup', 'listbox')
  const locationIcon = document.createElement('span')
  locationIcon.className = `${DIALOG_CLASS}-control-icon`
  setComputerIcon(locationIcon)
  const locationText = document.createElement('span')
  locationText.className = `${DIALOG_CLASS}-control-text`
  const locationChevron = document.createElement('span')
  locationChevron.className = `${DIALOG_CLASS}-chevron`
  locationChevron.textContent = '⌄'
  locationButton.append(locationIcon, locationText, locationChevron)

  const pathId = `${DIALOG_CLASS}-path`
  const pathLabel = document.createElement('label')
  pathLabel.className = `${DIALOG_CLASS}-label`
  pathLabel.htmlFor = pathId
  pathLabel.textContent = flow.t('dialog.folderTitle')
  const pathRow = document.createElement('div')
  pathRow.className = `${DIALOG_CLASS}-control-row`
  const pathInput = document.createElement('input')
  pathInput.id = pathId
  pathInput.className = `${DIALOG_CLASS}-control`
  pathInput.placeholder = flow.t('dialog.pathPlaceholder')
  pathInput.autocomplete = 'off'
  pathInput.spellcheck = false
  const browse = document.createElement('button')
  browse.type = 'button'
  browse.className = `${DIALOG_CLASS}-browse`
  browse.textContent = flow.t('dialog.browse')
  pathRow.append(pathInput, browse)

  const error = document.createElement('p')
  error.className = `${DIALOG_CLASS}-error`
  error.setAttribute('role', 'alert')

  form.append(nameLabel, nameInput, locationLabel, locationButton, pathLabel, pathRow, error)

  const actions = document.createElement('div')
  actions.className = `${DIALOG_CLASS}-actions`
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = DIALOG_CLASSES.button
  cancel.textContent = flow.t('dialog.cancel')
  const create = document.createElement('button')
  create.type = 'button'
  create.className = `${DIALOG_CLASSES.button} ${DIALOG_CLASSES.primary}`
  create.textContent = flow.t('dialog.create')
  actions.append(cancel, create)

  dialog.append(header, form, actions)
  overlay.append(dialog)
  document.body.append(overlay)

  let hosts: HostView[] = []
  let destination: Destination = { kind: 'local' }
  // Mirrored from the flow owner: while it adopts a pick, the commit control is
  // parked. Cancel stays live so the operator can still leave the interaction.
  let busy = false
  // Exactly one outcome per open: the slot contract reports one of `onPicked`,
  // `onCancel`, `onError`, and a second report would confuse the owner's state.
  let settled = false
  let closed = false
  const update = (): void => {
    const label = destination.kind === 'local' ? flow.t('dialog.local') : destination.host.label
    locationText.textContent = label
    // The path field is the single source of truth; browsing only fills it in.
    create.disabled = busy || pathInput.value.trim() === ''
  }
  const close = (): void => {
    if (closed) return
    closed = true
    closeBrowser?.()
    closeMenu?.()
    overlay.remove()
    window.removeEventListener('keydown', keyHandler, true)
    overlay.removeEventListener('pointerdown', outside, true)
    if (closeDialog === close) closeDialog = undefined
  }
  const settle = (): boolean => {
    if (settled) return false
    settled = true
    return true
  }
  /** The operator dismissed the interaction: report it, then detach. */
  const dismiss = (): void => {
    if (!settle()) {
      close()
      return
    }
    close()
    owner?.onDismiss?.()
  }
  const report: DialogReport = { settle, close }
  closeDialog = close
  const keyHandler = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') dismiss()
  }
  const outside = (event: Event): void => {
    if (event.target === overlay) dismiss()
  }
  window.addEventListener('keydown', keyHandler, true)
  overlay.addEventListener('pointerdown', outside, true)
  cancel.addEventListener('click', dismiss)
  closeButton.addEventListener('click', dismiss)

  /**
   * Leave for DSH's Settings page, where a remote host is connected.
   *
   * The location list can only offer hosts that are already connected, so this
   * entry is the whole answer to "why does this list only show 本机": there is
   * nowhere else in this dialog to say it, and a sentence the user has to act on
   * elsewhere is worth a button that takes them there.
   */
  const jumpToSettings = async (): Promise<void> => {
    const labels = readSettingsJumpLabels((namespace, key) => dshCopy(flow.ctx, namespace, key))
    if (await openSettingsSection(flow.t('settings.title'), labels)) return
    // The labels did not resolve or the panel did not open: say the manual path
    // rather than leaving the click with no visible effect.
    showToast(flow.t('dialog.settingsUnavailable'))
  }

  locationButton.addEventListener('click', () => {
    openDestinationMenu(locationButton, hosts, destination, flow.t, next => {
      destination = next
      // A path from one host means nothing on another.
      pathInput.value = ''
      update()
    }, () => {
      // The panel opens behind this dialog, so the dialog closes first — and
      // leaving the dialog is a dismissal, not an outcome to adopt.
      dismiss()
      void jumpToSettings()
    })
  })
  pathInput.addEventListener('input', update)
  pathInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (!create.disabled) create.click()
  })
  browse.addEventListener('click', () => {
    if (destination.kind === 'local') {
      browse.disabled = true
      void pickLocalDirectory(flow.ctx)
        .then(path => {
          if (path !== null) {
            pathInput.value = path
            update()
          }
        })
        .catch(failure => { error.textContent = localizedError(flow.t, failure, flow.t('dialog.nativePickerFailed')) })
        .finally(() => { browse.disabled = false })
      return
    }
    openDirectoryBrowser(flow, destination, pathInput.value.trim() || '~', path => {
      pathInput.value = path
      update()
    })
  })

  create.addEventListener('click', () => {
    const selectedPath = pathInput.value.trim()
    if (selectedPath === '' || create.disabled) return
    void submitWorkspace({
      flow,
      destination,
      path: selectedPath,
      title: nameInput.value.trim() || folderName(selectedPath),
      create,
      cancel,
      error,
      report,
      refresh: update,
      owner,
    })
  })

  update()
  nameInput.focus()

  // The destination list is a host read: the dialog does not wait for it, so a
  // disconnected or slow host cannot keep the modal off screen.
  void (async () => {
    try {
      const state = await flow.api.state()
      hosts = state.hosts.filter(host => host.phase === 'connected')
    } catch {
      hosts = []
    }
  })()

  return {
    close,
    setBusy: (value: boolean): void => {
      busy = value
      if (!closed) update()
    },
  }
}

function openDestinationMenu(
  anchor: HTMLElement,
  hosts: readonly HostView[],
  current: Destination,
  t: Translate,
  onPick: (destination: Destination) => void,
  onOpenSettings: () => void,
): void {
  closeMenu?.()
  const menu = document.createElement('div')
  menu.className = `${DIALOG_CLASS}-destination-menu`
  const add = (label: string, destination: Destination): void => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = DIALOG_CLASSES.destinationItem
    const text = document.createElement('span')
    text.textContent = label
    const check = document.createElement('span')
    check.className = `${DIALOG_CLASS}-destination-check`
    const selected = current.kind === destination.kind
      && (destination.kind === 'local' || (current.kind === 'remote' && current.host.id === destination.host.id))
    check.textContent = selected ? '✓' : ''
    item.append(text, check)
    item.addEventListener('click', () => {
      onPick(destination)
      close()
    })
    menu.append(item)
  }
  add(t('dialog.local'), { kind: 'local' })
  if (hosts.length > 0) {
    const section = document.createElement('div')
    section.className = `${DIALOG_CLASS}-destination-section`
    section.textContent = t('dialog.remoteDevices')
    menu.append(section)
    for (const host of hosts) add(host.label, { kind: 'remote', host })
  }
  // The way out. Only connected hosts can be destinations, and connecting one is
  // Settings' job, so this row exists whether or not the list above has entries:
  // with none it is the reason, with some it is where a new host comes from.
  const divider = document.createElement('div')
  divider.className = `${DIALOG_CLASS}-destination-divider`
  menu.append(divider)
  const settings = document.createElement('button')
  settings.type = 'button'
  settings.className = `${DIALOG_CLASSES.destinationItem} ${DIALOG_CLASS}-destination-link`
  const settingsText = document.createElement('span')
  settingsText.textContent = t(hosts.length === 0 ? 'dialog.connectRemote' : 'dialog.manageRemote')
  const settingsGlyph = document.createElement('span')
  settingsGlyph.className = `${DIALOG_CLASS}-destination-check`
  settingsGlyph.textContent = '↗'
  settingsGlyph.setAttribute('aria-hidden', 'true')
  settings.append(settingsText, settingsGlyph)
  settings.addEventListener('click', () => {
    close()
    onOpenSettings()
  })
  menu.append(settings)
  document.body.append(menu)
  const rect = anchor.getBoundingClientRect()
  menu.style.left = `${Math.min(rect.left, window.innerWidth - 260)}px`
  menu.style.top = `${rect.bottom + 6}px`
  const close = (): void => {
    menu.remove()
    window.removeEventListener('pointerdown', dismiss, true)
    if (closeMenu === close) closeMenu = undefined
  }
  closeMenu = close
  const dismiss = (event: Event): void => {
    if (event.target instanceof Node && menu.contains(event.target)) return
    close()
  }
  window.addEventListener('pointerdown', dismiss, true)
}

/**
 * Open the same folder browser the sidebar dialog uses.
 *
 * Exported so Settings can offer path picking for a remote workspace without
 * growing a second browser: both entry points share one implementation, so the
 * list, the up-navigation, the manual path field and the error copy stay in
 * step.
 *
 * @param options - the host to browse, the starting path, and the picker text.
 * @param onPick - called with the chosen absolute path.
 * @returns a promise that settles once the browser is closed.
 */
export async function pickRemoteDirectory(
  options: {
    readonly api: HostsApi
    readonly t: Translate
    readonly host: HostView
    /** Path the browser opens at; `~` is resolved by the agent. */
    readonly initialPath: string
  },
  onPick: (path: string) => void,
): Promise<void> {
  // The browser is styled by the dialog's stylesheet, which is otherwise only
  // installed when the sidebar dialog opens.
  ensureStyles()
  await openDirectoryBrowser(
    { api: options.api, t: options.t },
    { kind: 'remote', host: options.host },
    options.initialPath,
    onPick,
  )
}

async function openDirectoryBrowser(
  flow: BrowserContext,
  destination: Destination,
  initialPath: string,
  onPick: (path: string) => void,
): Promise<void> {
  closeBrowser?.()
  const overlay = document.createElement('div')
  overlay.className = `${DIALOG_CLASS}-browser-overlay`
  overlay.setAttribute('role', 'presentation')
  const dialog = document.createElement('div')
  dialog.className = `${DIALOG_CLASS} ${DIALOG_CLASS}-browser`
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', flow.t('dialog.folderTitle'))

  const title = document.createElement('h2')
  title.className = `${DIALOG_CLASS}-title`
  title.textContent = flow.t('dialog.folderTitle')
  const browserHeader = document.createElement('div')
  browserHeader.className = `${DIALOG_CLASS}-header`
  const browserClose = document.createElement('button')
  browserClose.type = 'button'
  browserClose.className = `${DIALOG_CLASS}-close`
  browserClose.setAttribute('aria-label', flow.t('dialog.close'))
  browserClose.textContent = '×'
  browserHeader.append(title, browserClose)
  const pathRow = document.createElement('div')
  pathRow.className = `${DIALOG_CLASS}-browser-path-row`
  const up = document.createElement('button')
  up.type = 'button'
  up.className = `${DIALOG_CLASS}-up`
  up.textContent = '↑'
  up.setAttribute('aria-label', flow.t('dialog.up'))
  const pathInput = document.createElement('input')
  pathInput.className = `${DIALOG_CLASS}-browser-path`
  pathInput.value = initialPath
  pathInput.autocomplete = 'off'
  pathRow.append(up, pathInput)
  const status = document.createElement('p')
  status.className = `${DIALOG_CLASS}-browser-status`
  status.textContent = flow.t('dialog.selectFolder')
  const list = document.createElement('div')
  list.className = `${DIALOG_CLASS}-browser-list`
  const actions = document.createElement('div')
  actions.className = `${DIALOG_CLASS}-actions`
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = DIALOG_CLASSES.button
  cancel.textContent = flow.t('dialog.cancel')
  const use = document.createElement('button')
  use.type = 'button'
  use.className = `${DIALOG_CLASSES.button} ${DIALOG_CLASSES.primary}`
  use.textContent = flow.t('dialog.useFolder')
  actions.append(cancel, use)
  dialog.append(browserHeader, pathRow, status, list, actions)
  overlay.append(dialog)
  document.body.append(overlay)

  let current = initialPath
  let parent = initialPath
  let currentEntries: readonly { readonly name: string; readonly path: string }[] = []
  let requestSeq = 0
  let filterTimer: number | undefined

  const fetchListing = async (path: string): Promise<DirectoryListing | undefined> => {
    const sequence = ++requestSeq
    status.textContent = flow.t('dialog.reading')
    status.classList.remove(`${DIALOG_CLASS}-error-text`)
    try {
      const listing: DirectoryListing = destination.kind === 'local'
        ? await flow.api.listLocalDirectories(path)
        : await flow.api.listDirectories(destination.host.id, path)
      if (sequence !== requestSeq) return undefined
      return listing
    } catch (failure) {
      if (sequence === requestSeq) {
        status.textContent = localizedError(flow.t, failure, flow.t('dialog.readFailed'))
        status.classList.add(`${DIALOG_CLASS}-error-text`)
      }
      return undefined
    }
  }

  const render = (entries: readonly { readonly name: string; readonly path: string }[]): void => {
    list.replaceChildren()
    if (entries.length === 0) {
      const empty = document.createElement('p')
      empty.className = `${DIALOG_CLASS}-browser-empty`
      empty.textContent = flow.t('dialog.emptyFolder')
      list.append(empty)
      return
    }
    for (const entry of entries) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = `${DIALOG_CLASS}-browser-entry`
      const icon = document.createElement('span')
      icon.textContent = '📁'
      const label = document.createElement('span')
      label.textContent = entry.name
      item.append(icon, label)
      item.addEventListener('click', () => { void load(entry.path) })
      list.append(item)
    }
  }

  const load = async (path: string, preserveInput = false): Promise<void> => {
    const listing = await fetchListing(path)
    if (listing === undefined) return
    current = listing.path
    parent = listing.parent
    currentEntries = listing.entries
    if (!preserveInput) pathInput.value = listing.path
    status.textContent = flow.t('dialog.selectFolder')
    render(listing.entries)
  }

  const applyInputFilter = async (raw: string): Promise<void> => {
    if (raw === '') return
    const slash = raw.lastIndexOf('/')
    const dir = slash < 0 ? current : (raw.slice(0, slash + 1) || '/')
    const query = slash < 0 ? raw : raw.slice(slash + 1)
    if (query === '') {
      // A trailing slash is an explicit directory navigation. Keep the user's
      // typed value so the next path segment can be typed after it.
      await load(raw, true)
      return
    }
    const normalizedCurrent = current.replace(/\/+$/u, '') || '/'
    const normalizedDir = dir.replace(/\/+$/u, '') || '/'
    if (normalizedDir === normalizedCurrent) {
      const needle = query.toLocaleLowerCase()
      render(currentEntries.filter(entry => entry.name.toLocaleLowerCase().startsWith(needle)))
      status.textContent = flow.t('dialog.selectFolder')
      return
    }
    const listing = await fetchListing(dir)
    if (listing === undefined) return
    current = listing.path
    parent = listing.parent
    currentEntries = listing.entries
    const needle = query.toLocaleLowerCase()
    render(listing.entries.filter(entry => entry.name.toLocaleLowerCase().startsWith(needle)))
    status.textContent = flow.t('dialog.selectFolder')
  }

  const close = (): void => {
    overlay.remove()
    window.removeEventListener('keydown', keyHandler, true)
    overlay.removeEventListener('pointerdown', outside, true)
    if (closeBrowser === close) closeBrowser = undefined
  }
  closeBrowser = close
  const keyHandler = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close()
  }
  const outside = (event: Event): void => {
    if (event.target === overlay) close()
  }
  window.addEventListener('keydown', keyHandler, true)
  overlay.addEventListener('pointerdown', outside, true)
  cancel.addEventListener('click', close)
  browserClose.addEventListener('click', close)
  use.addEventListener('click', () => {
    onPick(current)
    close()
  })
  up.addEventListener('click', () => {
    if (parent !== '' && parent !== current) void load(parent)
  })
  pathInput.addEventListener('input', () => {
    if (filterTimer !== undefined) window.clearTimeout(filterTimer)
    const value = pathInput.value
    filterTimer = window.setTimeout(() => { void applyInputFilter(value) }, 140)
  })
  pathInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    const value = pathInput.value.trim()
    if (value !== '') void applyInputFilter(value)
  })
  void load(initialPath)
}

function closeTransient(): void {
  closeDialog?.()
  closeBrowser?.()
  closeMenu?.()
}


/**
 * Last segment of a path, for a default workspace name.
 *
 * Both separators are accepted here because this dialog's path field takes a local
 * folder or a remote directory depending on the destination, and the two spell
 * paths differently. The panel's own `folderName` reads `/` only: it never sees a
 * local path, and accepting `\` there would split a remote name that legitimately
 * contains one.
 */
function folderName(path: string): string {
  const clean = path.replace(/[\\/]+$/u, '')
  const parts = clean.split(/[\\/]+/u)
  return parts[parts.length - 1] ?? clean
}

function setComputerIcon(icon: HTMLElement): void {
  icon.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3.5" y="5" width="17" height="12" rx="1.7" stroke="currentColor" stroke-width="1.5"/><path d="M8 20h8M12 17v3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
}

/**
 * Dialog styling.
 *
 * Every value comes from the Harness design tokens (`--dsw-*`), never a literal
 * colour: the alias layer is what a theme or skin plugin overrides, so the
 * dialog follows whatever theme the user runs. Metrics mirror DSH's own
 * workspace browser (12–14px type, 28–36px controls, 4–8px rhythm).
 */
function ensureStyles(): void {
  const existing = document.getElementById('dshwp-workspace-add-style')
  const style = existing instanceof HTMLStyleElement ? existing : document.createElement('style')
  style.id = 'dshwp-workspace-add-style'
  style.textContent = `
    .${DIALOG_CLASS}-overlay {
      position: fixed; inset: 0; z-index: 100001; display: grid; place-items: center;
      padding: 24px; background: var(--dsw-alias-bg-mask-3);
    }
    .${DIALOG_CLASS} {
      width: min(520px, calc(100vw - 48px));
      box-sizing: border-box; padding: 20px; display: flex; flex-direction: column; gap: 16px;
      border-radius: var(--dsw-radius-md); border: 1px solid var(--dsw-alias-border-l4);
      background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
      box-shadow: 0 24px 64px var(--dsw-alias-bg-mask-3);
      font: 13px/20px var(--dsw-font-family, inherit);
    }
    .${DIALOG_CLASS}-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .${DIALOG_CLASS}-title { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; }
    .${DIALOG_CLASS}-close {
      flex: none; display: inline-flex; align-items: center; justify-content: center;
      width: 24px; height: 24px; padding: 0; border: 0; border-radius: var(--dsw-radius-xs);
      background: transparent; color: var(--dsw-alias-label-tertiary);
      font-size: 18px; line-height: 1; cursor: pointer;
    }
    .${DIALOG_CLASS}-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
    .${DIALOG_CLASS}-form { display: grid; grid-template-columns: 64px minmax(0, 1fr); align-items: center; gap: 8px 12px; }
    .${DIALOG_CLASS}-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
    .${DIALOG_CLASS}-control {
      width: 100%; box-sizing: border-box; height: 30px; padding: 0 8px;
      border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
      background: transparent; color: var(--dsw-alias-label-primary);
      font: inherit; font-size: 13px; outline: none;
    }
    .${DIALOG_CLASS}-control::placeholder { color: var(--dsw-alias-label-dimmed); }
    .${DIALOG_CLASS}-control:focus { border-color: var(--dsw-alias-link); box-shadow: 0 0 0 2px var(--dsw-alias-interactive-bg-hover-accent); }
    .${DIALOG_CLASS}-select {
      display: flex; align-items: center; gap: 8px;
      text-align: left; cursor: pointer;
    }
    .${DIALOG_CLASS}-select:hover { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-control-icon { flex: none; display: inline-flex; color: var(--dsw-alias-label-tertiary); }
    .${DIALOG_CLASS}-control-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .${DIALOG_CLASS}-chevron { flex: none; color: var(--dsw-alias-label-caption); font-size: 12px; line-height: 1; }
    .${DIALOG_CLASS}-control-row { display: flex; gap: 8px; min-width: 0; }
    .${DIALOG_CLASS}-browse {
      flex: none; height: 30px; padding: 0 12px;
      border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
      background: transparent; color: var(--dsw-alias-label-secondary);
      font: inherit; font-size: 12px; cursor: pointer;
    }
    .${DIALOG_CLASS}-browse:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-browse:disabled { opacity: .5; cursor: default; }
    .${DIALOG_CLASS}-error {
      grid-column: 1 / -1; margin: 0; color: var(--dsw-alias-state-error-primary);
      font-size: 12px; line-height: 18px; white-space: pre-wrap;
    }
    .${DIALOG_CLASS}-error:empty { display: none; }
    .${DIALOG_CLASS}-actions { display: flex; justify-content: flex-end; gap: 8px; }
    .${DIALOG_CLASS}-button {
      height: 30px; padding: 0 14px;
      border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
      background: transparent; color: var(--dsw-alias-label-primary);
      font: inherit; font-size: 13px; cursor: pointer;
    }
    .${DIALOG_CLASS}-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-button:disabled { opacity: .45; cursor: default; }
    .${DIALOG_CLASS}-primary {
      border-color: var(--dsw-alias-button-primary-fill);
      background: var(--dsw-alias-button-primary-fill);
      color: var(--dsw-alias-label-primary-inverted);
      font-weight: 500;
    }
    .${DIALOG_CLASS}-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
    .${DIALOG_CLASS}-destination-menu {
      position: fixed; z-index: 100010; min-width: 220px; max-width: 320px; padding: 4px;
      border-radius: var(--dsw-radius-md); border: 1px solid var(--dsw-alias-border-l4);
      background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary);
      box-shadow: 0 16px 40px var(--dsw-alias-bg-mask-3);
      font: 13px/20px var(--dsw-font-family, inherit);
    }
    .${DIALOG_CLASS}-destination-item {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      width: 100%; padding: 6px 8px; border: 0; border-radius: var(--dsw-radius-xs);
      background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left;
    }
    .${DIALOG_CLASS}-destination-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-destination-section {
      padding: 8px 8px 4px; color: var(--dsw-alias-label-caption);
      font-size: 11px; line-height: 16px;
    }
    .${DIALOG_CLASS}-destination-check { color: var(--dsw-alias-label-secondary); }
    .${DIALOG_CLASS}-destination-divider {
      height: 1px; margin: 4px 6px; background: var(--dsw-alias-border-l2);
    }
    .${DIALOG_CLASS}-destination-link { color: var(--dsw-alias-label-secondary); }
    .${DIALOG_CLASS}-browser-overlay {
      position: fixed; inset: 0; z-index: 100002; display: grid; place-items: center;
      padding: 24px; background: var(--dsw-alias-bg-mask-3);
    }
    .${DIALOG_CLASS}-browser { width: min(560px, calc(100vw - 48px)); max-height: 80vh; }
    .${DIALOG_CLASS}-browser-path-row { display: flex; gap: 8px; align-items: center; }
    .${DIALOG_CLASS}-up {
      flex: none; width: 30px; height: 30px; padding: 0;
      border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
      background: transparent; color: var(--dsw-alias-label-secondary); font-size: 14px; cursor: pointer;
    }
    .${DIALOG_CLASS}-up:hover { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-browser-path {
      flex: 1; min-width: 0; height: 30px; padding: 0 8px; box-sizing: border-box;
      border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
      background: transparent; color: var(--dsw-alias-label-primary);
      font: inherit; font-size: 13px; outline: none;
    }
    .${DIALOG_CLASS}-browser-path:focus { border-color: var(--dsw-alias-link); }
    .${DIALOG_CLASS}-browser-status { margin: 0; color: var(--dsw-alias-label-caption); font-size: 12px; line-height: 18px; }
    .${DIALOG_CLASS}-browser-list {
      flex: 1; min-height: 200px; max-height: 380px; overflow: auto; padding: 4px;
      border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm);
    }
    .${DIALOG_CLASS}-browser-entry {
      display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box;
      padding: 6px 8px; border: 0; border-radius: var(--dsw-radius-xs);
      background: transparent; color: var(--dsw-alias-label-primary);
      font: inherit; font-size: 13px; text-align: left; cursor: pointer;
    }
    .${DIALOG_CLASS}-browser-entry:hover { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-browser-empty { margin: 12px 8px; color: var(--dsw-alias-label-caption); font-size: 12px; }
    .${DIALOG_CLASS}-error-text { color: var(--dsw-alias-state-error-primary); }
  `
  if (existing === null) document.head.append(style)
}
