/**
 * The Settings page's top-level Workspaces card.
 *
 * Every host gets one section inside a single card; each workspace row is a real
 * toggle that expands every Session of that workspace (active first, archived
 * after, archived rows visibly muted). Workspace management actions and manual
 * sync still live beside the rows they act on, but no longer inside the Hosts
 * card.
 *
 * @module dsh-waypoint/client/panel-workspaces
 */
import { useEffect, useRef, useState } from 'react'
import type { HostView } from '../hosts/types.ts'
import type { HostWorkspace } from '../host-api/contract.ts'
import type { RemoteWorkspaceSession, WorkspaceSessionsResult } from '@dsh-waypoint/protocol'
import type { HostsApi } from './api.ts'
import { copyText } from './clipboard.ts'
import { reloadUntil as waitForReload } from './reload-until.ts'
import { localizedError } from './errors.ts'
import { fill } from './fill.ts'
import { HostActionMenu, type MenuAction } from './HostActionMenu.tsx'
import type { Translate } from './locale.ts'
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

/** Per-workspace cache of the on-demand all-sessions read. */
type WorkspaceSessionsState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly result: WorkspaceSessionsResult }
  | { readonly status: 'error'; readonly message: string }

/** Format one Session row's creation time, or say it was not reported. */
function sessionTime(t: Translate, session: RemoteWorkspaceSession): string {
  if (session.createdAt === undefined) return t('settings.workspaceSessionsUnknownTime')
  const date = new Date(session.createdAt)
  return Number.isNaN(date.getTime()) ? t('settings.workspaceSessionsUnknownTime') : date.toLocaleString()
}

/**
 * Render the single top-level Workspaces card with one section per host.
 *
 * @param props - the host API, translator, hosts, page busy lock and refresh callback.
 * @returns the card.
 */
export function WorkspacesCard({ api, t, hosts, busy, setBusy, onHostChanged }: {
  readonly api: HostsApi
  readonly t: Translate
  readonly hosts: readonly HostView[]
  readonly busy: string | null
  readonly setBusy: (value: string | null) => void
  readonly onHostChanged: () => Promise<void>
}): JSX.Element {
  return (
    <section className="dshwp-card dshwp-workspaces-card">
      <div className="dshwp-section-title">
        <h3>{t('settings.workspaces')}</h3>
      </div>
      <p className="dshwp-hint">{t('settings.workspacesHint')}</p>
      {hosts.length === 0
        ? <p className="dshwp-empty">{t('settings.workspacesEmptyHosts')}</p>
        : hosts.map(host => (
          <WorkspaceHostSection
            key={host.id}
            api={api}
            t={t}
            host={host}
            busy={busy}
            setBusy={setBusy}
            onHostChanged={onHostChanged}
          />
        ))}
    </section>
  )
}

