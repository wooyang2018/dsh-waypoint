/**
 * Show and rename the remote title of the currently selected blank mirror.
 *
 * DSH treats a blank Session as a placeholder: its list row shows the localized
 * New Session label, hides the row menu and ignores title double-clicks. That
 * rule stays intact here. A remote host can already have saved a title for a
 * Session with no `turn/start`, and only a currently selected mirror blank row
 * may reveal it. An unmaterialized plugin draft keeps the native blank label
 * but still offers Rename, because naming it materializes the remote Session.
 *
 * The installed client has no public seam that changes just that label, and the
 * plugin may not edit DSH packages. This module therefore adapts the rendered
 * row: it hides DSH's own title leaf, renders the remote title in its place, and
 * adds one Rename button to the same row. The list summary (`blank`, `title`,
 * ordering and search inputs) is never rewritten. React re-rendering is handled
 * by observing the row and restoring the native presentation as soon as the
 * Session stops being the selected, mirror-owned blank.
 *
 * Rename itself is not local. The dialog calls the Session controller's public
 * `using(...).binding.session.rename(title)` entry, whose host adapter forwards
 * a mirror to the remote log, and puts a refusal in the dialog instead of
 * writing an optimistic title.
 *
 * @module dsh-waypoint/client/mirrored-blank-title
 */

import type { Context } from '@deepseek-ai/cordis'
import type { MirrorTarget } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'

const STYLE_ID = 'dshwp-mirrored-blank-title-style'
const TITLE_MARKER = 'data-dshwp-mirrored-blank-title'
const BUTTON_CLASS = 'dshwp-blank-title-rename'

/** The list fields this module reads; a DSH summary also carries metadata it never touches. */
export interface BlankTitleSummary {
  readonly id: string
  readonly blank: boolean
  readonly title?: string
}

/** A Session controller reference narrowed to the rename operation it exposes. */
export interface BlankTitleSessionReference {
  readonly binding: {
    readonly session: {
      rename(title: string): Promise<SessionRenameResult>
    }
  }
}

/** The part of DSH's `RemoteResult` that the dialog needs to distinguish success from refusal. */
export type SessionRenameResult =
  | { readonly ok: true; readonly value: { readonly title: string; readonly seq: number } }
  | { readonly ok: false; readonly error: { readonly message: string } }

/** The controller face used here: list snapshots and the public reference-scoped callback. */
export interface BlankTitleSessions {
  readonly list?: {
    getSnapshot(): { readonly byId?: Readonly<Record<string, BlankTitleSummary>> }
    subscribe(listener: () => void): () => void
  }
  using?(
    target: string,
    options: { readonly source: 'workspaceOperation' },
    operation: (reference: BlankTitleSessionReference) => Promise<SessionRenameResult>,
  ): Promise<SessionRenameResult>
}

/** The selection source whose key is the main view's retained Session id. */
export interface BlankTitleSelection {
  getSnapshot(): { readonly key?: unknown }
  subscribe(listener: () => void): () => void
}

/** Whether the host reports an already materialized, mirrored remote Session. */
export function isMaterializedMirrorTarget(target: MirrorTarget): target is Exclude<MirrorTarget, null> {
  return target !== null
    && typeof target.hostId === 'string' && target.hostId.trim() !== ''
    && typeof target.remoteSessionId === 'string' && target.remoteSessionId.trim() !== ''
}

/**
 * Whether the host says this row belongs to a mirror, including a plugin blank
 * draft whose remote Session has not been created yet. Such a draft has no
 * remote title to display, but it still needs the rename entry: renaming it is
 * what materializes the remote Session and gives it a title.
 */
export function isMirrorOwnedBlankTarget(target: MirrorTarget): target is Exclude<MirrorTarget, null> {
  return target !== null
    && typeof target.hostId === 'string' && target.hostId.trim() !== ''
    && typeof target.remoteSessionId === 'string'
}

