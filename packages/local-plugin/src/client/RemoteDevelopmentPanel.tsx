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
import type { RemoteHostsState } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import { formatUiText, localizedError } from './errors.ts'
import type { CopyKey, Translate } from './locale.ts'
import { HostActionMenu, type MenuAction } from './HostActionMenu.tsx'
import { fill } from './fill.ts'
import { GlobeIcon, PlugIcon, PowerIcon, RestartIcon } from './panel-icons.tsx'
import { ModelSection } from './panel-models.tsx'
import { WorkspaceSection } from './panel-workspaces.tsx'
import panelCss from './panel.css'

/** Props injected by the Settings page. */
interface PanelProps {
  readonly api: HostsApi
  readonly t: Translate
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


const POLL_MS = 2_500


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
  /**
   * Key-source switch the user has armed but not confirmed.
   *
   * Applying it restarts the remote DSH, so the segmented control only arms the
   * change: a stray click next to "本地代理" would otherwise drop every
   * remote Session mid-turn.
   */
  const [pendingModelSource, setPendingModelSource] = useState<{ hostId: string; source: 'proxy' | 'direct' } | null>(null)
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
  /**
   * Catalogue per host, for the lifetime of this page visit: the one fact the model
   * band needs from its parent, because a reference list must not refetch on every
   * expand (see `panel-models.tsx`).
   */
  const catalogsRef = useRef(new Map<string, ModelCatalogResult>())
  /**
   * One draft path per host.
   *
   * A single shared string let a path typed for one host survive a switch to
   * another, and pressing Enter then created that path — which usually exists
   * on both hosts — as a real workspace on the wrong machine.
   */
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
    // The workspace section loads on its own mount, and remounting after this is
    // the explicit retry for a listing that failed.
    setExpandedHost(host.id)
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

                                        <WorkspaceSection
                      api={api}
                      t={t}
                      host={host}
                      busy={busy}
                      setBusy={setBusy}
                      onHostChanged={refresh}
                    />
                    <ModelSection
                      api={api}
                      t={t}
                      host={host}
                      connected={connected}
                      cache={catalogsRef.current}
                    />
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