/** One host's workspace section inside the Workspaces card. */
function WorkspaceHostSection({ api, t, host, busy, setBusy, onHostChanged }: {
  readonly api: HostsApi
  readonly t: Translate
  readonly host: HostView
  readonly busy: string | null
  readonly setBusy: (value: string | null) => void
  readonly onHostChanged: () => Promise<void>
}): JSX.Element {
  const [rows, setRows] = useState<readonly HostWorkspace[] | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [draft, setDraft] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [pendingRestore, setPendingRestore] = useState<string | null>(null)
  const [pendingSync, setPendingSync] = useState(false)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [sync, setSync] = useState<SyncReport | undefined>(undefined)
  const [expandedWorkspaceId, setExpandedWorkspaceId] = useState<string | null>(null)
  const [sessionStates, setSessionStates] = useState<Record<string, WorkspaceSessionsState>>({})
  const [pendingSessionId, setPendingSessionId] = useState<string | null>(null)
  const [sessionError, setSessionError] = useState<string | undefined>(undefined)
  const loading = useRef(new Map<string, Promise<readonly HostWorkspace[] | undefined>>())
  const mounted = useRef(true)
  const sessionStatesRef = useRef<Record<string, WorkspaceSessionsState>>({})
  const expandedWorkspaceRef = useRef<string | null>(null)
  const sessionGeneration = useRef(0)
  const actionButtons = useRef(new Map<string, HTMLButtonElement>())
  const focusAfterAction = useRef<string | null>(null)

  const capabilities = host.hostInfo?.capabilities ?? []
  const canWrite = capabilities.includes('workspace.rename')
  const canDelete = capabilities.includes('workspace.delete')
  const canBrowseSessions = capabilities.includes('session.workspace-sessions')
  const canArchive = capabilities.includes('session.archive') && capabilities.includes('session.unarchive')
  const canUnarchive = capabilities.includes('session.unarchive')

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    expandedWorkspaceRef.current = expandedWorkspaceId
  }, [expandedWorkspaceId])

  useEffect(() => {
    sessionStatesRef.current = sessionStates
  }, [sessionStates])

  useEffect(() => {
    if (pendingSessionId !== null || focusAfterAction.current === null) return
    const sessionId = focusAfterAction.current
    focusAfterAction.current = null
    actionButtons.current.get(sessionId)?.focus()
  }, [pendingSessionId, sessionStates])

  /**
   * Read this host's workspace list.
   *
   * Returns what the host reported, so a caller that has to wait for the mirror side
   * to catch up can look at it instead of re-reading state that has not rendered
   * yet. `undefined` means the request failed.
   */
  async function load(refresh = true): Promise<readonly HostWorkspace[] | undefined> {
    // Automatic loads share pending work; explicit refreshes need a later snapshot,
    // so they wait the pending request out and then issue their own.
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
   */
  async function reloadUntil(settled: (current: readonly HostWorkspace[]) => boolean): Promise<boolean> {
    return await waitForReload(async () => {
      const current = await load()
      if (current === undefined) throw new Error('the workspace list could not be read')
      return current
    }, settled)
  }

  /** Reset every cached Session list for the next read. */
  function invalidateSessions(): void {
    sessionGeneration.current += 1
    sessionStatesRef.current = {}
    setSessionStates({})
  }

  /**
   * Read every Session of one workspace into the per-host cache.
   *
   * Only the newest generation may write; a refresh that starts after this
   * request drops its answer. Concurrent reads for the same workspace share the
   * loading state and are not started twice.
   */
  async function loadSessions(workspaceId: string, force = false): Promise<void> {
    if (host.phase !== 'connected' || !canBrowseSessions) return
    const current = sessionStatesRef.current[workspaceId]
    if (!force && (current?.status === 'ready' || current?.status === 'loading')) return
    const generation = sessionGeneration.current
    const loadingState: WorkspaceSessionsState = { status: 'loading' }
    sessionStatesRef.current = { ...sessionStatesRef.current, [workspaceId]: loadingState }
    setSessionStates(prev => ({ ...prev, [workspaceId]: loadingState }))
    try {
      const result = await api.workspaceSessions(host.id, workspaceId)
      if (!mounted.current || generation !== sessionGeneration.current) return
      const ready: WorkspaceSessionsState = { status: 'ready', result }
      sessionStatesRef.current = { ...sessionStatesRef.current, [workspaceId]: ready }
      setSessionStates(prev => ({ ...prev, [workspaceId]: ready }))
    } catch (failure) {
      if (!mounted.current || generation !== sessionGeneration.current) return
      const error: WorkspaceSessionsState = {
        status: 'error',
        message: localizedError(t, failure, t('settings.workspaceSessionsFailed')),
      }
      sessionStatesRef.current = { ...sessionStatesRef.current, [workspaceId]: error }
      setSessionStates(prev => ({ ...prev, [workspaceId]: error }))
    }
  }

  /**
   * Pick a workspace folder on the remote host.
   */
  async function browse(): Promise<void> {
    const start = draft.trim() === '' ? '~' : draft.trim()
    await pickRemoteDirectory({ api, t, host, initialPath: start }, path => { setDraft(path) }).catch(() => {
      // A cancelled or failed browse leaves the field as it was.
    })
  }

  async function add(): Promise<void> {
    if (busy !== null) return
    const path = draft.trim()
    if (path === '') return
    setActionError(undefined)
    setBusy(`workspace:${host.id}`)
    try {
      await api.createWorkspace(host.id, { path, title: folderName(path) })
      setDraft('')
      await load()
    } catch (failure) {
      if (mounted.current) setActionError(localizedError(t, failure, t('settings.workspaceAddFailed')))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Run one workspace-row action.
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
   */
  async function syncWorkspaces(): Promise<void> {
    setPendingSync(false)
    await action(`sync:${host.id}`, async () => {
      const result = await api.syncHost(host.id)
      setSync({
        at: Date.now(),
        rebuiltWorkspaces: result.rebuiltWorkspaces,
        rebuiltSessions: result.rebuiltSessions,
      })
      invalidateSessions()
      const loaded = await load()
      await onHostChanged()
      const open = expandedWorkspaceRef.current
      if (open !== null && loaded?.some(row => row.workspaceId === open) === true) {
        void loadSessions(open, true)
      } else if (loaded !== undefined) {
        setExpandedWorkspaceId(null)
      }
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

  /** Refresh the workspace list and the currently expanded Session list. */
  async function refreshHost(): Promise<void> {
    if (busy !== null || pendingSessionId !== null || refreshing) return
    setRefreshing(true)
    setSessionError(undefined)
    invalidateSessions()
    try {
      const loaded = await load()
      const open = expandedWorkspaceRef.current
      if (loaded === undefined) return
      if (open !== null && loaded.some(row => row.workspaceId === open)) {
        await loadSessions(open, true)
      } else {
        setExpandedWorkspaceId(null)
      }
      await onHostChanged()
    } finally {
      if (mounted.current) setRefreshing(false)
    }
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
      void load()
      showToast(t('toast.workspaceRenamed'))
    })
  }

  /** Remove one workspace registration on the host. */
  async function remove(workspace: HostWorkspace): Promise<void> {
    setPendingDelete(null)
    await action(`delete:${workspace.workspaceId}`, async () => {
      await api.deleteWorkspace(host.id, workspace.workspaceId)
      const caughtUp = await reloadUntil(current => !current.some(row => row.workspaceId === workspace.workspaceId))
      if (expandedWorkspaceRef.current === workspace.workspaceId) setExpandedWorkspaceId(null)
      await onHostChanged()
      showToast(caughtUp ? t('toast.workspaceDeleted') : t('toast.workspaceDeletedStale'))
    })
  }

  /** Rebuild one workspace mirror locally from the remote. */
  async function restore(workspace: HostWorkspace): Promise<void> {
    setPendingRestore(null)
    await action(`restore:${workspace.workspaceId}`, async () => {
      await api.restoreMirror(host.id, workspace.workspaceId)
      const caughtUp = await reloadUntil(
        current => current.some(row =>
          row.workspaceId === workspace.workspaceId && row.mirror === 'active' && row.localWorkspaceId !== undefined))
      await onHostChanged()
      showToast(caughtUp ? t('toast.workspaceRestored') : t('toast.workspaceRestoredStale'))
    })
  }

  /**
   * Start a session in one remote workspace and open its mirror.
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

  /** Copy one remote path. */
  function copyPath(path: string): void {
    void copyText(path).then(
      copied => { showToast(t(copied ? 'toast.workspacePathCopied' : 'toast.sessionIdCopyFailed')) },
    )
  }

  /** Expand or collapse one workspace and lazily read its Sessions. */
  function toggleWorkspace(workspace: HostWorkspace): void {
    setSessionError(undefined)
    if (expandedWorkspaceId === workspace.workspaceId) {
      expandedWorkspaceRef.current = null
      setExpandedWorkspaceId(null)
      return
    }
    expandedWorkspaceRef.current = workspace.workspaceId
    setExpandedWorkspaceId(workspace.workspaceId)
    void loadSessions(workspace.workspaceId)
  }

  /**
   * Archive or unarchive one Session, then reload the workspace and its list.
   */
  async function runSessionAction(
    workspace: HostWorkspace,
    session: RemoteWorkspaceSession,
    kind: 'archive' | 'unarchive',
  ): Promise<void> {
    if (pendingSessionId !== null || busy !== null) return
    if (kind === 'archive' ? !canArchive : !canUnarchive) return
    setPendingSessionId(session.sessionId)
    setSessionError(undefined)
    setBusy(`ws:session:${kind}:${session.sessionId}`)
    try {
      if (kind === 'archive') {
        const result = await api.archiveWorkspaceSession(host.id, session.sessionId)
        showToast(t(result.shadow === 'deleted'
          ? 'settings.workspaceSessionArchivedToast'
          : result.shadow === 'none'
            ? 'settings.workspaceSessionArchivedNoShadowToast'
            : 'settings.workspaceSessionArchiveCleanupFailedToast'))
      } else {
        const result = await api.unarchiveSession(host.id, session.sessionId)
        showToast(t(result.rebuild === 'rebuilt'
          ? 'settings.workspaceSessionUnarchivedToast'
          : result.rebuild === 'unavailable'
            ? 'settings.workspaceSessionUnarchivedNoMirrorToast'
            : 'settings.workspaceSessionUnarchivedRebuildFailedToast'))
      }
      focusAfterAction.current = session.sessionId
      const loaded = await load()
      if (loaded !== undefined) {
        if (loaded.some(row => row.workspaceId === workspace.workspaceId)) {
          if (expandedWorkspaceRef.current === workspace.workspaceId) await loadSessions(workspace.workspaceId, true)
        } else if (expandedWorkspaceRef.current === workspace.workspaceId) {
          setExpandedWorkspaceId(null)
        }
      }
      await onHostChanged()
    } catch (failure) {
      if (mounted.current) {
        setSessionError(localizedError(t, failure, t(kind === 'archive'
          ? 'settings.workspaceSessionArchiveFailed'
          : 'settings.workspaceSessionUnarchiveFailed')))
      }
    } finally {
      if (mounted.current) setPendingSessionId(null)
      setBusy(null)
    }
  }

  useEffect(() => {
    // A card for another host is another mount conceptually; clear stale state
    // when this section switches host or loses its connection.
    setRows(undefined)
    setFailed(false)
    setRefreshing(false)
    setExpandedWorkspaceId(null)
    setPendingSessionId(null)
    setSessionError(undefined)
    invalidateSessions()
    if (host.phase === 'connected') void load(false)
    // `host.id` and `host.phase` define this section's data source.
  }, [host.id, host.phase])

  useEffect(() => {
    if (expandedWorkspaceId === null || rows === undefined) return
    if (rows.some(row => row.workspaceId === expandedWorkspaceId)) return
    setExpandedWorkspaceId(null)
    setSessionError(undefined)
  }, [rows, expandedWorkspaceId])

  const notice = workspaceNotice(t, host, rows, failed)
  const hostArchived = rows?.reduce((total, row) => total + row.archivedSessionCount, 0) ?? 0

  return (
    <section className="dshwp-workspaces-host" aria-label={host.label}>
      <div className="dshwp-workspaces-host-head">
        <div className="dshwp-workspaces-host-title">
          <span className={withClass('dshwp-dot', WORKSPACE_DOT_CLASS[host.phase === 'connected' ? 'active' : 'unmirrored'])} aria-hidden="true" />
          <strong>{host.label}</strong>
          {host.sshTarget !== host.label && <code className="dshwp-endpoint">{host.sshTarget}</code>}
        </div>
        <div className="dshwp-workspaces-host-actions">
          <span className="dshwp-hint">
            {rows === undefined
              ? ''
              : fill(t, 'settings.workspacesHostSummary', {
                workspaces: String(rows.length),
                archived: String(hostArchived),
              })}
          </span>
          <button
            type="button"
            className="dshwp-button dshwp-button-small"
            title={t('settings.workspacesRefresh')}
            disabled={busy !== null || pendingSessionId !== null || refreshing || host.phase !== 'connected'}
            onClick={() => { void refreshHost() }}
          >
            {refreshing ? t('settings.workspacesRefreshing') : t('settings.workspacesRefresh')}
          </button>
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
      <div className="dshwp-workspaces-host-body">
        {host.phase === 'connected' && (!canWrite || !canDelete) && (
          <p className="dshwp-hint">{t('settings.agentOutdatedWorkspace')}</p>
        )}
        <div className="dshwp-workspace-add">
          <input
            value={draft}
            onChange={event => setDraft(event.target.value)}
            placeholder={t('settings.workspacePathPlaceholder')}
            spellCheck={false}
            disabled={host.phase !== 'connected'}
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
            disabled={busy !== null || host.phase !== 'connected'}
            onClick={() => { void browse() }}
          >
            {t('settings.browseWorkspace')}
          </button>
          <button
            type="button"
            className="dshwp-button dshwp-button-small dshwp-button-primary"
            disabled={busy !== null || host.phase !== 'connected'}
            onClick={() => { void add() }}
          >
            {busy === `workspace:${host.id}` ? t('settings.addingWorkspace') : t('settings.addWorkspace')}
          </button>
        </div>
        {actionError !== undefined && (
          <p className="dshwp-banner dshwp-banner-error" role="alert">
            {actionError}
          </p>
        )}
        {notice !== null
          ? <p className="dshwp-empty">{notice}</p>
          : (
          <ul className="dshwp-workspace-list">
              {rows?.map(workspace => {
                const editing = renaming === workspace.workspaceId
                const confirming = pendingDelete === workspace.workspaceId
                const confirmingRestore = pendingRestore === workspace.workspaceId
                const expanded = expandedWorkspaceId === workspace.workspaceId
                const stateLabel = workspace.mirror === 'active'
                  ? t('settings.workspaceStateActive')
                  : workspace.mirror === 'removed'
                    ? t('settings.workspaceStateRemoved')
                    : t('settings.workspaceStatePending')
                const archived = workspace.archivedSessionCount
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
                const countsMarkup = (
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
                )
                const stateMarkup = (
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
                )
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
                    run: () => { setPendingDelete(workspace.workspaceId) },
                  })
                }
                const regionId = `dshwp-workspace-sessions-${host.id}-${workspace.workspaceId}`
                const sessionsState = sessionStates[workspace.workspaceId]
                const workspaceSessions = sessionsState?.status === 'ready' ? sessionsState.result.sessions : undefined
                const archivedCount = workspaceSessions?.filter(session => session.archived).length ?? 0
                return (
                <li
                  key={workspace.workspaceId}
                  className={`dshwp-workspace-item ${WORKSPACE_ROW_CLASS[workspace.mirror]}`}
                >
                  <div className="dshwp-workspace-row">
                    {editing
                      ? (
                      <div className="dshwp-workspace-main dshwp-workspace-editing">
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
                        {countsMarkup}
                        {stateMarkup}
                      </div>
                      )
                      : (
                      <button
                        type="button"
                        className="dshwp-workspace-toggle"
                        aria-expanded={expanded}
                        aria-controls={regionId}
                        onClick={() => { toggleWorkspace(workspace) }}
                      >
                        <span className={`dshwp-workspace-chevron${expanded ? ' dshwp-workspace-chevron-open' : ''}`} aria-hidden="true" />
                        <code title={workspace.path}>{workspace.path}</code>
                        {countsMarkup}
                        {stateMarkup}
                      </button>
                      )}
                    <HostActionMenu
                      label={`${t('settings.workspaceActions')}: ${workspace.path}`}
                      actions={actions}
                    />
                  </div>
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
                  {expanded && (
                    <div
                      id={regionId}
                      className="dshwp-workspace-sessions"
                      role="region"
                      aria-label={fill(t, 'settings.workspaceSessionsRegion', { path: workspace.path })}
                    >
                      {sessionError !== undefined && (
                        <p className="dshwp-banner dshwp-banner-error" role="alert">{sessionError}</p>
                      )}
                      {!canBrowseSessions
                        ? <p className="dshwp-hint">{t('settings.workspaceSessionsOutdated')}</p>
                        : sessionsState === undefined || sessionsState.status === 'loading'
                          ? <p className="dshwp-empty">{t('settings.workspaceSessionsLoading')}</p>
                          : sessionsState.status === 'error'
                            ? (
                              <div className="dshwp-workspace-sessions-error">
                                <p className="dshwp-banner dshwp-banner-error" role="alert">{sessionsState.message}</p>
                                <button
                                  type="button"
                                  className="dshwp-button dshwp-button-small"
                                  onClick={() => { void loadSessions(workspace.workspaceId, true) }}
                                >
                                  {t('settings.workspaceSessionsRetry')}
                                </button>
                              </div>
                              )
                            : (
                              <>
                                <p className="dshwp-hint dshwp-workspace-sessions-summary">
                                  {fill(t, 'settings.workspaceSessionsSummary', {
                                    total: String(workspaceSessions?.length ?? 0),
                                    archived: String(archivedCount),
                                  })}
                                </p>
                                {(workspaceSessions?.length ?? 0) === 0
                                  ? <p className="dshwp-empty">{t('settings.workspaceSessionsEmpty')}</p>
                                  : (
                                    <ul className="dshwp-workspace-sessions-list">
                                      {workspaceSessions?.map(session => {
                                        const title = session.title !== undefined && session.title.trim() !== ''
                                          ? session.title
                                          : `${t('settings.workspaceSessionsUntitled')} ${session.sessionId.slice(0, 8)}`
                                        const pending = pendingSessionId === session.sessionId
                                        const canAct = session.archived ? canUnarchive : canArchive
                                        const actionLabel = pending
                                          ? t(session.archived ? 'settings.workspaceSessionUnarchiving' : 'settings.workspaceSessionArchiving')
                                          : t(session.archived ? 'settings.workspaceSessionUnarchive' : 'settings.workspaceSessionArchive')
                                        const ariaLabel = `${t(session.archived ? 'settings.workspaceSessionUnarchive' : 'settings.workspaceSessionArchive')}: ${title}`
                                        return (
                                          <li
                                            key={session.sessionId}
                                            className={`dshwp-workspace-session${session.archived ? ' dshwp-workspace-session-archived' : ''}`}
                                          >
                                            <div className="dshwp-workspace-session-main">
                                              <strong className="dshwp-workspace-session-title" title={title}>{title}</strong>
                                              {session.archived && (
                                                <span className="dshwp-workspace-session-archived-tag">
                                                  {t('settings.workspaceSessionArchived')}
                                                </span>
                                              )}
                                              {session.origin === 'subagent' && (
                                                <span className="dshwp-archived-origin">{t('settings.workspaceSessionsSubagent')}</span>
                                              )}
                                              <span className="dshwp-workspace-session-meta">{sessionTime(t, session)}</span>
                                              <code className="dshwp-workspace-session-id" title={session.sessionId}>{session.sessionId}</code>
                                            </div>
                                            <button
                                              ref={element => {
                                                if (element === null) actionButtons.current.delete(session.sessionId)
                                                else actionButtons.current.set(session.sessionId, element)
                                              }}
                                              type="button"
                                              className="dshwp-button dshwp-button-small"
                                              disabled={pendingSessionId !== null || busy !== null || !canAct}
                                              title={canAct ? undefined : t('settings.workspaceSessionsOutdated')}
                                              aria-label={ariaLabel}
                                              onClick={() => { void runSessionAction(workspace, session, session.archived ? 'unarchive' : 'archive') }}
                                            >
                                              {actionLabel}
                                            </button>
                                          </li>
                                        )
                                      })}
                                    </ul>
                                    )}
                              </>
                              )}
                    </div>
                  )}
                </li>
                )
              })}
            </ul>
            )}
      </div>
    </section>
  )
}