/**
 * Derive the title to render on one row without changing its summary.
 *
 * All four conditions are necessary: this is the selected row, DSH still calls
 * it blank, the host says the row is a materialized mirror, and the remote
 * projection carries visible title text. A titled blank is still blank, so the
 * returned string is presentation input only, never a replacement `title` or
 * `blank` value.
 *
 * @param summary - one `sessions.list` summary.
 * @param currentId - the main view's currently retained Session id.
 * @param target - the host's mirror ownership answer for that id.
 * @returns the remote title to display, or undefined to leave the native row alone.
 */
export function mirroredBlankTitle(
  summary: BlankTitleSummary,
  currentId: string | undefined | null,
  target: MirrorTarget,
): string | undefined {
  if (currentId === undefined || currentId === null || summary.id !== String(currentId)) return undefined
  if (summary.blank !== true) return undefined
  if (!isMaterializedMirrorTarget(target)) return undefined
  if (typeof summary.title !== 'string' || summary.title.trim() === '') return undefined
  return summary.title
}

/** The rendered title and Rename button this adapter currently owns on one row. */
interface AppliedRow {
  readonly rowId: string
  readonly row: HTMLElement
  readonly title?: HTMLElement
  readonly titleInner?: HTMLElement
  readonly button: HTMLButtonElement
  readonly nativeTitle: HTMLElement
  readonly savedDisplay: string
  renderedTitle?: string
}

/** The narrowing cast lives at the one boundary where Cordis hands over an untyped service. */
function sessionsFrom(ctx: Context): BlankTitleSessions | undefined {
  // Read the optional service without assuming every lightweight renderer host
  // (older panel tests, static previews) implements Cordis's registry method.
  if (typeof (ctx as unknown as { get?: unknown }).get !== 'function') return undefined
  const value = ctx.get('sessions') as unknown as BlankTitleSessions | undefined
  return value !== undefined && value !== null && typeof value === 'object' ? value : undefined
}

function selectionFrom(ctx: Context): BlankTitleSelection | undefined {
  const uiSession = (ctx as unknown as {
    readonly uiSession?: { readonly adapter?: { readonly current?: BlankTitleSelection } }
  }).uiSession
  return uiSession?.adapter?.current
}

function currentIdOf(selection: BlankTitleSelection | undefined, byId: Readonly<Record<string, BlankTitleSummary>>): string | undefined {
  try {
    const key = selection?.getSnapshot().key
    if (key !== undefined && key !== null && String(key) !== '') return String(key)
  } catch {
    // Fall through to the list's own retention fact.
  }
  for (const row of Object.values(byId)) {
    const retained = (row as BlankTitleSummary & { readonly retainedBy?: { readonly mainView?: number } }).retainedBy
    if ((retained?.mainView ?? 0) > 0 && typeof row.id === 'string' && row.id !== '') return row.id
  }
  return undefined
}

/**
 * Rename one Session through DSH's public controller call.
 *
 * The mirror host adapter intercepts this same RPC for a mirror, so no title is
 * written locally before the remote accepts it. A returned business failure is
 * rethrown with its own message for the dialog's alert; transport and callback
 * rejections propagate to the same place.
 *
 * @param ctx - client context exposing the optional `sessions` service.
 * @param sessionId - local id of the Session being renamed.
 * @param title - already trimmed title text entered in the dialog.
 * @returns nothing on acceptance.
 */
export async function renameMirroredSessionTitle(ctx: Context, sessionId: string, title: string): Promise<void> {
  const sessions = sessionsFrom(ctx)
  if (sessions === undefined || typeof sessions.using !== 'function') {
    throw new Error('Session controller is unavailable')
  }
  const result = await sessions.using(
    sessionId,
    { source: 'workspaceOperation' },
    reference => reference.binding.session.rename(title),
  )
  if (result !== null && typeof result === 'object' && result.ok === false) {
    const message = result.error?.message
    throw new Error(typeof message === 'string' && message.trim() !== '' ? message : 'rename failed')
  }
  if (result === null || typeof result !== 'object' || result.ok !== true) {
    throw new Error('rename returned no result')
  }
}

function errorMessage(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim() !== '') return reason.message
  if (typeof reason === 'string' && reason.trim() !== '') return reason
  return fallback
}

