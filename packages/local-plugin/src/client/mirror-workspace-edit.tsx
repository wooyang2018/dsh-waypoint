/**
 * The mirrored “Edit workspace” dialog.
 *
 * DSH 0.4.0-rc.1's native Edit workspace dialog reads this machine's own
 * `workspaces.environments` and `workspaces.checkResources`, so it cannot show
 * or edit a mirrored workspace's directories: those live on the owning Host, and
 * the local environment store would `stat` remote paths on this machine. The
 * plugin therefore redirects `ctx.uiWorkspace.editProject` for mirrored
 * workspaces to this dialog, which reads the live title and default environment
 * from the Host on every open and forwards every check, rename and folder write
 * to it. Local workspaces keep the native dialog untouched.
 *
 * The dialog is a DOM tree (no React) for the same reason the workspace-add
 * dialog is: it is invoked imperatively from a service method, not rendered
 * through a slot. It never occupies `workspace.dialogs.directoryFlow`; remote
 * folder picking reuses `pickRemoteDirectory`, the same browser the create
 * dialog already uses.
 *
 * @module dsh-waypoint/client/mirror-workspace-edit
 */

import type { RemoteEnvironmentResource } from '@dsh-waypoint/protocol'
import type { Context } from '@deepseek-ai/cordis'
import type { HostsApi } from './api.ts'
import { localizedError } from './errors.ts'
import type { Translate } from './locale.ts'
import { pickRemoteDirectory } from './workspace-add.ts'

const DIALOG_CLASS = 'dshwp-mirror-workspace-edit'

/** One copy of the dialog on screen at a time; opening a second closes the first. */
let closeCurrent: (() => void) | undefined

/** What the edit flow needs beyond the dialog's own state. */
interface EditFlowContext {
  readonly ctx: Context
  readonly api: HostsApi
  readonly t: Translate
}

/** A failed save, classified the way the native dialog classifies it. */
type SaveFailure =
  | { readonly kind: 'foldersInvalid' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'saveFailed' }

/**
 * Read the remote code a host API failure carries.
 *
 * The Host API envelope keeps the local `RemoteHostsService` code (`agent/error`
 * for most remote failures) and carries the owning Host's own code under
 * `details.remoteCode` — the same place `remote/files.ts` and the Schedule
 * adapter read it. The native `workspace/environment-*` codes are only ever on
 * the remote side, so `remoteCode` must win over the local `code`.
 */
