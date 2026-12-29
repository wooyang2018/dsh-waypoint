/**
 * Host registry + tunnel lifecycle service.
 *
 * One instance owns every configured remote host, at most one SSH tunnel per
 * host, the remote agent client, health checks, and bounded reconnection with
 * exponential backoff. The browser and agent tools only ever see
 * {@link HostView}; tokens stay in this process.
 *
 * Three blocks share this class. Find the one you need before reading a method:
 *
 * - the tunnel lifecycle — `add`, `connect`/`#doConnect`, `disconnect`,
 *   `upgrade`/`#runUpgrade`, `installNode`/`#runNodeInstall`, and the health
 *   timer (`#healthCheck`, `#scheduleReconnect`) that owns the backoff;
 * - plain remote forwarding — `workspaces` through `webUrl`, plus
 *   `publishPort`: require the client, call one route, translate a failure with
 *   `#remoteFailure` into the `LocalError` the panel renders;
 * - the model path — `#modelPathFor`, `#modelRoutesFor`, `#compareModelRoutes`,
 *   `#reconcileModelEnvironment` and `#ensureModelProxy`, which decide whether
 *   the remote still carries this profile's provider overlay and credential
 *   route.
 *
 * @module dsh-waypoint/service
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  PROTOCOL_VERSION,
  RemoteAgentClient,
  RemoteProtocolError,
  type AcceptedPreset,
  type AcceptedResult,
  type ApprovalOutcome,
  type RemoteApprovalFrame,
  type RemoteQuestionFrame,
  type RemoteQuestionOutcome,
  type RemoteGoalActivationFrame,
  type RemoteAssistantFrame,
  type CreateSessionRequest,
  type CreateSessionResult,
  type CreateWorkspaceRequest,
  type DeleteWorkspaceResult,
  type ForkSessionRequest,
  type ForkSessionResult,
  isTokenLengthAcceptable,
  MIN_TOKEN_LENGTH,
  type HostInfo,
  type WorkspaceSessionsResult,
  type ListSessionsResult,
  type ModelCatalogResult,
  type PromptDeliveryMode,
  type RemoteWorkspace,
  type RemoteEnvironmentCheckRequest,
  type RemoteEnvironmentCheckResult,
  type RemoteEnvironmentUpdateRequest,
  type RemoteEnvironmentValue,
  type RemoteWorkspaceEnvironment,
  type RenameWorkspaceResult,
  type RemoteGoalRequest,
  type RemoteGoalResult,
  type RemoteScheduleCreateRequest,
  type RemoteScheduleDeleteInactiveResult,
  type RemoteScheduleDeliveryLimits,
  type RemoteScheduleEditRequest,
  type RemoteScheduleEditResult,
  type RemoteScheduleEntry,
  type RemoteScheduleEventFrame,
  type RemoteScheduleHistoryRequest,
  type RemoteScheduleHistoryResult,
  type RemoteScheduleListRequest,
  type RemoteScheduleListResult,
  type RemoteScheduleRunResult,
  type RemoteScheduleViewRequest,
  type RemoteScheduleViewResult,
  type RemoteJobFollowFrame,
  type RemoteJobListFrame,
  type RemoteQueueMutationRequest,
  type RemoteQueueMutationResult,
  type RemoteSessionPending,
  type SessionSnapshot,
  type RemoteSessionEventPage,
  type SessionStreamFrame,
  type StartSubagentRequest,
  type StartSubagentResult,
  type SubagentInterruptReceipt,
  type SelectModelRequest,
  type SelectedModelResult,
  type SubagentObservation,
  type SubagentPromptReceipt,
  type SubagentPromptRequest,
  type RemoteMessageFeedbackDeleteRequest,
  type RemoteMessageFeedbackDeleteResult,
  type RemoteMessageFeedbackPutRequest,
  type RemoteMessageFeedbackPutResult,
  type RemoteSessionFeedbackRequest,
  type RemoteSessionFeedbackResult,
  type RemoteApprovalPolicy,
  type WebUrlResult,
} from '@dsh-waypoint/protocol'
import type { ResolvedConfig } from './config.ts'
import {
  AGENT_TOOL_GROUP_ORDER,
  AGENT_TOOL_SETTINGS_DEFAULT,
  type AgentToolGroup,
  type AgentToolSettings,
} from './agent-tools.ts'
import {
  resolveSecurityState,
  SECURITY_SETTING_KEYS,
  SECURITY_SETTINGS_DEFAULT,
  type SecuritySettingKey,
  type SecuritySettings,
  type SecurityState,
} from './security-settings.ts'
import { PreferencesStore } from './preferences.ts'
import { ModelCredentialProxy, type CredentialProxyAddress, type ProxyRoute } from './credentials/proxy.ts'
import { readLocalModelConfig } from './model/collect.ts'
import { defaultSelectionFor, mirroredRouteIds, projectProviders, renderModelOverlay, type MirroredProvider } from './model/providers.ts'
import { LocalError, asLocalError } from './errors.ts'
import type { ForgeAvailability } from './remote/forge.ts'
import { ManagedBundleEnableCoordinator, type OnDemandEnsureOutcome } from './remote/bundle-enable.ts'
import type { ManagedBundleId } from '@dsh-waypoint/protocol'
import { outdatedAgent } from './remote/surface-manifest.ts'
import { decideReconnect, isAwaitingReconnect } from './reconnect-policy.ts'
import { hostIdFor } from './hosts/id.ts'
import { HostStore, duplicateHostProblem } from './hosts/store.ts'
import {
  DEFAULT_MODEL_SOURCE,
  idleRuntime,
  idleForward,
  listeningForward,
  toHostView,
  type AddHostInput,
  type DiscoveredSshHost,
  type HostRecord,
  type HostRuntime,
  type HostView,
  type ModelSource,
  type PortForwardRuntime,
  type SshDiscoveryResult,
} from './hosts/types.ts'
import { RemoteProvisioner, agentVersionDiffers, bundledAgentVersion, installerCodeOf, installerUi, isPermanentInstallFailure } from './remote/provisioner.ts'
import {
  MINIMUM_NODE_VERSION,
  installRemoteNode,
  probeRemoteNode,
  type RemoteNodeStatus,
} from '@dsh-waypoint/installer'
import { uiForErrorCode, type UiText, type UiTextKey } from './messages.ts'
import { scanSshConfig } from './ssh/config.ts'
import { mergeAliasGroups } from './ssh/alias-groups.ts'
import { discoverAgent, type DiscoveryResult } from './ssh/probe.ts'
import { planEndpointRecovery, planSlowProbe } from './endpoint-policy.ts'
import { parseSshTarget, validateHostLabel, type ParsedSshTarget } from './ssh/target.ts'
import { PortForwardTunnel, MAX_FORWARDS, forwardProblem, localPortWasTaken, planLocalPort } from './ssh/forward.ts'
import { Tunnel } from './ssh/tunnel.ts'
import { LoopbackHandoff } from './ssh/handoff.ts'
import { allocateLoopbackEndpoint, allocateLoopbackPort, isIpv4LoopbackLiteral, portIsFree } from './ssh/loopback.ts'
import { dshUpdateFor, resolveLocalDshVersion } from './version.ts'

/**
 * How many times one publication may re-pick a local port it lost to another
 * process.
 *
 * Each round is a lost race against something else on this machine, so a busy
 * box can lose more than one. The bound is what keeps a hostile one — a process
 * that binds whatever port is probed — from turning a click into an unbounded
 * loop; three attempts then the row carries the refusal like any other.
 */
const MAX_PORT_ATTEMPTS = 3

function fingerprintKey(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** What one port-forward child reports when it ends on its own. */
interface ForwardExitInfo {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
}

/**
 * One line naming why a forward child ended, for the row the panel shows.
 *
 * Shared by the exit callback and the "exited before it was registered" path so
 * the two cannot describe the same failure differently.
 */
function describeForwardExit(info: ForwardExitInfo): string {
  const detail = info.stderr.trim()
  if (detail === '') return 'port forward process exited'
  return detail.split('\n')[0] ?? 'port forward process exited'
}

/**
 * Whether a remote failure is one a reconnect cannot change.
 *
 * A rejected or missing bearer token and a protocol revision mismatch are
 * properties of the two ends, not of the connection: the same request answers
 * the same way after any amount of retrying. Every other failure — a dropped
 * tunnel, an agent that has not bound its port yet, a timeout — is worth
 * another attempt.
 *
 * @param error the failure from a health check or an agent call.
 * @returns true when the host should stop auto-reconnecting.
 */
function isUnretryableAgentFailure(error: unknown): boolean {
  if (!(error instanceof RemoteProtocolError)) return false
  return error.code === 'auth/missing'
    || error.code === 'auth/invalid'
    || error.code === 'auth/forbidden'
    || error.code === 'protocol/version-mismatch'
}

/**
 * How long a remote model catalog stays cached.
 *
 * The Settings page polls host state every few seconds, and the catalog only
 * changes when a provider or credential changes on the remote, so a modest TTL
 * keeps polling cheap without hiding a genuine remote change for long.
 */
const MODEL_CATALOG_TTL_MS = 60_000

/**
 * How long a local SSH-config scan stays cached.
 *
 * The scan spawns one `ssh -G` per alias, and the Settings page re-renders on
 * every poll, so the inventory is cached briefly. Editing `~/.ssh/config` is a
 * deliberate act, and the panel offers an explicit rescan.
 */
const SSH_SCAN_TTL_MS = 30_000

/**
 * How long a read may wait for a reconnect the plugin has already scheduled.
 *
 * A tunnel exit records `phase: 'error'` with `detail: 'reconnecting'` and
 * schedules a reconnect immediately, so the host is on its way back rather than
 * gone. Reading during that second used to answer `host/not-connected`, which is
 * true of the instant and false of the situation — on a host that had been up for
 * hours, a scenario in the middle of a run would fail with "connect it first".
 *
 * Sized from what one attempt actually costs, not from a guess. The first scheduled
 * delay is 1 s (`decideReconnect` starts the backoff at 1 000 ms), and the attempt
 * after it is an SSH handshake bounded by `connectTimeoutMs` — 15 s by default — plus
 * the agent health probe. A 3 s window was tried first and failed on a real host for
 * exactly that reason: the wait expired while the reconnect it was waiting for was
 * still handshaking.
 *
 * Bounded on purpose all the same: a read that blocks past a person's patience is
 * indistinguishable from a hang, and past this window the honest answer is the error.
 */
const RECONNECT_GRACE_MS = 20_000

/** How often a waiting read re-checks for the client while that window runs. */
const RECONNECT_POLL_MS = 100

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Explicit workspace add, after the remote registration succeeded. @mode parallel */
    'dsh-waypoint/workspace-added'(hostId: string, workspace: RemoteWorkspace): Promise<void>
    /**
     * An Agent-tools switch was saved and applied.
     *
     * On DSH 0.2 the tool registry re-read a `when` predicate per model step, so a
     * switch needed no announcement. 0.3 registers definitions and nothing else, so the
     * tool family listens here and withdraws or restores its registrations.
     * @mode sync
     */
    'dsh-waypoint/agent-tools-changed'(): void
    /**
     * A security-capability switch was saved and applied.
     *
     * Listeners use this to stop runtime resources a switch just disallowed,
     * such as closing remote terminals when `allowRemoteTerminal` goes off.
     * @mode sync
     */
    'dsh-waypoint/security-changed'(state: SecurityState): void
    /**
     * A connected Host's Schedule registry changed. Re-emitted locally so the
     * browser's stock Schedule manager refetches its merged catalog.
     * @mode sync
     */
    'schedule/changed'(): void
    /** A host connection was removed; its native Forge archive receipts are no longer routable. */
    'dsh-waypoint/host-disconnected'(hostId: string): void
  }
}

/** Snapshot returned to the Settings page. */
export interface HostsState {
  readonly protocolVersion: number
  readonly hosts: readonly HostView[]
  /**
   * Whether the host-side file routing adapter is installed and usable.
   *
   * `bypassed` means a mirrored workspace's file tree, previews and search fall
   * back to the empty local anchor — the visible symptom would otherwise be an
   * empty tree with no explanation. Set by the install step, which checks the
   * live `workspaceFiles` service against {@link REQUIRED_WORKSPACE_FILE_METHODS}.
   */
  readonly fileRouting: AdapterRoutingState
  /**
   * Whether the host-side working-directory adapter is installed and usable.
   *
   * `bypassed` means a mirrored Session's recorded remote cwd is validated
   * against *this* machine's disk, so tools, the `@` menu and the `/` skill list
   * fail on a directory that exists only on the remote. Set by the install step,
   * which checks the live `workingDirectory` service against
   * {@link REQUIRED_WORKING_DIRECTORY_METHODS}.
   */
  readonly workingDirectoryRouting: AdapterRoutingState
  /**
   * Which remote-tool groups this profile offers the model.
   *
   * The Settings card edits these; each model step re-evaluates the registration
   * conditions, so a change applies to the next request without a reload. A
   * group switched off costs no schema tokens.
   */
  readonly agentTools: AgentToolSettings
  /** Optional capability switches and their effective values. */
  readonly security: SecurityState
}

/** Outcome of installing one host-side adapter that replaces service methods. */
export interface AdapterRoutingState {
  readonly status: 'active' | 'bypassed'
  /** Expected methods the live service did not expose, when bypassed. */
  readonly missing?: readonly string[]
}

/** Connected resources for one host. */
interface Connected {
  readonly record: HostRecord
  readonly target: ParsedSshTarget
  readonly tunnel: Tunnel
  readonly client: RemoteAgentClient
}

/**
 * One mirrored provider, resolved far enough to both publish and route.
 *
 * The route table and the overlay are built from this same list, which is what
 * keeps a published id and a routable id the same set.
 */
interface MirroredRoute {
  readonly provider: MirroredProvider
  readonly upstreamBaseUrl: string
  readonly apiKey: string
}