const STYLES = `
.dshwp-blank-title-rename {
  flex: none; display: inline-flex; align-items: center; height: 24px; margin-right: 4px;
  padding: 0 6px; border: 0; border-radius: var(--dsw-radius-sm, 6px);
  background: transparent; color: var(--dsw-alias-label-tertiary);
  font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; white-space: nowrap;
}
.dshwp-blank-title-rename:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
}
.dshwp-blank-title-rename:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: -2px; }
.dshwp-blank-title-rename:disabled { opacity: .45; cursor: default; }
.dshwp-blank-title-overlay {
  position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
  padding: 24px; background: var(--dsw-alias-bg-mask-1, var(--dsw-alias-bg-mask-3));
  font: 14px/22px var(--dsw-font-family, inherit);
}
.dshwp-blank-title-dialog {
  box-sizing: border-box; width: min(380px, 100%); display: flex; flex-direction: column; gap: 16px;
  padding: 22px 24px 24px; border-radius: var(--dsw-radius-panel, var(--dsw-radius-lg, 12px));
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent, 0 16px 40px var(--dsw-alias-bg-mask-3));
}
.dshwp-blank-title-dialog-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dshwp-blank-title-dialog-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
.dshwp-blank-title-dialog-close {
  flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px;
  padding: 0; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent;
  color: var(--dsw-alias-label-tertiary); font-size: 18px; line-height: 1; cursor: pointer;
}
.dshwp-blank-title-dialog-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dshwp-blank-title-dialog-input {
  box-sizing: border-box; width: 100%; height: 44px; padding: 7px 14px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-lg, 12px);
  background: transparent; color: var(--dsw-alias-label-primary);
  font: inherit; font-weight: 400; outline: none;
}
.dshwp-blank-title-dialog-input:focus { border-color: var(--dsw-alias-link); }
.dshwp-blank-title-dialog-input:disabled { color: var(--dsw-alias-label-dimmed); }
.dshwp-blank-title-dialog-error {
  margin-top: 8px; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; white-space: pre-wrap;
}
.dshwp-blank-title-dialog-error:empty { display: none; }
.dshwp-blank-title-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.dshwp-blank-title-dialog-button {
  box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 36px;
  padding: 0 14px; border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 8px);
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer;
}
.dshwp-blank-title-dialog-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dshwp-blank-title-dialog-primary {
  border-color: var(--dsw-alias-button-primary-fill); background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-primary-inverted));
}
.dshwp-blank-title-dialog-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dshwp-blank-title-dialog-button:disabled, .dshwp-blank-title-dialog-close:disabled { opacity: .4; cursor: not-allowed; }
`

/** Hide the native title leaf in place; React keeps ownership of its text and child nodes. */
function hideNativeTitle(element: HTMLElement): void {
  element.style.display = 'none'
}

/** Restore whatever inline display value the native leaf had before this adapter hid it. */
function restoreNativeTitle(element: HTMLElement, saved: string): void {
  element.style.display = saved
}

/**
 * Install the selected blank-row title presentation and rename entry once per client mount.
 *
 * Without a browser DOM, a Session list, or the main-view selection source the
 * installer is a quiet no-op. All row mutations add up to one hidden native
 * title, one replacement title and one button on the current eligible row, plus
 * one stylesheet; the returned disposer removes them, closes any dialog and
 * unsubscribes the list and selection observers.
 *
 * @param ctx - browser context carrying `uiSession` and optional `sessions`.
 * @param api - host API whose `sessionMirror` decides whether the row belongs to a mirror.
 * @param t - plugin locale face.
 * @returns an idempotent disposer suitable for `ctx.effect`.
 */
