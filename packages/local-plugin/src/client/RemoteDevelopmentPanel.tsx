/**
 * Settings → 远程开发 page.
 *
 * The page is a projection over the host plugin's authenticated RPC channel.
 * It owns only view state (form fields, which host is expanded); every
 * durable fact and every tunnel lives in the host process.
 *
 * @module dsh-waypoint/client/panel
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ModelCatalogResult } from '@dsh-waypoint/protocol'
import type { DiscoveredSshHost, HostNodeReport, HostView, PortForwardRuntime, SshDiscoveryResult } from '../hosts/types.ts'
import type { HostDetail } from '../messages.ts'
import type { RemoteHostsState, HostWorkspace } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import { formatUiText, localizedError } from './errors.ts'
import type { CopyKey, Translate } from './locale.ts'
import { HostActionMenu, type MenuAction } from './HostActionMenu.tsx'
import { showToast } from './toast.ts'
import { pickRemoteDirectory } from './workspace-add.ts'
import panelCss from './panel.css'

/**
 * Last segment of a remote POSIX path, used as a workspace title.
 *
 * Pure string handling rather than `node:path`: the value is a path on the
 * remote host, so the platform module here would pick the wrong separator.
 */
function folderName(path: string): string {
  const trimmed = path.replace(/\/+$/u, '')
  const index = trimmed.lastIndexOf('/')
  const name = index === -1 ? trimmed : trimmed.slice(index + 1)
  return name === '' ? trimmed : name
}

/** Props injected by the Settings page. */
interface PanelProps {
  readonly api: HostsApi
  readonly t: Translate
}

/**
 * Row action icons.
 *
 * Drawn as inline SVG rather than characters: glyph fonts render `⏻` and `⏵`
 * at different weights and sizes depending on which fallback the platform
 * picks, so the row icons never lined up. A fixed 14px viewBox with
 * `currentColor` strokes keeps them identical and lets them inherit the
 * button's colour.
 */
function PowerIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M8 2.5v5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path
        d="M4.6 4.9a4.6 4.6 0 1 0 6.8 0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** Play-in-circle, shown when the host is not connected. */
function PlugIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M6.6 5.6l4 2.4-4 2.4z" fill="currentColor" />
    </svg>
  )
}

/** Globe, for opening the remote DSH Web UI. */
function GlobeIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M2.4 8h11.2M8 2.4c1.6 1.5 2.4 3.4 2.4 5.6s-.8 4.1-2.4 5.6c-1.6-1.5-2.4-3.4-2.4-5.6S6.4 3.9 8 2.4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  )
}

/**
 * Speech bubble and archive box: the two numbers beside a workspace path.
 *
 * Words were what made the row unreadable — "1 个会话 · 另有 3 个已归档" is a
 * sentence in a column that holds one line, and the archive half made the pair
 * look like a total and a part of it. Two glyphs carry the same two facts, and
 * the full sentence moves to `title` and the accessible name.
 */
function SessionsIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M2.6 4.1a1.2 1.2 0 0 1 1.2-1.2h8.4a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H7.2L4.2 13v-2.1H3.8a1.2 1.2 0 0 1-1.2-1.2z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function ArchivedIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M2.6 3.4h10.8v2.6H2.6z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M3.6 6v6.6h8.8V6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M6.4 8.2h3.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

/** Disclosure triangle for the remote-model list. */
function ChevronIcon({ open }: { readonly open: boolean }): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 120ms ease' }}
    >
      <path d="M6 3.4l4.4 4.6-4.4 4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Circular arrow, for restarting the remote DSH service in place. */
function RestartIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M13 8a5 5 0 1 1-1.6-3.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path
        d="M13 2.6V5.4h-2.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Translation key per host phase, spelled as literals.
 *
 * Literals, not `phase.${phase}`: a template key is invisible to a reference
 * search and survives a rename, which is why `hosts/types.ts` warns about it. A
 * phase added to `HOST_PHASES` without an entry here fails the type check instead
 * of rendering a missing-translation fallback.
 */
const PHASE_KEYS: Record<HostView['phase'], CopyKey> = {
  idle: 'phase.idle',
  discovering: 'phase.discovering',
  installing: 'phase.installing',
  connecting: 'phase.connecting',
  connected: 'phase.connected',
  disconnected: 'phase.disconnected',
  error: 'phase.error',
}

function phaseLabel(t: Translate, phase: HostView['phase']): string {
  return t(PHASE_KEYS[phase])
}
/**
 * Whether a Node.js run is still in flight for this host.
 *
 * The menu entry is disabled while it is: a second run would start a second
 * `nvm install --lts` against the same account, and the host refuses the
 * duplicate anyway. The card reads the same field, so the two cannot disagree.
 */
function isNodeRunning(report: HostNodeReport | null): boolean {
  return report?.step === 'probing' || report?.step === 'installing'
}

/**
 * Translation key per progress detail, spelled out for the same reason as
 * {@link PHASE_KEYS}.
 *
 * The order follows the provisioning workflow — discovery, install, connect,
 * wait — so reading it top to bottom is also the story a first connect tells.
 * A detail that only appears on a reinstall or a model reconcile sits after the
 * main line rather than in the order it was added.
 */
const DETAIL_KEYS: Record<HostDetail, CopyKey> = {
  discovering: 'detail.discovering',
  preparing: 'detail.preparing',
  proxyPreparing: 'detail.proxyPreparing',
  proxy: 'detail.proxy',
  nodeReady: 'detail.nodeReady',
  pnpmInstalling: 'detail.pnpmInstalling',
  dshInstalling: 'detail.dshInstalling',
  uploadingAgent: 'detail.uploadingAgent',
  uploaded: 'detail.uploaded',
  agentInstalling: 'detail.agentInstalling',
  webStarting: 'detail.webStarting',
  waitingState: 'detail.waitingState',
  waitingAgent: 'detail.waitingAgent',
  agentReady: 'detail.agentReady',
  installed: 'detail.installed',
  waitingWeb: 'detail.waitingWeb',
  stillWaiting: 'detail.stillWaiting',
  readingState: 'detail.readingState',
  connecting: 'detail.connecting',
  tunnel: 'detail.tunnel',
  checkingAgent: 'detail.checkingAgent',
  installing: 'detail.installing',
  reprovisioning: 'detail.reprovisioning',
  restarting: 'detail.restarting',
  dshUpdating: 'detail.dshUpdating',
  autoProvisioning: 'detail.autoProvisioning',
  reconcilingModel: 'detail.reconcilingModel',
  retrying: 'detail.retrying',
  reconnecting: 'detail.reconnecting',
}

function detailLabel(t: Translate, detail: HostDetail): string {
  return t(DETAIL_KEYS[detail])
}

/**
 * The credential fact for one host's summary row.
 *
 * Reads the *runtime* flags (`modelProxy` / `modelDirect`), not `modelSource`: the
 * summary says what the running host is doing, while the segmented control below
 * says what was chosen. A source the host has not restarted into yet is exactly the
 * pair those two must not conflate.
 *
 * @param connected - whether the host has a tunnel; an idle host has resolved no
 *   credential path yet, so the fact is not shown for one.
 * @returns the sentence, or `null` when there is nothing to say.
 */
function credentialFact(t: Translate, host: HostView, connected: boolean): string | null {
  if (!connected && !host.modelProxy && !host.modelDirect) return null
  if (host.modelProxy) return t('settings.localProxy')
  if (host.modelDirect) return t('settings.direct')
  return t('settings.remoteDefault')
}

/**
 * The facts one host's summary row shows, in reading order.
 *
 * The dot already says connected or not, so that is not repeated in words; a
 * transitional phase *is*, because the dot cannot show what is happening and
 * "installing" explains why the row looks stuck.
 */
