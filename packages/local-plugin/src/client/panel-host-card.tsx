/**
 * One host card in Settings → remote development.
 *
 * The card is the summary row plus everything behind it: the model-source switch and
 * its confirmation, the deployment switch, the tunnel row, the two diagnostics bands
 * and the actions that write to the host. It was the last region left inline in the
 * page, so opening this file is now the whole of "what does a host card show".
 *
 * It is presentational: every handler is passed in, because the page owns the busy
 * slot, the expanded host and the host registry. The one piece of state a card shares
 * with its neighbours is the model-catalogue cache (see `panel-models.tsx`).
 *
 * @module dsh-waypoint/client/panel-host-card
 */
import type { HostNodeReport, HostView, PortForwardRuntime } from '../hosts/types.ts'
import { DEFAULT_SECURITY_STATE, type SecurityState } from '../security-settings.ts'
import type { HostDetail } from '../messages.ts'
import { formatUiText } from './errors.ts'
import { fill } from './fill.ts'
import { HostActionMenu, type MenuAction } from './HostActionMenu.tsx'
import type { CopyKey, Translate } from './locale.ts'
import { GlobeIcon, PlugIcon, PowerIcon, RestartIcon } from './panel-icons.tsx'
import { DOT_CLASS, FORWARD_DOT_CLASS, withClass } from './panel-classes.ts'
import { ModelSection } from './panel-models.tsx'
import { WorkspaceSection } from './panel-workspaces.tsx'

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
  waiting: 'phase.waiting',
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
export function isNodeRunning(report: HostNodeReport | null): boolean {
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
  waiting: 'detail.waiting',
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
 * One line stating where the last "install remote Node.js" run stands.
 *
 * The action has no panel: the menu entry starts it and this line reports it,
 * which is how "Reinstall remote agent" and "Restart remote DSH" already work.
 * The card is not opened to show it — a folded host stays folded, and the line
 * waits for the next time the reader opens that card.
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


/** Props for {@link ForwardedRow}. */
interface ForwardedRowProps {
  readonly forwards: readonly PortForwardRuntime[]
  readonly t: Translate
  /** Stop publishing one port, and record that a reconnect must not rebuild it. */
  readonly onUnpublish: (remotePort: number) => void
  readonly disabled: boolean
}

/**
 * The ports this host is currently publishing.
 *
 * Publishing is initiated by clicking a link inside a mirrored Session, so there
 * is nothing here to fill in or copy. The line exists because a failed bind and
 * a local port that differs from the remote one are both invisible otherwise,
 * and both make a page fail to load for a reason the user cannot guess.
 *
 * **Removal belongs here too, and that is not cosmetic.** The published set is
 * recorded on the host record so a reconnect can rebuild it; without a way to
 * remove one, every rebuilt port would be permanent and the recorded list would
 * keep re-creating it after each restart. The row is the only place the user can
 * see a port they did not intentionally publish, so it is where "stop publishing
 * this one" has to live.
 */
function ForwardedRow(props: ForwardedRowProps): JSX.Element | null {
  const { forwards, t, onUnpublish, disabled } = props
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
              className={withClass('dshwp-dot', FORWARD_DOT_CLASS[forward.phase])}
              aria-hidden="true"
            />
            <code className="dshwp-forward-map">
              {`${String(forward.remotePort)} → ${forward.localPort === null ? '—' : String(forward.localPort)}`}
            </code>
            <button
              type="button"
              className="dshwp-button dshwp-button-small"
              disabled={disabled}
              aria-label={`${t('ports.unpublish')} ${String(forward.remotePort)}`}
              onClick={() => { onUnpublish(forward.remotePort) }}
            >
              {t('ports.unpublish')}
            </button>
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

/** Everything the page hands one card. */
export interface HostCardProps {
  readonly api: import('./api.ts').HostsApi
  readonly t: Translate
  readonly host: HostView
  readonly expanded: boolean
  readonly busy: string | null
  readonly setBusy: (value: string | null) => void
  readonly pendingModelSource: { readonly hostId: string, readonly source: 'proxy' | 'direct' } | null
  readonly run: (key: string, task: () => Promise<void>) => Promise<void>
  readonly onToggle: (host: HostView) => Promise<void>
  readonly onOpenWebUi: (host: HostView) => Promise<void>
  readonly onRequestModelSource: (host: HostView, source: 'proxy' | 'direct') => void
  readonly onApplyModelSource: (host: HostView, source: 'proxy' | 'direct') => Promise<void>
  readonly onSwitchAutoProvision: (host: HostView, enabled: boolean) => Promise<void>
  readonly hostActions: (host: HostView) => readonly MenuAction[]
  readonly onHostChanged: () => Promise<void>
  readonly catalogs: Map<string, import('@dsh-waypoint/protocol').ModelCatalogResult>
  readonly onClearModelSource: () => void
  /** The page's poll tick, for the retry countdown. */
  readonly now: number
  /** Optional capability policy; absent in older host fixtures. */
  readonly security?: SecurityState
}

/**
 * Render one host's summary row and, when expanded, its detail body.
 *
 * @param props - the host, its API, the page's callbacks and the shared cache.
 * @returns the card.
 */
export function HostCard({
  api, t, host, expanded, busy, setBusy, pendingModelSource, run, onToggle, onOpenWebUi,
  onRequestModelSource, onApplyModelSource, onSwitchAutoProvision, hostActions, onHostChanged, catalogs,
  onClearModelSource, now, security: securityState = DEFAULT_SECURITY_STATE,
}: HostCardProps): JSX.Element {
  const connected = host.phase === 'connected'
  const forwardingAllowed = securityState.effective.allowPortForwarding
  const localCredentialsAllowed = securityState.effective.allowLocalModelCredentials
  const facts = hostSummaryFacts(t, host)
  // Armed, not applied: the key-source switch restarts the remote DSH. Narrowed here
  // so the confirm button closes over a value, not a mutable state read.
  const switchTo = pendingModelSource !== null && pendingModelSource.hostId === host.id
    ? pendingModelSource.source
    : null
  return (
<article key={host.id} className={expanded ? 'dshwp-host dshwp-host-open' : 'dshwp-host'}>
  {/* One summary row per machine: status, name, endpoint, menu.
      Details live behind the row so the list stays scannable.

      The toggle is a real `<button>`, and the actions beside it are its
      siblings. It used to be a `<div role="button" tabIndex={0}>` wrapping all
      four controls, which is the WAI-ARIA anti-pattern this row kept: a
      `button` role may not contain interactive content, so the nested Web UI,
      restart and overflow buttons were flattened out of the accessibility tree
      — a screen reader announced one expandable row and none of the actions.
      The hand-written `onKeyDown` (Enter/Space, with an `event.target !==
      event.currentTarget` guard so a key press on a child was not swallowed)
      existed only to imitate what a `<button>` already does for free. */}
  <div className="dshwp-host-row">
    <button
      type="button"
      className="dshwp-host-toggle"
      aria-expanded={expanded}
      onClick={() => { void onToggle(host) }}
    >
      <span className={withClass('dshwp-dot', DOT_CLASS[host.phase])} aria-hidden="true" />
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
    </button>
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
        onClick={() => {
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
        aria-label={forwardingAllowed ? t('settings.openWebUi') : t('settings.security.openWebUiDisabled')}
        title={forwardingAllowed ? t('settings.openWebUi') : t('settings.security.openWebUiDisabled')}
        disabled={busy !== null || !connected || !forwardingAllowed}
        onClick={() => { void onOpenWebUi(host) }}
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
        onClick={() => {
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
                  className={localCredentialsAllowed && host.modelSource === 'proxy' ? 'dshwp-seg dshwp-seg-active' : 'dshwp-seg'}
                  aria-pressed={localCredentialsAllowed && host.modelSource === 'proxy'}
                  disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering' || !localCredentialsAllowed}
                  onClick={() => { onRequestModelSource(host, 'proxy') }}
                >
                  {t('settings.modelSourceProxy')}
                </button>
                <button
                  type="button"
                  className={localCredentialsAllowed && host.modelSource === 'direct' ? 'dshwp-seg dshwp-seg-active' : 'dshwp-seg'}
                  aria-pressed={localCredentialsAllowed && host.modelSource === 'direct'}
                  disabled={busy !== null || host.phase === 'installing' || host.phase === 'discovering'}
                  onClick={() => { onRequestModelSource(host, 'direct') }}
                >
                  {t('settings.modelSourceDirect')}
                </button>
              </span>
              <span
                className="dshwp-help"
                title={localCredentialsAllowed ? t('settings.modelSourceHelp') : t('settings.security.localCredentialsDisabledNote')}
                aria-label={localCredentialsAllowed ? t('settings.modelSourceHelp') : t('settings.security.localCredentialsDisabledNote')}
              >
                ?
              </span>
              {busy === `source:${host.id}` && (
                <span className="dshwp-detail" role="status">{t('settings.modelSourceBusy')}</span>
              )}
            </span>
          </div>
          {!localCredentialsAllowed && (
            <p className="dshwp-detail dshwp-field-note">{t('settings.security.localCredentialsDisabledNote')}</p>
          )}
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
                onClick={() => { void onApplyModelSource(host, switchTo) }}
              >
                {t('settings.modelSourceSwitchAction')}
              </button>
              <button
                type="button"
                className="dshwp-button dshwp-button-small"
                onClick={() => { onClearModelSource() }}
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
                  onChange={event => { void onSwitchAutoProvision(host, event.target.checked) }}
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
          {!forwardingAllowed && (
            <p className="dshwp-detail dshwp-field-note">{t('settings.security.portForwardingOffNote')}</p>
          )}
          {forwardingAllowed && (
            <ForwardedRow
              forwards={host.forwards ?? []}
              t={t}
              disabled={busy !== null}
              onUnpublish={remotePort => {
                // `run` refreshes the host view on success, like every other action
                // on this card, so the row disappears without a second call.
                void run(`unpublish:${String(remotePort)}`, async () => {
                  await api.unpublishPort(host.id, remotePort)
                })
              }}
            />
          )}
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
          {host.installBlocked !== null && (
            // Not `host.error`: the error is the original failure and stays put. This
            // row is the thing the error cannot say — that retrying is suppressed, and
            // by what. A user who has just fixed the host presses Connect, sees the
            // unchanged error, and needs this sentence to learn the difference.
            <p className="dshwp-detail">
              {fill(t, 'settings.installBlocked', { code: host.installBlocked })}
            </p>
          )}
          {host.error !== null && (
            <p className="dshwp-host-error" role="alert">
              {host.errorUi === null ? t('error.unknown') : formatUiText(t, host.errorUi)}
            </p>
          )}
        </div>
      </section>

                          <WorkspaceSection
        api={api}
        t={t}
        host={host}
        busy={busy}
        setBusy={setBusy}
        onHostChanged={onHostChanged}
      />
      <ModelSection
        api={api}
        t={t}
        host={host}
        connected={connected}
        cache={catalogs}
      />
    </div>
  )}
</article>
  )
}