export function installMirroredBlankTitle(ctx: Context, api: Pick<HostsApi, 'sessionMirror'>, t: Translate): () => void {
  const sessions = sessionsFrom(ctx)
  const list = sessions?.list
  const selection = selectionFrom(ctx)
  if (typeof document === 'undefined' || typeof document.createElement !== 'function'
    || document.head === undefined || list === undefined || typeof list.getSnapshot !== 'function'
    || typeof list.subscribe !== 'function') {
    return () => {}
  }

  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLES
  document.head.append(style)

  let disposed = false
  let scheduled = false
  let generation = 0
  let currentRowId: string | undefined
  let currentTitle: string | undefined
  let renameable = false
  let applied: AppliedRow | undefined
  let activeDialog: { close(force?: boolean): void } | undefined
  const mirrored = new Map<string, Exclude<MirrorTarget, null>>()
  const unsubscribers: Array<() => void> = []

  const cleanupApplied = (): void => {
    if (applied === undefined) return
    const current = applied
    applied = undefined
    if (current.title !== undefined) restoreNativeTitle(current.nativeTitle, current.savedDisplay)
    current.title?.remove()
    current.button.remove()
    const previous = current.row.getAttribute(TITLE_MARKER)
    if ((previous === '1' || previous === 'true') && typeof current.row.removeAttribute === 'function') {
      current.row.removeAttribute(TITLE_MARKER)
    }
  }

  const findRow = (rowId: string): HTMLElement | undefined => {
    // The sidebar lives in the body. The attribute selector is the browser's
    // fast path; the div fallback keeps the contract narrow enough for DOM
    // doubles that implement only tag selectors.
    const wanted = `session:${rowId}`
    const rows = document.body.querySelectorAll<HTMLElement>('[data-row-key]')
    if (rows.length > 0) {
      for (let index = 0; index < rows.length; index += 1) {
        const node = rows[index]
        if (node !== undefined && node.getAttribute('data-row-key') === wanted) return node
      }
      return undefined
    }
    const divs = document.body.querySelectorAll<HTMLElement>('div')
    for (let index = 0; index < divs.length; index += 1) {
      const node = divs[index]
      if (node !== undefined && node.getAttribute('data-row-key') === wanted) return node
    }
    return undefined
  }

  const openDialog = (sessionId: string, seedTitle: string, opener: HTMLElement): void => {
    if (disposed) return
    activeDialog?.close(true)
    const overlay = document.createElement('div')
    overlay.className = 'dshwp-blank-title-overlay'
    overlay.setAttribute('role', 'presentation')
    const dialog = document.createElement('div')
    dialog.className = 'dshwp-blank-title-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', t('mirrorTitle.dialogTitle'))
    const head = document.createElement('div')
    head.className = 'dshwp-blank-title-dialog-head'
    const heading = document.createElement('h2')
    heading.className = 'dshwp-blank-title-dialog-title'
    heading.textContent = t('mirrorTitle.dialogTitle')
    const closeButton = document.createElement('button')
    closeButton.type = 'button'
    closeButton.className = 'dshwp-blank-title-dialog-close'
    closeButton.setAttribute('aria-label', t('dialog.close'))
    closeButton.textContent = '×'
    head.append(heading, closeButton)
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'dshwp-blank-title-dialog-input'
    input.setAttribute('aria-label', t('mirrorTitle.name'))
    input.value = seedTitle
    input.spellcheck = false
    input.autocomplete = 'off'
    const error = document.createElement('div')
    error.className = 'dshwp-blank-title-dialog-error'
    error.setAttribute('role', 'alert')
    error.textContent = ''
    const actions = document.createElement('div')
    actions.className = 'dshwp-blank-title-dialog-actions'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'dshwp-blank-title-dialog-button'
    cancel.textContent = t('dialog.cancel')
    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.className = 'dshwp-blank-title-dialog-button dshwp-blank-title-dialog-primary'
    confirm.textContent = t('mirrorTitle.confirm')
    actions.append(cancel, confirm)
    dialog.append(head, input, error, actions)
    overlay.append(dialog)
    document.body.append(overlay)

    let closed = false
    let renaming = false
    let composing = false
    const draft = (): string => String(input.value ?? '').trim()
    const refreshButtons = (): void => {
      input.disabled = renaming
      cancel.disabled = renaming
      closeButton.disabled = renaming
      confirm.disabled = renaming || draft() === ''
    }
    const close = (force = false): void => {
      if (closed) return
      if (renaming && !force) return
      closed = true
      overlay.remove()
      if (activeDialog === handle) activeDialog = undefined
      if (!force && !disposed) opener.focus?.()
    }
    const confirmRename = (): void => {
      if (closed || disposed || renaming) return
      const title = draft()
      if (title === '') return
      renaming = true
      error.textContent = ''
      refreshButtons()
      void renameMirroredSessionTitle(ctx, sessionId, title).then(() => {
        if (closed || disposed) return
        renaming = false
        close()
      }, (reason: unknown) => {
        if (closed || disposed) return
        renaming = false
        error.textContent = errorMessage(reason, t('mirrorTitle.failed'))
        refreshButtons()
        input.focus?.()
      })
    }
    const handle = { close }
    activeDialog = handle
    input.addEventListener('input', () => {
      error.textContent = ''
      refreshButtons()
    })
    input.addEventListener('compositionstart', () => { composing = true })
    input.addEventListener('compositionend', () => { composing = false })
    closeButton.addEventListener('click', () => { close() })
    cancel.addEventListener('click', () => { close() })
    confirm.addEventListener('click', () => { confirmRename() })
    overlay.addEventListener('click', (event: unknown) => {
      if ((event as { readonly target?: unknown }).target === overlay) close()
    })
    overlay.addEventListener('keydown', (event: unknown) => {
      const keyEvent = event as { readonly key?: string; readonly target?: unknown; readonly isComposing?: boolean; preventDefault(): void; stopPropagation(): void }
      if (keyEvent.isComposing === true || composing) return
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        keyEvent.stopPropagation()
        close()
        return
      }
      if (keyEvent.key === 'Enter' && keyEvent.target === input) {
        keyEvent.preventDefault()
        confirmRename()
      }
    })
    dialog.addEventListener('click', (event: unknown) => { (event as { stopPropagation(): void }).stopPropagation() })
    refreshButtons()
    input.focus?.()
    if (typeof input.select === 'function') input.select()
  }

  const syncDom = (): void => {
    if (disposed) return
    if (!renameable || currentRowId === undefined) {
      cleanupApplied()
      return
    }
    if (applied !== undefined && (applied.rowId !== currentRowId
      || applied.row.parentNode === null
      || (applied.title !== undefined && applied.title.parentNode !== applied.row)
      || applied.button.parentNode !== applied.row)) {
      cleanupApplied()
    }
    if (applied !== undefined) {
      // A pending draft gains its remote title after the rename materializes it.
      // Rebuild the row presentation when the title appears or disappears.
      if ((currentTitle === undefined) !== (applied.title === undefined)) {
        cleanupApplied()
      } else {
        if (applied.title !== undefined) {
          hideNativeTitle(applied.nativeTitle)
          if (applied.renderedTitle !== currentTitle) {
            if (applied.titleInner !== undefined) applied.titleInner.textContent = currentTitle ?? ''
            applied.renderedTitle = currentTitle
            applied.button.setAttribute('aria-label', t('mirrorTitle.rename'))
          }
        }
        return
      }
    }
    const row = findRow(currentRowId)
    if (row === undefined) return
    const nativeTitle = row.children[1] as HTMLElement | undefined
    if (nativeTitle === undefined || nativeTitle === null || nativeTitle.getAttribute(TITLE_MARKER) !== null) return
    const savedDisplay = nativeTitle.style.display
    let titleEl: HTMLElement | undefined
    let titleInner: HTMLElement | undefined
    if (currentTitle !== undefined) {
      titleEl = document.createElement('span')
      titleEl.className = `${nativeTitle.className} dshwp-mirrored-blank-title`
      titleEl.setAttribute(TITLE_MARKER, '1')
      titleInner = document.createElement('span')
      const firstChild = nativeTitle.children?.[0] as HTMLElement | undefined
      const nativeInner = (firstChild ?? nativeTitle.firstElementChild ?? null) as HTMLElement | null
      if (nativeInner !== null && typeof nativeInner.className === 'string') titleInner.className = nativeInner.className
      titleInner.textContent = currentTitle
      titleEl.append(titleInner)
    }
    const button = document.createElement('button')
    button.type = 'button'
    button.className = BUTTON_CLASS
    button.textContent = t('mirrorTitle.rename')
    button.setAttribute('aria-label', t('mirrorTitle.rename'))
    const rowId = currentRowId
    const titled = currentTitle ?? ''
    button.addEventListener('click', (event: unknown) => {
      const click = event as { stopPropagation?: () => void; preventDefault?: () => void }
      click.stopPropagation?.()
      click.preventDefault?.()
      // The projection may have converged after this button was created; seed
      // from what the row currently presents rather than the creation title.
      openDialog(rowId, applied?.renderedTitle ?? titled, button)
    })
    if (titleEl !== undefined) {
      hideNativeTitle(nativeTitle)
      row.append(titleEl, button)
    } else {
      row.append(button)
    }
    row.setAttribute(TITLE_MARKER, '1')
    applied = {
      rowId: currentRowId,
      row,
      title: titleEl,
      titleInner,
      button,
      nativeTitle,
      savedDisplay,
      renderedTitle: currentTitle,
    }
  }

  const refresh = (): void => {
    if (disposed) return
    let raw: unknown
    try {
      raw = list.getSnapshot()
    } catch {
      return
    }
    const byId = raw !== null && typeof raw === 'object'
      ? (raw as { readonly byId?: Readonly<Record<string, BlankTitleSummary>> }).byId
      : undefined
    if (byId === undefined || byId === null || typeof byId !== 'object') {
      renameable = false
      syncDom()
      return
    }
    const currentId = currentIdOf(selection, byId)
    const summary = currentId === undefined ? undefined : byId[currentId]
    if (currentId === undefined || summary === undefined || summary.id !== currentId
      || summary.blank !== true) {
      ++generation
      if (activeDialog !== undefined) activeDialog.close(true)
      renameable = false
      syncDom()
      return
    }
    const title = typeof summary.title === 'string' && summary.title.trim() !== '' ? summary.title : undefined
    // A rename dialog belongs to the row that opened it. Selecting any other
    // Session ends that edit, even while the new row's ownership is still being
    // asked for (the old row remains visible until that answer arrives).
    if (activeDialog !== undefined && applied?.rowId !== undefined && applied.rowId !== currentId) {
      activeDialog.close(true)
    }
    const known = mirrored.get(currentId)
    if (known !== undefined && isMaterializedMirrorTarget(known)) {
      // Positive ownership for one local id survives list refreshes; a row that
      // stops being the current named blank was already restored above.
      currentRowId = currentId
      currentTitle = title
      renameable = true
      syncDom()
      return
    }
    currentRowId = currentId
    currentTitle = title
    if (applied?.rowId !== currentId) {
      renameable = false
      syncDom()
    }
    const token = ++generation
    void api.sessionMirror(currentId).then((target) => {
      if (disposed || token !== generation) return
      if (isMirrorOwnedBlankTarget(target)) {
        renameable = true
        if (isMaterializedMirrorTarget(target)) {
          mirrored.set(currentId, target)
        } else {
          mirrored.delete(currentId)
        }
      } else {
        renameable = false
        mirrored.delete(currentId)
      }
      syncDom()
    }, () => {
      if (disposed || token !== generation) return
      renameable = false
      mirrored.delete(currentId)
      syncDom()
    })
  }

  const schedule = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    void Promise.resolve().then(() => {
      scheduled = false
      if (!disposed) refresh()
    })
  }

  try {
    const stopList = list.subscribe(schedule)
    if (typeof stopList === 'function') unsubscribers.push(stopList)
  } catch {
    // A broken subscription leaves the initial scan working and never breaks plugin activation.
  }
  if (selection !== undefined && typeof selection.subscribe === 'function') {
    try {
      const stopSelection = selection.subscribe(schedule)
      if (typeof stopSelection === 'function') unsubscribers.push(stopSelection)
    } catch {
      // Same fail-open observation path as the list subscription.
    }
  }
  let observer: MutationObserver | undefined
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-row-key', 'class', 'role'],
    })
  }
  schedule()

  return () => {
    if (disposed) return
    disposed = true
    ++generation
    observer?.disconnect()
    for (const unsubscribe of unsubscribers.splice(0)) {
      try { unsubscribe() } catch { /* the mounted store owns its listener list */ }
    }
    activeDialog?.close(true)
    cleanupApplied()
    style.remove()
  }
}