function hostSummaryFacts(t: Translate, host: HostView): readonly string[] {
  const connected = host.phase === 'connected'
  const transitional = !connected && host.phase !== 'idle' && host.phase !== 'disconnected'
  return [
    transitional ? phaseLabel(t, host.phase) : null,
    host.workspaceCount != null ? `${host.workspaceCount} ${t('settings.workspaces')}` : null,
    host.hostInfo?.agentVersion != null ? `Agent ${host.hostInfo.agentVersion}` : null,
    credentialFact(t, host, connected),
  ].filter((item): item is string => item !== null)
}

/**
 * What the workspace area says when it has no rows to show.
 *
 * Four conditions decide it, and they are not interchangeable: a host that is not
 * connected was never asked, a connected host whose listing failed is a failure, an
 * absent list is still being read, and an empty list is an answer. The nested
 * ternary this replaces put the list itself in the else-arm of a four-level chain.
 *
 * @returns the sentence, or `null` when the list should render instead.
 */
function workspaceNotice(
  t: Translate,
  host: HostView,
  workspaces: Record<string, HostWorkspace[] | undefined>,
  failures: Record<string, boolean | undefined>,
): string | null {
  if (host.phase !== 'connected') return t('settings.workspacesNeedConnection')
  // The listing failed while the host is connected: this is not "not connected",
  // which is why that key stays reserved for the host phase itself.
  if (failures[host.id] === true) return t('settings.workspacesUnavailable')
  const rows = workspaces[host.id]
  if (rows === undefined) return t('settings.readingWorkspaces')
  if (rows.length === 0) return t('settings.noWorkspaces')
  return null
}

/**
 * Fill `{name}` placeholders in a panel-local message.
 *
 * Deliberately not `formatUiText`: that one takes a `UiText` key, which is the
 * host/client contract for cross-process messages. These sentences never leave
 * the browser, so typing them as `CopyKey` keeps the shared key list honest —
 * adding them there would advertise UI-only copy as a stable error code.
 */
function fill(t: Translate, key: CopyKey, params: Record<string, string> = {}): string {
  let value = t(key)
  for (const [name, parameter] of Object.entries(params)) value = value.replaceAll(`{${name}}`, parameter)
  return value
}

const POLL_MS = 2_500

/**
 * How many model ids one provider shows before folding the rest away.
 *
 * A provider such as an internal gateway advertises fifty models; the row has
 * to stay scannable while still letting someone confirm a specific id exists.
 */
const MODEL_CHIP_LIMIT = 12

/** `HH:MM` in the local time zone, for the last-sync line. */
function clockTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * One line stating where the last "install remote Node.js" run stands.
 *
 * The action has no panel: the menu entry starts it and this line reports it,
 * which is how "Reinstall remote agent" and "Restart remote DSH" already work.
 * The run itself probes first and installs only what is missing, so the honest
 * success state is "nothing was changed" as often as it is "installed".
 */
function NodeReport({ report, t }: {
  readonly report: HostNodeReport
  readonly t: Translate
}): JSX.Element {
  switch (report.step) {
    case 'probing':
      return (
        <p className="dshwp-detail" role="status">
          <span className="dshwp-icon-spin" aria-hidden="true">⋯</span> {t('node.checking')}
        </p>
      )
    case 'installing':
      return (
        <p className="dshwp-detail" role="status">
          <span className="dshwp-icon-spin" aria-hidden="true">⋯</span> {t('node.installing')}
        </p>
      )
    case 'satisfied':
      return (
        <p className="dshwp-detail" role="status">
          {fill(t, 'node.satisfied', {
            version: report.version ?? '—',
            minimum: report.minimum,
          })}
        </p>
      )
    case 'installed':
      return (
        <p className="dshwp-detail" role="status">
          {fill(t, 'node.installed', { version: report.version })}
        </p>
      )
    case 'failed':
      return (
        <p className="dshwp-host-error" role="alert">
          {formatUiText(t, report.errorUi)}
        </p>
      )
  }
}

