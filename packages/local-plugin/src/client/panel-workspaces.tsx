/**
 * The workspace list of one host.
 *
 * It owns the seven pieces of state that describe that list — the rows, whether the
 * last read failed, the add-field draft, which row is being renamed and what the
 * draft says, which row awaits its delete confirmation, the last row-action error,
 * and the last manual-sync report. All of it used to live on the page alongside the
 * host registry and two other regions, so editing "rename a workspace" touched the
 * same 25-hook component that draws the discovery list.
 *
 * The one page-level fact it needs is `busy`: a workspace action parks the whole
 * page's buttons, because a second click while a row is being deleted would work on
 * a registration the first click is already removing.
 *
 * @module dsh-waypoint/client/panel-workspaces
 */
import { useEffect, useRef, useState } from 'react'
import type { HostView } from '../hosts/types.ts'
import type { HostWorkspace } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import { copyText } from './clipboard.ts'
import { reloadUntil as waitForReload } from './reload-until.ts'
import { localizedError } from './errors.ts'
import { fill } from './fill.ts'
import { HostActionMenu, type MenuAction } from './HostActionMenu.tsx'
import type { Translate } from './locale.ts'
import { ArchivedSessionsSection } from './panel-archived-sessions.tsx'
import { ArchivedIcon, SessionsIcon } from './panel-icons.tsx'
import { WORKSPACE_DOT_CLASS, WORKSPACE_ROW_CLASS, WORKSPACE_STATE_CLASS, withClass } from './panel-classes.ts'
import { showToast } from './toast.ts'
import { pickRemoteDirectory } from './workspace-add.ts'