/** Read a provider profile object without asserting its shape. */
function asProfile(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Constructor inputs beyond config. */
export interface RemoteHostsServiceOptions {
  /** Resolve the local provider key at connect time; never cached in the view. */
  readonly resolveModelKey?: () => Promise<string | undefined>
  /** Override the hosting DSH version; tests inject it instead of the runtime. */
  readonly localDshVersion?: string
  /**
   * Replace the provisioner.
   *
   * A model-source switch restarts the remote instead of reinstalling it, and
   * that difference is only observable from outside: both paths reach the host
   * over SSH and differ in which script they run.
   */
  readonly provisioner?: RemoteProvisioner
  /**
   * Start one agent tunnel; defaults to {@link Tunnel.start}.
   *
   * The lifecycle is the subject of several tests — a dispose that lands in the
   * middle of a connect — and spawning `ssh` to observe it would make the test
   * depend on a reachable host instead of on the ordering.
   */
  readonly startTunnel?: typeof Tunnel.start
  /** Start one port forward; defaults to {@link PortForwardTunnel.start}. */
  readonly startForward?: typeof PortForwardTunnel.start
  /**
   * Choose the local port for one forward; defaults to {@link planLocalPort}.
   *
   * The shipped implementation probes the machine's own loopback ports, which
   * makes "did this publication reach `listening`" depend on what else is bound
   * on the test machine — a fact that has nothing to do with the ordering these
   * cases exist to pin. It is also racy by construction: the probe binds and
   * releases a port, and the child binds it again later, so a concurrent process
   * can take it in between and turn a `listening` row into an idle one. Tests
   * that assert on the row inject a planner; the shipped one stays the default.
   */
  readonly planLocalPort?: typeof planLocalPort
  /**
   * How long to keep re-reading the agent state after a restart, in ms.
   *
   * The restart script already waits for the state file the new process writes
   * (60 s of its own), so this is only the margin after it: one probe should
   * already answer. A test that drives the restart path against an unreachable
   * fixture host has nothing to wait for at all, which is why it is a seam.
   */
  readonly restartReadyTimeoutMs?: number
  /**
   * Replace the SSH discovery probe; defaults to {@link discoverAgent}.
   *
   * Recovery cases need to drive each discovery kind without an SSH host, so
   * tests inject the observation while the recovery policy and service paths
   * stay the shipped ones.
   */
  readonly discover?: typeof discoverAgent
  /** Whether the local Host composes the optional Timeline service; defaults to false (no local timeline UI). */
  readonly localTimeline?: () => boolean
}

/**
 * What a reconcile step did to the tunnel.
 *
 * Both steps answered `boolean`, where `true` meant "the tunnel is stopped, run
 * `#doConnect` again" — a sentence that reads as success at the call site and as the
 * opposite of what "reconciled" suggests.
 */
type ReconcileResult = 'ready' | 'restarted'

/**
 * Normalize one failure a host call reported into this plugin's taxonomy.
 *
 * A `RemoteProtocolError` crosses the tunnel with the host's own code, so the
 * wrapper keeps it in `details.remoteCode`: that field is the only place a caller
 * can still see what the host actually said once the failure has been restated as
 * a `LocalError`, and the local `code` names this plugin's taxonomy instead of the
 * wire's. Everything else — a dropped tunnel, a timeout — becomes
 * `agent/unavailable`.
 *
 * This is the mapping on its own, without the runtime bookkeeping
 * {@link RemoteHostsService} attaches to it, so a caller that has to reproduce
 * the failure a host call would have thrown — the mirror fixture, for one — asks
 * for the real shape instead of restating it.
 *
 * @param error - whatever the call rejected with.
 * @returns the failure to throw; a `LocalError` is already normalized.
 */
export function remoteFailureFor(error: unknown): LocalError {
  if (error instanceof LocalError) return error
  if (error instanceof RemoteProtocolError) {
    if (error.code === 'web/launch-url-unavailable') {
      return new LocalError('web/launch-url-unavailable', `remote agent: ${error.message}`, {
        details: { remoteCode: error.code, ...error.details },
        retryable: false,
        cause: error,
        ui: { key: 'error.webLaunchUnavailable' },
      })
    }
    if (error.code === 'subagent/model-unconfirmed') {
      return new LocalError('subagent/model-unconfirmed', `remote agent: ${error.message}`, {
        details: { remoteCode: error.code, ...error.details },
        retryable: false,
        cause: error,
        ui: { key: 'error.subagentModelUnconfirmed' },
      })
    }
    if (error.code === 'subagent/model-unavailable') {
      return new LocalError('subagent/model-unavailable', `remote agent: ${error.message}`, {
        details: { remoteCode: error.code, ...error.details },
        retryable: false,
        cause: error,
        ui: { key: 'error.subagentModelUnavailable' },
      })
    }
    if (error.code === 'subagent/model-selection-unavailable') {
      return new LocalError('subagent/model-selection-unavailable', `remote agent: ${error.message}`, {
        details: { remoteCode: error.code, ...error.details },
        retryable: true,
        cause: error,
        ui: { key: 'error.subagentModelSelectionUnavailable' },
      })
    }
    return new LocalError('agent/error', `remote agent: ${error.message}`, {
      details: { remoteCode: error.code, ...error.details },
      retryable: error.retryable,
      cause: error,
      ui: { key: 'error.agentError' },
    })
  }
  return new LocalError('agent/unavailable', 'remote agent request failed', {
    cause: error,
    ui: { key: 'error.agentUnavailable' },
  })
}

function failureUi(error: unknown): UiText {
  if (error instanceof LocalError && error.ui !== undefined) return error.ui
  return { key: 'error.portForwardFailed' }
}

/** One host registry service. */
export class RemoteHostsService {
  readonly ctx: Context
  readonly config: ResolvedConfig

  readonly #store: HostStore
  readonly #preferences: PreferencesStore
  readonly #provisioner: RemoteProvisioner
  readonly #startTunnel: typeof Tunnel.start
  readonly #startForward: typeof PortForwardTunnel.start
  /** Chooses one forward's local port; the seam the publication tests inject. */
  readonly #planLocalPort: typeof planLocalPort
  readonly #resolveModelKey: (() => Promise<string | undefined>) | undefined
  readonly #localDshVersion: string | undefined
  readonly #restartReadyTimeoutMs: number
  readonly #discoverAgent: typeof discoverAgent
  #proxy: ModelCredentialProxy | undefined
  #proxyAddress: CredentialProxyAddress | undefined
  readonly #modelReconciled = new Set<string>()
  /** Hosts already asked to replace a mismatched agent during this connect cycle. */
  readonly #agentReconciled = new Set<string>()
  readonly #catalogs = new Map<string, { readonly at: number; readonly value: ModelCatalogResult }>()
  #discovery: { readonly at: number; readonly value: SshDiscoveryResult } | undefined
  #discoveryInFlight: Promise<SshDiscoveryResult> | undefined
  /** Set once the file adapter's install step has inspected the live service. */
  #fileRouting: AdapterRoutingState = { status: 'bypassed' }
  /** Set once the working-directory adapter's install step has inspected the live service. */
  #workingDirectoryRouting: AdapterRoutingState = { status: 'bypassed' }
  /** Which remote-tool groups the model may see, loaded at start and saved from Settings. */
  #agentTools: AgentToolSettings = { ...AGENT_TOOL_SETTINGS_DEFAULT }
  /** Capability switches loaded at start and saved from Settings. */
  #security: SecuritySettings = { ...SECURITY_SETTINGS_DEFAULT }
  readonly #records = new Map<string, HostRecord>()
  readonly #runtime = new Map<string, HostRuntime>()
  readonly #tunnels = new Map<string, Tunnel>()
  /**
   * Same-host handoff pages for opened Web UIs, one per connected host.
   *
   * The entry navigation from the local DSH page to the tunnel's dedicated
   * loopback authority is cross-site; DSH's Host fence rejects it before the
   * token redirect can land. A document on that same host (this listener, on a
   * different port) makes the next hop same-site. Kept per tunnel so its
   * allowed destination origin can never outlive the tunnel it names, and
   * dropped with that tunnel in `#dropHandoff`.
   */
  readonly #handoffs = new Map<string, { readonly tunnel: Tunnel; readonly handoff: Promise<LoopbackHandoff> }>()
  /**
   * Forward-carrying ssh children, one per published port per host.
   *
   * Deliberately apart from {@link #tunnels}: the agent tunnel carries the event
   * streams the mirror follows, so re-spawning it to publish a dev-server port
   * would blip every mirrored session.
   *
   * One child per port rather than one per host, because a single `ssh` cannot
   * gain a `-L` while it runs: carrying the set on one child meant publishing a
   * second port restarted the first, and any page already reading through it
   * dropped. Publishing is now initiated by a click during ordinary use, which
   * makes that restart a visible failure rather than a rare one.
   */
  readonly #forwards = new Map<string, Map<number, PortForwardTunnel>>()
  /** Per (host, port) serial chains for publish/unpublish races. */
  readonly #forwardOps = new Map<string, Promise<unknown>>()
  /** Hosts whose background restore pass has been started for this connection. */
  readonly #restoreStarted = new Set<string>()
  /** Failed restore attempts suppressed until reconnect or an explicit publish. */
  readonly #restoreFailures = new Set<string>()
  readonly #clients = new Map<string, RemoteAgentClient>()
  readonly #connectPromises = new Map<string, Promise<HostView>>()
  readonly #healthTimers = new Map<string, NodeJS.Timeout>()
  readonly #reconnectTimers = new Map<string, NodeJS.Timeout>()
  readonly #healthInFlight = new Set<string>()
  readonly #attempts = new Map<string, number>()
  /**
   * When each host's current fault segment began.
   *
   * The reconnect budget is a duration, and this is the clock it measures: the
   * first moment the host was seen unreachable, not the last moment it was
   * healthy. That distinction is the whole reason the budget changed unit. A
   * host that flaps for a week without a single successful connection is *one*
   * segment, so several small outages cannot accumulate into an abandonment —
   * which is what counting attempts did, and it made a host that never quite
   * came back give up after a handful of tries spread over a slow afternoon.
   *
   * Cleared by a successful connect, a manual disconnect, and a reinstall, the
   * same three events that reset {@link #attempts}.
   */
  readonly #faultSince = new Map<string, number>()
  /**
   * Slow probes for hosts whose reconnect window is spent.
   *
   * Separate from `#reconnectTimers` because the two mean different things: a
   * reconnect *attempt* spends budget and shows a countdown, while this only asks
   * SSH whether the state file now describes a live listener. Without it, "gave
   * up" and "will never notice the host coming back" were the same state, and the
   * only recovery was a person clicking Connect.
   */
  readonly #probeTimers = new Map<string, NodeJS.Timeout>()
  /**
   * One Schedule invalidation stream per connected host that advertises it.
   *
   * A change on a remote host must reach this browser as `schedule/changed`:
   * the stock manager listens to that forwarded event and otherwise never
   * refetches. The map is the only owner of each stream's abort controller, so
   * a disconnect, a transport teardown and `dispose` all end it in the one
   * place that knows about it.
   */
  readonly #scheduleStreams = new Map<string, AbortController>()
  /**
   * Hosts whose provisioning failed for a reason a retry cannot change.
   *
   * Retrying is for transient trouble; a host with no Node.js stays without one
   * no matter how often the bootstrap is re-uploaded. Kept in memory only: a
   * restarted DSH gets one fresh attempt, which is what an operator who fixed
   * the host in the meantime expects, and no persisted schema has to change.
   */
  readonly #installBlocked = new Map<string, LocalError>()
  /**
   * Record, or clear, the permanent install failure that suppresses provisioning.
   *
   * The map is the decision ("may this host be retried?"); the runtime field is the
   * explanation the card can show. They are written together because the failure
   * this replaces was exactly that pair drifting: the map said "do not retry" while
   * the card showed only the original error, so a user who had just fixed the host
   * pressed Connect, saw the same sentence, and had no way to learn that the retry
   * had been suppressed rather than failed.
   *
   * @param id host whose record changes.
   * @param failure the failure to remember, or `undefined` to clear it.
   */
  #setInstallBlocked(id: string, failure: LocalError | undefined): void {
    if (failure === undefined) {
      if (!this.#installBlocked.delete(id)) return
      if (this.#records.has(id)) this.#setRuntime(id, { ...this.#runtimeFor(id), installBlocked: null })
      return
    }
    this.#installBlocked.set(id, failure)
    if (this.#records.has(id)) {
      this.#setRuntime(id, { ...this.#runtimeFor(id), installBlocked: failure.code })
    }
  }
  /**
   * Hosts with a Node.js run in flight.
   *
   * The action returns immediately, so without this a second menu click would
   * start a second `nvm install --lts` against the same account.
   */
  readonly #nodeRuns = new Set<string>()
  readonly #manualDisconnect = new Set<string>()
  readonly #upgrades = new Set<string>()
  /** Per-host native managed-bundle reconciliation for the current connection cycle. */
  readonly #forgeCycles: ManagedBundleEnableCoordinator
  /** Reads whether this local Host composes the optional Timeline service. */
  readonly #localTimeline: () => boolean
  #disposed = false

  constructor(ctx: Context, config: ResolvedConfig, options: RemoteHostsServiceOptions = {}) {
    this.ctx = ctx
    this.config = config
    this.#store = new HostStore(`${config.stateDir}/hosts.json`)
    this.#forgeCycles = new ManagedBundleEnableCoordinator({
      remoteStart: config.remoteStart,
      log: ctx.logger,
    })
    this.#localTimeline = options.localTimeline ?? (() => false)
    this.#preferences = new PreferencesStore(`${config.stateDir}/preferences.json`)
    this.#localDshVersion = options.localDshVersion ?? resolveLocalDshVersion()
    this.#provisioner = options.provisioner ?? new RemoteProvisioner(config, this.#localDshVersion, ctx.logger)
    this.#startTunnel = options.startTunnel ?? Tunnel.start
    this.#startForward = options.startForward ?? PortForwardTunnel.start
    this.#planLocalPort = options.planLocalPort ?? planLocalPort
    this.#resolveModelKey = options.resolveModelKey
    this.#restartReadyTimeoutMs = options.restartReadyTimeoutMs ?? 90_000
    this.#discoverAgent = options.discover ?? discoverAgent
  }

  /** Load the registry and auto-connect opted-in hosts. */
  async start(): Promise<void> {
    const loaded = await this.#store.load()
    for (const warning of loaded.warnings) this.ctx.logger.warn('dsh-waypoint: %s', warning)
    const preferences = await this.#preferences.load()
    for (const warning of preferences.warnings) this.ctx.logger.warn('dsh-waypoint: %s', warning)
    this.#agentTools = preferences.agentTools
    this.#security = preferences.security
    for (const record of loaded.hosts) {
      this.#records.set(record.id, record)
      this.#runtime.set(record.id, idleRuntime())
    }
    for (const record of loaded.hosts) {
      if (!record.autoConnect) continue
      this.#manualDisconnect.delete(record.id)
      this.#setRuntime(record.id, { phase: 'idle' })
      void this.connect(record.id).catch(error => {
        this.ctx.logger.warn('dsh-waypoint: auto-connect %s failed: %s', record.id, String(error))
      })
    }
  }

  /** Browser/tool snapshot. */
  state(): HostsState {
    if (this.securityState().effective.allowPortForwarding) {
      for (const id of this.#records.keys()) {
        if (this.#connected(id) !== undefined) void this.#restoreForwards(id)
      }
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      hosts: this.list(),
      fileRouting: this.#fileRouting,
      workingDirectoryRouting: this.#workingDirectoryRouting,
      agentTools: this.agentTools(),
      security: this.securityState(),
    }
  }

  /** The saved capability switches and the values actually in force. */
  securityState(): SecurityState {
    return resolveSecurityState(this.#security, {
      portForwarding: this.config.portForwarding,
    })
  }

  /** A copy of the current Agent tools switches. */
  agentTools(): AgentToolSettings {
    return { ...this.#agentTools }
  }

  /** Whether one group's tools are offered to the model on the next step. */
  agentToolsEnabled(group: AgentToolGroup): boolean {
    return this.#agentTools[group]
  }

  /**
   * Persist and apply Agent tools switches.
   *
   * Saves before publishing the new value: a failure leaves the running state
   * unchanged and the Settings card's next poll shows the previous switches, so
   * a switch never reports on while the file still says off. Omitting a group
   * keeps its current value; unknown fields are ignored by the caller's
   * schema before they reach here.
   *
   * @param patch - groups to change.
   * @returns the complete settings after the write.
   */
  async setAgentTools(patch: Partial<AgentToolSettings>): Promise<AgentToolSettings> {
    const next: { -readonly [K in AgentToolGroup]: boolean } = { ...this.#agentTools }
    let changed = false
    for (const group of AGENT_TOOL_GROUP_ORDER) {
      const value = patch[group]
      if (value === undefined) continue
      if (typeof value !== 'boolean') {
        throw new LocalError('request/invalid', `agentTools.${group} must be a boolean`)
      }
      if (next[group] !== value) changed = true
      next[group] = value
    }
    if (!changed) return { ...next }
    await this.#preferences.save(next, this.#security)
    this.#agentTools = next
    // Announce after the value is durable, so a listener that reads
    // `agentToolsEnabled()` sees what was just saved rather than the previous value.
    // A listener failure must not turn a saved switch into a reported failure: the
    // file is already the truth, and the next connect re-applies it.
    this.ctx.emit('dsh-waypoint/agent-tools-changed')
    return { ...next }
  }

  /**
   * Persist capability switches and apply their runtime consequences.
   *
   * Saving happens before any side effect, so a failed write leaves both the
   * stored and the running policy unchanged. Disabling a capability stops the
   * resources it governs immediately; enabling one never reconnects a host or
   * recreates a terminal that was closed.
   *
   * @param patch - one or more switch values.
   * @returns the saved snapshot after side effects have been applied.
   */
  async setSecuritySettings(patch: Partial<SecuritySettings>): Promise<SecurityState> {
    this.#assertAlive()
    const next: { -readonly [K in SecuritySettingKey]: boolean } = { ...this.#security }
    let changed = false
    for (const key of SECURITY_SETTING_KEYS) {
      const value = patch[key]
      if (value === undefined) continue
      if (typeof value !== 'boolean') {
        throw new LocalError('request/invalid', `security.${key} must be a boolean`)
      }
      if (next[key] !== value) changed = true
      next[key] = value
    }
    if (!changed) return this.securityState()
    await this.#preferences.save(this.#agentTools, next)
    this.#security = next
    const state = this.securityState()
    await this.#applySecurityChanges(state)
    this.ctx.emit('dsh-waypoint/security-changed', state)
    return state
  }

  /** Stop or detach resources that a new policy no longer allows. */
  async #applySecurityChanges(state: SecurityState): Promise<void> {
    if (!state.effective.allowPortForwarding) {
      // Stop every forward child immediately. The persisted port list stays on
      // the host record so enabling the switch later can rebuild it lazily.
      await Promise.all([...this.#forwards.keys()].map(id => this.#stopForwards(id)))
      this.#restoreStarted.clear()
      this.#restoreFailures.clear()
    }
    if (state.effective.allowLocalModelCredentials) return
    await this.#proxy?.stop()
    this.#proxy = undefined
    this.#proxyAddress = undefined
    for (const id of [...this.#records.keys()]) {
      const runtime = this.#runtimeFor(id)
      if (runtime.phase !== 'connected') continue
      if (runtime.modelProxy) {
        // A live reverse tunnel belongs to the proxy path; disconnect instead
        // of silently rewriting the host to a different model source.
        await this.disconnect(id).catch(error => {
          this.ctx.logger.warn('dsh-waypoint: could not disconnect proxy host %s after disabling local credentials: %s', id, String(error))
        })
      }
    }
  }

  /**
   * Record whether the host-side file adapter is usable.
   *
   * Called by the install step once it has checked the live service. Before any
   * check runs the state is `bypassed`, so a profile that never installed the
   * adapter (or installed it against an unexpected DSH shape) reports honestly
   * instead of implying remote files work.
   */
  setFileRouting(next: AdapterRoutingState): void {
    this.#fileRouting = next
  }

  /**
   * Record whether the host-side working-directory adapter is usable.
   *
   * Same contract as {@link setFileRouting}: `bypassed` until a check says
   * otherwise, because an uninstalled adapter validates a remote cwd against
   * this machine's disk.
   */
  setWorkingDirectoryRouting(next: AdapterRoutingState): void {
    this.#workingDirectoryRouting = next
  }

  /** All hosts in creation order. */
  list(): HostView[] {
    return [...this.#records.values()]
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(record => this.view(record.id))
  }

  /** One host view. */
  view(id: string): HostView {
    const record = this.#requireRecord(id)
    return toHostView(
      record,
      this.#runtime.get(id) ?? idleRuntime(),
      this.config.autoProvision,
    )
  }

  /**
   * One host view by id, or undefined when this process has no such record.
   *
   * Backed by the registry's existing map, so callers on hot paths can ask by
   * id without copying and sorting the whole roster.
   */
  hostView(id: string): HostView | undefined {
    return this.#records.has(id) ? this.view(id) : undefined
  }

  /** Effective credential source for one host. */
  #modelSourceFor(record: HostRecord): ModelSource {
    return record.modelSource ?? DEFAULT_MODEL_SOURCE
  }

  /**
   * Whether this plugin may install or update one host.
   *
   * Guards every path that writes to a remote. Provisioning reinstalls the
   * profile, which restores the DSH installation's own presets and overlays, so
   * an operator who edits those files on the remote needs a way to say "leave
   * this host alone". Resolved here rather than read from config directly so a
   * record written before this setting existed behaves exactly as it did.
   * @param record - host about to be written to.
   * @returns whether installation and reconciliation may proceed.
   */
  #autoProvisionFor(record: HostRecord): boolean {
    return record.autoProvision ?? this.config.autoProvision
  }

  /** Parse a destination without touching SSH. */
  validateTarget(raw: string): { canonical: string; host: string; user: string | null; port: number | null } {
    const target = parseSshTarget(raw)
    return { canonical: target.canonical, host: target.host, user: target.user, port: target.port }
  }

  /** Register a host and (by default) start connecting in the background. */
  async add(input: AddHostInput): Promise<HostView> {
    this.#assertAlive()
    const target = parseSshTarget(input.sshTarget)
    // The id is derived from the label as typed, not from the validated one
    // below: an unlabelled add reaches the destination rule instead, which is
    // what this check did before the two rules shared a predicate.
    if (duplicateHostProblem(
      [...this.#records.values()],
      { id: hostIdFor(target.canonical, input.label), sshTarget: target.canonical },
    ) !== undefined) {
      throw new LocalError('host/duplicate', `host ${target.canonical} already exists`)
    }
    if (input.token !== undefined && input.token.trim() !== '' && !isTokenLengthAcceptable(input.token)) {
      throw new LocalError('host/invalid', `agent token must be at least ${String(MIN_TOKEN_LENGTH)} characters`)
    }
    if (input.remoteAgentPort !== undefined
      && (!Number.isInteger(input.remoteAgentPort) || input.remoteAgentPort < 1 || input.remoteAgentPort > 65_535)) {
      throw new LocalError('host/invalid', 'remote agent port must be between 1 and 65535')
    }

    const label = validateHostLabel(input.label ?? target.host)
    const now = new Date().toISOString()
    const record: HostRecord = {
      id: hostIdFor(target.canonical, label),
      label,
      sshTarget: target.canonical,
      sshPort: target.port,
      remoteAgentPort: input.remoteAgentPort ?? null,
      token: input.token === undefined || input.token.trim() === '' ? null : input.token.trim(),
      ...input.modelSource === undefined ? {} : { modelSource: input.modelSource },
      autoConnect: input.autoConnect ?? true,
      createdAt: now,
      updatedAt: now,
    }
    await this.#store.add(record)
    this.#records.set(record.id, record)
    this.#runtime.set(record.id, idleRuntime())
    this.#manualDisconnect.delete(record.id)
    // The scan marks registered destinations; a stale list would invite the
    // user to connect a host that is already registered.
    this.forgetDiscovery()

    if (record.autoConnect) {
      this.#setRuntime(record.id, { phase: 'discovering' })
      void this.connect(record.id).catch(error => {
        this.ctx.logger.warn('dsh-waypoint: connect %s failed: %s', record.id, String(error))
      })
    }
    return this.view(record.id)
  }

  /** Remove a host and tear down its tunnel. */
  async remove(id: string): Promise<void> {
    this.#assertAlive()
    this.#requireRecord(id)
    this.#manualDisconnect.add(id)
    this.#forgeCycles.forget(id)
    this.#clearReconnect(id)
    await this.#stopTransport(id)
    await this.#store.remove(id)
    this.#records.delete(id)
    this.#runtime.delete(id)
    this.#attempts.delete(id)
    this.#clearProbe(id)
    // Drop the suppression record with the host. It is keyed by an id derived from
    // the SSH destination, so re-adding the same destination would otherwise
    // inherit "do not retry" from a host the user has just removed and, presumably,
    // changed something about. `#setInstallBlocked` skips the runtime write once
    // the record is gone, so this cannot resurrect a row.
    this.#installBlocked.delete(id)
    this.#manualDisconnect.delete(id)
    this.forgetDiscovery()
  }

  /** Connect one host, waiting for discovery, tunnel, and health. */
  async connect(id: string): Promise<HostView> {
    this.#assertAlive()
    this.#requireRecord(id)
    const existing = this.#connectPromises.get(id)
    if (existing !== undefined) return existing
    return await this.#connectCycle(id, true)
  }

  /** Automatic reconnect within the current connection cycle. */
  async #reconnectCycle(id: string): Promise<HostView> {
    return await this.#connectCycle(id, false)
  }

  async #connectCycle(id: string, fresh: boolean): Promise<HostView> {
    this.#assertAlive()
    this.#requireRecord(id)
    const existing = this.#connectPromises.get(id)
    if (existing !== undefined) return existing
    if (fresh) this.#forgeCycles.forget(id)
    const promise = this.#doConnect(id, fresh).finally(() => {
      this.#connectPromises.delete(id)
    })
    this.#connectPromises.set(id, promise)
    return promise
  }

  /** Disconnect one host and suppress automatic reconnection. */
  async disconnect(id: string): Promise<HostView> {
    this.#assertAlive()
    this.#requireRecord(id)
    this.#manualDisconnect.add(id)
    this.#forgeCycles.forget(id)
    this.#clearReconnect(id)
    await this.#stopTransport(id)
    this.#attempts.delete(id)
    this.#clearProbe(id)
    this.#setRuntime(id, {
      phase: 'disconnected',
      localPort: null,
      localUrl: null,
      hostInfo: null,
      workspaceCount: null,
      error: null,
      errorCode: null,
      errorUi: null,
      agentOutdated: false,
      modelProxy: false,
      connectedAt: null,
      // Both of these describe work that was in flight or scheduled. A
      // disconnected host has neither, and leaving them set is visible: the card
      // renders `retry` before `detail`, so it would keep counting down a
      // reconnect that `#clearReconnect` just cancelled, and then report the
      // stage it was in when it stopped. `#scheduleReconnect`'s give-up branch
      // already clears both together for the same reason.
      retry: null,
      detail: null,
    })
    return this.view(id)
  }

  /** Re-discover the remote agent; reconnect when its port or token changed. */
  async refresh(id: string): Promise<HostView> {
    this.#assertAlive()
    const record = this.#requireRecord(id)
    const connected = this.#connected(id)
    if (connected === undefined) return this.connect(id)

    const target = parseSshTarget(record.sshTarget)
    const discovery = await this.#discover(target)
    if (discovery.kind !== 'live') {
      const failure = this.#discoveryFailure(discovery)
      throw this.#markError(id, failure, failure.code)
    }
    if (discovery.state.port !== record.remoteAgentPort || discovery.state.token !== record.token) {
      await this.#saveRecord(id, {
        remoteAgentPort: discovery.state.port,
        token: discovery.state.token,
      })
      return this.connect(id)
    }
    const health = await connected.client.health()
    this.#setConnected(id, health)
    return this.view(id)
  }

  /** Force a fresh remote install/restart, then reconnect. */
  async provision(id: string): Promise<HostView> {
    this.#assertAlive()
    const record = this.#requireRecord(id)
    const target = parseSshTarget(record.sshTarget)
    this.#manualDisconnect.delete(id)
    this.#clearReconnect(id)
    // An explicit reinstall is the operator saying "I fixed it". Whatever
    // blocked the last attempt no longer suppresses this run, and the retry
    // budget starts over with it.
    this.#setInstallBlocked(id, undefined)
    this.#attempts.delete(id)
    this.#clearProbe(id)
    this.#forgeCycles.forget(id)
    await this.#stopTransport(id)
    const { proxy, proxyToken } = await this.#modelPathFor(record)
    this.#setRuntime(id, {
      ...idleRuntime(),
      phase: 'installing',
      modelProxy: proxy !== undefined,
      detail: 'preparing',
    })
    try {
      await this.#provisioner.ensureInstalled(target, {
        ...await this.#modelProvisionOptions(id, proxy, proxyToken),
        onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
      })
    } catch (error) {
      const failure = this.#markError(id, error, 'agent/unavailable')
      this.#scheduleReconnect(id)
      throw failure
    }
    return this.#reconnectCycle(id)
  }

  /** Start a manual remote DSH upgrade to the local runtime version. */
  async upgrade(id: string): Promise<HostView> {
    this.#assertAlive()
    this.#requireRecord(id)
    const localVersion = this.#localDshVersion
    if (localVersion === undefined) {
      throw new LocalError(
        'agent/unavailable',
        'cannot determine the local DSH version, so the remote DSH cannot be updated',
        { retryable: false, ui: { key: 'error.dshVersionUnknown' } },
      )
    }
    if (this.#upgrades.has(id)) return this.view(id)
    this.#upgrades.add(id)
    this.#manualDisconnect.delete(id)
    this.#clearReconnect(id)
    this.#forgeCycles.forget(id)
    this.#setRuntime(id, {
      ...idleRuntime(),
      phase: 'installing',
      detail: 'dshUpdating',
    })
    void this.#runUpgrade(id, localVersion).catch(error => {
      // The task itself reports expected failures through the host runtime;
      // log anything unexpected without rejecting the Settings action.
      this.ctx.logger.warn('dsh-waypoint: upgrade task for %s failed: %s', id, String(error))
    }).finally(() => {
      this.#upgrades.delete(id)
    })
    return this.view(id)
  }

  /**
   * Choose where this host gets model credentials, then realign the remote.
   *
   * The choice only takes effect once the remote process is restarted with the
   * new environment. Nothing about the host's installation changes, so this
   * restarts it rather than reinstalling: reinstalling is what made a switch
   * wait on npm and pnpm for a runtime that did not differ.
   * @param id - host whose source changes.
   * @param source - `proxy` keeps the key local, `direct` lets the remote use its own.
   * @returns the host view after the realignment finished.
   */
  async setModelSource(id: string, source: ModelSource): Promise<HostView> {
    this.#assertAlive()
    const record = this.#requireRecord(id)
    this.#clearReconnect(id)
    if (source === 'proxy') {
      if (!this.securityState().effective.allowLocalModelCredentials) {
        throw new LocalError('model/credentials-disabled', 'local model credentials are disabled by security settings', {
          retryable: false,
          ui: { key: 'error.localModelCredentialsDisabled' },
        })
      }
      // Fail before persisting: otherwise a host would be left pointing at a
      // proxy that cannot start, and every later connect would fail too.
      const key = await this.#resolveModelKey?.().catch(() => undefined)
      if (key === undefined || key.trim() === '') {
        throw new LocalError('agent/unavailable', 'the local model proxy needs DEEPSEEK_API_KEY configured on this machine', {
          ui: { key: 'error.modelKeyMissing' },
        })
      }
    }
    if (record.modelSource !== source) await this.#saveRecord(id, { modelSource: source })
    // A restart applies the new environment; the runtime and the agent package
    // are the ones the host already has.
    return this.#applyModelEnvironment(id)
  }

  /**
   * Reapply one host's model environment by restarting its remote agent.
   *
   * The source decides only what the remote process starts with — its base URL,
   * its key and the provider overlay — so this rewrites those and restarts. The
   * install path used to be reused for the same click, which reinstalled the
   * runtime and the agent package (minutes of npm and pnpm) and could wait on
   * the remote profile lock until the card read as stuck.
   *
   * @param id - host whose environment changes.
   * @returns the host view after the remote answered on its new environment.
   */
  async #applyModelEnvironment(id: string): Promise<HostView> {
    const record = this.#requireRecord(id)
    const target = parseSshTarget(record.sshTarget)
    this.#manualDisconnect.delete(id)
    this.#clearReconnect(id)
    await this.#stopTransport(id)
    const { proxy, proxyToken } = await this.#modelPathFor(record)
    this.#setRuntime(id, {
      ...idleRuntime(),
      phase: 'connecting',
      modelProxy: proxy !== undefined,
      detail: 'reconcilingModel',
    })
    try {
      await this.#provisioner.restartRemote(target, {
        ...await this.#modelProvisionOptions(id, proxy, proxyToken),
        onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
      })
    } catch (error) {
      // A host that was never installed has nothing to restart. That is the one
      // case where the install path is still the right answer — switching the
      // source of a host someone added but never connected must not turn into a
      // dead end. The code travels in `details`, the shape every wrapped
      // provisioner failure uses.
      const wrapped = (error as { details?: { installerCode?: unknown } } | null | undefined)?.details?.installerCode
      if ((installerCodeOf(error) ?? wrapped) === 'install/runtime-missing') return this.provision(id)
      const failure = this.#markError(id, error, 'agent/unavailable')
      this.#scheduleReconnect(id)
      throw failure
    }
    return this.connect(id)
  }

  /**
   * Choose whether this plugin may install and update one host.
   *
   * Turning it off is the supported way to hand-maintain a remote. It takes
   * effect on the next write rather than triggering one: enabling it re-checks
   * on the next connect, and disabling it must never install anything, which is
   * the whole point of the setting.
   * @param id - host to configure.
   * @param enabled - false to stop touching this host's DSH installation.
   * @returns the host as it now stands.
   */
  async setAutoProvision(id: string, enabled: boolean): Promise<HostView> {
    this.#assertAlive()
    const record = this.#requireRecord(id)
    if (record.autoProvision !== enabled) await this.#saveRecord(id, { autoProvision: enabled })
    return this.view(id)
  }

  async #runUpgrade(id: string, localVersion: string): Promise<void> {
    try {
      const record = this.#requireRecord(id)
      const target = parseSshTarget(record.sshTarget)
      await this.#stopTransport(id)
      const { proxy, proxyToken } = await this.#modelPathFor(record)
      this.#setRuntime(id, {
        ...this.#runtimeFor(id),
        modelProxy: proxy !== undefined,
      })
      await this.#provisioner.ensureInstalled(target, {
        ...await this.#modelProvisionOptions(id, proxy, proxyToken),
        dshVersion: localVersion,
        upgrade: true,
        onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
      })
      // The upgraded service may still be binding its listener when the first
      // health check runs; retry briefly instead of surfacing a transient error.
      const deadline = Date.now() + 60_000
      let lastError: unknown
      while (Date.now() < deadline) {
        try {
          await this.#reconnectCycle(id)
          return
        } catch (error) {
          lastError = error
          await new Promise(resolve => setTimeout(resolve, 1_500))
        }
      }
      // The upgrade itself succeeded; leave reconnection to the normal health
      // loop instead of reporting an action failure.
      this.ctx.logger.warn('dsh-waypoint: upgrade of %s is waiting to reconnect: %s', id, String(lastError))
    } catch (error) {
      this.#markError(id, error, 'agent/unavailable')
      this.#scheduleReconnect(id)
    }
  }

  /**
   * Probe the remote's Node.js, and install nvm plus the latest LTS only when
   * the probe says the current runtime will not do.
   *
   * Deliberately not part of provisioning: installing a runtime is the
   * operator's decision, and the provisioning path stays a pure "fail and say
   * why" so an unattended reconnect never changes what a host runs.
   *
   * Returns as soon as the run is queued, like {@link upgrade}: a cold install
   * downloads nvm and a Node.js tarball, which is far longer than a click should
   * hold a request open. Progress and the outcome land on
   * {@link HostRuntime.node}, which the Settings page polls.
   *
   * A host that already satisfies the minimum reports `satisfied` and installs
   * nothing — the probe is what makes this button safe to press on any host.
   */
  async installNode(id: string): Promise<HostView> {
    this.#assertAlive()
    this.#requireRecord(id)
    if (this.#nodeRuns.has(id)) return this.view(id)
    this.#nodeRuns.add(id)
    void this.#runNodeInstall(id).catch(error => {
      // The run reports its own failures on the host; this only records the
      // unexpected kind, which must not reject a Settings action.
      this.ctx.logger.warn('dsh-waypoint: remote Node.js run for %s failed: %s', id, String(error))
    }).finally(() => {
      this.#nodeRuns.delete(id)
    })
    return this.view(id)
  }

  async #runNodeInstall(id: string): Promise<void> {
    const record = this.#requireRecord(id)
    const target = parseSshTarget(record.sshTarget)
    const sshOptions = {
      binary: this.config.sshBinary,
      strictHostKeyChecking: this.config.strictHostKeyChecking,
      verbose: false,
    }
    this.#setRuntime(id, { ...this.#runtimeFor(id), node: { step: 'probing' } })
    let status: RemoteNodeStatus
    try {
      status = await probeRemoteNode(target, { ...sshOptions, timeoutMs: this.config.probeTimeoutMs })
    } catch (error) {
      this.#failNodeRun(id, error, 'error.sshProbeFailed')
      return
    }
    // The verdict comes from the installer's shared check, never from a
    // comparison written here: the bootstrap enforces the same rule.
    if (status.satisfied) {
      this.#setRuntime(id, {
        ...this.#runtimeFor(id),
        node: {
          step: 'satisfied',
          version: status.version.trim() === '' ? null : status.version.trim(),
          minimum: MINIMUM_NODE_VERSION,
        },
      })
      return
    }
    if (!status.supported) {
      // Nothing to download from: the platform or the absent downloader is the
      // whole answer, so say that instead of starting a run that must fail.
      this.#setRuntime(id, {
        ...this.#runtimeFor(id),
        node: { step: 'failed', errorUi: { key: 'error.nodeUnsupported' } },
      })
      return
    }
    this.#setRuntime(id, { ...this.#runtimeFor(id), node: { step: 'installing' } })
    try {
      const result = await installRemoteNode(target, { ...sshOptions, timeoutMs: this.config.provisionTimeoutMs })
      // Whatever blocked provisioning was the old runtime; it is gone now.
      this.#setInstallBlocked(id, undefined)
      this.#attempts.delete(id)
      this.#clearProbe(id)
      this.ctx.logger.info('dsh-waypoint: remote Node.js for %s is now %s', id, result.version)
      this.#setRuntime(id, {
        ...this.#runtimeFor(id),
        node: { step: 'installed', version: result.version },
      })
    } catch (error) {
      this.#failNodeRun(id, error, 'error.nodeInstallFailed')
    }
  }

  /**
   * Record a failed Node.js run on the host.
   *
   * Deliberately not `#markError`: that puts the host itself into `error` and
   * suppresses reconnects, but a failed runtime install leaves a connected host
   * connected and merely says "this did not work".
   */
  #failNodeRun(id: string, error: unknown, fallback: UiTextKey): void {
    this.ctx.logger.warn('dsh-waypoint: remote Node.js run for %s failed: %s', id, String(error))
    // The nvm install script reports platform, downloader and verify failures
    // through its own codes, which carry better sentences than a generic one.
    // A probe failure (SSH, timeout) carries none, so the caller's fallback wins
    // rather than the installer's "check the install log".
    const installerCode = (error as { installerCode?: unknown } | null)?.installerCode
    const ui = typeof installerCode === 'string' && installerCode.startsWith('node/')
      ? installerUi(error)
      : undefined
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      node: { step: 'failed', errorUi: ui ?? { key: fallback } },
    })
  }

  /**
   * Restart the remote DSH service and reconnect without reinstalling.
   *
   * The restart goes through the installer's own restart script rather than a
   * `systemctl --user restart` written here. That command is only correct for a
   * `systemd` deployment, and a host without a reachable user manager — a
   * container, most commonly — is a `nohup` deployment the install path already
   * fell back to. Restarting it with systemd then failed on every click with a
   * bare `exit 4`, and the message told the operator to reinstall, which is
   * minutes of `npm install` to restart a process that is right there.
   *
   * The installer's script decides from the deployment that is actually on the
   * host: it rewrites the unit or the nohup environment, drops the state file,
   * starts the process and waits for the new one to write its own. It installs
   * nothing, so a restart still costs seconds.
   *
   * The model environment and the provider overlay are re-published here for the
   * same reason the model-source switch does: both are read only at startup, and
   * a restart that dropped them would leave the host running without the
   * credentials it had a moment ago.
   */
  async restart(id: string): Promise<HostView> {
    this.#assertAlive()
    const record = this.#requireRecord(id)
    const target = parseSshTarget(record.sshTarget)
    this.#manualDisconnect.delete(id)
    this.#clearReconnect(id)
    this.#forgeCycles.forget(id)
    // Leave the connected phase before anything awaits teardown: a poll that
    // lands while the old tunnel is closing would otherwise observe a stale
    // `connected` host, and a request already in flight on that tunnel could
    // write its failure onto a row the next connect is about to replace.
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      phase: 'connecting',
      localPort: null,
      localUrl: null,
      hostInfo: null,
      connectedAt: null,
      error: null,
      errorCode: null,
      errorUi: null,
      detail: 'restarting',
      dshUpdate: null,
      retry: null,
    })
    await this.#stopTransport(id)
    const { proxy, proxyToken } = await this.#modelPathFor(record)
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      modelProxy: proxy !== undefined,
    })
    try {
      await this.#provisioner.restartRemote(target, {
        ...await this.#modelProvisionOptions(id, proxy, proxyToken),
        onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
      })
    } catch (error) {
      // The same shape the model-source switch uses: the code travels in
      // `details`, and `install/runtime-missing` is the one cause that only a
      // reinstall repairs — the `dsh` the restart would launch is not there.
      const wrapped = (error as { details?: { installerCode?: unknown } } | null | undefined)?.details?.installerCode
      if ((installerCodeOf(error) ?? wrapped) === 'install/runtime-missing') return this.provision(id)
      const failure = this.#markError(id, error, 'agent/unavailable')
      // The other three actions that can fail while talking to the host
      // (`provision`, `upgrade`, `#applyModelEnvironment`) each schedule a
      // reconnect here. A restart that did not meant a transient failure — an
      // SSH hiccup during the script, a slow start — left the host parked in
      // `error` until someone clicked again, which is the one outcome a restart
      // button exists to avoid. The permanent causes are already excluded above,
      // and `#scheduleReconnect` refuses when `#installBlocked` is set.
      this.#scheduleReconnect(id)
      throw failure
    }

    // The restart script waits for the state file the new process writes before
    // it returns, so reading it once should already answer. This margin is for the
    // case it could not: a host whose `dsh` writes slower than the script's own
    // 60 s, or one where the process came back after the script gave up with a
    // warning. `remoteStart: none` starts nothing, so there is nothing to wait
    // for and the script does not wait either — `#doConnect` reports that.
    const deadline = Date.now() + this.#restartReadyTimeoutMs
    let lastError: unknown
    // Probed once even with a zero margin: a poll that never ran would report a
    // timeout it did not measure.
    do {
      try {
        const discovery = await this.#discover(target)
        if (discovery.kind === 'live') {
          await this.#saveRecord(id, {
            remoteAgentPort: discovery.state.port,
            token: discovery.state.token,
          })
          return this.connect(id)
        }
        lastError = this.#discoveryFailure(discovery)
      } catch (error) {
        lastError = error
      }
      if (Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 1_000))
    } while (true)
    const failure = new LocalError(
      // Not `agent/unavailable`: the restart script ran, so the agent is installed
      // and the runtime is there — it simply did not come back listening in time.
      // This is a timeout, not a state-file fact; its own code keeps it out of
      // every discovery branch.
      'agent/restart-timeout',
      `the remote DSH did not become ready within ${String(this.#restartReadyTimeoutMs)}ms of a restart`,
      {
        details: {
          host: target.canonical,
          reason: lastError instanceof Error ? lastError.message : String(lastError ?? 'state file not ready'),
        },
        retryable: true,
        ui: { key: 'error.dshRestartTimeout' },
      },
    )
    this.#scheduleReconnect(id)
    throw this.#markError(id, failure, 'agent/restart-timeout')
  }

  /**
   * Run one forwarded call against a host's agent client.
   *
   * About twenty methods in this block were the same four lines: require the
   * client, await one route, translate a failure with `#remoteFailure`. This is that
   * shape, so a reader can tell a plain forward from one that also does something
   * else — a capability guard, a runtime update, a rewritten result — which keeps
   * wrapping its own call. `#remoteFailure` is the only place a remote error becomes
   * a `LocalError`, so the translation cannot drift between them.
   */
  async #withClient<T>(id: string, call: (client: RemoteAgentClient) => Promise<T>): Promise<T> {
    const client = this.#requireClient(id)
    try {
      return await call(client)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** List remote workspaces. */
  async workspaces(id: string): Promise<readonly RemoteWorkspace[]> {
    const client = await this.#requireClientSoon(id)
    try {
      const workspaces = await client.listWorkspaces()
      this.#setRuntime(id, { workspaceCount: workspaces.length, error: null, errorCode: null, errorUi: null })
      return workspaces
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** List remote sessions, optionally within one workspace. */
  async sessions(
    id: string,
    workspaceId?: string,
    includeSubagents = false,
  ): Promise<ListSessionsResult> {
    const client = await this.#requireClientSoon(id)
    try {
      const result = await client.listSessions(workspaceId)
      if (result.archivedSessionIds === undefined) {
        throw outdatedAgent('session archive list', id)
      }
      return {
        sessions: includeSubagents
          ? result.sessions
          : result.sessions.filter(session => session.origin !== 'subagent'),
        // Carried through even when the Session list is filtered: the archive set
        // answers a question about *mirrors*, not about this page of summaries.
        archivedSessionIds: result.archivedSessionIds,
      }
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** List every remote Session in one workspace (active + archived) for Settings, on demand. */
  async workspaceSessions(id: string, workspaceId: string): Promise<WorkspaceSessionsResult> {
    const client = await this.#requireClientSoon(id)
    try {
      return await client.listWorkspaceSessions(workspaceId)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Rename one remote workspace registration.
   *
   * The title lives in the host's registry, so the write has to happen there: a
   * local-only rename would be reverted by the next catalog read. An agent that
   * predates the route cannot deliver it at all, so this refuses instead of
   * pretending the rename landed.
   */
  async renameWorkspace(id: string, workspaceId: string, title: string): Promise<RenameWorkspaceResult> {
    if (!this.supportsAgent(id, 'workspace.rename')) {
      throw new LocalError('agent/unavailable', 'remote agent does not advertise workspace.rename; reinstall it', {
        retryable: false,
        ui: { key: 'error.workspaceRenameUnsupported' },
      })
    }
    const client = this.#requireClient(id)
    try {
      return await client.renameWorkspace(workspaceId, { title })
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Remove one remote workspace registration.
   *
   * Only the registration: the host keeps the directory and every session log, and
   * its sessions reappear under Ungrouped there. The local mirror is retired by the
   * caller after this succeeds, which is why a failed call must not touch it.
   */
  async deleteWorkspace(id: string, workspaceId: string): Promise<DeleteWorkspaceResult> {
    if (!this.supportsAgent(id, 'workspace.delete')) {
      throw new LocalError('agent/unavailable', 'remote agent does not advertise workspace.delete; reinstall it', {
        retryable: false,
        ui: { key: 'error.workspaceDeleteUnsupported' },
      })
    }
    const client = this.#requireClient(id)
    try {
      return await client.deleteWorkspace(workspaceId)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Read one remote workspace's title and default environment on demand.
   *
   * A mirrored workspace's folders belong to the Host; this machine's own
   * environment row keeps its empty anchor. An agent without the rc.1
   * environment routes is refused rather than answered from a local copy.
   */
  async workspaceEnvironment(id: string, workspaceId: string): Promise<RemoteWorkspaceEnvironment> {
    this.#requireEnvironmentCapability(id)
    const client = this.#requireClient(id)
    try {
      return await client.getWorkspaceEnvironment(workspaceId)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Replace one remote workspace's default environment resource list.
   *
   * The write is the Host registry's own `setResources`: it resolves new
   * directories on the Host and refuses an invalid list without writing. A local
   * write would `stat` remote paths on this machine and fail; the caller never
   * falls back to one.
   */
  async updateWorkspaceEnvironment(
    id: string,
    workspaceId: string,
    request: RemoteEnvironmentUpdateRequest,
  ): Promise<RemoteEnvironmentValue> {
    this.#requireEnvironmentCapability(id)
    const client = this.#requireClient(id)
    try {
      return await client.updateWorkspaceEnvironment(workspaceId, request)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** Report which folders of a draft list are unavailable on the remote Host now. */
  async checkWorkspaceResources(
    id: string,
    request: RemoteEnvironmentCheckRequest,
  ): Promise<RemoteEnvironmentCheckResult> {
    this.#requireEnvironmentCapability(id)
    const client = this.#requireClient(id)
    try {
      return await client.checkWorkspaceResources(request)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * The rc.1 environment routes share one capability. Refuse before sending:
   * an old agent would answer 404, which reads as "route missing" rather than
   * the actionable "reinstall the agent".
   */
  #requireEnvironmentCapability(id: string): void {
    if (this.supportsAgent(id, 'workspace.environment')) return
    throw new LocalError('agent/unavailable', 'remote agent does not advertise workspace.environment; reinstall it', {
      retryable: false,
      ui: { key: 'error.agentOutdated' },
    })
  }

  /** Follow a live remote session from a cursor as an SSE-backed stream. */
  async *followSessionEvents(
    id: string,
    sessionId: string,
    cursor: number,
    signal: AbortSignal,
  ): AsyncGenerator<SessionStreamFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followSession(sessionId, cursor, signal)
    } catch (error) {
      if (signal.aborted) return
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Read one session snapshot.
   *
   * `from` is the inclusive sequence to start at; omitting it keeps the newest
   * window that seeding and compatibility callers expect. `includePending`
   * asks a capable agent to include the Session's pending input in the same
   * response.
   */
  async snapshot(
    id: string,
    sessionId: string,
    limit?: number,
    from?: number,
    includePending = false,
  ): Promise<SessionSnapshot> {
    return this.#withClient(id, client => client.snapshotSession(sessionId, {
      ...limit === undefined ? {} : { limit },
      ...from === undefined ? {} : { from },
      ...includePending ? { includePending: true } : {},
    }))
  }

  /**
   * Read one explicit page of a remote Session's durable log.
   *
   * Exists beside {@link snapshot} because the two answer different questions: a
   * snapshot is the newest window, and this reaches wherever the caller names. The
   * mirror needs the second to widen a truncated seed toward `mirrorMaxEvents`.
   *
   * @param id - host id.
   * @param sessionId - remote Session whose log is read.
   * @param from - first sequence number to include.
   * @param count - maximum events for this page.
   * @returns the page and where the next one starts.
   */
  async eventPage(id: string, sessionId: string, from: number, count: number): Promise<RemoteSessionEventPage> {
    return this.#withClient(id, async client => await client.sessionEventPage(sessionId, from, count))
  }


  /** Follow dense remote Assistant frames for one live Session. */
  async *followAssistantFrames(
    id: string,
    sessionId: string,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteAssistantFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followAssistantFrames(sessionId, signal)
    } catch (error) {
      if (signal.aborted) return
      throw this.#remoteFailure(id, error)
    }
  }

  /** Register a remote workspace. */
  async createWorkspace(id: string, request: CreateWorkspaceRequest): Promise<RemoteWorkspace> {
    const client = this.#requireClient(id)
    let workspace: RemoteWorkspace
    try {
      workspace = await client.createWorkspace(request)
      this.#setRuntime(id, { workspaceCount: (this.#runtimeFor(id).workspaceCount ?? 0) + 1 })
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
    await this.ctx.parallel('dsh-waypoint/workspace-added', id, workspace)
    return workspace
  }

  /** Create a remote session. */
  async createSession(id: string, request: CreateSessionRequest): Promise<CreateSessionResult> {
    return this.#withClient(id, client => client.createSession(request))
  }

  /**
   * Fork one remote Session on its owning host.
   *
   * The cut happens there — its log, its preset composition, its workspace — and
   * this side only learns the child's id, which the mirror then binds to a local
   * Session. A caller that forked its own replay would produce a Session no
   * remote process can run, which is why the operation is forwarded rather than
   * emulated.
   * @param id - host owning the Session.
   * @param sessionId - remote Session to fork.
   * @param request - optional inclusive boundary in the remote's numbering.
   * @returns the new remote Session's id.
   */
  async forkSession(
    id: string,
    sessionId: string,
    request: ForkSessionRequest,
  ): Promise<ForkSessionResult> {
    return this.#withClient(id, client => client.forkSession(sessionId, request))
  }

  /** Install a model/reasoning-effort selection on a remote session. */
  async selectModel(
    id: string,
    sessionId: string,
    selection: { provider: string; model: string; reasoningEffort?: string },
    signal?: AbortSignal,
  ): Promise<SelectedModelResult> {
    return this.#withClient(id, client => client.selectModel(sessionId, selection, signal))
  }

  /**
   * Send a prompt to a remote session.
   *
   * No model selection travels with it. The remote's own `promptSession` re-runs
   * its `selectModel` whenever a request names a provider and model, so a
   * selection here would make every prompt a second writer of a choice the host
   * already records — and `selectModel` is the operation that exists for it.
   * A prompt is a message; the model it runs under is the Session's own state.
   */
  async promptSession(
    id: string,
    sessionId: string,
    text: string,
    mode?: PromptDeliveryMode,
    content?: readonly import('@dsh-waypoint/protocol').PromptContentPart[],
    requestId?: string,
  ): Promise<AcceptedResult> {
    return this.#withClient(id, async client => {
      await client.promptSession(sessionId, {
        text,
        ...mode === undefined ? {} : { mode },
        ...content === undefined ? {} : { content },
        ...requestId === undefined ? {} : { requestId },
      })
      return { accepted: true }
    })
  }

  /**
   * Ask the host to continue the turn that ended without a usable answer.
   *
   * A continuation carries no content: it is DSH's own "generation continuation",
   * and the host decides whether anything is left to continue (answering
   * `session/agent-busy` when a turn is running or input is already queued).
   * @param id - host id.
   * @param sessionId - remote Session to continue.
   * @param requestId - the caller's identity, recorded as the `retry` message's
   *   `source.rpcId` so the caller can settle its own echo.
   */
  async promptContinuation(id: string, sessionId: string, requestId?: string): Promise<AcceptedResult> {
    return this.#withClient(id, async client => {
      await client.promptSession(sessionId, {
        continuation: true,
        ...requestId === undefined ? {} : { requestId },
      })
      return { accepted: true }
    })
  }

  /**
   * Record one approval policy on the Session that owns it.
   *
   * The policy is a Session-log fact the host's agent loop reads on its next step,
   * and the notice that explains the change is injected into the remote
   * conversation — where the mirror can replay it. A local record would instead
   * show a policy that host never adopted.
   * @param id - host id.
   * @param sessionId - remote Session whose policy changes.
   * @param policy - the policy to record.
   */
  async setApprovalPolicy(id: string, sessionId: string, policy: RemoteApprovalPolicy): Promise<AcceptedResult> {
    return this.#withClient(id, async client => {
      await client.setApprovalPolicy(sessionId, { policy })
      return { accepted: true }
    })
  }

  /**
   * Switch one remote Session's agent preset on the host that owns it.
   *
   * The host's own registry is the only writer of `agent-preset/selected`, and it
   * is the only thing that can say whether the switch is allowed: DSH refuses a
   * preset change on a Session that has already started, and that refusal has to
   * reach the user as itself rather than as "this mirror does not support it".
   *
   * @param id - host id.
   * @param sessionId - remote Session whose preset is changing.
   * @param preset - preset id the host advertises.
   * @returns the id the host committed.
   */
  async selectPreset(id: string, sessionId: string, preset: string): Promise<AcceptedPreset> {
    return this.#withClient(id, async client => await client.selectPreset(sessionId, preset))
  }

  /** Cancel a remote session's active turn. */
  async cancelSession(id: string, sessionId: string): Promise<AcceptedResult> {
    return this.#withClient(id, async client => {
      await client.cancelSession(sessionId)
      return { accepted: true }
    })
  }

  /** Wake an idle remote Session to consume its already-pending inbox work. */
  async resumeQueueSession(id: string, sessionId: string): Promise<AcceptedResult> {
    return this.#withClient(id, async client => {
      await client.resumeQueueSession(sessionId)
      return { accepted: true }
    })
  }

  /** Connected agent client for auxiliary remote adapters. */
  agentFor(id: string): import('@dsh-waypoint/protocol').RemoteAgentClient {
    return this.#requireClient(id)
  }

  /** Connected host health document for auxiliary host adapters. */
  hostInfoFor(id: string): import('@dsh-waypoint/protocol').HostInfo | undefined {
    return this.#runtimeFor(id).hostInfo ?? undefined
  }

  /** Whether the connected agent advertises one capability. */
  supportsAgent(id: string, capability: import('@dsh-waypoint/protocol').AgentCapability): boolean {
    if (capability === 'terminal.native' && !this.securityState().effective.allowRemoteTerminal) return false
    return this.#runtimeFor(id).hostInfo?.capabilities.includes(capability) === true
  }

  /**
   * Require a connected host that advertises Schedule management.
   *
   * A host without the capability is refused with a named error: the caller
   * asked for that host's registry and there is no other registry that could
   * answer for it.
   */
  async #scheduleClient(id: string): Promise<RemoteAgentClient> {
    const client = await this.#requireClientSoon(id)
    if (!this.supportsAgent(id, 'schedule.manage')) {
      throw new LocalError('mirror/unsupported', `the remote agent on ${id} cannot manage Schedule tasks`, {
        retryable: false,
        ui: { key: 'error.agentOutdated' },
        details: { hostId: id },
      })
    }
    return client
  }

  async scheduleCatalog(id: string): Promise<RemoteScheduleEntry[]> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleCatalog() } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleList(id: string, request: RemoteScheduleListRequest): Promise<RemoteScheduleListResult> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleList(request) } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleView(id: string, request: RemoteScheduleViewRequest): Promise<RemoteScheduleViewResult> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleView(request) } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleHistory(id: string, request: RemoteScheduleHistoryRequest): Promise<RemoteScheduleHistoryResult> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleHistory(request) } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleCreate(id: string, request: RemoteScheduleCreateRequest): Promise<RemoteScheduleEntry> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleCreate(request) } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleEdit(id: string, request: RemoteScheduleEditRequest): Promise<RemoteScheduleEditResult> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleEdit(request) } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleRun(id: string, request: RemoteScheduleViewRequest): Promise<RemoteScheduleRunResult> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleRun(request) } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleDeleteInactive(id: string): Promise<RemoteScheduleDeleteInactiveResult> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleDeleteInactive() } catch (error) { throw this.#remoteFailure(id, error) }
  }

  async scheduleDeliveryLimits(id: string): Promise<RemoteScheduleDeliveryLimits> {
    const client = await this.#scheduleClient(id)
    try { return await client.scheduleDeliveryLimits() } catch (error) { throw this.#remoteFailure(id, error) }
  }

  /** Follow Schedule invalidation frames from one host. */
  async *followSchedule(id: string, signal: AbortSignal): AsyncGenerator<RemoteScheduleEventFrame> {
    const client = await this.#requireClientSoon(id)
    if (!this.supportsAgent(id, 'schedule.events')) {
      throw outdatedAgent('Schedule events', id)
    }
    try {
      yield* client.followSchedule(signal)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** Follow remote approval questions for one host. */
  async *followApprovals(id: string, signal: AbortSignal): AsyncGenerator<RemoteApprovalFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followApprovals(signal)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** Send one approval answer to the remote agent. */
  async answerApproval(id: string, approvalId: string, outcome: ApprovalOutcome): Promise<AcceptedResult> {
    return this.#withClient(id, client => client.answerApproval(approvalId, outcome))
  }

  /** Follow live goal activation edges on one remote host. */
  async *followGoalActivationEvents(id: string, signal: AbortSignal): AsyncGenerator<RemoteGoalActivationFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followGoalActivationEvents(signal)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** Follow remote `ask_user_question` requests for one host. */
  async *followQuestions(id: string, signal: AbortSignal): AsyncGenerator<RemoteQuestionFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followQuestions(signal)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /** Answer, delegate or cancel one pending remote question. */
  async answerQuestion(id: string, questionId: string, outcome: RemoteQuestionOutcome): Promise<AcceptedResult> {
    return this.#withClient(id, client => client.answerQuestion(questionId, outcome))
  }

  /**
   * Perform one goal operation on a remote Session's owning host.
   *
   * The forwarded operation is the whole mechanism: the remote appends
   * `goal/change` into its own log, and the mirror replays it. Nothing is written
   * locally, so there is no second writer and no state to reconcile.
   * @param id - host id.
   * @param sessionId - remote Session owning the goal.
   * @param request - operation and its fields.
   * @returns the remote's answer.
   */
  async goalOperation(id: string, sessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult> {
    return this.#withClient(id, client => client.goalOperation(sessionId, request))
  }

  /**
   * Run one slash command on the Session that owns it.
   *
   * The command executes where its Session log lives: `/goal` appends a
   * `goal/change`, `/compact` rewrites the log, and a local execution on a mirror
   * would write a second copy of a fact the host owns.
   * @param id - host id.
   * @param sessionId - remote Session the command addresses.
   * @param line - complete command line, leading slash included.
   * @param signal - caller cancellation.
   * @param timeoutMs - per-call bound; a handler may run for minutes.
   * @returns the remote's settled outcome.
   */
  async executeCommand(
    id: string,
    sessionId: string,
    line: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    attachments?: readonly import('@dsh-waypoint/protocol').RemoteCommandAttachment[],
  ): Promise<import('@dsh-waypoint/protocol').RemoteCommandExecuteResult> {
    return this.#withClient(id, client => client.executeCommand({
      sessionId,
      line,
      ...attachments === undefined || attachments.length === 0 ? {} : { attachments },
    }, signal, timeoutMs))
  }

  /**
   * Save one remote Session tree's Team mode on its owning host.
   * @param id - host id.
   * @param sessionId - remote Session whose tree receives the selection.
   * @param enabled - requested mode.
   * @returns the mode the remote committed.
   */
  async setTeamMode(id: string, sessionId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    return this.#withClient(id, client => client.setTeamMode(sessionId, enabled))
  }

  /**
   * Read one remote Session's pending input on its owning host.
   *
   * Both halves of the answer — the queue and a plan selection awaiting the next
   * pre-step — exist only in the process that runs the conversation, so this is a
   * read of that process rather than of anything the log could supply.
   * @param id - host id.
   * @param sessionId - remote Session whose pending input is wanted.
   * @returns the owner's queue and plan state.
   */
  async pendingState(id: string, sessionId: string): Promise<RemoteSessionPending> {
    return this.#withClient(id, client => client.pendingState(sessionId))
  }

  /**
   * Apply one queue mutation on the host that owns a remote Session.
   *
   * The queue lives there, so the host mints the item ids, decides whether a steer
   * is allowed, and owns the splice that removes a delivered message. The mirror
   * forwards and re-reads; it does not keep a second copy to edit.
   * @param id - host id.
   * @param sessionId - remote Session whose queue changes.
   * @param request - the item and the action.
   * @returns the host's acceptance receipt.
   */
  async updateQueue(id: string, sessionId: string, request: RemoteQueueMutationRequest): Promise<RemoteQueueMutationResult> {
    return this.#withClient(id, client => client.updateQueue(sessionId, request))
  }

  /**
   * Change one remote Session's working directory on its owning host.
   *
   * The host resolves and validates the path and appends
   * `workspace-root/change`; the mirror replays that event, so nothing is
   * written locally. The returned directory is the owner's canonical value,
   * suitable for the caller's immediate answer.
   * @param id - host id.
   * @param sessionId - remote Session whose directory changes.
   * @param path - directory the owner resolves.
   * @param signal - caller cancellation.
   * @returns the directory the owner committed.
   */
  async setWorkingDirectory(
    id: string,
    sessionId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<import('@dsh-waypoint/protocol').RemoteWorkingDirectoryResult> {
    return this.#withClient(id, client => client.setWorkingDirectory(sessionId, path, signal))
  }

  /**
   * Start one subagent under a remote Session on the host that owns it.
   *
   * The child has to be born on the host: DSH binds it to the live parent Agent
   * and runs its tools in the remote execution world, so a child created here
   * would carry this machine's anchor and none of the parent's tools. The host
   * resolves the parent itself, which is also what lets it wake a cold Session.
   * @param id - host id.
   * @param sessionId - remote Session that becomes the child's parent.
   * @param request - backend, first prompt and the optional task options.
   * @returns the child's remote Session id and the name the host assigned.
   */
  async startRemoteSubagent(
    id: string,
    sessionId: string,
    request: StartSubagentRequest,
  ): Promise<StartSubagentResult> {
    return this.#withClient(id, client => client.startSubagent(sessionId, request))
  }

  /**
   * Report one activation this host started, when it still holds the handle.
   *
   * `running` means the child's run has not settled; `settled` carries DSH's own
   * result. `subagent/unknown-child` is the answer when the host restarted — not a
   * fault to retry, because the handle died with that process.
   * @param id - host id.
   * @param sessionId - remote Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns the observation.
   */
  async observeRemoteSubagent(
    id: string,
    sessionId: string,
    childId: string,
  ): Promise<SubagentObservation> {
    return this.#withClient(id, client => client.observeSubagent(sessionId, childId))
  }

  /**
   * Close one activation this host started.
   *
   * The host's own `dispose()`, not a cancel of the child Session's turn: the two
   * are different operations, and only one of them is legal on a finished child.
   * @param id - host id.
   * @param sessionId - remote Session that owns the child.
   * @param childId - the child Session id the start answered with.
   */
  async disposeRemoteSubagent(id: string, sessionId: string, childId: string): Promise<void> {
    await this.#withClient(id, client => client.disposeSubagent(sessionId, childId))
  }

  /**
   * Deliver one message to a continuable child on its host.
   *
   * @param id - host id.
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @param request - identity, delivery, content and optional browser zone.
   * @param signal - caller cancellation.
   * @returns the accepted message's inbox identity.
   */
  async promptRemoteSubagent(
    id: string,
    sessionId: string,
    childId: string,
    request: SubagentPromptRequest,
    signal?: AbortSignal,
  ): Promise<SubagentPromptReceipt> {
    return this.#withClient(id, client => client.promptSubagent(sessionId, childId, request, signal))
  }

  /**
   * Interrupt a running child's turn on its host.
   *
   * @param id - host id.
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns the host's admission receipt.
   */
  async interruptRemoteSubagent(id: string, sessionId: string, childId: string): Promise<SubagentInterruptReceipt> {
    return this.#withClient(id, client => client.interruptSubagent(sessionId, childId))
  }

  /**
   * Apply a user-authority model choice to a valid durable child on its host.
   *
   * @param id - host id.
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - child Session id.
   * @param request - normalized provider, model and optional reasoning effort.
   * @param signal - caller cancellation for this selection call.
   * @returns the host's normalized choice after DSH confirmed persistence.
   */
  async selectRemoteSubagentModel(
    id: string,
    sessionId: string,
    childId: string,
    request: SelectModelRequest,
    signal?: AbortSignal,
  ): Promise<SelectedModelResult> {
    return this.#withClient(id, client => client.selectSubagentModel(sessionId, childId, request, signal))
  }

  /** Create or replace per-message feedback on a remote Session. */
  async putMessageFeedback(
    id: string,
    sessionId: string,
    request: RemoteMessageFeedbackPutRequest,
  ): Promise<RemoteMessageFeedbackPutResult> {
    return this.#withClient(id, client => client.putMessageFeedback(sessionId, request))
  }

  /** Delete per-message feedback on a remote Session. */
  async deleteMessageFeedback(
    id: string,
    sessionId: string,
    request: RemoteMessageFeedbackDeleteRequest,
  ): Promise<RemoteMessageFeedbackDeleteResult> {
    return this.#withClient(id, client => client.deleteMessageFeedback(sessionId, request))
  }

  /** Record Session-level feedback on a remote Session. */
  async recordSessionFeedback(
    id: string,
    sessionId: string,
    request: RemoteSessionFeedbackRequest,
  ): Promise<RemoteSessionFeedbackResult> {
    return this.#withClient(id, client => client.recordSessionFeedback(sessionId, request))
  }

  /**
   * Follow one remote Session's job roster.
   *
   * A stream rather than a snapshot because the remote panel's roster is a
   * stream; the owning host coalesces its own lifecycle commits, and this side
   * has no business re-deriving them.
   * @param id - host id.
   * @param sessionId - remote Session whose jobs to list.
   * @param signal - consumer cancellation.
   */
  async *followJobs(id: string, sessionId: string, signal: AbortSignal): AsyncGenerator<RemoteJobListFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followJobs(sessionId, signal)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Follow one remote job's retained output and settlement.
   * @param id - host id.
   * @param sessionId - remote Session the job belongs to.
   * @param jobId - id in the remote registry.
   * @param from - absolute byte offset to resume from.
   * @param signal - consumer cancellation.
   */
  async *followJobOutput(
    id: string,
    sessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteJobFollowFrame> {
    const client = await this.#requireClientSoon(id)
    try {
      yield* client.followJobOutput(sessionId, jobId, from, signal)
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * Stop one job in a remote host's registry.
   *
   * The id names a child that host started, so there is nothing here to signal:
   * the request is forwarded and the registry answers. A host that composes a job
   * roster but no `kill` answers `request/invalid`, which surfaces as itself
   * rather than as "the job is gone".
   *
   * @param id - host id.
   * @param sessionId - remote Session the job belongs to.
   * @param jobId - id in that host's registry.
   * @returns the accepted receipt.
   */
  async killJob(id: string, sessionId: string, jobId: string): Promise<AcceptedResult> {
    return this.#withClient(id, async client => {
      await client.killJob(sessionId, jobId)
      return { accepted: true }
    })
  }

  /** Archive a remote Session whose local mirror was never materialized. */
  async archiveSession(id: string, sessionId: string): Promise<void> {
    await this.#withClient(id, async client => { await client.archiveSession(sessionId) })
  }

  /**
   * Restore a remote Session archived by {@link archiveSession}.
   *
   * Paired with the archive call on purpose: a remote archived without a way
   * back leaves a restored mirror that cannot run a model step.
   */
  async unarchiveSession(id: string, sessionId: string): Promise<void> {
    await this.#withClient(id, async client => { await client.unarchiveSession(sessionId) })
  }

  /**
   * Rename one remote Session.
   *
   * Returns the title the remote accepted rather than echoing the request: the
   * remote normalizes the text, and the caller reports that value as the
   * optimistic label the sidebar shows until the replayed event arrives.
   * @param id - host owning the Session.
   * @param sessionId - remote Session to rename.
   * @param title - proposed title.
   * @returns the accepted title.
   * @throws when the host is not connected or refuses the title.
   */
  async renameSession(
    id: string,
    sessionId: string,
    title: string,
  ): Promise<import('@dsh-waypoint/protocol').RenameSessionResult> {
    return this.#withClient(id, client => client.renameSession(sessionId, title))
  }

  /** Whether the effective policy permits publishing loopback ports for this host. */
  #portForwardingAllowed(): boolean {
    return this.securityState().effective.allowPortForwarding
  }

  /** Refuse port-forwarding entry points with the same code and copy. */
  #assertPortForwardingAllowed(): void {
    if (!this.securityState().effective.allowPortForwarding) {
      throw new LocalError('port/disabled', 'port forwarding is disabled by security settings or profile configuration', {
        retryable: false,
        ui: { key: 'error.portForwardingDisabled' },
      })
    }
  }

  /** Record one forward failure row and return the row the caller renders. */
  #forwardFailure(id: string, remotePort: number, reason: string, ui: UiText | null = null): PortForwardRuntime {
    this.#setForwardRow(id, idleForward(remotePort, reason, ui))
    return this.#forwardRow(id, remotePort)
  }

  /** Resolve the same-host handoff URL for the remote Web UI behind this host's tunnel. */
  async webUrl(id: string): Promise<{ readonly url: string }> {
    this.#assertPortForwardingAllowed()
    const client = await this.#requireClientSoon(id)
    const connected = this.#connected(id)
    if (connected === undefined) throw new LocalError('host/not-connected', `host ${id} is not connected`)
    let path: WebUrlResult
    try {
      path = await client.webUrl()
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
    const handoff = await this.#handoffFor(id, connected.tunnel)
    let url: string
    try {
      url = handoff.entryUrl(path.path)
    } catch (error) {
      await this.#dropHandoff(id)
      throw new LocalError('web/launch-url-unavailable', 'the remote published no usable launch-token Web UI path', {
        cause: error,
        ui: { key: 'error.webLaunchUnavailable' },
      })
    }
    return { url }
  }

  /**
   * The handoff listener for one live agent tunnel.
   *
   * Bound to the tunnel's own loopback host so the page and the Web UI are
   * same-site, and allowed to navigate only to that tunnel's origin. One
   * listener per tunnel: a reconnect allocates a new host or port, and an
   * origin the tunnel no longer serves would be a destination the page must
   * refuse instead of reuse.
   */
  async #handoffFor(id: string, tunnel: Tunnel): Promise<LoopbackHandoff> {
    const existing = this.#handoffs.get(id)
    if (existing !== undefined && existing.tunnel === tunnel) return await existing.handoff
    // A superseded or removed entry is stopped off to the side: the listener is
    // installed in this map synchronously below, so two concurrent `webUrl`
    // calls share one listener instead of racing and leaking one. Disconnect
    // takes the entry out before stopping it, and a bind that finishes after
    // that finds its entry gone and stops itself.
    const previous = this.#handoffs.get(id)
    if (previous !== undefined) {
      this.#handoffs.delete(id)
      void previous.handoff.then(handoff => handoff.stop()).catch(() => {})
    }
    if (tunnel.localHost !== 'localhost' && !isIpv4LoopbackLiteral(tunnel.localHost)) {
      throw new LocalError('internal', `tunnel host is not loopback: ${tunnel.localHost}`)
    }
    const handoff = LoopbackHandoff.start({
      host: tunnel.localHost,
      bindHost: tunnel.bindHost,
      allowedOrigin: tunnel.localUrl,
    })
    const entry = { tunnel, handoff }
    this.#handoffs.set(id, entry)
    void handoff.then(started => {
      if (this.#handoffs.get(id) !== entry) return started.stop()
      return undefined
    }).catch(() => {})
    try {
      const started = await handoff
      // A disconnect that landed while the listener was binding took the entry
      // out and scheduled its stop; handing its address out now would be a
      // dead tab.
      if (this.#handoffs.get(id) !== entry) throw new LocalError('host/not-connected', `host ${id} is not connected`)
      return started
    } catch (error) {
      if (this.#handoffs.get(id) === entry) {
        this.#handoffs.delete(id)
        void handoff.then(started => started.stop()).catch(() => {})
      }
      throw error
    }
  }

  /** Stop the handoff page belonging to one host's tunnel. */
  async #dropHandoff(id: string): Promise<void> {
    const entry = this.#handoffs.get(id)
    if (entry === undefined) return
    this.#handoffs.delete(id)
    const handoff = await entry.handoff.catch(() => undefined)
    await handoff?.stop()
  }

  /**
   * Publish one remote loopback port on local loopback.
   *
   * This is what makes a remote dev server reachable from the right-sidebar
   * browser: the page itself is rendered on this machine, so a URL there
   * resolves here. The click interceptor in `client/link-forwarding.ts` is the
   * external caller (through `host/ports/publish`); `#restoreForwards` also
   * calls this method internally to rebuild recorded intent.
   *
   * Three properties are deliberate:
   *
   * - **Idempotent.** Clicking the same link twice must not restart the child
   *   the open page is reading from, so a live row is returned untouched.
   * - **Durable intent, not memory only.** A `listening` publication is
   *   recorded in the host record's `publishedPorts` (`#rememberPublishedPort`)
   *   and survives a restart; a failed publication is not recorded, so a busy
   *   local port does not become a port restored on every reconnect. The
   *   recorded intent is rebuilt lazily by `#restoreForwards` when a snapshot
   *   reads `state()` — the Settings poll and a `host/session/mirror` lookup
   *   that hits a mirrored Session — not by `#doConnect` or reconnecting by
   *   itself. `unpublishPort` removes the recorded intent again.
   * - **One child per port.** The previous implementation carried the whole set
   *   on one `ssh` (adding a `-L` to a running ssh is not a thing), which meant
   *   publishing a second port tore down the first and blipped any page already
   *   open. With click-driven publishing that happens during ordinary use.
   *
   * @returns the row for this port, `listening` or `error`. A failed bind is
   * reported rather than thrown: the caller decides what to do, and a click
   * must not become an unhandled rejection.
   */
  async publishPort(id: string, remotePort: number): Promise<PortForwardRuntime> {
    this.#assertAlive()
    this.#assertPortForwardingAllowed()
    this.#requireRecord(id)
    const problem = forwardProblem(remotePort, undefined)
    if (problem !== undefined) throw new LocalError('port/invalid', problem, { ui: { key: 'error.portInvalid' } })
    if (this.#connected(id) === undefined) {
      throw new LocalError('host/not-connected', `host ${id} is not connected; connect it first`)
    }
    const key = this.#forwardKey(id, remotePort)
    this.#restoreFailures.delete(key)
    return await this.#serializeForward(key, async () => {
      this.#assertAlive()
      this.#assertPortForwardingAllowed()
      this.#requireRecord(id)
      if (this.#connected(id) === undefined) {
        throw new LocalError('host/not-connected', `host ${id} is not connected; connect it first`)
      }
      const children = this.#forwards.get(id)
      const existing = this.#runtimeFor(id).forwards.find(forward => forward.remotePort === remotePort)
      if (existing?.phase === 'listening' && children?.has(remotePort) === true) return existing
      const forward = await this.#publishPortOnce(id, remotePort)
      if (forward.phase === 'listening') {
        await this.#rememberPublishedPort(id, remotePort)
        this.#restoreFailures.delete(key)
      } else {
        this.#restoreFailures.add(key)
      }
      return forward
    })
  }

  /**
   * Stop publishing one port and forget that the user ever asked for it.
   *
   * Publishing is recorded on the host record so a reconnect can bring the
   * tunnels back (`#restoreForwards`). That makes removal a first-class action:
   * without it, every restored port would be one the user could never get rid
   * of, and the record would keep re-creating it after each restart.
   *
   * @param id - host id.
   * @param remotePort - the remote port to stop publishing.
   * @returns the host view, with the row's foregrounds as they now stand.
   */
  async unpublishPort(id: string, remotePort: number): Promise<HostView> {
    this.#assertAlive()
    this.#requireRecord(id)
    const key = this.#forwardKey(id, remotePort)
    return await this.#serializeForward(key, async () => {
      await this.#stopForward(id, remotePort)
      await this.#forgetPublishedPort(id, remotePort)
      this.#restoreFailures.delete(key)
      this.#setRuntime(id, {
        ...this.#runtimeFor(id),
        forwards: this.#runtimeFor(id).forwards.filter(forward => forward.remotePort !== remotePort),
      })
      return this.view(id)
    })
  }

  #forwardKey(id: string, remotePort: number): string {
    return `${id}\u0000${String(remotePort)}`
  }

  async #serializeForward<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#forwardOps.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    const tail = run.then(() => {}, () => {})
    this.#forwardOps.set(key, tail)
    try {
      return await run
    } finally {
      if (this.#forwardOps.get(key) === tail) this.#forwardOps.delete(key)
    }
  }

  /**
   * Remember that this host's card published one port.
   *
   * Idempotent, and written through the same queue as every other record change:
   * a restart between two publications must not lose either, and the intent list
   * is the only thing that survives the tunnel children.
   *
   * @param id - host id.
   * @param remotePort - the remote port the user published.
   */
  async #rememberPublishedPort(id: string, remotePort: number): Promise<void> {
    const record = this.#requireRecord(id)
    const current = record.publishedPorts ?? []
    if (current.includes(remotePort)) return
    await this.#saveRecord(id, {
      publishedPorts: [...current, remotePort].sort((left, right) => left - right),
    })
  }

  /**
   * Drop one port from the host's recorded intent list.
   *
   * @param id - host id.
   * @param remotePort - the remote port the user stopped publishing.
   */
  async #forgetPublishedPort(id: string, remotePort: number): Promise<void> {
    const record = this.#requireRecord(id)
    const current = record.publishedPorts ?? []
    if (!current.includes(remotePort)) return
    await this.#saveRecord(id, { publishedPorts: current.filter(port => port !== remotePort) })
  }

  /**
   * Rebuild the tunnels a previous session published, once per connection.
   *
   * Deliberately **not** done during `#doConnect`: a host with thirty recorded
   * ports would spawn thirty `ssh` children the moment it connected, on every
   * reconnect, including reconnects during provisioning. The ports are restored
   * when their rows become visible instead — the same lazy shape the card already
   * uses for everything else it shows.
   *
   * A failure is per-port and non-fatal: the row carries the reason and the host
   * stays connected. The failed key is suppressed until reconnect or an explicit
   * publish so a Settings poll cannot respawn a bad port forever.
   *
   * @param id - host id.
   */
  async #restoreForwards(id: string): Promise<void> {
    if (!this.securityState().effective.allowPortForwarding || this.#restoreStarted.has(id)) return
    if (this.#connected(id) === undefined) return
    const record = this.#records.get(id)
    const wanted = (record?.publishedPorts ?? []).filter(port => !this.#restoreFailures.has(this.#forwardKey(id, port)))
    if (wanted.length === 0) return
    this.#restoreStarted.add(id)
    for (const remotePort of wanted) {
      if (this.#disposed || this.#connected(id) === undefined || !this.securityState().effective.allowPortForwarding) break
      try {
        const row = await this.publishPort(id, remotePort)
        if (row.phase !== 'listening') this.#restoreFailures.add(this.#forwardKey(id, remotePort))
      } catch (error) {
        this.#restoreFailures.add(this.#forwardKey(id, remotePort))
        this.ctx.logger.debug(
          'dsh-waypoint: could not restore the published port %s on %s: %s',
          String(remotePort), id, error instanceof Error ? error.message : String(error),
        )
      }
    }
  }

  /** The body of one publication, run once per (host, port) while it is unsettled. */
  async #publishPortOnce(id: string, remotePort: number): Promise<PortForwardRuntime> {
    const children = this.#forwards.get(id)
    this.#assertPortForwardingAllowed()
    const live = children?.size ?? 0
    if (!children?.has(remotePort) && live >= MAX_FORWARDS) {
      throw new LocalError('port/invalid', `at most ${String(MAX_FORWARDS)} ports can be published per host`, {
        ui: { key: 'error.portInvalid' },
      })
    }
    // A previous child for this port is dead or failed: replace it rather than
    // keep an error row the next click can never clear.
    await this.#stopForward(id, remotePort)

    // Planning and binding are two steps, and only the second one is atomic. The
    // planner binds the port to ask whether it is free and then releases it, so
    // another process can take it before `ssh` binds it for real — and `ssh`'s
    // `ExitOnForwardFailure=yes` turns that into an immediate exit. That is a
    // lost race, not a bad port, so the answer is to pick again; without this the
    // row went `idle` with "Address already in use" and the next click re-planned
    // the identical port, which is how a busy machine looked like a broken host.
    let localPort: number
    let localHost: string
    let bindHost: string
    // Ports already lost to another process during this publication.
    const taken = new Set<number>()
    try {
      const endpoint = await this.#pickForwardEndpoint(remotePort, taken)
      localHost = endpoint.host
      bindHost = endpoint.bindHost
      localPort = endpoint.port
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // A busy port is an ordinary answer, so this is not a warning — but it is
      // also the only place the planning failure exists at all, and the row it
      // writes is indistinguishable from one the user could have caused. When a
      // `listening` row unexpectedly turns out idle, this line is what says
      // whether the planning step or the child was responsible.
      this.ctx.logger.debug('dsh-waypoint: port planning for %s failed on %s: %s', remotePort, id, reason)
      return this.#forwardFailure(id, remotePort, reason, failureUi(error))
    }

    const record = this.#requireRecord(id)
    for (;;) {
      try {
        // `start` registers its exit callback before it resolves, so an exit in
        // that window has no table entry to delete yet; it is recorded here and
        // the registration below writes the row instead.
        const launched: { tunnel?: PortForwardTunnel; exited?: ForwardExitInfo } = {}
        const tunnel = await this.#startForward({
          sshBinary: this.config.sshBinary,
          target: parseSshTarget(record.sshTarget),
          forward: { localHost, bindHost, localPort, remotePort },
          connectTimeoutMs: this.config.connectTimeoutMs,
          strictHostKeyChecking: this.config.strictHostKeyChecking,
          onExit: info => {
            if (launched.tunnel === undefined) {
              launched.exited = info
              return
            }
            this.#onForwardExit(id, remotePort, launched.tunnel, info)
          },
        })
        launched.tunnel = tunnel
        if (!this.#portForwardingAllowed()) {
          await tunnel.stop()
          return this.#forwardRow(id, remotePort)
        }
        if (launched.exited !== undefined) {
          return this.#forwardFailure(id, remotePort, describeForwardExit(launched.exited), { key: 'error.portForwardFailed' })
        }
        const bound = tunnel.localPort
        const boundHost = tunnel.localHost
        const map = this.#forwards.get(id) ?? new Map<number, PortForwardTunnel>()
        map.set(remotePort, tunnel)
        this.#forwards.set(id, map)
        this.#setForwardRow(id, listeningForward(remotePort, boundHost, bound))
        return this.#forwardRow(id, remotePort)
      } catch (error) {
        // Only the lost-race refusal is worth another port. Everything else — a
        // refused key, an unreachable host, a bad argv — says the same thing
        // whatever port is chosen, and retrying it would multiply a failure the
        // user has to read.
        //
        // `taken.size + 1` counts the attempt that just failed: the bound is on
        // total tries, not on retries, so three attempts then the refusal stands.
        if (!localPortWasTaken(error) || taken.size + 1 >= MAX_PORT_ATTEMPTS) {
          // A busy or refused local port is an ordinary answer here, not a host
          // failure: the row carries the reason and the host stays connected.
          // Logged for the same reason as the planning failure above — the row
          // cannot say which of the two steps produced it.
          this.ctx.logger.debug(
            'dsh-waypoint: starting the forward for %s on %s failed: %s',
            remotePort,
            id,
            error instanceof Error ? error.message : String(error),
          )
          return this.#forwardFailure(id, remotePort, error instanceof Error ? error.message : String(error), failureUi(error))
        }
        taken.add(localPort)
        this.ctx.logger.debug(
          'dsh-waypoint: local port %s for %s was taken before ssh could bind it; choosing another',
          localPort,
          remotePort,
        )
        try {
          const endpoint = await this.#pickForwardEndpoint(remotePort, taken, { host: localHost, bindHost })
          localHost = endpoint.host
          bindHost = endpoint.bindHost
          localPort = endpoint.port
        } catch (planError) {
          const reason = planError instanceof Error ? planError.message : String(planError)
          return this.#forwardFailure(id, remotePort, reason, failureUi(planError))
        }
      }
    }
  }

  /**
   * Choose a dedicated loopback address and port for one forward.
   *
   * `planLocalPort` prefers the remote's own number, which is what keeps a dev
   * server's absolute links working, and falls back to an ephemeral one. Neither
   * answer is stable: the probe releases the port before `ssh` binds it. So the
   * preferred candidate is only offered when it is not already known lost, and a
   * port that just lost the race is asked for again only to be rejected here —
   * otherwise the retry would walk straight back into the same collision.
   *
   * @param remotePort - the remote port being published.
   * @param taken - local ports this publication already lost.
   * The address is fresh for this publication and never `127.0.0.1`: browser
   * cookies are partitioned by host, not by port, so every endpoint needs its
   * own name to stay out of the shared cookie jar.
   *
   * @returns the local endpoint to try.
   */
  async #pickForwardEndpoint(
    remotePort: number,
    taken: ReadonlySet<number>,
    existing?: { readonly host: string; readonly bindHost: string },
  ): Promise<{ readonly host: string; readonly bindHost: string; readonly port: number }> {
    const endpoint = existing ?? await allocateLoopbackEndpoint()
    for (;;) {
      const candidate = await this.#planLocalPort(
        remotePort,
        // A port this publication already lost must not come back as the
        // preferred number on the server's own host: the probe now sees it free
        // (the failed child closed it) and would loop forever.
        async port => !taken.has(port) && await portIsFree(port, endpoint.bindHost),
        () => allocateLoopbackPort(endpoint.bindHost),
      )
      if (!taken.has(candidate)) return { host: endpoint.host, bindHost: endpoint.bindHost, port: candidate }
    }
  }

  /** The row for one remote port, or a synthesized idle row if it vanished. */
  #forwardRow(id: string, remotePort: number): PortForwardRuntime {
    return this.#runtimeFor(id).forwards.find(forward => forward.remotePort === remotePort)
      ?? idleForward(remotePort)
  }

  /** Replace one port's row, leaving the host's other rows alone. */
  #setForwardRow(id: string, row: PortForwardRuntime): void {
    const current = this.#runtimeFor(id)
    const others = current.forwards.filter(forward => forward.remotePort !== row.remotePort)
    this.#setRuntime(id, { ...current, forwards: [...others, row].sort((a, b) => a.remotePort - b.remotePort) })
  }

  /** Stop the forward child for one port, leaving the rest of the host's up. */
  async #stopForward(id: string, remotePort: number): Promise<void> {
    const map = this.#forwards.get(id)
    const tunnel = map?.get(remotePort)
    if (map === undefined) return
    map.delete(remotePort)
    if (map.size === 0) this.#forwards.delete(id)
    await tunnel?.stop()
  }

  /** Stop every forward child for one host and clear its rows. */
  async #stopForwards(id: string): Promise<void> {
    const map = this.#forwards.get(id)
    this.#forwards.delete(id)
    if (map !== undefined && map.size > 0) {
      await Promise.all([...map.values()].map(tunnel => tunnel.stop()))
    }
    if (!this.#records.has(id) || this.#disposed) return
    this.#setRuntime(id, { ...this.#runtimeFor(id), forwards: [] })
  }

  /**
   * A forward child exited on its own.
   *
   * The agent tunnel is unaffected, so the host stays connected: only this one
   * port's row turns into an error. A forward failing must never look like a
   * lost host.
   */
  #onForwardExit(
    id: string,
    remotePort: number,
    owner: PortForwardTunnel,
    info: ForwardExitInfo,
  ): void {
    const map = this.#forwards.get(id)
    if (map === undefined || map.get(remotePort) !== owner) {
      // Not the child this port currently publishes: a concurrent publish replaced
      // it, or it was superseded. Deleting the entry and rewriting the row would
      // erase the state of the child that is still listening.
      this.ctx.logger.debug(
        'dsh-waypoint: ignored exit of a superseded port forward for %s (port %s)',
        id,
        String(remotePort),
      )
      return
    }
    map.delete(remotePort)
    if (map.size === 0) this.#forwards.delete(id)
    if (this.#disposed) return
    this.#restoreFailures.add(this.#forwardKey(id, remotePort))
    const detail = info.stderr.trim()
    this.ctx.logger.warn(
      'dsh-waypoint: port forward %s for %s exited (code %s, signal %s)%s',
      String(remotePort),
      id,
      String(info.code),
      String(info.signal),
      detail === '' ? '' : `: ${detail.split('\n')[0]}`,
    )
    this.#setForwardRow(id, idleForward(remotePort, describeForwardExit(info), { key: 'error.portForwardFailed' }))
  }

  /**
   * Read the model catalog the connected remote host can route to.
   *
   * Cached briefly so opening the Settings page does not re-query every host on
   * each poll, while still noticing a remote that gained or lost a provider.
   */
  async modelCatalog(id: string): Promise<ModelCatalogResult> {
    const client = await this.#requireClientSoon(id)
    if (!this.supportsAgent(id, 'llm.catalog')) {
      throw new LocalError('agent/unavailable', 'remote agent does not advertise llm.catalog; reinstall it', {
        retryable: false,
        ui: { key: 'error.agentOutdated' },
      })
    }
    const cached = this.#catalogs.get(id)
    if (cached !== undefined && Date.now() - cached.at < MODEL_CATALOG_TTL_MS) return cached.value
    try {
      const value = await client.modelCatalog()
      this.#catalogs.set(id, { at: Date.now(), value })
      return value
    } catch (error) {
      throw this.#remoteFailure(id, error)
    }
  }

  /**
   * List the hosts this machine's SSH client configuration already knows.
   *
   * Read-only by construction: it reads the config files and asks `ssh -G` what
   * each alias resolves to. It must never connect, open a tunnel, or provision
   * a remote runtime; offering a host is the Settings page's whole job here.
   */
  async discover(refresh = false): Promise<SshDiscoveryResult> {
    this.#assertAlive()
    const cached = this.#discovery
    if (!refresh && cached !== undefined && Date.now() - cached.at < SSH_SCAN_TTL_MS) return cached.value
    const pending = this.#discoveryInFlight
    if (pending !== undefined) return pending

    const task = (async (): Promise<SshDiscoveryResult> => {
      const scan = await scanSshConfig({
        configPath: this.config.sshConfigPath,
        sshBinary: this.config.sshBinary,
        timeoutMs: this.config.probeTimeoutMs,
      })
      const registered = new Map<string, string>()
      for (const record of this.#records.values()) registered.set(record.sshTarget, record.id)
      const hosts: DiscoveredSshHost[] = mergeAliasGroups(scan.hosts).map(group => {
        const host = group.value
        return {
          alias: group.alias,
          aliases: group.aliases,
          canonical: group.alias,
          // A config that never states HostName leaves the alias itself as the
          // address, which is exactly what ssh does with a bare name.
          hostname: host.hostname ?? group.alias,
          user: host.user ?? null,
          port: host.port ?? null,
          source: host.source,
          proxyJump: host.proxyJump,
          // Any alias in the group counts: registering `cloud64` and then
          // seeing `devcloud_64g_alice` offered again would create a
          // duplicate the registry rejects.
          registeredHostId: [group.alias, ...group.aliases]
            .map(name => registered.get(name))
            .find(id => id !== undefined) ?? null,
        }
      })
      const value: SshDiscoveryResult = {
        scannedAt: scan.scannedAt,
        configFiles: scan.configFiles,
        hosts,
        skipped: scan.skipped,
        error: scan.error,
      }
      this.#discovery = { at: Date.now(), value }
      return value
    })()
    this.#discoveryInFlight = task
    try {
      return await task
    } finally {
      this.#discoveryInFlight = undefined
    }
  }

  /** Drop the cached scan so the next read reflects an edited ssh config. */
  forgetDiscovery(): void {
    this.#discovery = undefined
  }

  /** Stop every tunnel and timer. */
  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    for (const id of [...this.#healthTimers.keys()]) this.#clearHealth(id)
    for (const id of [...this.#reconnectTimers.keys()]) this.#clearReconnect(id)
    for (const id of [...this.#probeTimers.keys()]) this.#clearProbe(id)
    await Promise.all([...this.#tunnels.keys()].map(id => this.#stopTransport(id)))
    // A handoff listener belongs to a tunnel that may already be gone from
    // `#tunnels` (an exit or health failure drops the row first).
    await Promise.all([...this.#handoffs.keys()].map(id => this.#dropHandoff(id)))
    // A forward whose host was already dropped from #tunnels would otherwise
    // keep a local port bound after shutdown.
    await Promise.all([...this.#forwards.keys()].map(id => this.#stopForwards(id)))
    for (const id of [...this.#scheduleStreams.keys()]) this.#stopScheduleStream(id)
    await this.#proxy?.stop()
    this.#proxy = undefined
    this.#proxyAddress = undefined
    this.#records.clear()
    this.#runtime.clear()
    this.#connectPromises.clear()
    this.#forgeCycles.dispose()
  }

  /**
   * The Forge bridge's view of one host. It is connected only while both the
   * connection and its Forge cycle exist. A host whose autoProvision is false
   * is not managed by ensure and relies on the remote's own advertised panel.
   */
  forgeAvailability(hostId: string): ForgeAvailability {
    if (this.#connected(hostId) === undefined) return { status: 'not-connected' }
    const state = this.#forgeCycles.availability(hostId)
    return state
  }

  async #doConnect(id: string, freshCycle: boolean): Promise<HostView> {
    this.#assertAlive()
    const record = this.#requireRecord(id)
    this.#manualDisconnect.delete(id)
    this.#clearReconnect(id)
    await this.#stopTransport(id)
    this.#setRuntime(id, {
      ...idleRuntime(),
      phase: 'discovering',
      detail: 'discovering',
    })

    const target = parseSshTarget(record.sshTarget)
    const { proxy, proxyToken } = await this.#modelPathFor(record)
    // A dispose can land in any of these awaits. Each one is a checkpoint:
    // nothing below may write into tables that dispose has already cleared.
    this.#assertAlive()
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      modelProxy: proxy !== undefined,
    })
    const reverseForward = proxy === undefined
      ? undefined
      : { remotePort: this.config.credentialProxyRemotePort, localPort: proxy.port }

    const { remotePort, token } = await this.#resolveAgentEndpoint(id, record, target, { proxy, proxyToken })
    // Provisioning can run for minutes, which is the longest window a dispose
    // has to land in.
    this.#assertAlive()
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      phase: 'connecting',
      detail: 'connecting',
    })

    this.#setRuntime(id, { ...this.#runtimeFor(id), phase: 'connecting', detail: 'tunnel' })
    let tunnel: Tunnel | undefined
    let stage: 'tunnel' | 'health' = 'tunnel'
    try {
      const started = await this.#startTunnel({
        sshBinary: this.config.sshBinary,
        target,
        remotePort,
        connectTimeoutMs: this.config.connectTimeoutMs,
        strictHostKeyChecking: this.config.strictHostKeyChecking,
        ...reverseForward === undefined ? {} : { reverseForward },
        onExit: info => this.#onTunnelExit(id, info),
      })
      tunnel = started
      stage = 'health'
      const client = new RemoteAgentClient({
        baseUrl: tunnel.localUrl,
        token,
        hostId: id,
      })
      this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'checkingAgent' })
      const health = await client.health()
      if (await this.#reconcileAgentVersion(id, target, health, proxy, proxyToken, started) === 'restarted') {
        return this.#doConnect(id, false)
      }
      if (await this.#reconcileModelEnvironment(id, target, health, proxy, proxyToken, started) === 'restarted') {
        return this.#doConnect(id, false)
      }
      // Forge is attempted only for a host whose effective autoProvision is
      // true, after the existing reconciles and before the host is connected.
      // Non-ready does not fail the connection; it only limits Forge calls.
      const managed: ManagedBundleId[] = this.#localTimeline() ? ['forge', 'timeline'] : ['forge']
      const entitlement = await this.#forgeCycles.reconcile(
        id,
        this.#autoProvisionFor(this.#requireRecord(id)),
        freshCycle,
        client,
        managed,
        async () => await this.#restartForForge(id, started),
      )
      if (entitlement.kind === 'restarted' || entitlement.kind === 'restart-failed') {
        return await this.#doConnect(id, false)
      }
      // The child is running and the agent answered: from here the resources are
      // real, so a dispose that happened while they were being built must close
      // them here rather than leave an orphan ssh holding a local port.
      this.#assertAlive()
      this.#tunnels.set(id, tunnel)
      this.#clients.set(id, client)
      this.#setConnected(id, health)
      this.#startHealthTimer(id)
      this.#attempts.delete(id)
      // The host just proved it is reachable and listening: this fault segment is
      // over, so the next one starts its own clock instead of inheriting this
      // one's spent budget. The slow probe and the segment timer both go.
      this.#clearProbe(id)
      // A connected host is in step with this build; a later local update must
      // be able to reconcile it again.
      this.#agentReconciled.delete(id)
      this.#modelReconciled.delete(id)
      // Published ports are not restored here. Their intent is durable
      // (`publishedPorts` on the record), but the rebuild is lazy: it happens
      // when the card reads `forwards()`, because restoring on connect would
      // spawn one `ssh` child per recorded port on every reconnect, including
      // the reconnects provisioning triggers.
      return this.view(id)
    } catch (error) {
      await tunnel?.stop()
      // Disposal already cleared every table: marking an error would recreate a
      // runtime row nobody reads, and a reconnect is refused anyway.
      if (this.#disposed) {
        throw new LocalError('internal', 'remote host service is disposed', { cause: error })
      }
      const failure = stage === 'health'
        ? this.#markError(id, new LocalError(
          'host/connect-failed',
          `remote agent health check failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error, ui: { key: 'error.healthCheckFailed' } },
        ), 'host/connect-failed')
        : this.#markError(id, error, 'host/connect-failed')
      this.#scheduleReconnect(id)
      throw failure
    }
  }

  /**
   * Resolve the agent endpoint for one host, provisioning it when needed.
   *
   * Discovery is the normal path. A conventional `agent/unavailable` on a host that
   * may be provisioned is retried once after the installer runs, and a failure that
   * leaves the cached port and token usable keeps them — the tunnel can still reach
   * the agent that was there last time. Everything else is a real failure and is
   * thrown for the caller to mark and schedule.
   *
   * @returns the port and token to connect with, both present.
   */
  async #resolveAgentEndpoint(
    id: string,
    record: HostRecord,
    target: ParsedSshTarget,
    model: {
      readonly proxy: CredentialProxyAddress | undefined
      readonly proxyToken: string | undefined
    },
  ): Promise<{ remotePort: number, token: string }> {
    const { proxy, proxyToken } = model
    let discovery: DiscoveryResult
    try {
      discovery = await this.#discover(target)
    } catch (error) {
      const failure = asLocalError(error, 'ssh/probe-failed')
      // Only a transport-level failure is eligible for the cached endpoint:
      // state facts arrive as a DiscoveryResult, never as a thrown error.
      if (failure.code === 'ssh/probe-failed' || failure.code === 'host/invalid') {
        if (record.token !== null && record.remoteAgentPort !== null) {
          this.ctx.logger.warn(
            'dsh-waypoint: discovery for %s failed; using cached port %s: %s',
            id,
            String(record.remoteAgentPort),
            String(error),
          )
          return { remotePort: record.remoteAgentPort, token: record.token }
        }
      }
      const marked = this.#markError(id, failure, failure.code)
      this.#scheduleReconnect(id)
      throw marked
    }

    const plan = planEndpointRecovery({
      discovery,
      autoProvision: this.#autoProvisionFor(record),
      startMode: this.config.remoteStart,
      installBlocked: this.#installBlocked.has(id),
      forgeRestartSpent: this.#forgeCycles.restartSpent(id),
      cachedPort: record.remoteAgentPort,
      cachedToken: record.token,
    })

    switch (plan.kind) {
      case 'use-live': {
        await this.#saveRecord(id, { remoteAgentPort: plan.port, token: plan.token })
        return { remotePort: plan.port, token: plan.token }
      }
      case 'use-cache': {
        this.ctx.logger.warn('dsh-waypoint: %s', plan.warning)
        return { remotePort: plan.port, token: plan.token }
      }
      case 'fail': {
        if (plan.reason === 'install-blocked') {
          const blocked = this.#installBlocked.get(id)
          if (blocked !== undefined) {
            this.ctx.logger.warn(
              'dsh-waypoint: skipping provisioning for %s until it is reinstalled: %s',
              id,
              blocked.message,
            )
            this.#markError(id, blocked, 'agent/unavailable')
            throw blocked
          }
        }
        const failure = new LocalError(plan.code, plan.message, {
          details: { host: target.canonical, ...plan.details },
          retryable: true,
        })
        const marked = this.#markError(id, failure, plan.code)
        this.#scheduleReconnect(id)
        throw marked
      }
      case 'install': {
        this.#setRuntime(id, {
          ...this.#runtimeFor(id),
          phase: 'installing',
          error: null,
          errorCode: null,
          retry: null,
          detail: 'autoProvisioning',
        })
        try {
          await this.#provisioner.ensureInstalled(target, {
            ...await this.#modelProvisionOptions(id, proxy, proxyToken),
            onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
          })
          this.#setInstallBlocked(id, undefined)
          this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'readingState' })
        } catch (provisionError) {
          const provisionFailure = this.#markError(id, provisionError, 'agent/unavailable')
          if (isPermanentInstallFailure(provisionError)) {
            this.#setInstallBlocked(id, provisionFailure)
            this.ctx.logger.warn(
              'dsh-waypoint: %s needs a deliberate fix before provisioning can succeed: %s',
              id,
              provisionFailure.message,
            )
            throw provisionFailure
          }
          this.#scheduleReconnect(id)
          throw provisionFailure
        }
        // `remoteStart: none` installs and deliberately starts nothing, so there
        // is no bound listener to confirm. Report the honest state and let the
        // slow probe notice when the operator starts it; reconnecting here would
        // rediscover `absent` and reinstall on every attempt.
        if (this.config.remoteStart === 'none') {
          const failure = new LocalError(
            'agent/not-running',
            'remote DSH was installed, but remoteStart is none; start dsh web on the remote host',
            { details: { host: target.canonical, reason: 'start-mode-none' }, retryable: true },
          )
          const marked = this.#markError(id, failure, 'agent/not-running')
          this.#scheduleSlowProbe(id)
          throw marked
        }
        return await this.#confirmEndpointAfterAction(id, target, 'install')
      }
      case 'restart': {
        this.ctx.logger.info('dsh-waypoint: %s has an agent but no listener; starting it', id)
        this.#setRuntime(id, {
          ...this.#runtimeFor(id),
          phase: 'connecting',
          error: null,
          errorCode: null,
          retry: null,
          detail: 'restarting',
        })
        try {
          await this.#provisioner.restartRemote(target, {
            ...await this.#modelProvisionOptions(id, proxy, proxyToken),
            onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
          })
          this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'readingState' })
        } catch (restartError) {
          const restartFailure = this.#markError(id, restartError, 'agent/error')
          this.#scheduleReconnect(id)
          throw restartFailure
        }
        return await this.#confirmEndpointAfterAction(id, target, 'restart')
      }
    }
  }

  /** Turn a non-live discovery result into the error the caller reports. */
  #discoveryFailure(discovery: DiscoveryResult): LocalError {
    switch (discovery.kind) {
      case 'not-running':
        return new LocalError(
          'agent/not-running',
          `remote DSH is installed but not running (${discovery.reason})`,
          { details: { reason: discovery.reason, pid: discovery.state.pid }, retryable: true },
        )
      case 'unreadable':
        return new LocalError('agent/state-unreadable', discovery.reason, { retryable: true })
      case 'absent':
        return new LocalError('agent/unavailable', 'remote agent state file was not found', { retryable: true })
      case 'live':
        return new LocalError('internal', 'live discovery is not a failure')
    }
  }

  /**
   * Re-discover after an install or restart and accept only a live result.
   * Anything else fails once and schedules a retry; an attempt never installs in
   * a loop within the same connection attempt.
   */
  async #confirmEndpointAfterAction(
    id: string,
    target: ParsedSshTarget,
    action: 'install' | 'restart',
  ): Promise<{ remotePort: number, token: string }> {
    let discovery: DiscoveryResult
    try {
      discovery = await this.#discover(target)
    } catch (error) {
      const failure = asLocalError(error, 'ssh/probe-failed')
      const marked = this.#markError(id, failure, failure.code)
      this.#scheduleReconnect(id)
      throw marked
    }
    if (discovery.kind === 'live') {
      await this.#saveRecord(id, { remoteAgentPort: discovery.state.port, token: discovery.state.token })
      return { remotePort: discovery.state.port, token: discovery.state.token }
    }
    const reason = discovery.kind === 'not-running'
      ? discovery.reason
      : discovery.kind === 'absent' ? 'state-missing' : 'unreadable'
    const code = discovery.kind === 'unreadable' ? 'agent/state-unreadable' : 'agent/not-running'
    const message = discovery.kind === 'unreadable'
      ? discovery.reason
      : discovery.kind === 'absent'
        ? `remote DSH did not publish a state file after ${action}`
        : `remote DSH is installed but not running (${discovery.reason})`
    const failure = new LocalError(code, message, {
      details: { host: target.canonical, reason },
      retryable: true,
    })
    const marked = this.#markError(id, failure, code)
    this.#scheduleReconnect(id)
    throw marked
  }


  /**
   * Replace a remote agent that is not the one this build ships.
   *
   * Reinstalling only when the agent looks *older* missed the case that
   * actually happened: a bundle whose behaviour changed while its version
   * stayed the same, so the profile kept a stale `cordis.patch.yml` forever and
   * the remote Web UI booted without the services it needs. Any difference now
   * triggers one reinstall per connect attempt.
   *
   * @returns true when a reinstall happened, so the caller reconnects.
   */
  async #reconcileAgentVersion(
    id: string,
    target: ParsedSshTarget,
    health: { readonly agentVersion?: string; readonly capabilities?: readonly string[] },
    proxy: CredentialProxyAddress | undefined,
    proxyToken: string | undefined,
    tunnel: Tunnel,
  ): Promise<ReconcileResult> {
    const expected = bundledAgentVersion()
    // A host the operator maintains by hand must not be replaced just because
    // this build ships a different bundle: reinstalling is exactly the write the
    // setting exists to prevent.
    if (!this.#autoProvisionFor(this.#requireRecord(id))) return 'ready'
    if (!agentVersionDiffers(health.agentVersion, expected)) return 'ready'
    // One attempt per connect cycle: #attempts already bounds reconnect loops,
    // and repeating a failed reinstall on every health tick would spin forever.
    if (this.#agentReconciled.has(id)) return 'ready'
    this.#agentReconciled.add(id)
    this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'agentInstalling' })
    this.ctx.logger.warn(
      'dsh-waypoint: remote agent for %s is %s, this build ships %s; reinstalling',
      id,
      health.agentVersion ?? 'unknown',
      expected ?? 'unknown',
    )
    await tunnel.stop()
    try {
      await this.#provisioner.ensureInstalled(target, {
        ...this.#modelEnvironment(proxy, proxyToken),
        onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
      })
    } catch (error) {
      this.#agentReconciled.delete(id)
      throw error
    }
    return 'restarted'
  }

  async #reconcileModelEnvironment(
    id: string,
    target: ParsedSshTarget,
    health: {
      readonly modelBaseUrl?: string | null
      readonly modelKeyConfigured?: boolean
      readonly modelKeyFingerprint?: string | null
      readonly modelRouteIds: readonly string[]
    },
    proxy: CredentialProxyAddress | undefined,
    proxyToken: string | undefined,
    tunnel: Tunnel,
  ): Promise<ReconcileResult> {
    // A direct host keeps the remote's own credentials; only a proxy host has
    // an environment this plugin owns and reconciles.
    if (proxy === undefined) return 'ready'
    const desired = `http://127.0.0.1:${this.config.credentialProxyRemotePort}`
    const current = health.modelBaseUrl?.replace(/\/+$/u, '') ?? null
    const envMatches = current === desired.replace(/\/+$/u, '')
      && proxyToken !== undefined
      && health.modelKeyFingerprint === fingerprintKey(proxyToken)
    // The overlay is the other half: a host whose environment matches but whose
    // provider list does not is exactly the state a refused or ignored
    // `--patch` leaves behind. An empty or absent report means "not reported",
    // which the older-agent case produces, so it never forces a reinstall.
    const routes = await this.#compareModelRoutes(id, health.modelRouteIds)
    if (envMatches && routes !== 'mismatch') {
      this.#modelReconciled.delete(id)
      return 'ready'
    }
    // Same rule as the agent-version reconcile: rewriting the remote's model
    // environment and provider overlay is a write this setting forbids. The
    // visible consequence is that a hand-maintained host keeps its own providers
    // even when this profile changes, which is what "leave it alone" means.
    if (this.#modelReconciled.has(id) || !this.#autoProvisionFor(this.#requireRecord(id))) {
      this.ctx.logger.warn(
        'dsh-waypoint: model environment for %s still differs from this profile (%s vs %s)',
        id,
        current ?? 'unset',
        desired,
      )
      return 'ready'
    }
    this.#modelReconciled.add(id)
    this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'reconcilingModel' })
    this.ctx.logger.warn(
      'dsh-waypoint: remote model environment for %s is %s, expected %s; restarting',
      id,
      current ?? 'unset',
      desired,
    )
    await tunnel.stop()
    try {
      // The overlay and the environment are all that changed, and both are read
      // at startup: a restart applies them without touching the install.
      await this.#provisioner.restartRemote(target, {
        ...await this.#modelProvisionOptions(id, proxy, proxyToken),
        onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
      })
    } catch (error) {
      this.#modelReconciled.delete(id)
      throw error
    }
    return 'restarted'
  }

  /**
   * How the remote's reported provider routes compare with what was published.
   *
   * Both directions matter: a provider that vanished from the remote means the
   * overlay did not apply, and one that appeared without being published means
   * something else wrote that row. Either way the catalog a mirrored Session
   * reads is not the one this profile promised.
   *
   * `unreported` means there is nothing this profile published to compare
   * against, and is not a difference to act on: the caller reinstalls only on
   * `mismatch`. The field itself is required on the wire, so a missing route
   * list is refused by health validation rather than treated as unreported.
   */
  async #compareModelRoutes(
    id: string,
    reported: readonly string[],
  ): Promise<'match' | 'unreported' | 'mismatch'> {
    if (reported.length === 0) return 'unreported'
    const expected = await this.#modelRoutesFor(this.#requireRecord(id)).catch(() => undefined)
    if (expected === undefined) {
      // Nothing was published, so the remote should show no mirrored ids. Any
      // extra route is its own configured provider, which is none of our
      // business in this mode.
      return 'unreported'
    }
    const wanted = mirroredRouteIds(expected)
    if (wanted.length === 0) return 'unreported'
    const actual = new Set(reported)
    return wanted.every(route => actual.has(route)) ? 'match' : 'mismatch'
  }

  /**
   * Resolve the credential path for one host.
   *
   * The proxy is a single loopback server that validates a per-host token, so
   * several hosts can share it while each one chooses its own source. A
   * `direct` host gets no local credential and no proxy token here.
   */
  async #modelPathFor(
    record: HostRecord,
  ): Promise<{
    proxy: CredentialProxyAddress | undefined
    proxyToken: string | undefined
  }> {
    if (!this.securityState().effective.allowLocalModelCredentials) {
      // No local credential may leave this machine while disabled.
      // The remote keeps whatever credentials it owns.
      return { proxy: undefined, proxyToken: undefined }
    }
    const source = this.#modelSourceFor(record)
    if (source === 'proxy') {
      const proxy = await this.#ensureModelProxy()
      if (proxy === undefined) {
        throw new LocalError('agent/unavailable', 'the local model proxy is unavailable; configure DEEPSEEK_API_KEY on this machine', {
          ui: { key: 'error.modelKeyMissing' },
        })
      }
      return { proxy, proxyToken: await this.#ensureProxyToken(record.id) }
    }
    return { proxy: undefined, proxyToken: undefined }
  }

  /**
   * Resolve this machine's model credential, warning where it cannot.
   *
   * The shared proxy's upstream key starts here. A failure is reported once and
   * treated as no local key, so the host can report the missing credential
   * instead of crashing the connection with an opaque error.
   */
  async #resolveLocalModelKey(): Promise<string | undefined> {
    let key: string | undefined
    try {
      key = await this.#resolveModelKey?.()
    } catch (error) {
      this.ctx.logger.warn('dsh-waypoint: could not resolve local model credential: %s', String(error))
      return undefined
    }
    if (key === undefined || key.trim() === '') {
      this.ctx.logger.warn('dsh-waypoint: no local DEEPSEEK_API_KEY; remote host must use its own credentials')
      return undefined
    }
    return key
  }

  #modelEnvironment(
    proxy: CredentialProxyAddress | undefined,
    proxyToken: string | undefined,
  ): { modelBaseUrl?: string; modelApiKey?: string } {
    if (proxy !== undefined) {
      if (proxyToken === undefined) throw new LocalError('internal', 'credential proxy token is unavailable')
      return {
        modelBaseUrl: `http://127.0.0.1:${this.config.credentialProxyRemotePort}`,
        modelApiKey: proxyToken,
      }
    }
    return {}
  }

  /**
   * The model half of a provisioning call: environment plus provider overlay.
   *
   * Every provisioning path passes through here so the overlay cannot be
   * written by one entry point and forgotten by another — a host reinstalled
   * from Settings must end up with the same catalog as one reconnected by the
   * health loop.
   */
  async #modelProvisionOptions(
    id: string,
    proxy: CredentialProxyAddress | undefined,
    proxyToken: string | undefined,
  ): Promise<{
    modelBaseUrl?: string
    modelApiKey?: string
    modelRoutes?: string
  }> {
    const routes = await this.#modelRoutesFor(this.#requireRecord(id)).catch(error => {
      // A provider list that cannot be read must not block the connection: the
      // host keeps the DeepSeek-only catalog it would have had before.
      this.ctx.logger.warn('dsh-waypoint: could not build the provider overlay for %s: %s', id, String(error))
      return undefined
    })
    return {
      ...this.#modelEnvironment(proxy, proxyToken),
      ...routes === undefined ? {} : { modelRoutes: routes },
    }
  }

  /**
   * Restart an already-connected remote for a native Forge save that reported
   * `restart-required`. This is the existing restart script path, not an
   * install and not a profile edit. The caller already recorded the one
   * authorization in this connection cycle. The restarted agent publishes its
   * fresh endpoint; the reconnecting caller then discovers it normally.
   */
  /**
   * Reconcile one managed bundle on demand for a forwarded feature request.
   * Never restarts the host inside a user request; the connection-time cycle
   * owns restarts. A connected host without a coordinator returns not-managed.
   */
  async ensureManagedBundleOnDemand(hostId: string, bundle: ManagedBundleId): Promise<OnDemandEnsureOutcome> {
    if (this.#connected(hostId) === undefined) {
      return { status: 'unavailable', reason: 'transport', message: 'the remote host is not connected' }
    }
    const client = this.#clients.get(hostId)
    if (client === undefined) return { status: 'unavailable', reason: 'transport', message: 'the remote host is not connected' }
    if (!this.supportsAgent(hostId, 'bundles.ensure')) {
      return { status: 'unavailable', reason: 'native-unavailable', message: 'the remote agent does not support managed remote bundles; reinstall or update the remote agent' }
    }
    const outcome = await this.#forgeCycles.ensureOnDemand(hostId, bundle, { ensureManagedBundle: async id => await client.ensureManagedBundle(id) })
    // The agent's health document is a snapshot. After a successful native
    // enable, update this connection's live capability so the next forwarded
    // call passes the gate that previously reported the service missing.
    const entry = this.#runtime.get(hostId)
    if (entry?.hostInfo !== undefined && outcome.status === 'ready') {
      const capability = bundle === 'timeline' ? 'session.timeline' : 'forge.panel'
      const next = this.#forgeCycles.applyOnDemandHealth(entry.hostInfo, bundle, capability, outcome)
      if (next != null && next !== entry.hostInfo) {
        this.#runtime.set(hostId, { ...entry, hostInfo: next })
      }
    }
    return outcome
  }

  async #restartForForge(id: string, tunnel: Tunnel): Promise<void> {
    const record = this.#requireRecord(id)
    const target = parseSshTarget(record.sshTarget)
    await this.#stopTransport(id)
    // The attempt owns its child until the host is published as connected.
    // Agent/model reconciliation stops it before asking for that restart; this
    // path must do the same before invoking the remote restart script.
    await tunnel.stop()
    const { proxy, proxyToken } = await this.#modelPathFor(record)
    this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'restarting' })
    await this.#provisioner.restartRemote(target, {
      ...await this.#modelProvisionOptions(id, proxy, proxyToken),
      onProgress: detail => this.#setRuntime(id, { ...this.#runtimeFor(id), detail }),
    })
    this.#assertAlive()
    this.#setRuntime(id, { ...this.#runtimeFor(id), detail: 'connecting' })
  }


  /**
   * The providers this machine can actually serve on a proxy host.
   *
   * This is the single place that decides the published set, so the route table
   * and the overlay cannot disagree. A provider whose credential does not
   * resolve here is absent from **both**: publishing it would offer a model
   * whose every request answers `404`, and routing it would need a key that
   * does not exist — falling back to the default key would send that provider's
   * traffic to another vendor's account.
   *
   * @param hostId - host the projection is for; used for diagnostics only.
   * @returns publishable providers with their resolved key and upstream, which
   * is exactly what both the route table and the overlay need.
   */
  async #mirroredProviders(hostId: string): Promise<readonly MirroredRoute[]> {
    const local = readLocalModelConfig(this.ctx)
    if (Object.keys(local.providers).length === 0) return []
    const projection = projectProviders(local.providers, {
      proxyBaseUrl: `http://127.0.0.1:${this.config.credentialProxyRemotePort}`,
      credentialRef: this.config.modelCredentialRef,
      ...this.config.mirrorProviderIds.length === 0 ? {} : { only: this.config.mirrorProviderIds },
    })
    for (const skipped of projection.skipped) {
      if (skipped.reason === 'not-selected') continue
      // A skipped provider is not a failed connection; it is one model the
      // remote will not offer. Saying so once is what keeps a typo in a
      // provider profile from looking like a broken tunnel.
      this.ctx.logger.warn(
        'dsh-waypoint: not publishing model provider %s to %s: %s',
        skipped.id,
        hostId,
        skipped.reason,
      )
    }
    const mirrored: MirroredRoute[] = []
    for (const provider of projection.providers) {
      // The projection rewrote `apiKeyEnv` to the placeholder; the key this route
      // needs is the one the LOCAL profile named, and the upstream is the LOCAL
      // endpoint. Read both from the original profile, not the projection.
      const original = asProfile(local.providers[provider.id])
      const localRef = typeof original?.apiKeyEnv === 'string' ? original.apiKeyEnv.trim() : ''
      const upstream = typeof original?.baseURL === 'string' ? original.baseURL.trim() : ''
      if (localRef === '' || upstream === '') continue
      let key: string | undefined
      try {
        key = (await this.ctx.credentials.resolve(credentialRef(localRef)))?.value
      } catch (error) {
        this.ctx.logger.warn(
          'dsh-waypoint: could not resolve %s for provider %s: %s',
          localRef,
          provider.id,
          String(error),
        )
        continue
      }
      if (key === undefined || key.trim() === '') {
        this.ctx.logger.warn(
          'dsh-waypoint: provider %s names %s, which is not configured here; not publishing or routing it',
          provider.id,
          localRef,
        )
        continue
      }
      mirrored.push({ provider, upstreamBaseUrl: upstream, apiKey: key })
    }
    return mirrored
  }

  /**
   * Project this machine's providers onto one proxy-mode host.
   *
   * Only proxy mode has anything to project: a direct host calls its own
   * endpoint with its own key and should keep the catalog it already has.
   *
   * @returns the overlay text, or undefined when nothing should be published.
   */
  async #modelRoutesFor(record: HostRecord): Promise<string | undefined> {
    if (!this.securityState().effective.allowLocalModelCredentials) return undefined
    if (!this.config.mirrorLocalProviders) return undefined
    if (this.#modelSourceFor(record) !== 'proxy') return undefined
    const mirrored = await this.#mirroredProviders(record.id)
    if (mirrored.length === 0) return undefined
    const local = readLocalModelConfig(this.ctx)
    const providers = mirrored.map(entry => entry.provider)
    return renderModelOverlay(providers, defaultSelectionFor(providers, local.default))
  }

  async #ensureProxyToken(id: string): Promise<string> {
    const record = this.#requireRecord(id)
    if (typeof record.proxyToken === 'string' && record.proxyToken.length >= 16) return record.proxyToken
    const token = randomBytes(32).toString('hex')
    await this.#saveRecord(id, { proxyToken: token })
    return token
  }

  #isProxyToken(token: string): boolean {
    const presented = Buffer.from(token, 'utf8')
    for (const record of this.#records.values()) {
      const expected = record.proxyToken
      if (typeof expected !== 'string') continue
      const candidate = Buffer.from(expected, 'utf8')
      if (candidate.length === presented.length && timingSafeEqual(candidate, presented)) return true
    }
    return false
  }

  /**
   * Start the shared loopback credential proxy on first use.
   *
   * It is not gated on the profile default any more: any host whose own source
   * is `proxy` needs it, so it starts lazily for whichever host asks first and
   * then serves every host through their per-host tokens.
   *
   * Beyond the DeepSeek catch-all, the table carries one route per mirrored
   * local provider, each holding only that provider's own key. One proxy
   * instance therefore serves a host whose list is the local list, without a
   * second listener and without any request body ever being re-interpreted.
   */
  async #ensureModelProxy(): Promise<CredentialProxyAddress | undefined> {
    if (!this.securityState().effective.allowLocalModelCredentials) return undefined
    if (this.#proxyAddress !== undefined) return this.#proxyAddress
    const key = await this.#resolveLocalModelKey()
    if (key === undefined) return undefined
    try {
      const routes = await this.#proxyRoutes(key)
      const proxy = new ModelCredentialProxy({
        routes,
        isTokenValid: token => this.#isProxyToken(token),
      })
      const address = await proxy.start()
      this.#proxy = proxy
      this.#proxyAddress = address
      return address
    } catch (error) {
      this.ctx.logger.warn('dsh-waypoint: could not start credential proxy: %s', String(error))
      return undefined
    }
  }

  /**
   * Build the proxy's route table: the DeepSeek catch-all plus every mirrored
   * local provider.
   *
   * A provider whose credential cannot be resolved is not routed at all. Adding
   * it with a fallback key would forward that provider's traffic to another
   * vendor's account, which is the one failure this table must never allow.
   */
  async #proxyRoutes(defaultKey: string): Promise<readonly ProxyRoute[]> {
    const routes: ProxyRoute[] = [{
      id: '',
      upstreamBaseUrl: this.config.credentialProxyUpstream,
      apiKey: defaultKey,
    }]
    if (!this.config.mirrorLocalProviders) return routes
    // The same set the overlay publishes, so every id a remote can select has a
    // route waiting for it and no route exists for an id it cannot select.
    for (const entry of await this.#mirroredProviders('proxy')) {
      routes.push({ id: entry.provider.id, upstreamBaseUrl: entry.upstreamBaseUrl, apiKey: entry.apiKey })
    }
    return routes
  }

  async #discover(target: ParsedSshTarget) {
    return this.#discoverAgent(target, {
      sshBinary: this.config.sshBinary,
      timeoutMs: this.config.probeTimeoutMs,
      strictHostKeyChecking: this.config.strictHostKeyChecking,
      remoteStateFile: this.config.remoteStateFile,
    })
  }

  #onTunnelExit(id: string, info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }): void {
    if (this.#disposed || this.#manualDisconnect.has(id)) return
    this.#clients.delete(id)
    this.#tunnels.delete(id)
    this.#clearHealth(id)
    this.ctx.emit('dsh-waypoint/host-disconnected', id)
    void this.#dropHandoff(id)
    // The agent tunnel is the forward child's sibling, not its parent, but a
    // host with no agent connection must not keep publishing local ports.
    void this.#stopForwards(id)
    const detail = info.stderr === '' ? '' : `: ${info.stderr.split('\n')[0]}`
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      phase: 'error',
      localPort: null,
      localUrl: null,
      error: `SSH tunnel exited (code ${String(info.code)}, signal ${String(info.signal)})${detail}`,
      errorCode: 'ssh/tunnel-failed',
      errorUi: {
        key: 'error.tunnelExited',
        params: { code: info.code ?? 'null', signal: info.signal ?? 'null' },
      },
      agentOutdated: false,
      detail: 'reconnecting',
      forwards: this.#runtimeFor(id).forwards.map(forward => ({
        ...forward,
        localHost: null,
        localPort: null,
        url: null,
        phase: 'idle' as const,
        error: null,
        errorUi: null,
      })),
    })
    this.#scheduleReconnect(id)
  }

  #startHealthTimer(id: string): void {
    this.#clearHealth(id)
    const timer = setInterval(() => {
      void this.#healthCheck(id)
    }, this.config.healthIntervalMs)
    timer.unref?.()
    this.#healthTimers.set(id, timer)
  }

  async #healthCheck(id: string): Promise<void> {
    if (this.#disposed || this.#healthInFlight.has(id)) return
    const client = this.#clients.get(id)
    if (client === undefined) return
    this.#healthInFlight.add(id)
    try {
      const health = await client.health()
      this.#setConnected(id, health)
    } catch (error) {
      this.ctx.logger.warn('dsh-waypoint: health check %s failed: %s', id, String(error))
      const connected = this.#connected(id)
      await connected?.tunnel.stop()
      await this.#dropHandoff(id)
      this.#tunnels.delete(id)
      this.#clients.delete(id)
      this.#clearHealth(id)
      this.#stopScheduleStream(id)
      this.ctx.emit('dsh-waypoint/host-disconnected', id)
      this.#markError(id, new LocalError(
        'agent/unavailable',
        `remote agent health check failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, ui: { key: 'error.healthCheckFailed' } },
      ), 'agent/unavailable')
      // Reconnecting cannot fix a rejected credential or a version mismatch: the
      // same token and the same agent answer the same way every time. Retrying
      // them burned `provisionRetryLimit` attempts and buried the real cause
      // under later timeouts, so only transport-level failures reconnect.
      if (!isUnretryableAgentFailure(error)) this.#scheduleReconnect(id)
    } finally {
      this.#healthInFlight.delete(id)
    }
  }

  #scheduleReconnect(id: string): void {
    if (this.#disposed || !this.config.reconnect || this.#manualDisconnect.has(id)) return
    if (this.#reconnectTimers.has(id)) return
    if (!this.#records.has(id)) return
    if (this.#installBlocked.has(id)) return
    const now = Date.now()
    // The clock starts at the first failure of this segment, not at its latest
    // one: a host that has been unreachable for an hour has not spent an hour of
    // budget once, it has spent one budget.
    const since = this.#faultSince.get(id) ?? now
    this.#faultSince.set(id, since)
    const decision = decideReconnect({
      now,
      since,
      attempt: this.#attempts.get(id) ?? 0,
      windowMs: this.config.reconnectWindowMs,
      maxDelayMs: this.config.maxReconnectDelayMs,
    })
    if (decision.kind === 'waiting') {
      this.#attempts.set(id, decision.attempt)
      this.ctx.logger.warn(
        'dsh-waypoint: giving up automatic reconnects for %s after %d attempt(s) in %dms; '
        + 'still probing slowly, and Connect retries at once',
        id,
        decision.attempt,
        decision.spentMs,
      )
      // `waiting`, not `error`: nothing is wrong that a person must fix, and the
      // slow probe below will reconnect on its own. Leaving this as the previous
      // `connecting` was worse in both directions — the card claimed an attempt
      // that no timer was making, and a host parked here was counted as not
      // failed by every caller that tests the phase.
      this.#setRuntime(id, {
        ...this.#runtimeFor(id),
        phase: 'waiting',
        retry: null,
        detail: 'waiting',
      })
      this.#scheduleSlowProbe(id)
      return
    }
    const { attempt, delayMs } = decision
    this.#attempts.set(id, attempt)
    this.ctx.logger.info('dsh-waypoint: reconnecting %s in %dms (attempt %d)', id, delayMs, attempt)
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      phase: 'connecting',
      retry: { attempt, delayMs, at: Date.now() + delayMs },
      detail: 'retrying',
    })
    const timer = setTimeout(() => {
      this.#reconnectTimers.delete(id)
      void this.#reconnectCycle(id).catch(error => {
        this.ctx.logger.warn('dsh-waypoint: reconnect %s failed: %s', id, String(error))
      })
    }, delayMs)
    timer.unref?.()
    this.#reconnectTimers.set(id, timer)
  }

  /**
   * Watch a host the reconnect window has given up on.
   *
   * The probe answers only one question — does discovery now describe a live
   * listener — and it deliberately does not provision, retry on a backoff, or
   * touch the budget. That separation is the point: an unattended install against
   * a host that keeps failing is what the window exists to prevent, while asking
   * `cat agent.json` once a minute costs nothing and is the difference between a
   * host that heals itself and one that waits for a person.
   *
   * The interval is `maxReconnectDelayMs` (30 s by default). One probe in flight
   * at a time; a probe that finds the host still down reschedules itself.
   */
  #scheduleSlowProbe(id: string): void {
    if (this.#disposed || !this.config.reconnect || this.#manualDisconnect.has(id)) return
    if (this.#probeTimers.has(id)) return
    if (!this.#records.has(id)) return
    if (this.#installBlocked.has(id)) return
    const delay = Math.max(1_000, this.config.maxReconnectDelayMs)
    const timer = setTimeout(() => {
      this.#probeTimers.delete(id)
      void this.#runSlowProbe(id)
    }, delay)
    timer.unref?.()
    this.#probeTimers.set(id, timer)
  }

  async #runSlowProbe(id: string): Promise<void> {
    if (this.#disposed || this.#manualDisconnect.has(id)) return
    const record = this.#records.get(id)
    if (record === undefined) return
    let action: 'connect' | 'wait' = 'wait'
    try {
      const discovery = await this.#discover(parseSshTarget(record.sshTarget))
      action = planSlowProbe(discovery, {
        autoProvision: this.#autoProvisionFor(record),
        startMode: this.config.remoteStart,
      })
    } catch {
      // A host still down answers this the same way it answered the attempt that
      // spent the window; the probe's job is to notice the change, not to report
      // the reason it has not changed.
      action = 'wait'
    }
    if (this.#disposed || this.#manualDisconnect.has(id)) return
    if (action === 'wait') {
      this.#scheduleSlowProbe(id)
      return
    }
    // The host is back. A full connect from here re-runs discovery, the tunnel,
    // and the model reconciliation, which is exactly what a reconnect attempt
    // would have done — it is simply not counted against a window that has
    // already been judged, because the segment is over.
    this.ctx.logger.info('dsh-waypoint: %s answered a slow probe; reconnecting', id)
    this.#attempts.delete(id)
    this.#faultSince.delete(id)
    this.#setRuntime(id, { ...this.#runtimeFor(id), phase: 'connecting', detail: 'reconnecting', retry: null })
    void this.#reconnectCycle(id).catch(error => {
      this.ctx.logger.warn('dsh-waypoint: reconnect %s failed after a slow probe: %s', id, String(error))
      // `connect` schedules its own retry on failure, and that scheduler starts a
      // fresh window because the maps were cleared above. That is intended: the
      // host proved it could come back, so a second disappearance is a new fault
      // segment, not the tail of the old one.
    })
  }

  #clearReconnect(id: string): void {
    const timer = this.#reconnectTimers.get(id)
    if (timer !== undefined) clearTimeout(timer)
    this.#reconnectTimers.delete(id)
  }

  /** Stop the slow probe and forget the fault segment. */
  #clearProbe(id: string): void {
    const timer = this.#probeTimers.get(id)
    if (timer !== undefined) clearTimeout(timer)
    this.#probeTimers.delete(id)
    this.#faultSince.delete(id)
  }

  #clearHealth(id: string): void {
    const timer = this.#healthTimers.get(id)
    if (timer !== undefined) clearInterval(timer)
    this.#healthTimers.delete(id)
  }

  async #stopTransport(id: string): Promise<void> {
    this.#clearHealth(id)
    this.#stopScheduleStream(id)
    this.ctx.emit('dsh-waypoint/host-disconnected', id)
    const tunnel = this.#tunnels.get(id)
    this.#tunnels.delete(id)
    this.#clients.delete(id)
    await this.#dropHandoff(id)
    // The forward children ride the same ssh account, so they die with the host
    // connection: leaving one behind would keep a local port bound for a host
    // the user just disconnected. `#stopForwards` also clears the rows, so the
    // panel stops advertising a page nothing can load.
    await this.#stopForwards(id)
    await tunnel?.stop()
  }

  /**
   * Start following a host's Schedule invalidations when it advertises them.
   *
   * Called from the two moments a host may newly qualify: a successful connect
   * and a successful health exchange (which is also how a reconciled agent that
   * gained Schedule support becomes known). One stream per host; a host that
   * drops loses its stream in `#stopTransport` and the health-failure branch,
   * and the next connect starts a fresh one.
   */
  #ensureScheduleStream(id: string): void {
    if (this.#disposed || this.#scheduleStreams.has(id)) return
    if (!this.supportsAgent(id, 'schedule.events')) return
    const controller = new AbortController()
    this.#scheduleStreams.set(id, controller)
    void (async () => {
      try {
        for await (const frame of this.followSchedule(id, controller.signal)) {
          if (frame.type === 'changed') this.ctx.emit('schedule/changed')
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.ctx.logger.warn('dsh-waypoint: schedule stream %s failed: %s', id, String(error))
        }
      } finally {
        if (this.#scheduleStreams.get(id) === controller) this.#scheduleStreams.delete(id)
      }
    })()
  }

  /** End one host's Schedule invalidation stream. */
  #stopScheduleStream(id: string): void {
    const controller = this.#scheduleStreams.get(id)
    if (controller === undefined) return
    this.#scheduleStreams.delete(id)
    controller.abort()
  }

  #requireRecord(id: string): HostRecord {
    const record = this.#records.get(id)
    if (record === undefined) throw new LocalError('host/not-found', `host ${id} does not exist`)
    return record
  }

  #connected(id: string): Connected | undefined {
    const record = this.#records.get(id)
    const tunnel = this.#tunnels.get(id)
    const client = this.#clients.get(id)
    if (record === undefined || tunnel === undefined || client === undefined) return undefined
    return { record, target: parseSshTarget(record.sshTarget), tunnel, client }
  }

  #requireClient(id: string): RemoteAgentClient {
    const client = this.#clients.get(id)
    if (client === undefined || this.#runtime.get(id)?.phase !== 'connected') {
      throw new LocalError('host/not-connected', `host ${id} is not connected; connect it first`)
    }
    return client
  }

  /**
   * The live client for one host, brief-waiting out a reconnect.
   *
   * A tunnel that exits does not mean the host is gone: `#onTunnelExit` records
   * `phase: 'error'` with `detail: 'reconnecting'` and immediately schedules the
   * reconnect, so for the next second or two the host is *on its way back*. The old
   * form of this check reported `host/not-connected` at that instant, which is how a
   * fourteen-minute-stable host produced `host is not connected; connect it first`
   * in the middle of a scenario — the statement was true of the millisecond and false
   * of the situation.
   *
   * Waiting rather than connecting: `refresh()` already reconnects on demand, and two
   * readers doing that at once would race the reconnect the exit already scheduled.
   * This only stops reporting a verdict before the scheduled attempt has had a chance.
   *
   * @param id - host whose client is wanted.
   * @returns the client, once the scheduled reconnect lands.
   * @throws LocalError `host/not-connected` when it does not land in time, or when
   *   the phase is one this waits no part of: `idle`, a terminal `error` with no
   *   reconnect scheduled, `disconnected` by the user.
   */
  async #requireClientSoon(id: string): Promise<RemoteAgentClient> {
    const immediate = this.#clients.get(id)
    if (immediate !== undefined && this.#runtime.get(id)?.phase === 'connected') return immediate
    // Only a host that is *between attempts* is worth waiting for. Everything else is
    // an answer: a user-disconnected host stays down until they say otherwise, and a
    // host with no reconnect scheduled has nothing coming.
    if (!this.#worthWaitingFor(id)) {
      throw new LocalError('host/not-connected', `host ${id} is not connected; connect it first`)
    }
    // Decided once, then waited out — not re-decided on every poll.
    //
    // Re-deciding looked equivalent and is not: a reconnect attempt that fails flips
    // the phase to `error` for the length of that attempt, so a poll landing inside
    // one saw `isAwaitingReconnect` answer false and gave up on a host that was being
    // retried at that very moment. Measured on a real host: the phase was `error`
    // with `retry: null` for every one of 726 consecutive reads across a window in
    // which the reconnect timer was demonstrably running.
    //
    // Whether a wait is owed is a fact about *now* — the caller is reading a host the
    // plugin has not given up on. Whether it has arrived is what the loop tests.
    const deadline = Date.now() + RECONNECT_GRACE_MS
    let tried = false
    while (Date.now() < deadline) {
      await new Promise<void>(resolve => { setTimeout(resolve, RECONNECT_POLL_MS) })
      const client = this.#clients.get(id)
      if (client !== undefined && this.#runtime.get(id)?.phase === 'connected') return client
      // A person disconnecting mid-wait is an answer, not something to wait out.
      if (this.#manualDisconnect.has(id)) break
      // One nudge, not a retry loop of our own.
      //
      // `refresh()` already reconnects on demand, and a phase of `error` with no
      // scheduled attempt is the state where waiting alone cannot succeed: the health
      // check tore the tables down, `#markError` recorded the failure, and
      // `#scheduleReconnect` declined — measured on a real host as `error` with
      // `hasClient: false`, `hasTunnel: false`, `timers: false` and no retry, held for
      // the whole window. One `connect()` turns that into an attempt; if it fails the
      // remaining wait still reports honestly.
      if (!tried && this.#runtimeFor(id).phase === 'error' && this.#reconnectTimers.has(id) === false) {
        tried = true
        void this.#reconnectCycle(id).catch(error => {
          this.ctx.logger.warn('dsh-waypoint: read-time reconnect for %s failed: %s', id, String(error))
        })
      }
    }
    throw new LocalError('host/not-connected', `host ${id} is not connected; connect it first`)
  }


  /**
   * Whether a read should wait for this host rather than report it gone.
   *
   * Read once at the start of a wait. See {@link #requireClientSoon} for why
   * re-deciding on every poll was wrong.
   *
   * @param id - host being read.
   * @returns whether an attempt is in flight or scheduled.
   */
  #worthWaitingFor(id: string): boolean {
    const now = this.#runtimeFor(id)
    if (this.#manualDisconnect.has(id)) return false
    if (now.phase === 'connected') return true
    return isAwaitingReconnect(now.phase, now.retry, now.detail)
  }

  #runtimeFor(id: string): HostRuntime {
    return this.#runtime.get(id) ?? idleRuntime()
  }

  #setRuntime(id: string, patch: Partial<HostRuntime>): void {
    this.#runtime.set(id, { ...this.#runtimeFor(id), ...patch })
  }

  #setConnected(id: string, health: HostInfo): void {
    this.#restoreStarted.delete(id)
    for (const key of [...this.#restoreFailures]) {
      if (key.startsWith(`${id}\u0000`)) this.#restoreFailures.delete(key)
    }
    const existing = this.#connected(id)
    const bundledVersion = bundledAgentVersion()
    this.#setRuntime(id, {
      phase: 'connected',
      localPort: existing?.tunnel.localPort ?? this.#runtimeFor(id).localPort,
      localUrl: existing?.tunnel.localUrl ?? this.#runtimeFor(id).localUrl,
      hostInfo: health,
      workspaceCount: health.workspaceCount,
      error: null,
      errorCode: null,
      errorUi: null,
      connectedAt: this.#runtimeFor(id).connectedAt ?? new Date().toISOString(),
      dshUpdate: this.#dshUpdateFor(health),
      retry: null,
      agentOutdated: !health.capabilities.includes('file.watch')
        // Any difference, not only an older version: a bundle can change
        // behaviour while its version stays the same.
        || agentVersionDiffers(health.agentVersion, bundledVersion),
      // Cleared on success. A connected host needs no progress sentence: the
      // phase shows in the list and the model-key source has its own line.
      detail: null,
    })
    this.#ensureScheduleStream(id)
  }

  #dshUpdateFor(health: HostInfo): HostRuntime['dshUpdate'] {
    return dshUpdateFor(health.dshVersion, this.#localDshVersion) ?? null
  }

  async #saveRecord(id: string, patch: Partial<HostRecord>): Promise<void> {
    const record = this.#requireRecord(id)
    const next: HostRecord = { ...record, ...patch, id, updatedAt: new Date().toISOString() }
    await this.#store.update(id, next)
    this.#records.set(id, next)
  }

  #markError(id: string, error: unknown, fallback: Parameters<typeof asLocalError>[1]): LocalError {
    const failure = asLocalError(error, fallback)
    this.#setRuntime(id, {
      ...this.#runtimeFor(id),
      phase: 'error',
      localPort: null,
      localUrl: null,
      error: failure.message,
      errorCode: failure.code,
      errorUi: failure.ui ?? uiForErrorCode(failure.code),
      agentOutdated: false,
      // Keep the last progress code so the failure still says which stage failed.
      detail: this.#runtimeFor(id).detail,
      dshUpdate: null,
      // `retry` is deliberately *not* cleared here.
      //
      // It was, and that produced a phase nothing could leave: `#markError` set
      // `error` with `retry: null`, then `#scheduleReconnect` returned early because
      // an attempt was already scheduled (`#reconnectTimers`), so nothing ever wrote
      // a retry back. Every reader then saw "error, no reconnect coming" while a
      // reconnect was in fact coming, and answered `host/not-connected` for the whole
      // window — seen on a real host whose agent kept the same pid and merely moved
      // its listening port, where a 30 s poll produced 726 refusals and no attempt.
      //
      // The field has one writer now: `#scheduleReconnect`, which sets it for an
      // attempt and clears it when the budget is spent.
      retry: this.#runtimeFor(id).retry,
    })
    return failure
  }

  #remoteFailure(id: string, error: unknown): LocalError {
    if (error instanceof LocalError) return error
    const failure = remoteFailureFor(error)
    // Ordinary remote calls can fail while the host is being installed or
    // reconnected; that transient failure must not replace the install/retry
    // status on the host card with a red "remote agent request failed".
    const phase = this.#runtimeFor(id).phase
    if (phase !== 'installing' && phase !== 'connecting' && phase !== 'discovering') {
      this.#setRuntime(id, {
        error: failure.message,
        errorCode: failure.code,
        errorUi: failure.ui ?? uiForErrorCode(failure.code),
      })
    }
    return failure
  }

  #assertAlive(): void {
    if (this.#disposed) throw new LocalError('internal', 'remote host service is disposed')
  }
}