/** Render the remote-development settings page. */
export function RemoteDevelopmentPanel({ api, t }: PanelProps) {
  const [state, setState] = useState<RemoteHostsState | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState<string | null>(null)
  const [expandedHost, setExpandedHost] = useState<string | null>(null)
  /** Host awaiting an inline delete confirmation, or null. */
  const [pendingRemove, setPendingRemove] = useState<string | null>(null)
  const [workspaces, setWorkspaces] = useState<Record<string, HostWorkspace[] | undefined>>({})
  /** Hosts whose last listing request failed; rendered as a failure, not as "none". */
  const [workspaceFailures, setWorkspaceFailures] = useState<Record<string, boolean>>({})
  /** Workspace whose title is being edited inline, and the draft text. */
  const [renaming, setRenaming] = useState<{ hostId: string; workspaceId: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  /** Workspace awaiting its inline "remove on host" confirmation. */
  const [pendingWorkspaceDelete, setPendingWorkspaceDelete] = useState<{ hostId: string; workspaceId: string } | null>(null)
  /**
   * Last workspace-row failure per host.
   *
   * Kept beside the list rather than in `run`'s error path: those requests are not
   * host operations, so no host runtime records their failure and the card would
   * otherwise show nothing at all.
   */
  const [workspaceActionErrors, setWorkspaceActionErrors] = useState<Record<string, string | undefined>>({})
  /**
   * Key-source switch the user has armed but not confirmed.
   *
   * Applying it restarts the remote DSH, so the segmented control only arms the
   * change: a stray click next to "本地代理" would otherwise drop every
   * remote Session mid-turn.
   */
  const [pendingModelSource, setPendingModelSource] = useState<{ hostId: string; source: 'proxy' | 'direct' } | null>(null)
  /** What the last manual sync on each host reported, kept beside the button. */
  const [syncReports, setSyncReports] = useState<Record<string, { at: number; addedWorkspaces: number; addedSessions: number } | undefined>>({})
  /** Hosts whose remote-model section is expanded. */
  const [modelsOpen, setModelsOpen] = useState<Record<string, boolean | undefined>>({})
  /** Provider groups showing every model id, keyed `hostId:providerId`. */
  const [allModels, setAllModels] = useState<Record<string, boolean | undefined>>({})
  /**
   * Whether this component is still mounted.
   *
   * The listing requests outlive a Settings visit, and a late response used to
   * call setState on a torn-down component.
   */
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const loadingWorkspaces = useRef(new Map<string, Promise<readonly HostWorkspace[] | undefined>>())
  const loadingCatalogs = useRef(new Map<string, Promise<void>>())
  const [catalogs, setCatalogs] = useState<Record<string, ModelCatalogResult | undefined>>({})
  /**
   * One draft path per host.
   *
   * A single shared string let a path typed for one host survive a switch to
   * another, and pressing Enter then created that path — which usually exists
   * on both hosts — as a real workspace on the wrong machine.
   */
  const [workspaceDrafts, setWorkspaceDrafts] = useState<Record<string, string>>({})
  const workspaceDraftFor = (hostId: string): string => workspaceDrafts[hostId] ?? ''
  const setWorkspaceDraftFor = (hostId: string, value: string): void => {
    setWorkspaceDrafts(previous => ({ ...previous, [hostId]: value }))
  }
  const [discovery, setDiscovery] = useState<SshDiscoveryResult | null>(null)
  const [discoveryError, setDiscoveryError] = useState<string | null>(null)
  const scanning = useRef(false)

  useInjectedStyle(panelCss)

  const hosts = useMemo(() => state?.hosts ?? [], [state])

  useEffect(() => {
    if (!hosts.some(host => host.retry !== null)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [hosts])

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const next = await api.state()
        if (!cancelled) setState(next)
      } catch {
        // A failed poll keeps the last good snapshot on screen. It stays silent
        // on purpose: each host row already reports its own state, and a page
        // level banner for a background refresh reads as an error the user
        // caused.
      }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, POLL_MS)
    const onFocus = (): void => { void load() }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [api, t])

  useEffect(() => {
    const host = hosts.find(item => item.id === expandedHost)
    // A failed load keeps its entry absent so a later visit can retry, but it
    // must not retry on every poll: the failure flag gates the automatic path,
    // and reopening the row clears it (see `toggleHost`).
    if (host?.phase === 'connected' && workspaces[host.id] === undefined && workspaceFailures[host.id] !== true) {
      void loadWorkspaces(host.id, false)
    }
  }, [hosts, expandedHost, workspaces, workspaceFailures])

  useEffect(() => {
    void scan(false)
  }, [api])

  async function refresh(): Promise<void> {
    setState(await api.state())
  }

  /**
   * Run one action with the panel's single busy slot.
   *
   * `busy` does two jobs and they are deliberately the same string: a non-null key
   * disables every mutating control, so two actions cannot race the host, and the
   * key itself decides which icon spins. A separate boolean would say the first half
   * and lose the second; two fields would let them disagree.
   *
   * @param key - stable action id, e.g. `connect:<hostId>`.
   * @param task - the request; its failure is already recorded on the host row.
   */
  async function run(key: string, task: () => Promise<void>): Promise<void> {
    setBusy(key)
    try {
      await task()
      await refresh()
    } catch {
      // The host row carries the result: every host operation the service runs
      // records its failure on the host runtime, and the card renders it there.
      // Repeating it here only duplicated a line the user can already see.
    } finally {
      setBusy(null)
    }
  }

  /**
   * Open the remote DSH Web UI in a browser tab.
   *
   * The URL points at the SSH tunnel's local port and already carries the
   * browser token, so the tab lands signed in on the remote host.
   *
   * `window.open` returns null when the `noopener` feature is requested (the
   * handle is intentionally severed), so a null return says nothing about
   * whether the tab opened. Only a thrown error means opening failed.
   */
  async function openWebUi(host: HostView): Promise<void> {
    const key = `web:${host.id}`
    setBusy(key)
    try {
      const { url } = await api.webUrl(host.id)
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      // Nothing to show: the page has no banner area by design, and a failure
      // here means the host is not reachable, which its row already states.
    } finally {
      setBusy(null)
    }
  }

  /**
   * Load the hosts this machine's SSH config already knows.
   *
   * `refresh` bypasses the host-side cache, which is what the rescan action
   * needs after the user edited `~/.ssh/config`.
   */
  async function scan(refresh: boolean): Promise<void> {
    if (scanning.current) return
    scanning.current = true
    if (refresh) setBusy('discover')
    setDiscoveryError(null)
    try {
      setDiscovery(await api.discover(refresh))
    } catch (failure) {
      setDiscoveryError(localizedError(t, failure, t('settings.discovered.failed')))
    } finally {
      scanning.current = false
      if (refresh) setBusy(null)
    }
  }

  /** Register one discovered alias and let the ordinary connect path take over. */
  async function connectDiscovered(entry: DiscoveredSshHost): Promise<void> {
    await run(`discover:${entry.alias}`, async () => {
      const host = await api.addHost({ sshTarget: entry.alias, autoConnect: true })
      setExpandedHost(host.id)
      await scan(true)
    })
  }

  /**
   * Switch this host between the local credential proxy and a remote-direct key.
   *
   * The remote restarts with a new environment, so this is a long operation and
   * the busy label explains why the card looks stuck.
   */
  async function switchModelSource(host: HostView, source: 'proxy' | 'direct'): Promise<void> {
    await run(`source:${host.id}`, async () => {
      await api.setModelSource(host.id, source)
    })
  }

  /**
   * Arm a key-source change instead of applying it.
   *
   * The whole reason this is not a plain toggle: `setModelSource` restarts the
   * remote `dsh web`, which interrupts whatever is running there. Clicking the
   * already-active value is not a change at all, so it clears any armed one.
   */
  function requestModelSource(host: HostView, source: 'proxy' | 'direct'): void {
    if (host.modelSource === source) {
      setPendingModelSource(null)
      return
    }
    setPendingModelSource({ hostId: host.id, source })
  }

  async function applyModelSource(host: HostView, source: 'proxy' | 'direct'): Promise<void> {
    setPendingModelSource(null)
    await switchModelSource(host, source)
  }

  /**
   * Stop or resume this plugin's own installs on one host.
   *
   * Disabling writes only the local record, so it takes effect immediately and
   * cannot itself touch the remote — which is the point of turning it off.
   */
  async function switchAutoProvision(host: HostView, enabled: boolean): Promise<void> {
    await run(`autoprovision:${host.id}`, async () => {
      await api.setAutoProvision(host.id, enabled)
    })
  }

  async function toggleHost(host: HostView): Promise<void> {
    if (expandedHost === host.id) {
      setExpandedHost(null)
      // An armed key-source switch is about a card the user just closed: leaving
      // it armed would apply a restart on the next visit without a fresh click.
      setPendingModelSource(null)
      return
    }
    setExpandedHost(host.id)
    // Reopening is the explicit retry for a listing that failed: clear the flag
    // so the automatic path runs again instead of leaving the failure on screen.
    setWorkspaceFailures(current => {
      if (current[host.id] !== true) return current
      const next = { ...current }
      delete next[host.id]
      return next
    })
    // Only a connected host has an agent to ask. Loading here otherwise fails
    // with "host is not connected" and shows a banner for something the user
    // just clicked, which reads as an error they caused.
    if (host.phase !== 'connected') return
    // Opening a host is an automatic load, not a requested refresh: share any
    // in-flight request and stay quiet if it fails.
    await Promise.all([loadWorkspaces(host.id, false), loadCatalog(host.id)])
  }

  /**
   * Load the model catalog a connected host can route to.
   *
   * A mirror Session runs on this machine, so its model selector only lists the
   * local providers; showing the remote list tells you which selections the
   * remote will actually accept.
   */
  async function loadCatalog(hostId: string): Promise<void> {
    if (catalogs[hostId] !== undefined) return
    const gate = loadingCatalogs.current.get(hostId)
    if (gate !== undefined) return gate
    const task = (async () => {
      try {
        const catalog = await api.modelCatalog(hostId)
        setCatalogs(previous => ({ ...previous, [hostId]: catalog }))
      } catch {
        // A host without the catalog route stays silent rather than showing a
        // permanent error on the Settings page.
        setCatalogs(previous => ({ ...previous, [hostId]: undefined }))
      } finally {
        loadingCatalogs.current.delete(hostId)
      }
    })()
    loadingCatalogs.current.set(hostId, task)
    await task
  }

  /**
   * Read one host's workspace list.
   *
   * Returns what the host reported, so a caller that has to wait for the mirror
   * side to catch up can look at it instead of re-reading component state that
   * has not rendered yet. `undefined` means the request failed (nothing was
   * written, see below).
   */
  async function loadWorkspaces(hostId: string, refresh = true): Promise<readonly HostWorkspace[] | undefined> {
    // Automatic loads share pending work; explicit refreshes need a later snapshot.
    let pending: Promise<readonly HostWorkspace[] | undefined> | undefined
    while ((pending = loadingWorkspaces.current.get(hostId)) !== undefined) {
      const settled = await pending
      if (!refresh) return settled
    }
    const request = (async (): Promise<readonly HostWorkspace[] | undefined> => {
      try {
        const result = await api.workspaces(hostId)
        if (!mountedRef.current) return undefined
        const rows = [...result.workspaces]
        setWorkspaces(current => ({ ...current, [hostId]: rows }))
        setWorkspaceFailures(current => {
          if (current[hostId] !== true) return current
          const next = { ...current }
          delete next[hostId]
          return next
        })
        return rows
      } catch {
        if (!mountedRef.current) return undefined
        // Do NOT write `[]`. That is indistinguishable from "this host has no
        // workspaces", it stops the automatic load (which only runs while the
        // entry is `undefined`), and it turns one dropped request into a
        // permanent, wrong statement about the host.
        setWorkspaceFailures(current => ({ ...current, [hostId]: true }))
        return undefined
      }
    })()
    loadingWorkspaces.current.set(hostId, request)
    try {
      return await request
    } finally {
      loadingWorkspaces.current.delete(hostId)
    }
  }

  /**
   * Re-read the list until the host's answer has caught up with the action.
   *
   * The mirror side reconciles after the fact: a restore reuses an idempotent
   * registration and returns before the local projection flips, so the first
   * listing can still describe the state the button just left. Rendering that
   * tells the user the action did nothing — which is exactly what the Settings
   * page exists to prevent. Bounded on purpose: four tries, then whatever the
   * host says is what is shown.
   */
  async function reloadWorkspacesUntil(
    hostId: string,
    settled: (rows: readonly HostWorkspace[]) => boolean,
  ): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const rows = await loadWorkspaces(hostId)
      if (rows === undefined || settled(rows)) return
      // Give the mirror pass the action started a moment to finish.
      await new Promise<void>(resolve => { window.setTimeout(resolve, 400) })
    }
  }

  /**
   * Pick a workspace folder on the remote host.
   *
   * Uses the sidebar dialog's folder browser, so both entry points behave the
   * same; the chosen path also names the workspace, which the user can override
   * by editing the field afterwards.
   */
  async function browseWorkspace(host: HostView): Promise<void> {
    const start = workspaceDraftFor(host.id).trim() === '' ? '~' : workspaceDraftFor(host.id).trim()
    await pickRemoteDirectory({ api, t, host, initialPath: start }, path => {
      setWorkspaceDraftFor(host.id, path)
    }).catch(() => {
      // A cancelled or failed browse leaves the field as it was; the picker
      // reports its own failures inline.
    })
  }

  async function addWorkspace(host: HostView): Promise<void> {
    const path = workspaceDraftFor(host.id).trim()
    if (path === '') return
    setWorkspaceActionErrors(current => ({ ...current, [host.id]: undefined }))
    setBusy(`workspace:${host.id}`)
    try {
      // Name the workspace after the folder unless the agent already has one.
      // A bare path is hard to scan in the list, and the server accepts a title.
      await api.createWorkspace(host.id, { path, title: folderName(path) })
      setWorkspaceDraftFor(host.id, '')
      await loadWorkspaces(host.id)
      setExpandedHost(host.id)
    } catch (failure) {
      // Keep the draft so the path can be corrected and retried, and say what
      // the host refused: the banner sits directly under the field, and a
      // silently ignored "Add workspace" is indistinguishable from a dead one.
      if (!mountedRef.current) return
      setWorkspaceActionErrors(current => ({
        ...current,
        [host.id]: localizedError(t, failure, t('settings.workspaceAddFailed')),
      }))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Run one workspace-row action.
   *
   * Unlike {@link run}, failures are surfaced here: a workspace-level request is
   * not recorded on the host runtime, so nothing else on the card would show it,
   * and a delete or rename that silently did nothing would leave the user trusting
   * a state the host does not hold.
   */
  async function workspaceAction(host: HostView, key: string, task: () => Promise<void>): Promise<void> {
    setWorkspaceActionErrors(current => ({ ...current, [host.id]: undefined }))
    setBusy(`ws:${key}`)
    try {
      await task()
    } catch (failure) {
      if (!mountedRef.current) return
      setWorkspaceActionErrors(current => ({
        ...current,
        [host.id]: localizedError(t, failure, t('settings.workspaceActionFailed')),
      }))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Reconcile this host now and say what the pass did.
   *
   * The report carries the skipped counts on purpose: "added 0" is the honest
   * answer for a host whose workspaces the user removed, and without the reason it
   * reads as a sync that never ran.
   */
  async function syncHost(host: HostView): Promise<void> {
    await workspaceAction(host, `sync:${host.id}`, async () => {
      const result = await api.syncHost(host.id)
      await Promise.all([loadWorkspaces(host.id), refresh()])
      // The toast lasts a few seconds; the line under the button keeps the
      // answer on screen, because "did that do anything" is asked minutes later.
      setSyncReports(current => ({
        ...current,
        [host.id]: {
          at: Date.now(),
          addedWorkspaces: result.addedWorkspaces,
          addedSessions: result.addedSessions,
        },
      }))
      const skipped = result.skipped
      const parts = [
        fill(t, 'toast.synced', {
          workspaces: String(result.workspaces),
          addedWorkspaces: String(result.addedWorkspaces),
          sessions: String(result.sessions),
          addedSessions: String(result.addedSessions),
        }),
        skipped.removedWorkspaces + skipped.archivedSessions + skipped.hiddenWorkspaces === 0
          ? ''
          : fill(t, 'settings.syncSkipped', {
            removed: String(skipped.removedWorkspaces),
            archived: String(skipped.archivedSessions),
            hidden: String(skipped.hiddenWorkspaces),
          }),
      ].filter(Boolean)
      showToast(parts.join(' · '))
    })
  }

  /** Rename one workspace registration on the host that owns it. */
  async function renameWorkspace(host: HostView, workspace: HostWorkspace): Promise<void> {
    const title = renameDraft.trim()
    if (title === '' || title === workspace.title) {
      setRenaming(null)
      return
    }
    await workspaceAction(host, `rename:${workspace.workspaceId}`, async () => {
      await api.renameWorkspace(host.id, workspace.workspaceId, title)
      setRenaming(null)
      setRenameDraft('')
      await loadWorkspaces(host.id)
      showToast(t('toast.workspaceRenamed'))
    })
  }

  /**
   * Remove one workspace registration on the host.
   *
   * DSH's semantics: the directory and every session log stay, and the host's
   * sessions show under Ungrouped there. This side does not mirror unattributed
   * sessions, so the local row and its mirrors are archived instead — the same
   * recoverable path a locally deleted mirror takes, and the confirmation says so.
   */
  async function deleteWorkspace(host: HostView, workspace: HostWorkspace): Promise<void> {
    setPendingWorkspaceDelete(null)
    await workspaceAction(host, `delete:${workspace.workspaceId}`, async () => {
      await api.deleteWorkspace(host.id, workspace.workspaceId)
      // The row has to be gone from the list that renders next: a host that keeps
      // answering with the registration it just dropped would read as a failed
      // delete.
      await reloadWorkspacesUntil(host.id, rows => !rows.some(row => row.workspaceId === workspace.workspaceId))
      await refresh()
      showToast(t('toast.workspaceDeleted'))
    })
  }

  /**
   * Add a workspace row the user removed earlier back as a mirror.
   *
   * Reuses the create path rather than a restore endpoint: the host's `create` is
   * idempotent by canonical path, and the mirrored `workspace-added` event is what
   * clears the removal marker, unarchives the mirrors and re-syncs.
   */
  async function restoreWorkspace(host: HostView, workspace: HostWorkspace): Promise<void> {
    await workspaceAction(host, `restore:${workspace.workspaceId}`, async () => {
      await api.createWorkspace(host.id, { path: workspace.path })
      // Same reason as the delete: the registration is idempotent and answers
      // before the mirror projection flips, so one listing can still describe
      // the removed row the user just restored.
      await reloadWorkspacesUntil(
        host.id,
        rows => rows.find(row => row.workspaceId === workspace.workspaceId)?.mirror !== 'removed',
      )
      await refresh()
      showToast(t('toast.workspaceRestored'))
    })
  }

  /**
   * Start a session in one remote workspace and open its mirror.
   *
   * A row that has not been mirrored yet has no local workspace to attach to, so
   * the pass runs first. That is also the honest order: the sidebar row has to
   * exist before a blank can be placed under it.
   */
  async function newSessionIn(host: HostView, workspace: HostWorkspace): Promise<void> {
    await workspaceAction(host, `session:${workspace.workspaceId}`, async () => {
      let localWorkspaceId = workspace.localWorkspaceId
      if (localWorkspaceId === undefined) {
        await api.syncHost(host.id)
        await loadWorkspaces(host.id)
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

  /** Copy one remote path, the value people paste into a shell or an editor. */
  function copyPath(path: string): void {
    void navigator.clipboard?.writeText(path).then(
      () => { showToast(t('toast.workspacePathCopied')) },
      () => { /* No clipboard permission: nothing to offer the user. */ },
    )
  }





  /**
   * Ask for confirmation in the card instead of a native dialog.
   *
   * `window.confirm` ignores the active theme and blocks the whole window, so
   * it reads as a foreign element next to the panel.
   */
  function askRemove(host: HostView): void {
    setPendingRemove(host.id)
    setExpandedHost(host.id)
  }

  async function onRemove(host: HostView): Promise<void> {
    setPendingRemove(null)
    await run(`remove:${host.id}`, async () => {
      await api.removeHost(host.id)
      if (expandedHost === host.id) setExpandedHost(null)
    })
  }

  /**
   * The overflow actions for one host.
   *
   * Connecting, opening the Web UI, restarting and expanding are one click away
   * on the row itself, so they are not repeated here. What remains is either
   * rarely used or worth a deliberate step.
   */
  function hostActions(host: HostView): readonly MenuAction[] {
    const busyNow = busy !== null
    // No manual "rediscover": a port or token change always breaks the tunnel,
    // which schedules a reconnect, and the reconnect re-runs discovery by
    // itself (see `RemoteHostsService#doConnect`). The health loop covers the
    // remaining case, so a recovery button here only competed with the actions
    // an operator actually uses.
    const actions: MenuAction[] = []
    if (host.dshUpdate !== null) {
      actions.push({
        id: 'upgrade',
        label: t('settings.dshUpdateAction'),
        disabled: busyNow || host.phase === 'installing',
        run: () => { void run(`upgrade:${host.id}`, async () => { await api.upgrade(host.id) }) },
      })
    }
    // No divider above the first entry: the entries here are all reversible
    // except "Remove", which carries its own rule at the bottom.
    actions.push(
      {
        // A deliberate, one-off change to what the host runs: it is offered as
        // an action rather than performed during provisioning, so an
        // unattended reconnect can never swap a runtime underneath an operator.
        // The host probes first and installs only when the probe says so, which
        // is why this can be one click with no confirmation step of its own.
        id: 'node',
        label: t('settings.installNode'),
        disabled: busyNow || host.phase === 'installing' || isNodeRunning(host.node),
        run: () => {
          // The outcome is a line on the card, so open it: the action returns as
          // soon as the run is queued, and a collapsed card would report
          // nothing at all until the user happened to look.
          setExpandedHost(host.id)
          void run(`node:${host.id}`, async () => { await api.installNode(host.id) })
        },
      },
      {
        id: 'provision',
        label: t('settings.reprovision'),
        disabled: busyNow || host.phase === 'installing',
        run: () => { void run(`provision:${host.id}`, async () => { await api.provision(host.id) }) },
      },
      {
        id: 'remove',
        label: t('settings.remove'),
        danger: true,
        separated: true,
        disabled: busyNow,
        run: () => { askRemove(host) },
      },
    )
    return actions
  }

  return (
    <div className="dshwp-root">
      <header className="dshwp-header">
        <div>
          <h2>{t('settings.title')}</h2>
          <p className="dshwp-subtitle">
            {t('settings.subtitle.lead')}
            {' '}
            {t('settings.subtitle.body')}
          </p>
        </div>
      </header>

      {/* A bypassed routing surface is why a mirrored tree looks empty or a
          remote cwd is refused; saying so here beats leaving it in the log.
          `?.` keeps a state snapshot from an older host renderable. */}
      {state !== null && (state.fileRouting?.status === 'bypassed' || state.workingDirectoryRouting?.status === 'bypassed') && (
        <div className="dshwp-detail dshwp-agent-outdated" role="status">
          {state.fileRouting?.status === 'bypassed' && <p>{t('settings.fileRoutingBypassed')}</p>}
          {state.workingDirectoryRouting?.status === 'bypassed' && <p>{t('settings.workingDirectoryRoutingBypassed')}</p>}
        </div>
      )}

      <section className="dshwp-card">
        <div className="dshwp-section-title">
          <h3>{t('settings.hosts')}</h3>
          <span className="dshwp-hint">{hosts.length} {t('settings.hostsUnit')}</span>
        </div>
        {hosts.length === 0 && <p className="dshwp-empty">{t('settings.noHosts')}</p>}
        <div className="dshwp-hosts">
          {hosts.map(host => {
            const expanded = expandedHost === host.id
            const connected = host.phase === 'connected'
            const facts = hostSummaryFacts(t, host)
            const notice = workspaceNotice(t, host, workspaces, workspaceFailures)
            // Armed, not applied: the key-source switch restarts the remote DSH.
            // Narrowed here so the confirm button closes over a value, not a
            // mutable state read.
            const switchTo = pendingModelSource !== null && pendingModelSource.hostId === host.id
              ? pendingModelSource.source
              : null
            return (
              <article key={host.id} className={expanded ? 'dshwp-host dshwp-host-open' : 'dshwp-host'}>
                {/* One summary row per machine: status, name, endpoint, menu.
                    Details live behind the row so the list stays scannable. */}
                <div
                  className="dshwp-host-row"
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={() => { void toggleHost(host) }}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    void toggleHost(host)
                  }}
                >
                  <span className={`dshwp-dot dshwp-dot-${host.phase}`} aria-hidden="true" />
                  <div className="dshwp-host-main">
                    <div className="dshwp-host-title">
                      <strong>{host.label}</strong>
                      {/* The label often defaults to the SSH destination, so
                          repeating it right beside itself adds nothing. */}
                      {host.sshTarget !== host.label && (
                        <code className="dshwp-endpoint">{host.sshTarget}</code>
                      )}
                    </div>
                    {facts.length > 0 && (
                      <div className="dshwp-host-sub">
                        {facts.map(fact => <span key={fact}>{fact}</span>)}
                      </div>
                    )}
                  </div>
                  <div className="dshwp-host-tail">
                    {/* The two actions you reach for most sit on the row itself,
                        so connecting or opening the Web UI never needs the row
                        expanded first. */}
                    <button
                      type="button"
                      className="dshwp-icon-btn"
                      aria-label={connected ? t('settings.disconnect') : t('settings.connect')}
                      title={connected ? t('settings.disconnect') : t('settings.connect')}
                      disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering'}
                      onClick={event => {
                        event.stopPropagation()
                        void run(
                          `${connected ? 'disconnect' : 'connect'}:${host.id}`,
                          async () => {
                            await (connected ? api.disconnect(host.id) : api.connect(host.id))
                          },
                        )
                      }}
                    >
                      {busy === `disconnect:${host.id}` || busy === `connect:${host.id}`
                        ? <span className="dshwp-icon-spin" aria-hidden="true">⋯</span>
                        : connected ? <PowerIcon /> : <PlugIcon />}
                    </button>
                    <button
                      type="button"
                      className="dshwp-icon-btn"
                      aria-label={t('settings.openWebUi')}
                      title={t('settings.openWebUi')}
                      disabled={busy !== null || !connected}
                      onClick={event => {
                        event.stopPropagation()
                        void openWebUi(host)
                      }}
                    >
                      {busy === `web:${host.id}` ? <span className="dshwp-icon-spin" aria-hidden="true">⋯</span> : <GlobeIcon />}
                    </button>
                    {/* Restart sits on the row because it is a routine action on
                        this machine, like connecting or opening its UI. It stays
                        available while the host is disconnected: restarting is how
                        a stuck service comes back, so requiring a live connection
                        first would hide the action exactly when it is needed. */}
                    <button
                      type="button"
                      className="dshwp-icon-btn"
                      aria-label={t('settings.restart')}
                      title={t('settings.restart')}
                      disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering'}
                      onClick={event => {
                        event.stopPropagation()
                        void run(`restart:${host.id}`, async () => { await api.restart(host.id) })
                      }}
                    >
                      {busy === `restart:${host.id}`
                        ? <span className="dshwp-icon-spin" aria-hidden="true">⋯</span>
                        : <RestartIcon />}
                    </button>
                    <HostActionMenu
                      label={`${t('settings.hostActions')}: ${host.label}`}
                      actions={hostActions(host)}
                    />
                  </div>
                </div>

                {expanded && (
                  <div className="dshwp-host-detail">
                    {/* The settings rows are plain fields: three band headings
                        ("设置", "运行时", "连接") cost more vertical space than the
                        structure they added, and every row already names itself
                        in the left column. The two list bands keep their
                        headings, because those carry an action (sync) and a
                        disclosure (the model catalogue). */}
                    <section className="dshwp-group dshwp-group-flat">
                      <div className="dshwp-group-body">
                        <div className="dshwp-field">
                          <span className="dshwp-field-label">{t('settings.modelSource')}</span>
                          <span className="dshwp-field-value">
                            <span className="dshwp-segmented" role="group" aria-label={t('settings.modelSource')}>
                              <button
                                type="button"
                                className={host.modelSource === 'proxy' ? 'dshwp-seg dshwp-seg-active' : 'dshwp-seg'}
                                aria-pressed={host.modelSource === 'proxy'}
                                disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering'}
                                onClick={() => { requestModelSource(host, 'proxy') }}
                              >
                                {t('settings.modelSourceProxy')}
                              </button>
                              <button
                                type="button"
                                className={host.modelSource === 'direct' ? 'dshwp-seg dshwp-seg-active' : 'dshwp-seg'}
                                aria-pressed={host.modelSource === 'direct'}
                                disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering'}
                                onClick={() => { requestModelSource(host, 'direct') }}
                              >
                                {t('settings.modelSourceDirect')}
                              </button>
                            </span>
                            <span
                              className="dshwp-help"
                              title={t('settings.modelSourceHelp')}
                              aria-label={t('settings.modelSourceHelp')}
                            >
                              ?
                            </span>
                            {busy === `source:${host.id}` && (
                              <span className="dshwp-detail" role="status">{t('settings.modelSourceBusy')}</span>
                            )}
                          </span>
                        </div>
                        {/* Choosing a source restarts the remote DSH, so the control
                            only arms the change. A segmented button reads as a
                            filter; the confirm is what says it is not one. */}
                        {switchTo !== null && (
                          <div
                            className="dshwp-confirm dshwp-confirm-warn"
                            role="alertdialog"
                            aria-label={t('settings.modelSource')}
                          >
                            <span>{t('settings.modelSourceSwitchConfirm')}</span>
                            <button
                              type="button"
                              className="dshwp-button dshwp-button-small dshwp-button-primary"
                              disabled={busy !== null}
                              onClick={() => { void applyModelSource(host, switchTo) }}
                            >
                              {t('settings.modelSourceSwitchAction')}
                            </button>
                            <button
                              type="button"
                              className="dshwp-button dshwp-button-small"
                              onClick={() => { setPendingModelSource(null) }}
                            >
                              {t('settings.cancel')}
                            </button>
                          </div>
                        )}
                      </div>
                    </section>

                    {/* The version rides at the right of the deployment row:
                        "what runs there" and "who keeps it current" are one
                        question, and a heading for them cost a line the card
                        could not spare. */}
                    <section className="dshwp-group dshwp-group-flat">
                      <div className="dshwp-group-body">
                        <div className="dshwp-field">
                          <span className="dshwp-field-label">{t('settings.autoProvision')}</span>
                          <span className="dshwp-field-value">
                            {/* `role="switch"` reads as an on/off setting rather than a
                                checkbox, and the state shown is the host's own: the
                                call returns before the next poll, so an optimistic
                                local value would briefly disagree with it. */}
                            <label className="dshwp-switch">
                              <input
                                type="checkbox"
                                role="switch"
                                checked={host.autoProvision}
                                aria-label={t('settings.autoProvision')}
                                disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering'}
                                onChange={event => { void switchAutoProvision(host, event.target.checked) }}
                              />
                              <span className="dshwp-switch-track" aria-hidden="true" />
                              <span className="dshwp-switch-text">
                                {host.autoProvision ? t('settings.autoProvisionOn') : t('settings.autoProvisionOff')}
                              </span>
                            </label>
                            <span
                              className="dshwp-help"
                              title={t('settings.autoProvisionHelp')}
                              aria-label={t('settings.autoProvisionHelp')}
                            >
                              ?
                            </span>
                            {busy === `autoprovision:${host.id}` && (
                              <span className="dshwp-detail" role="status">{t('settings.autoProvisionBusy')}</span>
                            )}
                            {/* The remote version rides at the far right of this
                                row instead of taking a row of its own: it is a
                                fact about the thing the switch governs, and this
                                card's vertical space is its scarcest resource. */}
                            {host.hostInfo?.dshVersion != null && (
                              <span className="dshwp-field-aside">
                                <code className="dshwp-endpoint">{`DSH ${host.hostInfo.dshVersion}`}</code>
                                {host.dshUpdate !== null && (
                                  <>
                                    <span className="dshwp-warn">{t('settings.dshUpdateHint')}</span>
                                    <code className="dshwp-endpoint">{host.dshUpdate.localVersion}</code>
                                    <button
                                      type="button"
                                      className="dshwp-button dshwp-button-small dshwp-button-primary"
                                      disabled={busy !== null || host.phase === 'installing'}
                                      onClick={() => { void run(`upgrade:${host.id}`, async () => { await api.upgrade(host.id) }) }}
                                    >
                                      {busy === `upgrade:${host.id}` ? t('settings.dshUpdating') : t('settings.dshUpdateAction')}
                                    </button>
                                  </>
                                )}
                              </span>
                            )}
                            {/* Its own line inside the value, not a third flex
                                item of the row: as a sibling it competed with the
                                switch for the same line and overlapped it. */}
                            {!host.autoProvision && (
                              <span className="dshwp-detail dshwp-field-note">{t('settings.autoProvisionOffNote')}</span>
                            )}
                            {/* Inside the value, not beside the field: as a
                                sibling it started at the label column while the
                                note above it started here, and the two read as
                                two different lists. */}
                            {host.agentOutdated && (
                              <span className="dshwp-detail dshwp-agent-outdated dshwp-field-note">
                                {t('settings.agentOutdated')}
                              </span>
                            )}
                          </span>
                        </div>

                        {/* The run has no panel of its own, so its outcome is a
                            line on the card — the same place "Reinstall remote
                            agent" reports what it did. `!= null` rather than
                            `!== null`: a host view from a build that predates the
                            field simply has no run to report. */}
                        {host.node != null && <NodeReport report={host.node} t={t} />}
                      </div>
                    </section>

                    <section className="dshwp-group dshwp-group-flat">
                      <div className="dshwp-group-body">
                        <ForwardedRow forwards={host.forwards ?? []} t={t} />
                        <div className="dshwp-field">
                          <span className="dshwp-field-label">{t('settings.localTunnel')}</span>
                          <span className="dshwp-field-value">
                            {/* Direction spelled out: a bare "9464 → 37229" reads
                                as an arrow between two numbers of unknown side. */}
                            <code className="dshwp-endpoint">
                              {fill(t, 'settings.tunnelMap', {
                                local: String(host.localPort ?? '—'),
                                remote: String(host.remoteAgentPort ?? '—'),
                              })}
                            </code>
                            {/* The badge belongs to the credential, not the tunnel:
                                beside two ports it used to read "ports saved". */}
                            <span className="dshwp-badge">
                              {host.hasToken ? t('settings.tokenSaved') : t('settings.tokenMissing')}
                            </span>
                          </span>
                        </div>

                        {host.retry !== null
                          ? (
                            <p className="dshwp-detail">
                              {fill(t, 'settings.retry', {
                                attempt: String(host.retry.attempt),
                                seconds: String(Math.max(0, Math.ceil((host.retry.at - now) / 1000))),
                              })}
                            </p>
                          )
                          // Progress text is worth showing while something is
                          // happening. Once connected it only restated the dot and
                          // the model-key source already in the summary row.
                          : !connected && host.detail !== null && (
                            <p className="dshwp-detail">{detailLabel(t, host.detail)}</p>
                          )}
                        {host.error !== null && (
                          <p className="dshwp-host-error" role="alert">
                            {host.errorUi === null ? t('error.unknown') : formatUiText(t, host.errorUi)}
                          </p>
                        )}
                      </div>
                    </section>
                    {pendingRemove === host.id && (
                      <div className="dshwp-confirm" role="alertdialog" aria-label={t('settings.remove')}>
                        <span>
                          {fill(t, 'settings.confirmRemove', { label: host.label })}
                        </span>
                        <button
                          type="button"
                          className="dshwp-button dshwp-button-small dshwp-button-danger"
                          disabled={busy !== null}
                          onClick={() => { void onRemove(host) }}
                        >
                          {t('settings.remove')}
                        </button>
                        <button
                          type="button"
                          className="dshwp-button dshwp-button-small"
                          onClick={() => { setPendingRemove(null) }}
                        >
                          {t('settings.cancel')}
                        </button>
                      </div>
                    )}

                    {expandedHost === host.id && (() => {
                      const capabilities = host.hostInfo?.capabilities ?? []
                      const canWrite = capabilities.includes('workspace.rename')
                      const canDelete = capabilities.includes('workspace.delete')
                      const sync = syncReports[host.id]
                      const catalog = catalogs[host.id]
                      const modelCount = catalog === undefined
                        ? 0
                        : catalog.groups.reduce((total, group) => total + group.models.length, 0)
                      const modelsShown = modelsOpen[host.id] === true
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
                                onClick={() => { void syncHost(host) }}
                              >
                                {busy === `ws:sync:${host.id}` ? t('settings.syncing') : t('settings.syncToLocal')}
                              </button>
                            </div>
                            {sync !== undefined && (
                              <p className="dshwp-hint dshwp-sync-line">
                                {fill(t, 'settings.lastSync', { time: clockTime(sync.at) })}
                                {' · '}
                                {sync.addedWorkspaces + sync.addedSessions === 0
                                  ? t('settings.lastSyncNothing')
                                  : fill(t, 'settings.lastSyncAdded', {
                                    workspaces: String(sync.addedWorkspaces),
                                    sessions: String(sync.addedSessions),
                                  })}
                              </p>
                            )}
                            <div className="dshwp-group-body">
                              {host.phase === 'connected' && (!canWrite || !canDelete) && (
                                <p className="dshwp-hint">{t('settings.agentOutdatedWorkspace')}</p>
                              )}
                              <div className="dshwp-workspace-add">
                                <input
                                  value={workspaceDraftFor(host.id)}
                                  onChange={event => setWorkspaceDraftFor(host.id, event.target.value)}
                                  placeholder={t('settings.workspacePathPlaceholder')}
                                  spellCheck={false}
                                  onKeyDown={event => {
                                    if (event.key === 'Enter') {
                                      event.preventDefault()
                                      void addWorkspace(host)
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className="dshwp-button dshwp-button-small"
                                  // Browsing is a remote directory listing, so it
                                  // needs the same live host the field describes.
                                  disabled={busy !== null || host.phase !== 'connected'}
                                  onClick={() => { void browseWorkspace(host) }}
                                >
                                  {t('settings.browseWorkspace')}
                                </button>
                                <button
                                  type="button"
                                  className="dshwp-button dshwp-button-small dshwp-button-primary"
                                  disabled={busy !== null}
                                  onClick={() => { void addWorkspace(host) }}
                                >
                                  {busy === `workspace:${host.id}` ? t('settings.addingWorkspace') : t('settings.addWorkspace')}
                                </button>
                              </div>
                              {/* Directly under the field it came from. The same
                                  container reports row-action failures, which land
                                  beside the list they acted on. */}
                              {workspaceActionErrors[host.id] !== undefined && (
                                <p className="dshwp-banner dshwp-banner-error" role="alert">
                                  {workspaceActionErrors[host.id]}
                                </p>
                              )}
                              {/* One sentence decides what an empty area says;
                                  see `workspaceNotice`. */}
                              {notice !== null
                                ? <p className="dshwp-empty">{notice}</p>
                                : (
                                <ul className="dshwp-workspace-list">
                                    {workspaces[host.id]?.map(workspace => {
                                      const editing = renaming?.hostId === host.id
                                        && renaming.workspaceId === workspace.workspaceId
                                      const confirming = pendingWorkspaceDelete?.hostId === host.id
                                        && pendingWorkspaceDelete.workspaceId === workspace.workspaceId
                                      const stateLabel = workspace.mirror === 'active'
                                        ? t('settings.workspaceStateActive')
                                        : workspace.mirror === 'removed'
                                          ? t('settings.workspaceStateRemoved')
                                          : t('settings.workspaceStatePending')
                                      const archived = workspace.archivedSessionCount ?? 0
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
                                      // The menu offers only what this row and this
                                      // agent can actually do: a removed row has no
                                      // mirror to open, and an older agent cannot
                                      // deliver a rename or a delete at all. Restore
                                      // is not here either — it is the one action a
                                      // removed row exists to offer, so it sits on
                                      // the row itself.
                                      const actions: MenuAction[] = []
                                      if (workspace.mirror !== 'removed') {
                                        actions.push({
                                          id: 'session',
                                          label: t('settings.workspaceNewSession'),
                                          disabled: busy !== null,
                                          run: () => { void newSessionIn(host, workspace) },
                                        })
                                      }
                                      if (workspace.mirror === 'active') {
                                        actions.push({
                                          id: 'rename',
                                          label: t('settings.workspaceRename'),
                                          disabled: busy !== null || !canWrite,
                                          run: () => {
                                            setRenaming({ hostId: host.id, workspaceId: workspace.workspaceId })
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
                                            setPendingWorkspaceDelete({
                                              hostId: host.id,
                                              workspaceId: workspace.workspaceId,
                                            })
                                          },
                                        })
                                      }
                                      return (
                                      <li
                                        key={workspace.workspaceId}
                                        className={`dshwp-workspace-item dshwp-workspace-${workspace.mirror}`}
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
                                                    void renameWorkspace(host, workspace)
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
                                            className={workspace.mirror === 'active'
                                              ? 'dshwp-workspace-state dshwp-workspace-state-active dshwp-workspace-state-dot'
                                              : `dshwp-workspace-state dshwp-workspace-state-${workspace.mirror}`}
                                            title={stateTitle}
                                            aria-label={stateLabel}
                                          >
                                            {workspace.mirror === 'active'
                                              ? <span className="dshwp-dot dshwp-dot-connected" aria-hidden="true" />
                                              : stateLabel}
                                          </span>
                                        </div>
                                        {workspace.mirror === 'removed' && (
                                          <button
                                            type="button"
                                            className="dshwp-button dshwp-button-small dshwp-workspace-restore"
                                            title={t('settings.workspaceRestoreHint')}
                                            disabled={busy !== null}
                                            onClick={() => { void restoreWorkspace(host, workspace) }}
                                          >
                                            {busy === `ws:restore:${workspace.workspaceId}`
                                              ? t('settings.workspaceRestoring')
                                              : t('settings.workspaceRestore')}
                                          </button>
                                        )}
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
                                              onClick={() => { void deleteWorkspace(host, workspace) }}
                                            >
                                              {t('settings.workspaceDelete')}
                                            </button>
                                            <button
                                              type="button"
                                              className="dshwp-button dshwp-button-small"
                                              onClick={() => { setPendingWorkspaceDelete(null) }}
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

                          {/* Diagnostics last, and folded away: a gateway that
                              advertises fifty models is a reference, not the task
                              this page is opened for. */}
                          {catalog !== undefined && (
                            <section className="dshwp-group">
                              <div className="dshwp-group-head">
                                {catalog.groups.length === 0
                                  ? <h4 className="dshwp-group-title">{t('settings.groupModels')}</h4>
                                  : (
                                    <button
                                      type="button"
                                      className="dshwp-models-toggle"
                                      aria-expanded={modelsShown}
                                      onClick={() => {
                                        setModelsOpen(current => ({ ...current, [host.id]: current[host.id] !== true }))
                                      }}
                                    >
                                      <span className="dshwp-group-title">{t('settings.groupModels')}</span>
                                      <span className="dshwp-hint">
                                        {fill(t, 'settings.remoteModelsSummary', {
                                          providers: String(catalog.groups.length),
                                          models: String(modelCount),
                                        })}
                                      </span>
                                      <ChevronIcon open={modelsShown} />
                                    </button>
                                  )}
                              </div>
                              <div className="dshwp-group-body">
                                {catalog.groups.length === 0 && (
                                  <p className="dshwp-empty">{t('settings.remoteModelsEmpty')}</p>
                                )}
                                {modelsShown && catalog.groups.map(group => {
                                  const key = `${host.id}:${group.id}`
                                  const every = allModels[key] === true
                                  const shown = every ? group.models : group.models.slice(0, MODEL_CHIP_LIMIT)
                                  return (
                                    <div key={group.id} className="dshwp-model-group">
                                      <div className="dshwp-model-head">
                                        <strong>{group.name}</strong>
                                        <code className="dshwp-model-id">{group.id}</code>
                                      </div>
                                      <div className="dshwp-chip-list">
                                        {shown.map(model => (
                                          <code key={model.id} className="dshwp-chip">{model.id}</code>
                                        ))}
                                        {group.models.length > MODEL_CHIP_LIMIT && (
                                          <button
                                            type="button"
                                            className="dshwp-chip dshwp-chip-more"
                                            onClick={() => {
                                              setAllModels(current => ({ ...current, [key]: current[key] !== true }))
                                            }}
                                          >
                                            {every
                                              ? t('settings.showFewerModels')
                                              : fill(t, 'settings.showAllModels', { count: String(group.models.length) })}
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  )
                                })}
                                {catalog.failures.map(failure => (
                                  <p key={failure.id} className="dshwp-detail" role="status">
                                    {failure.name}: {failure.message}
                                  </p>
                                ))}
                              </div>
                            </section>
                          )}
                        </>
                      )
                    })()}
                  </div>
                )}
              </article>
            )
          })}
        </div>
      </section>

      <section className="dshwp-card">
        <div className="dshwp-section-title">
          <h3>{t('settings.discovered.title')}</h3>
          <button
            type="button"
            className="dshwp-button dshwp-button-small"
            disabled={busy !== null}
            onClick={() => { void scan(true) }}
          >
            {busy === 'discover' ? t('settings.discovered.scanning') : t('settings.discovered.rescan')}
          </button>
        </div>
        <p className="dshwp-hint">{t('settings.discovered.hint')}</p>
        {discoveryError !== null && <p className="dshwp-banner dshwp-banner-error" role="alert">{discoveryError}</p>}
        {discovery?.error != null && <p className="dshwp-banner dshwp-banner-error" role="alert">{discovery.error}</p>}
        {discovery === null
          ? <p className="dshwp-empty">{t('settings.discovered.scanning')}</p>
          : discovery.hosts.length === 0
            ? <p className="dshwp-empty">{t('settings.discovered.empty')}</p>
            : (
              <ul className="dshwp-discovered">
                {discovery.hosts.map(entry => (
                  <li key={entry.canonical} className="dshwp-discovered-row">
                    <div className="dshwp-discovered-main">
                      <strong>{entry.alias}</strong>
                      {entry.aliases.map(name => (
                        <span key={name} className="dshwp-alias-tag">{name}</span>
                      ))}
                      <code className="dshwp-discovered-endpoint">
                        {entry.user === null ? '' : `${entry.user}@`}
                        {entry.hostname}
                        {entry.port === null ? '' : `:${entry.port}`}
                      </code>
                      {entry.proxyJump && <span className="dshwp-badge">{t('settings.discovered.proxy')}</span>}
                    </div>
                    {entry.registeredHostId !== null
                      ? <span className="dshwp-hint">{t('settings.discovered.added')}</span>
                      : (
                        <button
                          type="button"
                          className="dshwp-button dshwp-button-small dshwp-button-primary"
                          disabled={busy !== null}
                          onClick={() => { void connectDiscovered(entry) }}
                        >
                          {busy === `discover:${entry.alias}`
                            ? t('settings.discovered.connecting')
                            : t('settings.discovered.connect')}
                        </button>
                      )}
                  </li>
                ))}
              </ul>
            )}
        {discovery !== null && discovery.hosts.length === 0 && discovery.error === null && (
          <p className="dshwp-hint">{t('settings.discovered.emptyHint')}</p>
        )}
      </section>

    </div>
  )
}

/** Props for {@link ForwardedRow}. */
interface ForwardedRowProps {
  readonly forwards: readonly PortForwardRuntime[]
  readonly t: Translate
}

/**
 * The ports this host is currently publishing.
 *
 * Deliberately a read-only line rather than a card: publishing is initiated by
 * clicking a link inside a mirrored Session, so there is nothing here to fill
 * in, copy, or remove. The line exists because a failed bind and a local port
 * that differs from the remote one are both invisible otherwise, and both make
 * a page fail to load for a reason the user cannot guess.
 */
function ForwardedRow(props: ForwardedRowProps): JSX.Element | null {
  const { forwards, t } = props
  if (forwards.length === 0) return null
  return (
    <div className="dshwp-field">
      <span className="dshwp-field-label">{t('settings.autoForwarded')}</span>
      <span className="dshwp-field-value dshwp-forward-list">
        {forwards.map(forward => (
          <span key={forward.remotePort} className="dshwp-forward">
            {/* The phase names the dot's colour, the same way the host row does:
                only `listening` is a success, `error` is a failure, and `idle`
                means the forward is still waiting for a connection — which is not
                an error and must not be drawn as one. */}
            <span
              className={`dshwp-dot dshwp-dot-${forward.phase === 'listening' ? 'connected' : forward.phase}`}
              aria-hidden="true"
            />
            <code className="dshwp-forward-map">
              {`${String(forward.remotePort)} → ${forward.localPort === null ? '—' : String(forward.localPort)}`}
            </code>
            {forward.error !== null && <span className="dshwp-forward-error">{forward.error}</span>}
            {/* Only worth a sentence when the two numbers differ: a page whose
                absolute links name the remote port cannot resolve them through
                this forward. */}
            {forward.localPort !== null
              && forward.localPort !== forward.remotePort
              && (
                <span className="dshwp-forward-warn">
                  {fill(t, 'ports.mismatch', {
                    local: String(forward.localPort),
                    remote: String(forward.remotePort),
                  })}
                </span>
              )}
          </span>
        ))}
      </span>
    </div>
  )
}

function useInjectedStyle(css: string): void {
  useEffect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-waypoint'
    tag.textContent = css
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, [css])
}
