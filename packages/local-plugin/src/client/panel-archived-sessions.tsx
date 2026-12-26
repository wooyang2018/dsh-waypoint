/**
 * The host's archived Sessions, browsed lazily from Settings.
 *
 * The list is read-only until a row is unarchived: browsing never creates a
 * shadow or changes the host. The unarchive action asks the host first, then
 * recreates a shadow for the now-active Session when its workspace is mirrored.
 *
 * @module dsh-waypoint/client/panel-archived-sessions
 */
import { useEffect, useRef, useState } from 'react'
import type { RemoteArchivedSession, RemoteArchivedWorkspace } from '@dsh-waypoint/protocol'
import type { HostView } from '../hosts/types.ts'
import type { HostWorkspace } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import { localizedError } from './errors.ts'
import type { Translate } from './locale.ts'
import { showToast } from './toast.ts'

/** Format one archived row's creation time, or say it was not reported. */
function archivedTime(t: Translate, session: RemoteArchivedSession): string {
  if (session.createdAt === undefined) return t('settings.archivedSessionsUnknownTime')
  const date = new Date(session.createdAt)
  return Number.isNaN(date.getTime()) ? t('settings.archivedSessionsUnknownTime') : date.toLocaleString()
}

/**
 * Render one host's archived Sessions.
 *
 * @param props - the host API, translator, host, the sibling workspace rows
 *   (for mirror-state annotations) and a refresh callback that reloads the
 *   workspace rows and the host card after an action.
 * @returns the band.
 */
