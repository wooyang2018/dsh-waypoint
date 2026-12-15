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
import type { DiscoveredSshHost, HostView, SshDiscoveryResult } from '../hosts/types.ts'
import type { RemoteHostsState } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import { localizedCode, localizedError } from './errors.ts'
import { fill } from './fill.ts'
import type { Translate } from './locale.ts'
import { showToast } from './toast.ts'
import { claimForwardWindow, desktopShellPresent, discardClaimedWindow, navigateToShell, steerClaimedWindow } from './open-browser.ts'
import type { MenuAction } from './HostActionMenu.tsx'
import { HostCard, isNodeRunning } from './panel-host-card.tsx'
import { AgentToolsCard } from './panel-agent-tools.tsx'
import panelCss from './panel.css'

/** How often the page re-reads host state. */
const POLL_MS = 2_500

/** Props injected by the Settings page. */
interface PanelProps {
  readonly api: HostsApi
  readonly t: Translate
}



/** Render the remote-development settings page. */
export function RemoteDevelopmentPanel({ api, t }: PanelProps) {
  const [state, setState] = useState<RemoteHostsState | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState<string | null>(null)
  const [expandedHost, setExpandedHost] = useState<string | null>(null)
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
   * The URL is the tunnel host's same-host handoff page (`ssh/handoff.ts`); its
   * fragment names the tunnel root and the browser token, and the page
   * navigates on to the remote UI, so the tab lands signed in. Opening the
   * tunnel authority directly from this local DSH page would be a cross-site
   * navigation that DSH's browser-trust fence rejects.
   *
   * That URL is a Host call, and `window.open` is allowed only while the
   * click's transient activation survives. Opening it once the lookup answers
   * is refused without an error — the tab never appears and the button reads as
   * broken — so the tab is claimed while the click is being dispatched and
   * steered to the URL afterwards. `location.replace` needs no activation, and
   * the claim is the same one the transcript's link path uses.
   *
   * A refused claim is not an exotic case, and it is not only a popup blocker:
   * the DSH desktop shell denies **every** `window.open` from its main window
   * (`setWindowOpenHandler` answers `{ action: 'deny' }` for all URLs and sends
   * http(s) to `shell.openExternal` instead). The handle there is therefore
   * always `null`, so an implementation that only steered a handle did nothing
   * at all — the button spun and stopped. The shell does accept a plain
   * navigation: its `will-navigate` handler cancels an http(s) address that is
   * not the app's own origin and hands it to `shell.openExternal`, which is the
   * same external tab the claim would have produced. That path needs no
   * activation, so it is the correct fallback — and it is restricted to the
   * shell, because in an ordinary browser profile the same call would replace
   * the DSH page with the forwarded address.
   *
   * `noreferrer` is not reproduced, and nothing is lost by that: the first
   * navigation sends this page's loopback origin as `Referer`, and the token
   * travels in the target URL, never in a header the remote can read off it.
   * The other half of `noopener,noreferrer` survives — the claim severs
   * `opener` before the address is even known, so the new page cannot script
   * back into this one.
   */
  async function openWebUi(host: HostView): Promise<void> {
    const key = `web:${host.id}`
    // Both facts describe this page rather than the address, so they are read
    // before the first `await`, alongside the claim.
    const shell = desktopShellPresent()
    // Nothing below this line may call `window.open`: the first `await` follows.
    const held = typeof window === 'undefined' ? undefined : claimForwardWindow()
    setBusy(key)
    try {
      const { url, hasLaunchToken } = await api.webUrl(host.id)
      if (!steerClaimedWindow(held, url)) {
        discardClaimedWindow(held)
        // No handle means the browser or the shell refused one. Only the shell
        // has a second carrier, and there the navigation *is* the external tab.
        if (shell) navigateToShell(url)
      }
      if (!hasLaunchToken) {
        // Presentation only: a toast that cannot mount must not turn a delivered
        // tab into a failed lookup and close it.
        try {
          showToast(t('settings.openWebUiNoToken'))
        } catch {
          // The page still opened; the message is supplementary.
        }
      }
    } catch {
      discardClaimedWindow(held)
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
   *
   * The busy key is set for **every** call, not only a refresh. The mount effect
   * starts the first scan with `refresh === false`, and `scanning` used to be the
   * only thing that call set. The Rescan button is disabled by `busy !== null`,
   * so during that scan it stayed clickable while `scan(true)` returned on its
   * first line — a click that changed nothing on screen, which reads as a broken
   * button. Parking the page for the whole scan makes the two agree: the button
   * is disabled while a scan is in flight, whenever it started.
   */
  async function scan(refresh: boolean): Promise<void> {
    if (scanning.current) return
    scanning.current = true
    setBusy('discover')
    setDiscoveryError(null)
    try {
      setDiscovery(await api.discover(refresh))
    } catch (failure) {
      setDiscoveryError(localizedError(t, failure, t('settings.discovered.failed')))
    } finally {
      scanning.current = false
      setBusy(null)
    }
  }

  /** Register one discovered alias and let the ordinary connect path take over. */
  async function connectDiscovered(entry: DiscoveredSshHost): Promise<void> {
    await run(`discover:${entry.alias}`, async () => {
      const host = await api.addHost({ sshTarget: entry.alias, autoConnect: true })
      setExpandedHost(host.id)
    })
    // After `run` released the page: `scan` now parks it too, and nesting the two
    // would let the inner `finally` unlock a page the outer action still holds.
    await scan(true)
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



  async function onRemove(host: HostView): Promise<void> {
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
        // It reports on the card like every other action here. A folded card stays
        // folded: an entry picked from the menu must not expand the host it was
        // opened from, or the page rearranges itself under the click.
        run: () => { void run(`node:${host.id}`, async () => { await api.installNode(host.id) }) },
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
        // Two clicks, both in this menu: the entry becomes "确认移除？" first, so
        // removing a host is never one stray Enter away.
        confirmLabel: t('settings.removeConfirm'),
        danger: true,
        separated: true,
        disabled: busyNow,
        run: () => { void onRemove(host) },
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
          `?.` keeps a state snapshot renderable. */}
      {state !== null && (state.fileRouting?.status === 'bypassed' || state.workingDirectoryRouting?.status === 'bypassed') && (
        <div className="dshwp-detail dshwp-agent-outdated" role="status">
          {state.fileRouting?.status === 'bypassed' && <p>{t('settings.fileRoutingBypassed')}</p>}
          {state.workingDirectoryRouting?.status === 'bypassed' && <p>{t('settings.workingDirectoryRoutingBypassed')}</p>}
        </div>
      )}

      <section className="dshwp-card">
        <div className="dshwp-section-title">
          <h3>{t('settings.hosts')}</h3>
          <span className="dshwp-hint">{fill(t, 'settings.hostsCount', { count: String(hosts.length) })}</span>
        </div>
        {hosts.length === 0 && <p className="dshwp-empty">{t('settings.noHosts')}</p>}
        <div className="dshwp-hosts">
          {hosts.map(host => (
            <HostCard
              key={host.id}
              api={api}
              t={t}
              host={host}
              expanded={expandedHost === host.id}
              busy={busy}
              setBusy={setBusy}
              pendingModelSource={pendingModelSource}
              run={run}
              onToggle={toggleHost}
              onOpenWebUi={openWebUi}
              onRequestModelSource={requestModelSource}
              onApplyModelSource={applyModelSource}
              onSwitchAutoProvision={switchAutoProvision}
              hostActions={hostActions}
              onHostChanged={refresh}
              catalogs={catalogsRef.current}
              onClearModelSource={() => { setPendingModelSource(null) }}
              now={now}
            />
          ))}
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
        {/* A scan that completed with a failure, as opposed to one that threw.
            The host sends a code and its path, never a sentence: rendering the
            struct directly put `cannot read C:\…\.ssh\config: EACCES …` into a
            Chinese Settings page, which is the one place this plugin's
            host-sends-codes contract was broken. */}
        {discovery?.error != null && (
          <p className="dshwp-banner dshwp-banner-error" role="alert">
            {localizedCode(t, discovery.error.code, discovery.error.params, t('settings.discovered.failed'))}
          </p>
        )}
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

      {/* A host that predates the switch reports no `agentTools`; the card
          stays hidden rather than rendering three switches with no meaning. */}
      {state?.agentTools !== undefined && (
        <AgentToolsCard
          api={api}
          t={t}
          settings={state.agentTools}
          onChanged={refresh}
        />
      )}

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