function failureCode(failure: unknown): string | undefined {
  if (typeof failure !== 'object' || failure === null) return undefined
  const remote = (failure as { details?: { remoteCode?: unknown } }).details?.remoteCode
  if (typeof remote === 'string') return remote
  const code = (failure as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * Classify one save failure by the host's code, as the native dialog does:
 * `workspace/environment-resources-invalid` is a folder problem,
 * `workspace/environment-not-found`/`workspace/not-found` mean the workspace is
 * gone, everything else is the generic save failure.
 */
function classifyFailure(failure: unknown): SaveFailure {
  const code = failureCode(failure)
  if (code === 'workspace/environment-resources-invalid') return { kind: 'foldersInvalid' }
  if (code === 'workspace/not-found' || code === 'workspace/environment-not-found') return { kind: 'gone' }
  return { kind: 'saveFailed' }
}

/** Render one save failure through the plugin's localized copy. */
function failureText(failure: SaveFailure, anyUnavailable: boolean, t: Translate): string {
  if (failure.kind === 'foldersInvalid') {
    return anyUnavailable ? t('mirrorEdit.error.foldersUnavailable') : t('mirrorEdit.error.foldersInvalid')
  }
  return failure.kind === 'gone' ? t('mirrorEdit.error.gone') : t('mirrorEdit.error.saveFailed')
}

/** Path element name and parent for display: the last segment and what precedes it. */
function pathParts(path: string): { readonly name: string; readonly parent: string } {
  const trimmed = path.replace(/[/\\]+$/u, '')
  if (trimmed === '') return { name: path, parent: '' }
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1
  const directory = trimmed.slice(0, cut)
  const name = trimmed.slice(cut)
  const root = /^(?:[/\\]|[A-Za-z]:[/\\])$/u.test(directory)
  return { name, parent: root ? directory : directory.replace(/[/\\]+$/u, '') }
}

/** Whether two ordered resource lists describe the same folders. */
function sameResources(left: readonly RemoteEnvironmentResource[], right: readonly RemoteEnvironmentResource[]): boolean {
  if (left.length !== right.length) return false
  return left.every((resource, index) => resource.path === right[index]?.path)
}

/** Install the dialog's stylesheet once. Colours come from Harness tokens. */
function ensureStyles(): void {
  const existing = document.getElementById('dshwp-mirror-workspace-edit-style')
  const style = existing instanceof HTMLStyleElement ? existing : document.createElement('style')
  style.id = 'dshwp-mirror-workspace-edit-style'
  style.textContent = `
    .${DIALOG_CLASS}-overlay {
      position: fixed; inset: 0; z-index: 100001; display: grid; place-items: center;
      padding: 24px; background: var(--dsw-alias-bg-mask-3);
    }
    .${DIALOG_CLASS} {
      width: min(480px, calc(100vw - 48px));
      box-sizing: border-box; padding: 20px; display: flex; flex-direction: column; gap: 12px;
      border-radius: var(--dsw-radius-md); border: 1px solid var(--dsw-alias-border-l4);
      background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
      box-shadow: 0 24px 64px var(--dsw-alias-bg-mask-3);
      font: 13px/20px var(--dsw-font-family, inherit);
    }
    .${DIALOG_CLASS}-title { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; }
    .${DIALOG_CLASS}-name {
      box-sizing: border-box; width: 100%; height: 44px; padding: 7px 14px;
      border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-lg);
      background: transparent; color: var(--dsw-alias-label-primary); outline: none;
      font-size: 14px; font-weight: 400; line-height: 22px;
    }
    .${DIALOG_CLASS}-name:disabled { color: var(--dsw-alias-label-dimmed); }
    .${DIALOG_CLASS}-label {
      margin: 4px 0 0; font: var(--dsw-font-xxs-12);
      color: var(--dsw-alias-label-secondary);
    }
    .${DIALOG_CLASS}-list {
      margin: 0; padding: 0; list-style: none; overflow: hidden;
      border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-lg);
    }
    .${DIALOG_CLASS}-row {
      display: flex; align-items: center; gap: 8px; min-height: 40px;
      padding: 0 6px 0 14px; color: var(--dsw-alias-label-primary);
      font-size: 13px; line-height: 20px;
    }
    .${DIALOG_CLASS}-row + .${DIALOG_CLASS}-row { border-top: .5px solid var(--dsw-alias-border-l2); }
    .${DIALOG_CLASS}-folder {
      flex: 1 1 0; min-width: 0; display: flex; align-items: baseline;
      white-space: nowrap;
    }
    .${DIALOG_CLASS}-folderName { overflow: hidden; text-overflow: ellipsis; flex: 0 auto; min-width: 0; }
    .${DIALOG_CLASS}-folderParent {
      flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis;
      color: var(--dsw-alias-label-tertiary);
    }
    .${DIALOG_CLASS}-folderParent:before { content: "·"; padding: 0 4px; }
    .${DIALOG_CLASS}-unavailable {
      box-sizing: border-box; flex: none; margin-inline-start: 8px; padding: 0 5px;
      height: 16px; display: inline-flex; align-items: center; border-radius: 999px;
      background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);
      color: var(--dsw-alias-state-warn-label); font-size: 11px; font-weight: 500; line-height: 16px;
    }
    .${DIALOG_CLASS}-main {
      flex: none; padding: 0 10px; font: var(--dsw-font-xxs-12);
      color: var(--dsw-alias-label-tertiary);
    }
    .${DIALOG_CLASS}-action {
      flex: none; height: 24px; padding: 0 8px;
      border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
      background: transparent; color: var(--dsw-alias-label-secondary);
      font: inherit; font-size: 12px; cursor: pointer;
    }
    .${DIALOG_CLASS}-action:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-action:disabled { opacity: .45; cursor: default; }
    .${DIALOG_CLASS}-add {
      width: 100%; min-height: 40px; display: flex; align-items: center; gap: 8px;
      padding: 0 14px; border: .5px solid var(--dsw-alias-border-l4);
      background: transparent; color: var(--dsw-alias-label-secondary);
      font: inherit; font-size: 13px; line-height: 20px; cursor: pointer;
    }
    .${DIALOG_CLASS}-add:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-add:disabled { cursor: default; opacity: .45; }
    .${DIALOG_CLASS}-hint { margin: 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
    .${DIALOG_CLASS}-error {
      margin: 0; color: var(--dsw-alias-state-error-primary);
      font-size: 12px; line-height: 18px;
    }
    .${DIALOG_CLASS}-error:empty { display: none; }
    .${DIALOG_CLASS}-actions { display: flex; justify-content: flex-end; gap: 8px; }
    .${DIALOG_CLASS}-button {
      height: 30px; padding: 0 14px; border-radius: var(--dsw-radius-sm);
      border: 1px solid var(--dsw-alias-border-l4);
      background: transparent; color: var(--dsw-alias-label-primary);
      font: inherit; font-size: 13px; cursor: pointer;
    }
    .${DIALOG_CLASS}-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
    .${DIALOG_CLASS}-button:disabled { opacity: .45; cursor: default; }
    .${DIALOG_CLASS}-primary {
      border-color: var(--dsw-alias-button-primary-fill);
      background: var(--dsw-alias-button-primary-fill);
      color: var(--dsw-alias-button-primary-label);
    }
  `
  if (!(existing instanceof HTMLStyleElement)) document.head?.append(style)
}

/**
 * Open the mirrored “Edit workspace” dialog for one local mirrored workspace id.
 *
 * The dialog loads the live title and default environment from the Host before
 * showing the folder list. It keeps only the draft the user is editing in memory:
 * nothing about the remote environment is persisted locally.
 *
 * @param flow - context, API and translator shared by the plugin's dialogs.
 * @param localWorkspaceId - the local workspace row's id; the Host resolves it.
 */
export function openMirrorWorkspaceEdit(flow: EditFlowContext, localWorkspaceId: string): void {
  closeCurrent?.()
  ensureStyles()

  const overlay = document.createElement('div')
  overlay.className = `${DIALOG_CLASS}-overlay`
  overlay.setAttribute('role', 'presentation')
  const dialog = document.createElement('div')
  dialog.className = DIALOG_CLASS
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', flow.t('mirrorEdit.title'))

  const title = document.createElement('h2')
  title.className = `${DIALOG_CLASS}-title`
  title.textContent = flow.t('mirrorEdit.title')

  const nameInput = document.createElement('input')
  nameInput.className = `${DIALOG_CLASS}-name`
  nameInput.autocomplete = 'off'
  nameInput.spellcheck = false
  nameInput.setAttribute('aria-label', flow.t('mirrorEdit.name'))

  const foldersLabel = document.createElement('div')
  foldersLabel.className = `${DIALOG_CLASS}-label`
  foldersLabel.textContent = flow.t('mirrorEdit.folders')

  const list = document.createElement('ul')
  list.className = `${DIALOG_CLASS}-list`
  list.setAttribute('aria-labelledby', 'dshwp-mirror-workspace-edit-folders')

  const addButton = document.createElement('button')
  addButton.type = 'button'
  addButton.className = `${DIALOG_CLASS}-add`
  addButton.textContent = `+ ${flow.t('mirrorEdit.addFolder')}`

  const hint = document.createElement('p')
  hint.className = `${DIALOG_CLASS}-hint`
  hint.textContent = flow.t('mirrorEdit.foldersHint')

  const errorLine = document.createElement('div')
  errorLine.className = `${DIALOG_CLASS}-error`
  errorLine.setAttribute('role', 'alert')

  const actions = document.createElement('div')
  actions.className = `${DIALOG_CLASS}-actions`
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = `${DIALOG_CLASS}-button`
  cancel.textContent = flow.t('mirrorEdit.cancel')
  const save = document.createElement('button')
  save.type = 'button'
  save.className = `${DIALOG_CLASS}-button ${DIALOG_CLASS}-primary`
  save.textContent = flow.t('mirrorEdit.save')
  actions.append(cancel, save)

  dialog.append(title, nameInput, foldersLabel, list, addButton, hint, errorLine, actions)
  overlay.append(dialog)
  document.body.append(overlay)

  // The live values read from the Host. `null` while loading, so no control can
  // submit a draft that was never seeded from the Host.
  let savedTitle: string | null = null
  let savedResources: RemoteEnvironmentResource[] | null = null
  let folders: RemoteEnvironmentResource[] = []
  let unavailable = new Set<string>()
  let saving = false
  let closed = false
  let loadError: string | null = null
  let pickerOpen = false
  let closePicker: (() => void) | undefined

  const update = (): void => {
    const loaded = savedTitle !== null && savedResources !== null
    nameInput.disabled = saving || !loaded
    addButton.disabled = saving || !loaded || pickerOpen
    cancel.disabled = saving
    save.disabled = saving || !loaded || nameInput.value.trim() === '' || loadError !== null
    for (const button of list.querySelectorAll('button')) {
      (button as HTMLButtonElement).disabled = saving
    }
  }

  const renderFolders = (): void => {
    list.replaceChildren()
    for (const [index, resource] of folders.entries()) {
      const row = document.createElement('li')
      row.className = `${DIALOG_CLASS}-row`
      const isUnavailable = unavailable.has(resource.path)
      if (isUnavailable) row.setAttribute('data-unavailable', '')
      const folder = document.createElement('span')
      folder.className = `${DIALOG_CLASS}-folder`
      folder.setAttribute('title', resource.path)
      const { name, parent } = pathParts(resource.path)
      const folderName = document.createElement('span')
      folderName.className = `${DIALOG_CLASS}-folderName`
      folderName.textContent = name
      folder.append(folderName)
      if (isUnavailable) {
        const tag = document.createElement('span')
        tag.className = `${DIALOG_CLASS}-unavailable`
        tag.textContent = flow.t('mirrorEdit.unavailable')
        folder.append(tag)
      } else if (parent !== '') {
        const parentSpan = document.createElement('span')
        parentSpan.className = `${DIALOG_CLASS}-folderParent`
        parentSpan.textContent = parent
        folder.append(parentSpan)
      }
      row.append(folder)
      if (index === 0 && folders.length > 1) {
        const mainTag = document.createElement('span')
        mainTag.className = `${DIALOG_CLASS}-main`
        mainTag.textContent = flow.t('mirrorEdit.main')
        row.append(mainTag)
      } else if (index > 0) {
        const makeMain = document.createElement('button')
        makeMain.type = 'button'
        makeMain.className = `${DIALOG_CLASS}-action`
        makeMain.textContent = flow.t('mirrorEdit.makeMain')
        makeMain.disabled = saving || isUnavailable
        makeMain.addEventListener('click', () => {
          folders = [resource, ...folders.filter(other => other !== resource)]
          errorLine.textContent = ''
          renderFolders()
          update()
        })
        row.append(makeMain)
      }
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = `${DIALOG_CLASS}-action`
      remove.setAttribute('aria-label', flow.t('mirrorEdit.remove').replace('{name}', name))
      remove.textContent = '×'
      remove.disabled = saving || folders.length === 1
      remove.addEventListener('click', () => {
        folders = folders.filter(other => other !== resource)
        errorLine.textContent = ''
        renderFolders()
        update()
      })
      row.append(remove)
      list.append(row)
    }
    update()
  }

  /**
   * Check the draft list on the Host and mark unavailable folders.
   *
   * Best-effort: a failed check clears the marks rather than inventing them, and
   * never blocks saving — `updateWorkspaceEnvironment` is the final judge.
   */
  let checkSeq = 0
  const checkFolders = async (resources: readonly RemoteEnvironmentResource[]): Promise<void> => {
    const seq = ++checkSeq
    try {
      const result = await flow.api.mirrorWorkspaceCheckResources(localWorkspaceId, [...resources])
      if (seq !== checkSeq || closed) return
      unavailable = new Set(result.unavailable.map(resource => resource.path))
    } catch {
      if (seq !== checkSeq || closed) return
      unavailable = new Set()
    }
    renderFolders()
  }

  const close = (): void => {
    if (closed) return
    closePicker?.()
    closed = true
    overlay.remove()
    window.removeEventListener('keydown', keyHandler, true)
    overlay.removeEventListener('pointerdown', outside, true)
    if (closeCurrent === close) closeCurrent = undefined
  }
  const keyHandler = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !saving) close()
  }
  const outside = (event: Event): void => {
    if (event.target === overlay && !saving) close()
  }
  window.addEventListener('keydown', keyHandler, true)
  overlay.addEventListener('pointerdown', outside, true)
  cancel.addEventListener('click', close)
  nameInput.addEventListener('input', () => { errorLine.textContent = ''; update() })
  addButton.addEventListener('click', () => {
    if (savedTitle === null || savedResources === null) return
    if (pickerOpen) return
    pickerOpen = true
    void flow.api.state().then(state => {
      const mirrored = state.mirroredWorkspaces.find(workspace => workspace.id === localWorkspaceId)
      const host = state.hosts.find(item => item.id === mirrored?.hostId)
      if (host === undefined || host.phase !== 'connected') {
        pickerOpen = false
        errorLine.textContent = flow.t('mirrorEdit.error.notConnected')
        update()
        return
      }
      const startPath = folders[0]?.path ?? '~'
      closePicker = () => {
        pickerOpen = false
        closePicker = undefined
        update()
      }
      void pickRemoteDirectory({ api: flow.api, t: flow.t, host, initialPath: startPath }, path => {
        pickerOpen = false
        closePicker = undefined
        if (!folders.some(resource => resource.path === path)) {
          folders = [...folders, { kind: 'dir', path }]
          errorLine.textContent = ''
          renderFolders()
        }
        update()
        void checkFolders(folders)
      }).finally(() => {
        if (pickerOpen) {
          pickerOpen = false
          closePicker = undefined
          update()
        }
      })
    }).catch((failure: unknown) => {
      pickerOpen = false
      errorLine.textContent = localizedError(flow.t, failure, flow.t('mirrorEdit.error.saveFailed'))
      update()
    })
  })

  save.addEventListener('click', () => {
    if (saving || savedTitle === null || savedResources === null) return
    const nextTitle = nameInput.value.trim()
    if (nextTitle === '') return
    const titleChanged = nextTitle !== savedTitle
    const foldersChanged = !sameResources(folders, savedResources)
    if (!titleChanged && !foldersChanged) {
      close()
      return
    }
    saving = true
    errorLine.textContent = ''
    update()
    void (async () => {
      try {
        // Rename first, then folders, matching the native dialog. No rollback:
        // a rename that succeeded stays applied when the folder write fails.
        if (titleChanged) {
          const renamed = await flow.api.mirrorWorkspaceRename(localWorkspaceId, nextTitle)
          savedTitle = renamed.title
          nameInput.value = renamed.title
        }
        if (foldersChanged) {
          const updated = await flow.api.mirrorWorkspaceUpdateEnvironment(
            localWorkspaceId,
            folders,
          )
          savedResources = [...updated.environment.resources]
          folders = [...updated.environment.resources]
          renderFolders()
        }
        close()
      } catch (failure) {
        saving = false
        if (closed) return
        const classification = classifyFailure(failure)
        errorLine.textContent = failureText(classification, folders.some(folder => unavailable.has(folder.path)), flow.t)
        update()
        if (classification.kind === 'foldersInvalid') void checkFolders(folders)
      }
    })()
  })
  closeCurrent = close

  void (async () => {
    try {
      const current = await flow.api.mirrorWorkspaceEnvironment(localWorkspaceId)
      if (closed) return
      savedTitle = current.title
      savedResources = [...current.environment.resources]
      folders = [...current.environment.resources]
      nameInput.value = current.title
      renderFolders()
      await checkFolders(folders)
    } catch (failure) {
      if (closed) return
      loadError = localizedError(flow.t, failure, flow.t('mirrorEdit.error.saveFailed'))
      errorLine.textContent = loadError
      update()
    }
  })()

  update()
  nameInput.focus()
}