export function ArchivedSessionsSection({ api, t, host, rows, onChanged }: {
  readonly api: HostsApi
  readonly t: Translate
  readonly host: HostView
  readonly rows: readonly HostWorkspace[] | undefined
  readonly onChanged: () => Promise<void>
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [groups, setGroups] = useState<readonly RemoteArchivedWorkspace[] | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pendingSessionId, setPendingSessionId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const mounted = useRef(true)
  const requestSeq = useRef(0)
  const capabilities = host.hostInfo?.capabilities ?? []
  const canBrowse = capabilities.includes('session.archived-sessions')
  const canUnarchive = capabilities.includes('session.unarchive')

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    // A card for another host is another mount conceptually: never carry its
    // rows or pending action into this one.
    setExpanded(false)
    setGroups(undefined)
    setFailed(false)
    setLoading(false)
    setPendingSessionId(null)
    setActionError(undefined)
    requestSeq.current += 1
  }, [host.id])

  /**
   * Read the archived list into state.
   *
   * Only the newest request may write: a manual refresh can race an earlier
   * expand, and an older answer must not replace the newer one.
   */
  async function loadArchived(): Promise<boolean> {
    if (host.phase !== 'connected' || !canBrowse) return false
    const seq = ++requestSeq.current
    setLoading(true)
    setFailed(false)
    try {
      const result = await api.archivedSessions(host.id)
      if (!mounted.current || seq !== requestSeq.current) return false
      setGroups(result.workspaces)
      return true
    } catch {
      if (!mounted.current || seq !== requestSeq.current) return false
      setFailed(true)
      return false
    } finally {
      if (mounted.current && seq === requestSeq.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (!expanded || host.phase !== 'connected' || !canBrowse) return
    void loadArchived()
  }, [expanded, host.id, host.phase, canBrowse])

  /** Reload both the archive list and the workspace/host summaries. */
  async function refresh(): Promise<void> {
    if (loading || pendingSessionId !== null) return
    await Promise.all([loadArchived(), onChanged()])
  }

  /**
   * Unarchive one remote Session and rebuild its shadow when mirrorable.
   *
   * A failed remote call leaves this list as it was and shows the localized
   * error. A successful remote call refreshes both lists and reports what
   * happened locally through the rebuild outcome.
   */
  async function unarchive(sessionId: string): Promise<void> {
    if (pendingSessionId !== null || !canUnarchive) return
    setPendingSessionId(sessionId)
    setActionError(undefined)
    try {
      const result = await api.unarchiveSession(host.id, sessionId)
      await Promise.all([loadArchived(), onChanged()])
      if (!mounted.current) return
      const key = result.rebuild === 'rebuilt'
        ? 'settings.archivedSessionUnarchived'
        : result.rebuild === 'unavailable'
          ? 'settings.archivedSessionUnarchivedNoMirror'
          : 'settings.archivedSessionUnarchivedRebuildFailed'
      showToast(t(key))
    } catch (failure) {
      if (mounted.current) {
        setActionError(localizedError(t, failure, t('settings.archivedSessionUnarchiveFailed')))
      }
    } finally {
      if (mounted.current) setPendingSessionId(null)
    }
  }

  function titleOf(session: RemoteArchivedSession): string {
    if (session.title !== undefined && session.title.trim() !== '') return session.title
    return `${t('settings.archivedSessionsUntitled')} ${session.sessionId.slice(0, 8)}`
  }

  return (
    <section className="dshwp-group dshwp-archived">
      <div className="dshwp-group-head">
        <h4 className="dshwp-group-title">{t('settings.archivedSessions')}</h4>
        {expanded && (
          <button
            type="button"
            className="dshwp-button dshwp-button-small"
            disabled={loading || pendingSessionId !== null || host.phase !== 'connected' || !canBrowse}
            onClick={() => { void refresh() }}
          >
            {loading ? t('settings.archivedSessionsRefreshing') : t('settings.archivedSessionsRefresh')}
          </button>
        )}
        <button
          type="button"
          className="dshwp-button dshwp-button-small"
          aria-expanded={expanded}
          onClick={() => { setExpanded(value => !value) }}
        >
          {expanded ? t('settings.archivedSessionsHide') : t('settings.archivedSessionsShow')}
        </button>
      </div>
      {expanded && (
        <div className="dshwp-group-body">
          <p className="dshwp-hint">{t('settings.archivedSessionsHint')}</p>
          {actionError !== undefined && (
            <p className="dshwp-banner dshwp-banner-error" role="alert">{actionError}</p>
          )}
          {host.phase !== 'connected'
            ? <p className="dshwp-empty">{t('settings.archivedSessionsNeedConnection')}</p>
            : !canBrowse
              ? <p className="dshwp-hint">{t('settings.archivedSessionsOutdated')}</p>
              : failed
                ? <p className="dshwp-banner dshwp-banner-error" role="alert">{t('settings.archivedSessionsFailed')}</p>
                : groups === undefined
                  ? <p className="dshwp-empty">{t('settings.archivedSessionsLoading')}</p>
                  : groups.length === 0
                    ? <p className="dshwp-empty">{t('settings.archivedSessionsEmpty')}</p>
                    : (
                      <div className="dshwp-archived-groups">
                        {groups.map(workspace => {
                          const row = rows?.find(item => item.workspaceId === workspace.workspaceId)
                          const mirrorNote = row?.mirror === 'removed'
                            ? t('settings.archivedSessionsWorkspaceRemoved')
                            : row?.mirror === 'unmirrored'
                              ? t('settings.archivedSessionsWorkspacePending')
                              : undefined
                          return (
                            <div key={workspace.workspaceId} className="dshwp-archived-workspace">
                              <div className="dshwp-archived-workspace-head">
                                <code title={workspace.path}>{workspace.path}</code>
                                {mirrorNote !== undefined && (
                                  <span className="dshwp-archived-workspace-note">{mirrorNote}</span>
                                )}
                              </div>
                              <ul className="dshwp-archived-list">
                                {workspace.sessions.map(session => {
                                  const title = titleOf(session)
                                  const pending = pendingSessionId === session.sessionId
                                  return (
                                    <li key={session.sessionId} className="dshwp-archived-row">
                                      <div className="dshwp-archived-main">
                                        <strong className="dshwp-archived-title" title={title}>{title}</strong>
                                        {session.origin === 'subagent' && (
                                          <span className="dshwp-archived-origin">{t('settings.archivedSessionsSubagent')}</span>
                                        )}
                                        <span className="dshwp-archived-meta">
                                          {archivedTime(t, session)}
                                        </span>
                                        <code className="dshwp-archived-id" title={session.sessionId}>{session.sessionId}</code>
                                      </div>
                                      <button
                                        type="button"
                                        className="dshwp-button dshwp-button-small"
                                        disabled={pendingSessionId !== null || !canUnarchive}
                                        title={canUnarchive ? undefined : t('settings.archivedSessionsOutdated')}
                                        aria-label={`${t('settings.archivedSessionUnarchive')}: ${title}`}
                                        onClick={() => { void unarchive(session.sessionId) }}
                                      >
                                        {pending ? t('settings.archivedSessionUnarchiving') : t('settings.archivedSessionUnarchive')}
                                      </button>
                                    </li>
                                  )
                                })}
                              </ul>
                            </div>
                          )
                        })}
                      </div>
                    )}
        </div>
      )}
    </section>
  )
}