/** `HH:MM` in the local time zone, for the last-sync line. */
function clockTime(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Last segment of a remote POSIX path, used as a workspace title. */
function folderName(path: string): string {
  const trimmed = path.replace(/\/+$/u, '')
  const index = trimmed.lastIndexOf('/')
  const name = index === -1 ? trimmed : trimmed.slice(index + 1)
  return name === '' ? trimmed : name
}

/**
 * What the workspace area says when it has no rows to show.
 *
 * The four conditions are not interchangeable: a host that is not connected was
 * never asked, a connected host whose listing failed is a failure, an absent list is
 * still being read, and an empty list is an answer.
 */
function workspaceNotice(
  t: Translate,
  host: HostView,
  rows: readonly HostWorkspace[] | undefined,
  failed: boolean,
): string | null {
  if (host.phase !== 'connected') return t('settings.workspacesNeedConnection')
  if (failed) return t('settings.workspacesUnavailable')
  if (rows === undefined) return t('settings.readingWorkspaces')
  if (rows.length === 0) return t('settings.noWorkspaces')
  return null
}

/** What the last manual sync on this host reported. */
interface SyncReport {
  readonly at: number
  readonly rebuiltWorkspaces: number
  readonly rebuiltSessions: number
}

/**
 * Render one host's workspaces and everything that acts on them.
 *
 * @param props - the host, its API, the translator, the page's busy flag and setter,
 *   and the page's refresh callback (a sync feeds new rows back into the card).
 * @returns the band.
 */
export function WorkspaceSection({ api, t, host, busy, setBusy, onHostChanged }: {
  readonly api: HostsApi
  readonly t: Translate
  readonly host: HostView
  readonly busy: string | null
  readonly setBusy: (value: string | null) => void
  readonly onHostChanged: () => Promise<void>
}): JSX.Element {
  const [rows, setRows] = useState<readonly HostWorkspace[] | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [draft, setDraft] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [pendingRestore, setPendingRestore] = useState<string | null>(null)
  const [pendingSync, setPendingSync] = useState(false)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [sync, setSync] = useState<SyncReport | undefined>(undefined)
  const loading = useRef(new Map<string, Promise<readonly HostWorkspace[] | undefined>>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  /**
   * Read this host's workspace list.
   *
   * Returns what the host reported, so a caller that has to wait for the mirror side
   * to catch up can look at it instead of re-reading state that has not rendered
   * yet. `undefined` means the request failed.
   */
  async function load(refresh = true): Promise<readonly HostWorkspace[] | undefined> {
    // Automatic loads share pending work; explicit refreshes need a later snapshot,
    // so they wait the pending request out and then issue their own. Sharing a stale
    // listing after an add made the new row appear only on the next poll.
    let pending: Promise<readonly HostWorkspace[] | undefined> | undefined
    while ((pending = loading.current.get(host.id)) !== undefined) {
      const settled = await pending
      if (!refresh) return settled
    }
    const request = (async () => {
      try {
        const result = await api.workspaces(host.id)
        if (mounted.current) {
          setRows(result.workspaces)
          setFailed(false)
        }
        return result.workspaces
      } catch {
        // A failed read is not "not connected": it has its own sentence.
        if (mounted.current) setFailed(true)
        return undefined
      }
    })()
    loading.current.set(host.id, request)
    try {
      return await request
    } finally {
      loading.current.delete(host.id)
    }
  }

  /**
   * Re-read the list until the host's answer has caught up with the action.
   *
   * The waiting rule itself lives in `reload-until.ts`, where it can be tested
   * without a DOM; this is only the panel's binding of it to `load`. It used to be
   * an inline four-attempt loop whose total window (~1.6 s) was shorter than the
   * reconcile pass it waited for, so a restore reported success while the row above
   * it still read `removed`.
   *
   * @param settled - predicate the listing must satisfy.
   * @returns whether the listing caught up before the deadline.
   */
  async function reloadUntil(settled: (current: readonly HostWorkspace[]) => boolean): Promise<boolean> {
    // `load()` answers `undefined` when the read failed rather than throwing, so the
    // adapter turns that into the failure the waiting rule understands instead of
    // handing it a list to test. Without this a failed read would reach `settled`
    // as `undefined` and either throw inside it or be read as "not caught up" by
    // accident rather than by intent.
    return await waitForReload(async () => {
      const current = await load()
      if (current === undefined) throw new Error('the workspace list could not be read')
      return current
    }, settled)
  }

  /**
   * Pick a workspace folder on the remote host.
   *
   * Uses the sidebar dialog's folder browser, so both entry points behave the same;
   * the chosen path also names the workspace.
   */
  async function browse(): Promise<void> {
    const start = draft.trim() === '' ? '~' : draft.trim()
    await pickRemoteDirectory({ api, t, host, initialPath: start }, path => { setDraft(path) }).catch(() => {
      // A cancelled or failed browse leaves the field as it was; the picker reports
      // its own failures inline.
    })
  }

  async function add(): Promise<void> {
    // The single busy slot is the page's one lock, and the button is only its
    // visible half. The path field's Enter calls this directly and the field
    // cannot be disabled — a disabled input loses the draft the user is typing —
    // so the guard has to live here. Without it, Enter during any row action
    // started a second create, overwrote the first action's busy key, and the
    // first action's `finally` then unlocked the page while the create was
    // still running.
    if (busy !== null) return
    const path = draft.trim()
    if (path === '') return
    setActionError(undefined)
    setBusy(`workspace:${host.id}`)
    try {
      // Name the workspace after the folder unless the agent already has one.
      await api.createWorkspace(host.id, { path, title: folderName(path) })
      setDraft('')
      await load()
    } catch (failure) {
      // Keep the draft so the path can be corrected and retried, and say what the
      // host refused: the banner sits directly under the field.
      if (mounted.current) setActionError(localizedError(t, failure, t('settings.workspaceAddFailed')))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Run one workspace-row action.
   *
   * Unlike the page's `run`, failures are surfaced here: a workspace-level request is
   * not recorded on the host runtime, so nothing else on the card would show it.
   */
  async function action(key: string, task: () => Promise<void>): Promise<void> {
    setActionError(undefined)
    setBusy(`ws:${key}`)
    try {
      await task()
    } catch (failure) {
      if (mounted.current) setActionError(localizedError(t, failure, t('settings.workspaceActionFailed')))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Rebuild every kept workspace mirror on this host, and say what the pass did.
   *
   * Manual sync is restore-mirror for every remote workspace that is neither
   * locally removed nor hidden: the host returns how many mirrors it rebuilt and
   * how many top-level shadows it seeded, plus the removed/hidden skips. The
   * caller has already confirmed that local drafts and view state will be
   * discarded.
   */
  async function syncWorkspaces(): Promise<void> {
    setPendingSync(false)
    await action(`sync:${host.id}`, async () => {
      const result = await api.syncHost(host.id)
      // The report is recorded before the page refreshes, not after it.
      //
      // It used to sit behind `await Promise.all([load(), onHostChanged()])`, so the
      // line under the button appeared only once both had settled. `onHostChanged`
      // re-reads the whole panel state, and on a host with fourteen workspaces that
      // read is the slow half: measured on a real run, the sync itself had finished —
      // its toast was on screen — while the line was still absent 90 s later, and the
      // scenario read that absence as "the sync never ran".
      //
      // The toast lasts a few seconds; the line keeps the answer on screen, because
      // "did that do anything" is asked minutes later. Putting it behind the refresh
      // made the durable answer the slow one.
      setSync({
        at: Date.now(),
        rebuiltWorkspaces: result.rebuiltWorkspaces,
        rebuiltSessions: result.rebuiltSessions,
      })
      await Promise.all([load(), onHostChanged()])
      const skipped = result.skipped
      const parts = [
        fill(t, 'toast.synced', {
          workspaces: String(result.rebuiltWorkspaces),
          sessions: String(result.rebuiltSessions),
        }),
        skipped.removedWorkspaces + skipped.hiddenWorkspaces === 0
          ? ''
          : fill(t, 'settings.syncSkipped', {
            removed: String(skipped.removedWorkspaces),
            hidden: String(skipped.hiddenWorkspaces),
          }),
      ].filter(Boolean)
      showToast(parts.join(' · '))
    })
  }

  /** Rename one workspace registration on the host that owns it. */
  async function rename(workspace: HostWorkspace): Promise<void> {
    const title = renameDraft.trim()
    if (title === '' || title === workspace.title) {
      setRenaming(null)
      return
    }
    await action(`rename:${workspace.workspaceId}`, async () => {
      await api.renameWorkspace(host.id, workspace.workspaceId, title)
      setRenaming(null)
      setRenameDraft('')
      // The re-read is not what the user asked for, so it does not hold the busy slot.
      //
      // `action()` clears that slot in its `finally`, which meant a slow `load()` kept
      // every row action disabled for as long as it ran — measured as a delete menu
      // item that stayed `disabled` for the whole 30 s a click waits. The rename had
      // already succeeded; the panel was only catching up.
      void load()
      showToast(t('toast.workspaceRenamed'))
    })
  }

  /**
   * Remove one workspace registration on the host.
   *
   * DSH's semantics: the directory and every session log stay, and the host's
   * sessions show under Ungrouped there. This side does not mirror unattributed
   * sessions, so the local row and its mirrors are archived instead — the same
   * recoverable path a locally deleted mirror takes.
   */
  async function remove(workspace: HostWorkspace): Promise<void> {
    setPendingDelete(null)
    await action(`delete:${workspace.workspaceId}`, async () => {
      await api.deleteWorkspace(host.id, workspace.workspaceId)
      // The row has to be gone from the list that renders next: a host that keeps
      // answering with the registration it just dropped would read as a failed
      // delete.
      const caughtUp = await reloadUntil(current => !current.some(row => row.workspaceId === workspace.workspaceId))
      await onHostChanged()
      // The delete itself succeeded either way; saying so is what the message is
      // for. Saying nothing extra would leave a row that still shows the workspace
      // with no explanation of why.
      showToast(caughtUp ? t('toast.workspaceDeleted') : t('toast.workspaceDeletedStale'))
    })
  }

  /** Rebuild one workspace mirror locally from the remote. */
  async function restore(workspace: HostWorkspace): Promise<void> {
    setPendingRestore(null)
    await action(`restore:${workspace.workspaceId}`, async () => {
      await api.restoreMirror(host.id, workspace.workspaceId)
      // Require the thing we are waiting for: this row, active and backed by a
      // local workspace. A list without the row must not satisfy the wait.
      const caughtUp = await reloadUntil(
        current => current.some(row =>
          row.workspaceId === workspace.workspaceId && row.mirror === 'active' && row.localWorkspaceId !== undefined))
      await onHostChanged()
      // A registration that landed but whose row has not flipped yet is not a
      // failure, and it is not the plain success message either: the row on screen
      // still says "removed", and the message is the only thing that can explain why.
      showToast(caughtUp ? t('toast.workspaceRestored') : t('toast.workspaceRestoredStale'))
    })
  }

  /**
   * Start a session in one remote workspace and open its mirror.
   *
   * A row that has not been mirrored yet has no local workspace to attach to, so
   * that one workspace is rebuilt/mirrored first: the sidebar row has to exist
   * before a blank can be placed under it. This must not call the host-wide manual
   * sync, which would reset every kept workspace's shadows and drafts.
   */
  async function newSession(workspace: HostWorkspace): Promise<void> {
    await action(`session:${workspace.workspaceId}`, async () => {
      let localWorkspaceId = workspace.localWorkspaceId
      if (localWorkspaceId === undefined) {
        await api.restoreMirror(host.id, workspace.workspaceId)
        await load()
        const refreshed = await api.workspaces(host.id)
        localWorkspaceId = refreshed.workspaces.find(item => item.workspaceId === workspace.workspaceId)?.localWorkspaceId
      }
      if (localWorkspaceId === undefined) throw new Error('workspace is not mirrored yet')
      const created = await api.startBlankSession(host.id, {
        localWorkspaceId,
        workspaceId: workspace.workspaceId,
      })
      api.openSession(created.localSessionId)
    })
  }

  /**
   * Copy one remote path, the value people paste into a shell or an editor.
   *
   * The refusal is reported: this menu entry's whole visible result is the
   * toast, so a swallowed rejection reads as a dead menu item. `session-id-copy`
   * had always said so; this one had not.
   */
  function copyPath(path: string): void {
    void copyText(path).then(
      copied => { showToast(t(copied ? 'toast.workspacePathCopied' : 'toast.sessionIdCopyFailed')) },
    )
  }

  useEffect(() => {
    // Only a connected host has an agent to ask; asking anyway fails with "host is
    // not connected" and shows a banner for something nobody clicked.
    if (host.phase !== 'connected') return
    void load(false)
    // `host.id` is the identity of this section: a card for another host is another
    // mount, and reopening a card remounts this one, which is the explicit retry.
  }, [host.id, host.phase])

  const capabilities = host.hostInfo?.capabilities ?? []
  const canWrite = capabilities.includes('workspace.rename')
  const canDelete = capabilities.includes('workspace.delete')
  const notice = workspaceNotice(t, host, rows, failed)

  return (
<>
<section className="dshwp-group dshwp-workspaces">
  <div className="dshwp-group-head">
    <h4 className="dshwp-group-title">{t('settings.workspaces')}</h4>
    {/* The manual pass lives beside the list it
        reconciles, not in the host menu: "nothing
        appeared" is exactly the question it answers. */}
    <button
      type="button"
      className="dshwp-button dshwp-button-small"
      title={t('settings.syncToLocalHint')}
      disabled={busy !== null || host.phase !== 'connected'}
      onClick={() => { setPendingSync(true) }}
    >
      {busy === `ws:sync:${host.id}` ? t('settings.syncing') : t('settings.syncToLocal')}
    </button>
  </div>
  {pendingSync && (
    <div className="dshwp-confirm dshwp-confirm-workspace" role="alertdialog" aria-label={t('settings.syncToLocal')}>
      <span>{t('settings.confirmSyncToLocal')}</span>
      <button
        type="button"
        className="dshwp-button dshwp-button-small dshwp-button-danger"
        disabled={busy !== null || host.phase !== 'connected'}
        onClick={() => { void syncWorkspaces() }}
      >
        {t('settings.syncToLocalProceed')}
      </button>
      <button
        type="button"
        className="dshwp-button dshwp-button-small"
        onClick={() => { setPendingSync(false) }}
      >
        {t('settings.cancel')}
      </button>
    </div>
  )}
  {sync !== undefined && (
    <p className="dshwp-hint dshwp-sync-line">
      {fill(t, 'settings.lastSync', { time: clockTime(sync.at) })}
      {' · '}
      {sync.rebuiltWorkspaces === 0
        ? t('settings.lastSyncNothing')
        : fill(t, 'settings.lastSyncRebuilt', {
          workspaces: String(sync.rebuiltWorkspaces),
          sessions: String(sync.rebuiltSessions),
        })}
    </p>
  )}
  <div className="dshwp-group-body">
    {host.phase === 'connected' && (!canWrite || !canDelete) && (
      <p className="dshwp-hint">{t('settings.agentOutdatedWorkspace')}</p>
    )}
    <div className="dshwp-workspace-add">
      <input
        value={draft}
        onChange={event => setDraft(event.target.value)}
        placeholder={t('settings.workspacePathPlaceholder')}
        spellCheck={false}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void add()
          }
        }}
      />
      <button
        type="button"
        className="dshwp-button dshwp-button-small"
        // Browsing is a remote directory listing, so it
        // needs the same live host the field describes.
        disabled={busy !== null || host.phase !== 'connected'}
        onClick={() => { void browse() }}
      >
        {t('settings.browseWorkspace')}
      </button>
      <button
        type="button"
        className="dshwp-button dshwp-button-small dshwp-button-primary"
        disabled={busy !== null}
        onClick={() => { void add() }}
      >
        {busy === `workspace:${host.id}` ? t('settings.addingWorkspace') : t('settings.addWorkspace')}
      </button>
    </div>
    {/* Directly under the field it came from. The same
        container reports row-action failures, which land
        beside the list they acted on. */}
    {actionError !== undefined && (
      <p className="dshwp-banner dshwp-banner-error" role="alert">
        {actionError}
      </p>
    )}
    {/* One sentence decides what an empty area says;
        see `workspaceNotice`. */}
    {notice !== null
      ? <p className="dshwp-empty">{notice}</p>
      : (
      <ul className="dshwp-workspace-list">
          {rows?.map(workspace => {
            const editing = renaming === workspace.workspaceId
            const confirming = pendingDelete === workspace.workspaceId
            const confirmingRestore = pendingRestore === workspace.workspaceId
            const stateLabel = workspace.mirror === 'active'
              ? t('settings.workspaceStateActive')
              : workspace.mirror === 'removed'
                ? t('settings.workspaceStateRemoved')
                : t('settings.workspaceStatePending')
            const archived = workspace.archivedSessionCount
            // A row that is simply in sync needs no chip: the
            // dot says "nothing to do" and keeps the path
            // column wide. Only an exception earns words.
            const stateTitle = workspace.mirror === 'active'
              ? t('settings.workspaceStateActive')
              : workspace.mirror === 'removed'
                ? t('settings.workspaceRemovedHint')
                : t('settings.workspaceStatePending')
            const counts = archived > 0
              ? fill(t, 'settings.sessionsSummary', {
                visible: String(workspace.sessionIds.length),
                archived: String(archived),
              })
              : fill(t, 'settings.sessionsVisible', { count: String(workspace.sessionIds.length) })
            // The menu offers only what this row and its agent can actually do: a
            // removed row has no mirror to open, and an agent that cannot deliver a
            // rename or a delete does not offer them. Restore is the removed row's
            // first entry — it is the one thing that row exists for, and a second
            // button on the row repeated the menu without earning its width.
            const actions: MenuAction[] = []
            if (workspace.mirror === 'removed' || workspace.mirror === 'active') {
              actions.push({
                id: 'restore',
                label: t('settings.workspaceRestore'),
                disabled: busy !== null,
                run: () => {
                  if (workspace.mirror === 'active') setPendingRestore(workspace.workspaceId)
                  else void restore(workspace)
                },
              })
            }
            if (workspace.mirror !== 'removed') {
              actions.push({
                id: 'session',
                label: t('settings.workspaceNewSession'),
                disabled: busy !== null,
                run: () => { void newSession(workspace) },
              })
            }
            if (workspace.mirror === 'active') {
              actions.push({
                id: 'rename',
                label: t('settings.workspaceRename'),
                disabled: busy !== null || !canWrite,
                run: () => {
                  setRenaming(workspace.workspaceId)
                  setRenameDraft(workspace.title)
                },
              })
            }
            actions.push({
              id: 'copy',
              label: t('settings.workspaceCopyPath'),
              run: () => { copyPath(workspace.path) },
            })
            if (workspace.mirror !== 'removed') {
              actions.push({
                id: 'delete',
                label: t('settings.workspaceDelete'),
                danger: true,
                separated: true,
                disabled: busy !== null || !canDelete,
                run: () => {
                  setPendingDelete(workspace.workspaceId)
                },
              })
            }
            return (
            <li
              key={workspace.workspaceId}
              className={`dshwp-workspace-item ${WORKSPACE_ROW_CLASS[workspace.mirror]}`}
            >
              <div className="dshwp-workspace-main">
                {editing
                  ? (
                    <input
                      className="dshwp-workspace-rename"
                      value={renameDraft}
                      autoFocus
                      spellCheck={false}
                      aria-label={t('settings.workspaceRename')}
                      onChange={event => setRenameDraft(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          void rename(workspace)
                        }
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          setRenaming(null)
                        }
                      }}
                      onBlur={() => { setRenaming(null) }}
                    />
                  )
                  : <code title={workspace.path}>{workspace.path}</code>}
                <span className="dshwp-count" title={counts} aria-label={counts}>
                  <span
                    className="dshwp-count-pair"
                    title={t('settings.sessionsVisibleHint')}
                    aria-hidden="true"
                  >
                    <SessionsIcon />
                    {workspace.sessionIds.length}
                  </span>
                  {archived > 0 && (
                    <span
                      className="dshwp-count-pair dshwp-count-archived"
                      title={t('settings.sessionsArchivedHint')}
                      aria-hidden="true"
                    >
                      <ArchivedIcon />
                      {archived}
                    </span>
                  )}
                </span>
                <span
                  className={`dshwp-workspace-state ${WORKSPACE_STATE_CLASS[workspace.mirror]} dshwp-workspace-state-dot`}
                  title={stateTitle}
                  aria-label={stateLabel}
                >
                  <span
                    className={withClass('dshwp-dot', WORKSPACE_DOT_CLASS[workspace.mirror])}
                    aria-hidden="true"
                  />
                </span>
              </div>
              <HostActionMenu
                label={`${t('settings.workspaceActions')}: ${workspace.path}`}
                actions={actions}
              />
              {confirming && (
                <div className="dshwp-confirm dshwp-confirm-workspace" role="alertdialog" aria-label={t('settings.workspaceDelete')}>
                  <span>
                    {fill(t, 'settings.confirmWorkspaceDelete', { path: workspace.path })}
                  </span>
                  <button
                    type="button"
                    className="dshwp-button dshwp-button-small dshwp-button-danger"
                    disabled={busy !== null}
                    onClick={() => { void remove(workspace) }}
                  >
                    {t('settings.workspaceDelete')}
                  </button>
                  <button
                    type="button"
                    className="dshwp-button dshwp-button-small"
                    onClick={() => { setPendingDelete(null) }}
                  >
                    {t('settings.cancel')}
                  </button>
                </div>
              )}
              {confirmingRestore && (
                <div className="dshwp-confirm dshwp-confirm-workspace" role="alertdialog" aria-label={t('settings.workspaceRestore')}>
                  <span>
                    {fill(t, 'settings.confirmWorkspaceRestore', { path: workspace.path })}
                  </span>
                  <button
                    type="button"
                    className="dshwp-button dshwp-button-small dshwp-button-danger"
                    disabled={busy !== null}
                    onClick={() => { void restore(workspace) }}
                  >
                    {t('settings.workspaceRestore')}
                  </button>
                  <button
                    type="button"
                    className="dshwp-button dshwp-button-small"
                    onClick={() => { setPendingRestore(null) }}
                  >
                    {t('settings.cancel')}
                  </button>
                </div>
              )}
            </li>
            )
          })}
        </ul>
        )}
  </div>
</section>
<ArchivedSessionsSection
  api={api}
  t={t}
  host={host}
  rows={rows}
  onChanged={async () => { await Promise.all([load(), onHostChanged()]) }}
/>
</>
  )
}
