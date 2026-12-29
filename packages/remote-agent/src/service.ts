/**
 * Remote-agent service: projection and auxiliary services over one DSH host.
 *
 * Route handling, SSE framing and body parsing live in `http.ts`; this module
 * owns the state those routes read and writes it back through the Host's own
 * services. In file order it covers:
 *
 * - identity and capabilities (`hostInfo`), including the conditional ones that
 *   describe services a profile may not compose;
 * - workspaces and Sessions (`listWorkspaces` … `renameSession`);
 * - prompts and forwarded attachments (`promptSession`, `#admitForwardedFile`,
 *   `readAttachment`);
 * - approvals (`approvalRequests` … `answerApproval`) and questions
 *   (`questionRequests` … `askQuestion`) — both are one-shot events that must
 *   be replayed to a reconnecting bridge; the question half and its expiry
 *   tombstones live in `questions.ts`;
 * - goals, Team mode and jobs, forwarded to the services that own them;
 * - snapshots and event streams (`snapshotSession`, `followSession`);
 * - the model catalog and its default selection (`modelCatalog`,
 *   `catalogDefaultSelection`).
 *
 * Remote file access lives in `files.ts` and PTY terminals in `terminal.ts`; this
 * class supplies the `ctx` seams they need, so those modules stay testable
 * without a Host.
 *
 * Two names share a word and nothing else: `catalog` is the command/skill
 * catalog this Host serves (`session.catalog`, `session.command`), while
 * `catalogDefaultSelection` and `modelCatalog` are model routing.
 *
 * @module dsh-waypoint-agent/service
 */

import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type {
  AskUserQuestionAnswer,
  AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
// The `Events` augmentation for `user-questions/request` lives in this subpath,
// not in the package entry: the entry only `import type`s it, so a package-level
// import leaves `keyof Events` without the name and `ctx.on` rejects it. The
// approval seam reads the same way through `dsh-user-approval/types`.
//
// Both imports are type-only on purpose. The seam package is a peer the host
// profile supplies, so a value import here would crash on a host that has the
// tool while this plugin loads, instead of the capability check doing its job.
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { EnvironmentId, EnvironmentStore, Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { EnvironmentResourcesInvalidError, EnvironmentUnknownError } from '@deepseek-ai/dsh-workspace'
import {
  MAX_ATTACHMENT_READ_BYTES,
  PROTOCOL_VERSION,
  RemoteProtocolError,
  type AcceptedPreset,
  type AcceptedResult,
  type RemoteApprovalRequest,
  type RemoteAssistantFrame,
  type CreateSessionRequest,
  type CreateSessionResult,
  type CreateWorkspaceRequest,
  type DeleteWorkspaceResult,
  type ForkSessionRequest,
  type ForkSessionResult,
  type HostInfo,
  type ListSessionsResult,
  type WorkspaceSessionsResult,
  type ModelCatalogResult,
  type PromptSessionRequest,
  type RemoteModel,
  type RemoteModelFailure,
  type RemoteModelGroup,
  type RemoteModelReasoning,
  type RemoteQuestionOutcome,
  type RemoteQuestionRequest,
  type RenameSessionResult,
  type RenameWorkspaceRequest,
  type RenameWorkspaceResult,
  type SelectModelRequest,
  type ListWorkspacesResult,
  type RemoteSessionSummary,
  type RemoteWorkspaceSession,
  type RemoteWorkspace,
  type RemoteEnvironment,
  type RemoteEnvironmentCheckRequest,
  type RemoteEnvironmentCheckResult,
  type RemoteEnvironmentUpdateRequest,
  type RemoteEnvironmentValue,
  type RemoteWorkspaceEnvironment,
  type SessionSnapshot,
  type SessionStreamFrame,
  type StartSubagentRequest,
  type StartSubagentResult,
  type SubagentInterruptReceipt,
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
  type AttachmentReadRequest,
  type AttachmentReadResult,
  type RemoteGoalRef,
  type RemoteGoalRequest,
  type RemoteGoalResult,
  type RemoteQueueMutationRequest,
  type RemoteQueueMutationResult,
  type RemoteSessionPending,
  type RemoteTeamModeRequest,
  type RemoteTeamModeResult,
  type RemoteWorkingDirectoryResult,
  type RemoteJobFollowFrame,
  type RemoteJobListFrame,
  type RemoteSessionEventPage,
  type RemoteSessionProjectionsValue,
  type RemoteSessionReferenceCandidatesResult,
  type RemoteTimelineEditResult,
} from '@dsh-waypoint/protocol'
import { isLoopbackAddress } from './auth.ts'
import { prepareWorkspacePath } from './workspace-path.ts'
import {
  SubagentReceiptCapacityError,
  SubagentReceipts,
  type ForwardedSubagentActivation,
} from './subagent-receipts.ts'
import {
  resolveConfig,
  resolveDshHome,
  type Config,
  type ResolvedConfig,
} from './config.ts'
import {
  contextService,
  type ForwardedAttachmentAdmission,
  type ForwardedAttachmentStore,
  type ForwardedFileUploads,
  type ForwardedGoalService,
  type ForwardedJobController,
  type ForwardedMessageFeedback,
  type ForwardedPlanModeService,
  type ForwardedSessionFeedback,
  type ForwardedSessionProjections,
  type ForwardedSessionReferenceResolver,
  type ForwardedSubagentControl,
  type ForwardedTeamService,
  type ForwardedTimelineService,
  type ForwardedWorkingDirectoryService,
} from './forwarded.ts'
import { scheduleService } from './schedule.ts'
import {
  projectSession,
  projectWorkspaces,
  toWireEvent,
  type SessionHeaderLike,
  type WorkspaceLike,
} from './projection.ts'
import {
  describeLiveSquatter,
  openState,
  pendingState,
  withListener,
  writeState,
  type AgentState,
  type PendingState,
} from './state.ts'
import { AsyncQueue } from './queue.ts'
import { QuestionBridge } from './questions.ts'
import { ApprovalBridge } from './approvals.ts'
import { HeartbeatTicker } from './heartbeat.ts'
import { followLiveSession } from './stream.ts'
import { AGENT_VERSION, resolveDshVersion } from './version.ts'
import { NativeTerminalBridge, resolveLoginShell } from './terminal.ts'
import { NativeForgeBridge } from './forge.ts'
import { NativeWorktreeUiBridge } from './worktree.ts'
import { ManagedBundleEnsurer, forgeReadiness, timelineReadiness } from './bundles.ts'
import { RemoteCatalogService } from './catalog.ts'
import { sessionReferenceCandidates } from './session-references.ts'

/** One page size used when a backend cannot report its event count. */
const COLD_SCAN_PAGE = 500

/** Safety ceiling while scanning a cold log without event-count metadata. */
const COLD_SCAN_LIMIT = 100_000

/**
 * Fixed-capacity ring retaining the newest `capacity` items in insertion order.
 *
 * The cold-log scan used to spread and reslice its retained tail on every page,
 * copying up to `maxSnapshotEvents` entries per page. This keeps the same last-N
 * semantics with O(1) per written event and O(capacity) memory.
 */
class TailBuffer<T> {
  readonly #capacity: number
  readonly #items: Array<T | undefined>
  #start = 0
  #size = 0

  constructor(capacity: number) {
    this.#capacity = capacity
    this.#items = new Array<T | undefined>(capacity)
  }

  push(item: T): void {
    if (this.#capacity <= 0) return
    if (this.#size < this.#capacity) {
      this.#items[(this.#start + this.#size) % this.#capacity] = item
      this.#size += 1
      return
    }
    this.#items[this.#start] = item
    this.#start = (this.#start + 1) % this.#capacity
  }

  toArray(): T[] {
    const ordered: T[] = []
    for (let index = 0; index < this.#size; index += 1) {
      ordered.push(this.#items[(this.#start + index) % this.#capacity] as T)
    }
    return ordered
  }
}

/**
 * Whether a pid is running, and what the kernel says it is.
 *
 * `/proc/<pid>/comm` rather than `ps`: it needs no binary on the host and cannot
 * be missing in a minimal container, which is exactly where a second `dsh web`
 * most often gets started by hand. A host without a readable `/proc` (a
 * non-Linux remote) answers `command: ''`, which the caller treats as "cannot
 * judge" rather than as evidence either way.
 *
 * @param pid - the pid a state file names.
 * @returns liveness, and the command name when the kernel could supply one.
 */
function inspectProcess(pid: number): { readonly alive: boolean, readonly command: string } {
  try {
    // `process.kill(pid, 0)` is the portable liveness test: signal 0 performs the
    // permission and existence checks without delivering anything.
    process.kill(pid, 0)
  } catch (error) {
    // EPERM means it exists and belongs to somebody else, which still counts as
    // alive: another account's `dsh web` on this DSH_HOME is the collision too.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return { alive: false, command: '' }
  }
  try {
    return { alive: true, command: readFileSync(`/proc/${String(pid)}/comm`, 'utf8').trim() }
  } catch {
    return { alive: true, command: '' }
  }
}

/**
 * Whether a Session-resolution failure means the Session does not exist.
 *
 * `resolveAgent` answers a `RemoteError` whose `code` distinguishes "no such
 * Session" from "this Session cannot be owned here"; reporting the first as
 * `session/not-live` would tell the user to wait for something that is never
 * coming.
 * @param failure - the `error` half of a resolution result.
 * @returns whether the Session itself is missing.
 */
function isSessionNotFound(failure: unknown): boolean {
  return typeof failure === 'object' && failure !== null
    && (failure as { code?: unknown }).code === 'session/not-found'
}

/** One failure's message, without trusting it to be an Error. */
function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message
  if (typeof value === 'object' && value !== null) {
    const message = (value as { message?: unknown }).message
    if (typeof message === 'string' && message !== '') return message
  }
  return String(value)
}

/**
 * Accept one candidate launch URL only when it really authenticates a browser.
 *
 * The `token` parameter is what replaces the sign-in page, so a candidate without
 * exactly one non-empty value is not a credential and must not be handed to the
 * user as one. The origin check keeps a URL minted for some other authority out
 * of a tunnel that would render it at the wrong one.
 *
 * @param candidate - a URL an entry supplied.
 * @param origin - this listener's origin, which the tunnel fronts.
 * @returns the parsed URL, or `undefined` when it carries no usable token.
 */
export function launchTokenUrl(candidate: string, origin: string): URL | undefined {
  let url: URL
  let root: URL
  try {
    url = new URL(candidate)
    root = new URL(origin)
  } catch {
    return undefined
  }
  if (url.origin !== root.origin || url.pathname !== root.pathname) return undefined
  if (url.searchParams.getAll('token').length !== 1) return undefined
  return url.searchParams.get('token') === '' ? undefined : url
}

/**
 * Ask every plugin on this host for its browser entry URLs and return the
 * launch-token URL of DSH's own Web UI, when one was published.
 *
 * A separate function rather than a private method so the real Cordis event
 * dispatch — listener filtering by the `webServer` subject — can be exercised
 * without constructing the whole agent service.
 *
 * @param ctx - the agent's Cordis context.
 * @param origin - the listener origin the tunnel fronts.
 * @returns the published URL, or undefined when no plugin contributed one.
 */
export function publishedEntryUrl(ctx: Context, origin: string): URL | undefined {
  const entries: WebEntryUrl[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries)
  for (const entry of entries) {
    const candidate = launchTokenUrl(entry.url, origin)
    if (candidate !== undefined) return candidate
  }
  return undefined
}


/** Selection advertised when the host lists no model at all. */
export const FALLBACK_CATALOG_DEFAULT = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

/**
 * The selection a catalog should advertise as its default.
 *
 * Only a route this host actually lists may be advertised. `agentDefaultModel`
 * is composed independently of the `llm-pi-ai.providers` map, so a profile
 * written on another machine can name a provider id this host does not define —
 * a provider overlay that mints a different UUID per machine leaves the default
 * pointing at the other machine's route. Reporting that id is not harmless:
 * every consumer compares the advertised default against the groups, so an
 * unroutable default reads as "no model is selected", and the client has to
 * repair it on every refresh.
 *
 * Three tiers, most specific first:
 *
 * 1. the named route still serves the named model — take it verbatim;
 * 2. the route is gone but the model is not — keep the model and move it to a
 *    route that serves it, because the *model* is what the user chose and a
 *    per-machine UUID is not something a profile can keep in step;
 * 3. nothing survives — take the first listed row, or the shared fallback.
 *
 * @param groups - the groups this host can actually route to.
 * @param current - the deployment default, when the profile named one.
 * @returns a selection one of `groups` owns, when there is one.
 */
export function catalogDefaultSelection(
  groups: readonly RemoteModelGroup[],
  current: { provider?: unknown; model?: unknown } | undefined,
): { provider: string; model: string } {
  if (typeof current?.provider === 'string' && typeof current.model === 'string') {
    const group = groups.find(item => item.id === current.provider)
    if (group !== undefined && group.models.some(model => model.id === current.model)) {
      return { provider: current.provider, model: current.model }
    }
    // Tier 2: the model outlived the route that named it.
    const elsewhere = groups.find(item => item.models.some(model => model.id === current.model))
    if (elsewhere !== undefined) return { provider: elsewhere.id, model: current.model }
  }
  const first = groups[0]
  const model = first?.models[0]
  if (first !== undefined && model !== undefined) return { provider: first.id, model: model.id }
  return { ...FALLBACK_CATALOG_DEFAULT }
}

/** Service returned by the plugin and consumed by the HTTP adapter. */
export class RemoteAgentService {
  readonly ctx: Context
  readonly config: ResolvedConfig
  readonly token: string
  readonly startedAt: string
  readonly dshVersion: string
  /**
   * Proxy of this host's native DSH terminal controller.
   *
   * PTYs, screen buffers, acknowledgements and retention belong to DSH itself;
   * the bridge only forwards requests and keeps each attachment's ordered
   * uplink queue.
   */
  readonly terminals: NativeTerminalBridge
  /** Proxy of this Host's native Forge panel; worktree state stays native. */
  readonly forge: NativeForgeBridge
  /** Proxy of this Host's native worktree UI controller (rc.1 `worktreeUi`). */
  readonly worktreeUi: NativeWorktreeUiBridge
  /** Reconciles managed official optional bundles through the native manager. */
  readonly bundles: ManagedBundleEnsurer
  /**
   * Remote-side catalog and command execution.
   *
   * Constructed with this service's own file admission so a command attachment
   * and a prompt attachment take the identical route onto the host: both arrive
   * as bytes because a staged receipt cannot cross machines.
   */
  readonly catalog: RemoteCatalogService

  #state: AgentState | undefined
  /** Identity fields every state write carries; completed by the bound port. */
  readonly #baseState: PendingState
  /** One interval shared by every Session follower on this service. */
  readonly #heartbeat: HeartbeatTicker
  /** Pending approvals, attached streams and their race with the remote UI. */
  readonly #approvals: ApprovalBridge
  /**
   * Questions waiting for the local bridge, replayed on reconnect.
   *
   * Keyed by the wire id, exactly like `#pendingApprovals`: the local side
   * de-duplicates by that id, so a reconnect must replay the *same* id rather
   * than mint a new one.
   */
  /** Pending and expired questions, plus the streams that can answer them. */
  readonly #questions: QuestionBridge

  /**
   * Activation handles this host started.
   *
   * A start's `result` and `dispose` belong to the object the runtime returned, and
   * nothing rebuilds them from a Session id afterwards — so the handle stays here,
   * bounded, for as long as this process lives.
   */
  readonly #subagentReceipts = new SubagentReceipts()

  private constructor(
    ctx: Context,
    config: ResolvedConfig,
    token: string,
    startedAt: string,
    dshVersion: string,
  ) {
    this.#heartbeat = new HeartbeatTicker(config.heartbeatMs)
    this.#approvals = new ApprovalBridge(config.approvalTimeoutMs, {
      log: (message, ...args) => {
        this.ctx.logger.debug(`dsh-waypoint-agent: ${message}`, ...args)
      },
    })
    this.#questions = new QuestionBridge(config.questionTimeoutMs, {
      log: (message, ...args) => {
        this.ctx.logger.debug(`dsh-waypoint-agent: ${message}`, ...args)
      },
    })
    this.ctx = ctx
    this.config = config
    this.token = token
    this.startedAt = startedAt
    this.dshVersion = dshVersion
    this.#baseState = pendingState({
      token,
      pid: process.pid,
      startedAt,
      agentVersion: AGENT_VERSION,
      dshVersion,
    })
    this.terminals = new NativeTerminalBridge(ctx, sessionId => resolveLiveAgent(ctx, sessionId))
    this.forge = new NativeForgeBridge(ctx)
    this.worktreeUi = new NativeWorktreeUiBridge(ctx)
    this.bundles = new ManagedBundleEnsurer(ctx, config, {
      forge: () => this.forge.available() && forgeReadiness(ctx),
      timeline: () => timelineReadiness(ctx),
    }, ctx.logger)
    this.catalog = new RemoteCatalogService(ctx, (sessionId, data, name) =>
      this.#admitForwardedFile(sessionId, data, name), sessionId => resolveLiveAgent(ctx, sessionId))
  }

  /** Open or mint the token, refuse a second live owner, then bind and write state. */
  static async create(ctx: Context, config: Config = {}): Promise<RemoteAgentService> {
    const resolved = resolveConfig(config)
    const dshVersion = resolveDshVersion()
    const opened = await openState(resolved.stateFile, resolved.token)
    // Refuse to be the second process on this DSH_HOME. Two `dsh web` sharing one
    // `agent.json` overwrite each other's port, and discovery then reports a
    // listener whose owner has already exited — the failure that made this
    // repository's first acceptance host look like it was dropping at random.
    // The local plugin cannot see the collision from its side, and the first
    // process is not the one that broke it, so this startup is the only place
    // that can say no.
    //
    // A state file whose owner has died, or whose pid the kernel has recycled,
    // describes nobody: refusing there would wedge a host over a stale record.
    const squatter = opened.existing === undefined
      ? undefined
      : describeLiveSquatter(opened.existing, inspectProcess)
    if (squatter !== undefined) {
      ctx.logger.error('dsh-waypoint-agent: refusing to start — %s', squatter)
      throw new Error(`dsh-waypoint-agent: ${squatter}`)
    }
    const service = new RemoteAgentService(ctx, resolved, opened.token, new Date().toISOString(), dshVersion)
    service.#bindApprovals()
    service.#bindQuestions()
    await service.#bindListener()
    ctx.logger.info(
      'dsh-waypoint-agent: listening on %s (state: %s)',
      service.#state?.url ?? 'unknown',
      resolved.stateFile,
    )
    return service
  }

  /** Absolute path of the discovery/state file. */
  get stateFile(): string {
    return this.config.stateFile
  }

  /** Current state snapshot (tests and diagnostics). */
  get state(): AgentState {
    if (this.#state === undefined) {
      throw new Error('dsh-waypoint-agent: state is not bound yet')
    }
    return this.#state
  }

  /** Whether a peer address is admitted by this composition. */
  admitsPeer(address: string | undefined): boolean {
    return !this.config.loopbackOnly || isLoopbackAddress(address)
  }

  /**
   * Host identity and capability document.
   *
   * Most entries are unconditional: this build serves the route or it does not.
   * Three groups are conditional because they describe services the *profile*
   * composes — forwarded attachments, the command catalog, and the four
   * session-scoped writers (goals, jobs, Team, working directory). Each is
   * advertised only when the service exists: claiming one this Host cannot serve
   * turns a missing plugin into a failure the user meets *after* committing to an
   * action, while a client that can read the capability can refuse it. `session.fork`
   * joins them for a narrower reason: the route
   * is always here, but the cut is this Host's own controller method, and a
   * composition without it must not invite a fork the mirror would then fail.
   *
   * `file.references` is advertised from this build's route table rather than
   * probed: whether a profile mounts `dsh-file-reference` is a property of the
   * profile, and asking per query would cost a round trip on every keystroke. A
   * host without a provider therefore looks exactly like a host whose project is
   * empty — the accepted cost of not probing (see the design document's
   * tradeoffs). A mirrored Session whose reference query fails receives that
   * failure; it is not replaced with a local list.
   *
   * The rest are separated for a smaller reason: a client that can read a missing
   * capability refuses the action rather than falling back to local behaviour.
   * That is why the archive set is advertised beside `GET /sessions` (a
   * mirror that cannot tell an archived Session from a deleted one sends a
   * prompt the host rejects with nothing the user can act on), and why
   * `session.rename` and the three workspace registration verbs stand alone.
   */
  hostInfo(hostId: string): HostInfo {
    return {
      hostId,
      hostname: hostname(),
      platform: process.platform,
      arch: process.arch,
      dshVersion: this.dshVersion,
      agentVersion: AGENT_VERSION,
      home: resolveDshHome(),
      loginShell: resolveLoginShell(),
      startedAt: this.startedAt,
      protocolVersion: PROTOCOL_VERSION,
      capabilities: [
        'health',
        'host.info',
        'workspace.list',
        'workspace.create',
        'workspace.rename',
        'workspace.delete',
        // The rc.1 environment routes below `/workspaces` read and write the
        // Host's own environment store; the routes exist in this build.
        'workspace.environment',
        'session.list',
        'session.snapshot',
        // Reading an explicit page beside the newest snapshot: the snapshot is
        // bounded by one reply, so a deeper client window needs pages.
        'session.event-page',
        'session.follow',
        'session.create',
        // Conditional like the four session-scoped writers: the route exists in
        // this build, but the cut is performed by the Host's own controller, so a
        // profile whose controller cannot fork must not advertise a capability
        // the mirror would then trust.
        ...this.#canFork() ? ['session.fork' as const] : [],
        // Same argument as the fork above: the route is always here, but the
        // child is started by this profile's own `subagents` service, so a host
        // that composes none must not invite a start the mirror would trust.
        ...this.#canStartSubagent()
          ? ['subagent.start' as const, 'subagent.control' as const, 'subagent.receipt-lifecycle' as const]
          : [],
        ...typeof (this.ctx.get('subagents') as { selectModelByUser?: unknown } | undefined)?.selectModelByUser === 'function'
          ? ['subagent.model-selection' as const]
          : [],
        // Separate from `subagent.start` because it is a separate fact: a start
        // still works without it and only a file in that start does not. A client
        // that cannot see it must refuse the file before sending, exactly as
        // `session.file-attachment` makes the prompt route refuse one.
        ...this.#canStartSubagent() && this.#fileUploadsService() !== undefined
          ? ['subagent.files' as const]
          : [],
        // Its own capability because image admission is a separate fact: an
        // image goes through `attachments.admitPromptContent` and arrives as a
        // normalized reference, while a file goes through `fileUploads`. A
        // host can compose one without the other, and an older agent has the
        // start route and refuses the image inside it.
        ...this.#canStartSubagent() && this.#attachmentAdmission() !== undefined
          ? ['subagent.images' as const]
          : [],
        // Child control is two verbs over the host's own process state: a
        // continuation prompt targets the child's live inbox, and an interrupt
        // cancels the child's live turn. Each is advertised only when its method
        // exists, because a release can expose one without the other.
        ...typeof this.#subagentControl()?.prompt === 'function' ? ['subagent.prompt' as const] : [],
        // A continuation prompt admits files through the same staging path the
        // start route uses, and DSH's `subagents.prompt` needs the attachment
        // store to pass the durable reference through. Its own capability
        // because an older agent advertises `subagent.files` for starts and
        // still refuses a file on a continuation.
        ...typeof this.#subagentControl()?.prompt === 'function'
          && this.#fileUploadsService() !== undefined
          && this.#attachmentAdmission() !== undefined
          ? ['subagent.prompt-files' as const]
          : [],
        ...typeof this.#subagentControl()?.interruptByUser === 'function' ? ['subagent.interrupt' as const] : [],
        // Feedback writes append to the Session log the host owns. Advertised
        // only when the service composes the write, so a client refuses before
        // sending instead of learning about a missing service from a 500.
        ...this.#messageFeedbackService() === undefined ? [] : ['session.message-feedback' as const],
        ...this.#sessionFeedbackService() === undefined ? [] : ['session.feedback' as const],
        ...this.#canSetApprovalPolicy() ? ['session.approval' as const] : [],
        'session.prompt',
        // Unconditional: the route is always here, and so is the field this
        // promises to honour. A caller that cannot see it would send a prompt
        // whose echo it can never settle, which is worse than a refusal.
        'session.prompt-identity',
        'session.cancel',
        'session.archive',
        'session.unarchive',
        'session.archive-list',
        'session.workspace-sessions',
        'session.rename',
        'session.preset',
        'approval.follow',
        'approval.answer',
        'question.follow',
        'question.answer',
        'web.url',
        'file.stat',
        'file.list',
        'file.read',
        'file.bytes',
        'file.watch',
        'file.search',
        'file.references',
        'directory.list',
        'git.exec',
        'workspace.changes',
        // Only a profile that composes an LLM registry can answer a catalog;
        // advertising it unconditionally would make the client accept an empty
        // answer instead of refusing the missing service.
        ...this.ctx.get('llm') === undefined ? [] : ['llm.catalog' as const],
        // Advertised only when this host composes the three native services the
        // terminal bridge forwards to. The old `terminal` capability named the
        // retired self-managed PTY surface and is deliberately not advertised.
        ...this.terminals.available() ? ['terminal.native' as const] : [],
        // The native panel, gateway and owner peer must all exist in this
        // process. Whether a worktree is editable remains the panel's answer.
        ...this.forge.available() ? ['forge.panel' as const] : [],
        // The rc.1 worktree UI controller, gateway and owner peer must all exist.
        ...this.worktreeUi.available() ? ['session.worktree' as const] : [],
        // Understanding the generic managed-bundle ensure route is a protocol
        // capability; whether the native plugin manager is present is answered by
        // that route's own manager-unavailable result.
        'bundles.ensure' as const,
        ...this.#fileUploadsService() === undefined ? [] : ['session.file-attachment' as const],
        ...this.#attachmentStore() === undefined ? [] : ['attachment.read' as const],
        // Execution is advertised separately from the catalog because a client
        // can use a menu whose commands it cannot run; a forwarded line it cannot
        // run is a dead end.
        ...this.catalog.available ? ['session.catalog' as const] : [],
        ...this.catalog.available ? ['session.catalog-events' as const] : [],
        ...this.catalog.available ? ['session.command' as const] : [],
        ...this.#goalsService() === undefined ? [] : ['session.goals' as const],
        // The read half of the same route, advertised separately because each
        // verb can be composed without the other. Reconciliation must say it
        // could not reach an authority rather than guess from the projection.
        ...this.#goalsService() === undefined ? [] : ['session.goal-read' as const],
        // Live activation edges are process-local; the same goal service exposes
        // them as a Host event on rc5, so a client can update GoalBar between reads.
        ...this.#goalsService() === undefined ? [] : ['session.goal-events' as const],
        ...this.#jobController() === undefined ? [] : ['session.jobs' as const],
        // Separate from `session.jobs`: `list`/`follow` need only the roster, while
        // a kill needs the method that owns the child. A host whose controller has
        // a roster but no `kill` must not advertise stopping jobs it cannot stop.
        ...typeof this.#jobController()?.kill === 'function' ? ['session.job-kill' as const] : [],
        ...this.#teamService() === undefined ? [] : ['session.team' as const],
        ...this.#workingDirectoryService() === undefined ? [] : ['session.working-directory' as const],
        // Only a profile that composes the optional Timeline service with a
        // callable `edit` can land an edit on the remote Timeline. An agent
        // without it refuses the edit instead of writing the local mirror.
        ...this.#timelineService() === undefined ? [] : ['session.timeline' as const],
        // Projection reads are the remote Host's `sessionController.projections`:
        // the route is always here, but a controller release without the passive
        // read must not be advertised as able to answer it.
        ...typeof this.#sessionProjections()?.projections === 'function' ? ['session.projections' as const] : [],
        // `@` session mention candidates come from the optional
        // `sessionReferenceResolver`. A profile without it does not advertise the
        // read; the route itself still answers an empty list.
        ...this.#referenceResolver() === undefined ? [] : ['session.references' as const],
        // A host that composes no Schedule registry cannot answer for one, and
        // the manager must not offer a manager tab that only fails on use.
        ...scheduleService(this.ctx) === undefined ? [] : ['schedule.manage' as const],
        // Separate from management: a host can store tasks and have no change
        // stream, and a client that expects invalidation must know that.
        ...scheduleService(this.ctx) === undefined ? [] : ['schedule.events' as const],
        // Conditional: the queue is this host's inbox, and editing it needs the
        // controller that owns it. A profile without one must not invite a write.
        ...this.ctx.get('sessionController') === undefined ? [] : ['session.queue' as const],
        // Unconditional: the queue half of a pending read is the Agent loop's own
        // inbox, which every profile that can run a Session composes. The plan half
        // degrades to `{ active: false }` rather than withholding the route, because
        // a mirror without a queue would be worse than a mirror without a plan.
        'session.pending',
        // Unconditional beside `session.pending`: the snapshot route accepts
        // `includePending=1` in this build and returns pending input when that
        // best-effort read succeeds. Absence in a snapshot still means "not read
        // or unavailable", never an empty queue.
        'session.snapshot-pending',
      ],
      workspaceCount: this.ctx.workspaceRegistry.list().length,
      modelBaseUrl: process.env.DEEPSEEK_BASE_URL ?? null,
      modelKeyConfigured: Boolean(process.env.DEEPSEEK_API_KEY),
      modelKeyFingerprint: process.env.DEEPSEEK_API_KEY === undefined || process.env.DEEPSEEK_API_KEY === ''
        ? null
        : createHash('sha256').update(process.env.DEEPSEEK_API_KEY).digest('hex'),
      modelRouteIds: this.#modelRouteIds(),
    }
  }

  /** Whether this Host's Session controller can cut a fork. */
  #canFork(): boolean {
    const controller = this.ctx.get('sessionController') as { fork?: unknown } | undefined
    return typeof controller?.fork === 'function'
  }

  /**
   * Whether this host can start a subagent for a Session.
   *
   * Both halves are required: the service, and the method on it. A profile can
   * compose `dsh-subagent` from a release whose runtime has no activation API,
   * and advertising the capability then would turn a missing plugin into a
   * failure the user meets *after* committing to a handoff.
   */
  #canStartSubagent(): boolean {
    const subagents = this.ctx.get('subagents') as { startActivation?: unknown } | undefined
    return typeof subagents?.startActivation === 'function'
  }

  /**
   * The subagent control methods, when this profile's `subagents` service has
   * them. A profile may compose a runtime that can prompt and interrupt but not
   * start, or the reverse, so the two control methods are checked by their own
   * presence rather than folded into {@link #canStartSubagent}.
   */
  #subagentControl(): ForwardedSubagentControl | undefined {
    const subagents = this.ctx.get('subagents') as ForwardedSubagentControl | undefined
    if (subagents === undefined) return undefined
    return typeof subagents.prompt === 'function' || typeof subagents.interruptByUser === 'function'
      ? subagents
      : undefined
  }

  /** The Host's per-message feedback service, when this profile composes it. */
  #messageFeedbackService(): ForwardedMessageFeedback | undefined {
    const feedback = contextService<ForwardedMessageFeedback>(this.ctx, 'messageFeedback')
    return feedback !== undefined && typeof feedback.put === 'function' && typeof feedback.delete === 'function'
      ? feedback
      : undefined
  }

  /** The Host's Session-level feedback service, when this profile composes it. */
  #sessionFeedbackService(): ForwardedSessionFeedback | undefined {
    const feedback = contextService<ForwardedSessionFeedback>(this.ctx, 'sessionFeedback')
    return feedback !== undefined && typeof feedback.record === 'function' ? feedback : undefined
  }

  /**
   * Whether this host can record an approval policy for a Session.
   *
   * Advertised conditionally like the other session-scoped writers: the route is
   * always here, but the policy belongs to this profile's approval service, and a
   * composition without one must not invite a change the mirror would then trust.
   */
  #canSetApprovalPolicy(): boolean {
    // `approval`, not `userApproval`: the package is `@deepseek-ai/dsh-user-approval`,
    // but the service it registers on the Context is named for the capability
    // (`declare module '@deepseek-ai/cordis' { interface Context { approval: ApprovalService } }`).
    // The package name is the thing this one is easiest to guess wrong from, and a
    // wrong guess here is silent: `ctx.get` answers `undefined`, this returns false
    // forever, and the capability simply stops being advertised.
    const approvals = this.ctx.get('approval') as { setPolicy?: unknown } | undefined
    return typeof approvals?.setPolicy === 'function'
  }

  /**
   * Provider routes this host can resolve right now.
   *
   * Read from the live registry rather than from the overlay this host was
   * started with: the point is to tell the caller what actually took effect, so
   * a rejected or ignored overlay shows up as a different set instead of as a
   * prompt failing later. A host without the `llm` service reports an empty
   * list; the client compares only against what this profile published.
   */
  #modelRouteIds(): readonly string[] {
    try {
      const llm = this.ctx.get('llm') as
        | { listProviders(): readonly { id: string }[] }
        | undefined
      if (llm === undefined) return []
      return llm.listProviders().map(provider => provider.id)
    } catch {
      return []
    }
  }

  // --------------------------------------------------------------------------
  // Workspaces and Sessions
  // --------------------------------------------------------------------------

  /** Project the workspace registry. */
  listWorkspaces(): ListWorkspacesResult {
    const archived = this.#archivedSessionIds()
    const workspaces = this.ctx.workspaceRegistry.list()
    return {
      workspaces: projectWorkspaces(workspaces.map(workspace => toWorkspaceLike(workspace, archived, this.ctx.workspaceRegistry))),
    }
  }

  /** List sessions in one workspace, or every visible session. */
  async listSessions(workspaceId?: string): Promise<ListSessionsResult> {
    const workspaces = this.ctx.workspaceRegistry.list()
    if (workspaceId !== undefined && !workspaces.some(workspace => String(workspace.id) === workspaceId)) {
      throw new RemoteProtocolError({
        code: 'workspace/not-found',
        message: `workspace ${workspaceId} is not registered on this host`,
        details: { workspaceId },
      })
    }

    const persisted = await this.#persistedBySession()
    const archived = this.#archivedSessionIds()
    const owner = new Map<string, string>()
    for (const workspace of workspaces) {
      for (const sessionId of workspace.sessionIds) owner.set(String(sessionId), String(workspace.id))
    }

    const summaries: RemoteSessionSummary[] = []
    const seen = new Set<string>()
    const add = (sessionId: string): void => {
      if (archived.has(sessionId) || seen.has(sessionId)) return
      const live = this.ctx.sessions.get(sessionId as SessionId)
      const snapshot = persisted.get(sessionId)
      const header = live?.header ?? snapshot?.header
      if (header === undefined) return
      // A subagent belongs to its parent, never to a workspace-sidebar group.
      // Upstream bootstrap can still account a child under a matching cwd; that
      // registry membership must not reach clients as ordinary attribution.
      const subagent = header.origin === 'subagent'
      const attributed = owner.get(sessionId) ?? null
      const sessionWorkspace = subagent ? null : attributed
      if (workspaceId !== undefined) {
        if (subagent) return
        if (sessionWorkspace !== workspaceId) return
      }
      seen.add(sessionId)
      summaries.push(projectSession({
        header: toHeaderLike(header),
        live: live !== undefined,
        eventCount: live !== undefined ? live.seq : snapshot?.eventCount ?? null,
        workspaceId: sessionWorkspace,
      }))
    }

    for (const workspace of workspaces) {
      if (workspaceId !== undefined && String(workspace.id) !== workspaceId) continue
      for (const sessionId of workspace.sessionIds) add(String(sessionId))
    }
    if (workspaceId === undefined) {
      // Sessions persisted outside a workspace are still part of the host's
      // history; surface them as ungrouped rather than hiding them.
      for (const sessionId of persisted.keys()) add(sessionId)
    }

    summaries.sort((left, right) => {
      if (left.createdAt === right.createdAt) return left.sessionId.localeCompare(right.sessionId)
      return right.createdAt.localeCompare(left.createdAt)
    })
    // The archive set travels beside the list, never inside it. A mirror that
    // already holds one of these ids needs to know the host archived it — that is
    // the difference between "the host will reject your next prompt" and "this
    // Session no longer exists" — but an archived Session must still stay out of
    // the grouping surface itself.
    return { sessions: summaries, archivedSessionIds: [...archived] }
  }

  /**
   * List every Session in one workspace for the Settings browser.
   *
   * Membership is the registry account itself, so archived Sessions are
   * included and tagged instead of filtered out. The call is on-demand and
   * read-only: the only extra work is reading the newest `session/title` from
   * each Session log; a failed title lookup degrades that row instead of
   * failing the listing.
   */
  async listWorkspaceSessions(workspaceId: string): Promise<WorkspaceSessionsResult> {
    const workspace = this.ctx.workspaceRegistry.list().find(item => String(item.id) === workspaceId)
    if (workspace === undefined) {
      throw new RemoteProtocolError({
        code: 'workspace/not-found',
        message: `workspace ${workspaceId} is not registered on this host`,
        details: { workspaceId },
      })
    }
    const archived = this.#archivedSessionIds()
    const persisted = await this.#persistedBySession()
    const sessionIds = [...new Set(workspace.sessionIds.map(String))]
    const titles = await mapWithConcurrency(sessionIds, 4, async sessionId => {
      return await this.#sessionTitle(sessionId)
    })
    const sessions: RemoteWorkspaceSession[] = sessionIds.map((sessionId, index) => {
      const live = this.ctx.sessions.get(sessionId as SessionId)
      const header = live?.header ?? persisted.get(sessionId)?.header
      const title = titles[index]
      return {
        sessionId,
        ...title === undefined ? {} : { title },
        ...header === undefined ? {} : { createdAt: new Date(header.createdAt).toISOString() },
        cwd: header?.cwd ?? null,
        ...header?.origin === undefined ? {} : { origin: header.origin },
        ...header?.parentSession === undefined ? {} : { parentSession: String(header.parentSession) },
        archived: archived.has(sessionId),
      }
    })
    sessions.sort((left, right) => {
      if (left.archived !== right.archived) return left.archived ? 1 : -1
      if (left.createdAt !== right.createdAt) {
        if (left.createdAt === undefined) return 1
        if (right.createdAt === undefined) return -1
        return right.createdAt.localeCompare(left.createdAt)
      }
      return left.sessionId.localeCompare(right.sessionId)
    })
    return {
      workspaceId: String(workspace.id),
      path: workspaceDirectory(this.ctx.workspaceRegistry, workspace),
      title: workspace.title,
      sessions,
    }
  }

  /**
   * Read the newest non-empty `session/title` from one Session's log.
   *
   * A live Session answers from memory; a cold one is opened read-only and
   * scanned from the tail in pages so a title near the start is still found
   * without assuming where renames land. Any failure is logged and omitted.
   */
  async #sessionTitle(sessionId: string): Promise<string | undefined> {
    const newestTitle = (events: readonly SessionEvent[]): string | undefined => {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index] as unknown as { type?: string; data?: { title?: unknown } }
        if (event.type !== 'session/title') continue
        const title = event.data?.title
        if (typeof title === 'string' && title !== '') return title
      }
      return undefined
    }
    const live = this.ctx.sessions.get(sessionId as SessionId)
    if (live !== undefined) {
      try {
        const title = newestTitle(live.snapshotEvents())
        if (title !== undefined) return title
      } catch {
        // Fall through to persistence: a detached Session may still have a log.
      }
    }
    try {
      const snapshot = await this.ctx.sessionPersistence.stat(sessionId as SessionId)
      if (snapshot === undefined) return undefined
      const handle = await this.ctx.sessionPersistence.open(sessionId as SessionId, 'read')
      try {
        const pageSize = 256
        if (snapshot.eventCount !== undefined) {
          let end = snapshot.eventCount
          while (end > 0) {
            const from = Math.max(0, end - pageSize)
            const page = await handle.read(from, end - from)
            const title = newestTitle(page.events)
            if (title !== undefined) return title
            end = from
          }
          return undefined
        }
        let from = 0
        for (;;) {
          const page = await handle.read(from, pageSize)
          if (page.events.length === 0) return undefined
          const title = newestTitle(page.events)
          if (title !== undefined) return title
          from += page.events.length
        }
      } finally {
        await handle.close()
      }
    } catch (error) {
      this.ctx.logger.warn('dsh-waypoint-agent: could not read title of Session %s: %s', sessionId, String(error))
      return undefined
    }
  }

  /**
   * Register a remote workspace over the agent API.
   *
   * The directory is resolved *here*, before the registry sees it, because DSH's
   * `create` only accepts a path it can `realpath`: a directory that does not
   * exist yet reached it as a plain `Error` (ENOENT), which the route layer
   * flattened into `internal` and the Settings page rendered as "the remote agent
   * is unavailable". Every workspace-creation surface this plugin owns presents
   * itself as creating one, so "make the directory if it is absent" is the
   * reading that matches what the user asked for.
   */
  async createWorkspace(request: CreateWorkspaceRequest): Promise<RemoteWorkspace> {
    const path = await prepareWorkspacePath(request.path)
    const archived = this.#archivedSessionIds()
    const workspace = await this.ctx.workspaceRegistry.create(path, request.title)
    return projectWorkspaces([toWorkspaceLike(workspace as never, archived, this.ctx.workspaceRegistry)])[0]!
  }

  /**
   * Rename one remote workspace registration.
   *
   * The title is the registry's own field, so it is written here and the answer
   * carries the text the registry accepted. A caller that only renamed its local
   * mirror would see the label revert on the next catalog read, which is why the
   * capability is a refusal rather than a local fallback.
   */
  async renameWorkspace(workspaceId: string, request: RenameWorkspaceRequest): Promise<RenameWorkspaceResult> {
    const title = request.title.trim()
    if (title === '') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'workspace title must not be empty' })
    }
    // A title is rendered in one sidebar row, so an unbounded string turns a
    // rename into a layout problem rather than a rejected request.
    if (title.length > 200) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'workspace title is longer than 200 characters',
        details: { length: title.length },
      })
    }
    const workspace = this.ctx.workspaceRegistry.get(workspaceId as WorkspaceId)
    if (workspace === undefined) {
      throw new RemoteProtocolError({
        code: 'workspace/not-found',
        message: `workspace ${workspaceId} is not registered on this host`,
        details: { workspaceId },
      })
    }
    await (workspace as Workspace).setTitle(title)
    return { workspaceId, title }
  }

  /**
   * Remove one remote workspace registration.
   *
   * The registry's own delete: the directory and every session log stay, and the
   * sessions reappear under Ungrouped — DSH's semantics for "remove from the
   * workspace list". An unknown id is the idempotent answer `{ deleted: false }`,
   * not an error: another client may have removed it first, and the caller's
   * request has still reached the state it asked for.
   */
  async deleteWorkspace(workspaceId: string): Promise<DeleteWorkspaceResult> {
    const deleted = await this.ctx.workspaceRegistry.delete(workspaceId as WorkspaceId)
    return { deleted }
  }

  /**
   * Read one remote workspace's title and default environment.
   *
   * rc.1 keeps a workspace's directories in its default environment rather than
   * on the workspace record, so this answers directly from the registry's public
   * reads. A client that mirrors the workspace never stores this list locally: a
   * remote path written into this machine's environment store would be `stat`ed
   * here and fail, and would give the directory a second writer.
   */
  workspaceEnvironment(workspaceId: string): RemoteWorkspaceEnvironment {
    const workspace = this.#requireWorkspace(workspaceId)
    const environment = this.#environmentOf(workspace.defaultEnvironmentId)
    return { workspaceId, title: workspace.title, environment }
  }

  /**
   * Replace one remote workspace's default environment resource list.
   *
   * The registry's own write resolves new directories and checks each is an
   * existing directory on this Host; an unknown environment or an invalid list is
   * answered with the same native codes the stock workspace controller uses, so a
   * browser renders its existing “gone”/“invalid folders” copy. Nothing is written
   * on a refusal, and no Session is touched: per rc.1 a Session uses the new
   * directories from its next turn.
   */
  async updateWorkspaceEnvironment(
    workspaceId: string,
    request: RemoteEnvironmentUpdateRequest,
  ): Promise<RemoteEnvironmentValue> {
    const workspace = this.#requireWorkspace(workspaceId)
    try {
      const stored = await this.ctx.workspaceRegistry.environments.setResources(
        workspace.defaultEnvironmentId,
        request.resources.map(resource => ({ kind: 'dir' as const, path: resource.path })),
      )
      return { environment: this.#environmentValue(stored) }
    } catch (error) {
      // Match by the class name HarnessError assigns, not by `instanceof`: the
      // store belongs to the running DSH's workspace package, and a different
      // module copy (or a stubbed store in tests) must still map to the same
      // protocol code. Both names are the rc.1 stable identifiers.
      const name = error instanceof Error ? error.name : ''
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof EnvironmentResourcesInvalidError || name === 'EnvironmentResourcesInvalidError') {
        throw new RemoteProtocolError({
          code: 'workspace/environment-resources-invalid',
          message,
          details: { resources: request.resources.map(resource => ({ kind: 'dir', path: resource.path })) },
        })
      }
      if (error instanceof EnvironmentUnknownError || name === 'EnvironmentUnknownError') {
        throw new RemoteProtocolError({
          code: 'workspace/environment-not-found',
          message,
          details: { environmentId: String((error as { environmentId?: unknown }).environmentId ?? workspace.defaultEnvironmentId) },
        })
      }
      throw error
    }
  }

  /**
   * Report which folders of a draft list are unavailable on this Host now.
   *
   * The check reads this Host's filesystem alone and no stored record, so the
   * dialog can flag a newly added remote directory before saving.
   */
  async checkWorkspaceResources(request: RemoteEnvironmentCheckRequest): Promise<RemoteEnvironmentCheckResult> {
    const unavailable = await this.ctx.workspaceRegistry.environments.unavailable(
      request.resources.map(resource => ({ kind: 'dir' as const, path: resource.path })),
    )
    return { unavailable: unavailable.map(resource => ({ kind: 'dir' as const, path: resource.path })) }
  }

  /** Resolve one registered workspace or answer the stock `workspace/not-found` code. */
  #requireWorkspace(workspaceId: string): Workspace {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId as WorkspaceId)
    if (workspace === undefined) {
      throw new RemoteProtocolError({
        code: 'workspace/not-found',
        message: `workspace ${workspaceId} is not registered on this host`,
        details: { workspaceId },
      })
    }
    return workspace
  }

  /** Project one environment into the wire shape the browser reads. */
  #environmentOf(environmentId: EnvironmentId): RemoteEnvironment {
    return this.#environmentValue(this.ctx.workspaceRegistry.environments.require(environmentId))
  }

  #environmentValue(environment: {
    readonly id: EnvironmentId
    readonly resources: readonly { readonly kind: string; readonly path: string }[]
    readonly createdAt: string
    readonly updatedAt: string
  }): RemoteEnvironment {
    return {
      environmentId: String(environment.id),
      resources: environment.resources.map(resource => ({ kind: 'dir' as const, path: resource.path })),
      createdAt: environment.createdAt,
      updatedAt: environment.updatedAt,
    }
  }

  /** Create a remote session in a workspace or directory. */
  async createSession(request: CreateSessionRequest): Promise<CreateSessionResult> {
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'workspaceId and cwd are mutually exclusive',
      })
    }
    const created = await this.ctx.sessionController.create({
      ...request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId as WorkspaceId },
      ...request.cwd === undefined ? {} : { cwd: request.cwd },
      ...request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset },
    })
    return {
      sessionId: String(created.sessionId),
      ...created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset },
    }
  }

  /**
   * Fork one remote Session on this host.
   *
   * The cut is the host's own business: `sessionController.fork` reads the
   * source prefix from this machine's log, composes the source preset here, and
   * attaches the child to the source Session's workspace. That is exactly what a
   * mirrored client cannot do from its replay, which is why the operation
   * travels instead of being emulated.
   *
   * The answer is only the child's id: the caller mirrors it through this same
   * agent's catalog afterwards, so the summary travels by the route every other
   * mirrored Session uses.
   *
   * @param sessionId - Session to fork.
   * @param request - optional inclusive boundary in this log's numbering, plus
   *   permission to migrate the source as a side effect.
   * @returns the new Session's remote id.
   * @throws RemoteProtocolError when this host will not fork the source.
   */
  async forkSession(sessionId: string, request: ForkSessionRequest): Promise<ForkSessionResult> {
    return forkForwardedSession(this.ctx, sessionId, request)
  }

  /**
   * Start one subagent under a Session on this host.
   *
   * Delegates to {@link startForwardedSubagent}, so the live-parent resolution
   * this needs is shared with the module-level test that proves it.
   * @param sessionId - Session that becomes the child's parent.
   * @param request - backend, first prompt and the optional task options.
   * @returns the child's Session id and the name DSH assigned it.
   */
  startSubagent(sessionId: string, request: StartSubagentRequest): Promise<StartSubagentResult> {
    return startForwardedSubagent(
      this.ctx,
      sessionId,
      request,
      this.#subagentReceipts,
      (session, data, name) => this.#admitForwardedFileReference(session, data, name),
      (session, images) => this.#admitForwardedImages(session, images),
    )
  }

  /**
   * Report one activation a start created on this host.
   *
   * `running` means the host still holds it and its run has not settled. A missing
   * receipt answers `subagent/unknown-child`: the activation was never created
   * here, or this process restarted and the handle died with it.
   * @param sessionId - Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns the observation.
   */
  observeSubagent(sessionId: string, childId: string): SubagentObservation {
    return observeForwardedSubagent(this.#subagentReceipts, sessionId, childId)
  }

  /**
   * Close one activation a start created on this host.
   *
   * This is `dispose()` on the object the runtime handed back — release the run and
   * its slot — not a cancel of the child Session's current turn, which DSH refuses
   * once the child has finished.
   * @param sessionId - Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns nothing; a rejection is DSH's own teardown failure.
   */
  async disposeSubagent(sessionId: string, childId: string): Promise<void> {
    await disposeForwardedSubagent(this.#subagentReceipts, sessionId, childId)
  }

  /**
   * Deliver one browser-authored message to a continuable child on this host.
   *
   * Delegates to {@link promptForwardedSubagent}, so the parent-child
   * verification and the error vocabulary are shared with the module-level test
   * that proves them. The host's own `prompt` admits image parts into its
   * attachment store; forwarded `file` parts are admitted here through the
   * host's file upload store first, because that call passes file references
   * through without staging their bytes.
   *
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @param request - identity, delivery, content and optional browser zone.
   * @param signal - caller cancellation, forwarded to the host.
   * @returns the accepted message's inbox identity.
   */
  async promptSubagent(
    sessionId: string,
    childId: string,
    request: SubagentPromptRequest,
    signal?: AbortSignal,
  ): Promise<SubagentPromptReceipt> {
    return promptForwardedSubagent(
      this.ctx,
      sessionId,
      childId,
      request,
      signal,
      (session, data, name) => this.#admitForwardedFileReference(session, data, name),
    )
  }

  /**
   * Interrupt a running child's turn on this host.
   *
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns the host's admission receipt.
   */
  interruptSubagent(sessionId: string, childId: string): Promise<SubagentInterruptReceipt> {
    return interruptForwardedSubagent(this.ctx, sessionId, childId)
  }

  /**
   * Install a user-selected model on a durable child Session this host owns.
   *
   * @param sessionId - remote parent Session named by the route.
   * @param childId - child Session belonging to that parent.
   * @param request - complete user choice, minus the child id carried by the path.
   * @param signal - caller cancellation for this selection call.
   * @returns the host-normalized selection after DSH confirmed persistence.
   */
  selectSubagentModel(
    sessionId: string,
    childId: string,
    request: SelectModelRequest,
    signal?: AbortSignal,
  ): Promise<SelectedModelResult> {
    return selectForwardedSubagentModel(this.ctx, sessionId, childId, request, signal)
  }

  /**
   * Create or replace per-message feedback on a remote Session.
   *
   * The result is passed through verbatim — the host's own strict union,
   * including a version conflict with the authoritative item.
   */
  putMessageFeedback(
    sessionId: string,
    request: RemoteMessageFeedbackPutRequest,
  ): Promise<RemoteMessageFeedbackPutResult> {
    return putForwardedMessageFeedback(this.ctx, sessionId, request)
  }

  /** Delete per-message feedback on a remote Session, passing the host's result through. */
  deleteMessageFeedback(
    sessionId: string,
    request: RemoteMessageFeedbackDeleteRequest,
  ): Promise<RemoteMessageFeedbackDeleteResult> {
    return deleteForwardedMessageFeedback(this.ctx, sessionId, request)
  }

  /** Record Session-level feedback on a remote Session, passing the host's result through. */
  recordSessionFeedback(
    sessionId: string,
    request: RemoteSessionFeedbackRequest,
  ): Promise<RemoteSessionFeedbackResult> {
    return recordForwardedSessionFeedback(this.ctx, sessionId, request)
  }

  /**
   * Archive one remote session and stop its activity when requested.
   *
   * A registry rejection is one of two facts a caller can act on, so neither is
   * flattened into `internal` — see {@link translateArchiveError}.
   * @param sessionId - Session to archive on this host.
   * @param stopActivity - Whether to stop running work instead of refusing.
   * @returns the accepted receipt.
   */
  async archiveSession(sessionId: string, stopActivity: boolean): Promise<AcceptedResult> {
    try {
      await this.ctx.workspaceRegistry.archiveSession(
        sessionId as never,
        stopActivity ? { stopActivity: true } : {},
      )
    } catch (error) {
      throw translateArchiveError(error, sessionId, 'archive')
    }
    return { accepted: true }
  }

  /**
   * Restore one archived remote session.
   *
   * The counterpart of {@link archiveSession}. The local plugin archives a
   * mirrored Session on the remote only when it can also unarchive it, because
   * an archived Session runs no model step until it is restored — a mirror
   * whose remote stayed archived would look usable and reject every prompt.
   * Idempotent: DSH resolves an id that is not archived without writing.
   */
  async unarchiveSession(sessionId: string): Promise<AcceptedResult> {
    try {
      await this.ctx.workspaceRegistry.unarchiveSession(sessionId as never)
    } catch (error) {
      // Unarchiving runs no session-existence check (dropping an id cannot
      // introduce an unknown one), so an active-session refusal is not reachable
      // here; the shared translator still classifies both, because which one a
      // registry raises is DSH's decision and not this route's to assume.
      throw translateArchiveError(error, sessionId, 'unarchive')
    }
    return { accepted: true }
  }

  /**
   * Rename one remote Session through this host's own title service.
   *
   * The remote writes `session/title` itself. That event is what the local
   * mirror replays, so a title set here is the one the remote Web UI shows and
   * the one that survives the mirror being rebuilt — which is the whole reason
   * the route exists. See {@link renameForwardedSession} for the error mapping.
   *
   * @param sessionId - Session whose title to set.
   * @param request - the proposed title, already framed by the HTTP layer.
   * @returns the title this host accepted, after its own normalization.
   */
  async renameSession(sessionId: string, request: { readonly title: string }): Promise<RenameSessionResult> {
    return renameForwardedSession(this.ctx, sessionId, request.title)
  }

  /**
   * Change one Session's working directory on this host.
   *
   * The directory belongs to the execution world: this host resolves it,
   * validates it, and appends `workspace-root/change`, which the mirror
   * replays. A change committed on the local side instead would rewrite that
   * side's projection while this host kept running elsewhere.
   * @param sessionId - Session whose directory changes.
   * @param path - directory this host resolves and validates.
   * @returns the canonical directory committed here.
   */
  setWorkingDirectory(sessionId: string, path: string): Promise<RemoteWorkingDirectoryResult> {
    return setForwardedWorkingDirectory(this.ctx, sessionId, path)
  }

  /** Select and install the model/reasoning effort for one remote session. */
  async selectModel(sessionId: string, request: SelectModelRequest): Promise<SelectedModelResult> {
    return this.#selectModelOrTranslate(sessionId, request)
  }

  /**
   * Install a model selection, translating DSH's model-availability failure
   * into a protocol error the client can act on.
   *
   * `sessionController.selectModel` throws a raw `session/model-unavailable`
   * error when the selected provider/model is absent from this host's catalog.
   * Without this translation the HTTP layer collapses it into a generic
   * `internal` failure, and the local client cannot tell "your model is not
   * available here" (recoverable by retrying without the selection) apart from
   * a genuine transport fault.
   */
  async #selectModelOrTranslate(sessionId: string, request: SelectModelRequest): Promise<SelectedModelResult> {
    try {
      const selected = await this.ctx.sessionController.selectModel({
        sessionId: sessionId as SessionId,
        provider: request.provider,
        model: request.model,
        ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort as never },
      })
      const value = selected?.selected
      if (typeof value?.provider !== 'string' || value.provider === ''
        || typeof value.model !== 'string' || value.model === ''
        || value.reasoningEffort !== undefined
          && (typeof value.reasoningEffort !== 'string' || value.reasoningEffort === '')) {
        throw new RemoteProtocolError({
          code: 'internal', message: 'session model selection did not return a normalized choice',
        })
      }
      return {
        selected: {
          provider: value.provider,
          model: value.model,
          ...value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort },
        },
      }
    } catch (error) {
      throw translateModelSelectionError(error, request)
    }
  }

  /**
   * Record one approval policy on the Session that owns it.
   *
   * Delegates to {@link setForwardedApprovalPolicy}, so the cold-Session resume
   * this needs is shared with the module-level test that proves it.
   * @param sessionId - remote Session whose policy changes.
   * @param policy - the policy to record.
   */
  async setApprovalPolicy(sessionId: string, policy: RemoteApprovalPolicy): Promise<AcceptedResult> {
    await setForwardedApprovalPolicy(this.ctx, sessionId, policy)
    return { accepted: true }
  }

  /**
   * Switch one Session's agent preset, through this host's own registry.
   * @param sessionId - Session whose preset is changing.
   * @param preset - preset id this host advertises.
   * @returns the preset id the host committed.
   */
  async selectPreset(sessionId: string, preset: string): Promise<AcceptedPreset> {
    return { preset: await selectForwardedPreset(this.ctx, sessionId, preset) }
  }

  // --------------------------------------------------------------------------
  // Prompts and forwarded attachments
  // --------------------------------------------------------------------------

  /**
   * Send a prompt to one remote session.
   *
   * A `file` part arrives as raw bytes, not as a receipt, because a receipt is
   * authority held by the Host that minted it against the exact `Session` object
   * it staged the upload for — it cannot survive the tunnel. Each file is
   * therefore admitted into this host's own attachment store first, which mints
   * a local receipt; only then does the prompt cite it. Skipping that step would
   * hand `sessionController.prompt` an id its staging table has never seen, and
   * admission answers `FILE_NOT_STAGED`.
   *
   * `request.requestId` is the caller's own identity for this prompt, and it
   * becomes the durable message's `source.rpcId`. Minting one here instead is
   * what the caller cannot see: a client settles its pending echo — and retires
   * the uploads it bound — when the durable message carries the id it minted, so
   * an id it never sees again leaves both behind forever. The host's
   * `commands.prompt` already treats a repeated request id as the same request,
   * which is what makes resending a prompt under one id safe.
   */
  async promptSession(sessionId: string, request: PromptSessionRequest): Promise<AcceptedResult> {
    const requestId = (request.requestId ?? randomUUID()) as never
    if (request.continuation === true) {
      // DSH's own continuation: an empty-content prompt continues the turn that
      // ended without a usable answer. Its refusals (`session/agent-busy`) are the
      // caller's to act on, so they travel as themselves instead of becoming a
      // generic internal failure.
      try {
        await this.ctx.sessionController.prompt({
          requestId,
          sessionId: sessionId as SessionId,
          mode: 'queue',
          content: [] as never,
        }, new AbortController().signal)
      } catch (error) {
        throw translateContinuationError(error, sessionId)
      }
      return { accepted: true }
    }
    const text = (request.text ?? '').trim()
    const content = request.content === undefined || request.content.length === 0
      ? text === '' ? [] : [{ type: 'text' as const, text }]
      : await Promise.all(request.content.map(async part => {
        if (part.type === 'image') {
          return {
            type: 'image' as const,
            data: part.data,
            mediaType: part.mediaType,
            ...part.name === undefined ? {} : { name: part.name },
          }
        }
        if (part.type === 'file') {
          return {
            type: 'file' as const,
            receiptId: await this.#admitForwardedFile(sessionId, part.data, part.name),
          }
        }
        return { type: 'text' as const, text: part.text }
      }))
    if (content.length === 0) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'prompt content must not be empty' })
    }
    await this.ctx.sessionController.prompt({
      requestId,
      sessionId: sessionId as SessionId,
      mode: request.mode ?? 'queue',
      content: content as never,
    }, new AbortController().signal)
    return { accepted: true }
  }

  /**
   * Admit bytes forwarded by the local plugin and return this host's receipt.
   *
   * Goes through `fileUploads` rather than `attachments.saveFile` so the upload
   * is staged under the receiving Agent exactly as a browser upload is: the
   * mirror forwards what a composer sent, and the remote must end up in the same
   * state it would have reached had the file been picked there. A direct
   * `saveFile` would store the bytes but leave nothing for prompt admission to
   * resolve, and the resulting `FILE_NOT_STAGED` reads as a client bug.
   *
   * Resolution order matters and was the bug. An attachment is admitted *before*
   * `promptSession` hands the prompt to `sessionController.prompt`, so at this
   * point a Session that nobody has opened yet is not necessarily resident: the
   * `sessions` table holds what this process has loaded, not what the store has.
   * Gating on it therefore refused perfectly resumable prompts, and reading
   * `ctx.agents.get()` did the same one layer later — both answered for a
   * process-local view while the controller was about to resume from
   * persistence. `uploadStream` resolves the Session and its Agent itself,
   * resuming on a miss, so it is the only authority consulted here; a Session it
   * genuinely cannot produce is refused by that resolution and the failure is
   * translated below.
   *
   * @param sessionId - Session the forwarded prompt targets.
   * @param data - canonical base64 of the exact file bytes.
   * @param name - optional display name.
   * @returns the receipt prompt admission resolves.
   */
  async #admitForwardedFile(sessionId: string, data: string, name: string | undefined): Promise<string> {
    const stored = await this.#stageForwardedFile(sessionId, data, name)
    return String(stored.receiptId)
  }

  /**
   * Admit one forwarded file and answer the *durable reference*, not the receipt.
   *
   * The same admission as {@link RemoteAgentService.#admitForwardedFile} — one
   * `fileUploads.uploadStream` call, one staging table, one place where a cold
   * Session is resumed — but the second answer that call returns. The two
   * consumers are genuinely different: a prompt part is wire-level and cites a
   * receipt `sessionController.prompt` resolves, while a subagent's first message
   * is a `ContentBlock` and can only name the content-addressed object. A file
   * block carrying a receipt would be a message DSH stores with an attachment
   * nothing can read.
   *
   * @param sessionId - Session the forwarded start targets.
   * @param data - canonical base64 of the exact file bytes.
   * @param name - optional display name.
   * @returns the stored reference, which the child's message cites.
   */
  async #admitForwardedFileReference(sessionId: string, data: string, name: string | undefined): Promise<unknown> {
    // `fileUploads` refuses to stage under a subagent-origin Session, so a
    // nested child's parent cannot receive the bytes. The store is
    // content-addressed, so staging under the subtree's ordinary ancestor
    // yields the identical reference the child cites.
    const stagingSessionId = await ordinaryStagingSession(this.ctx, sessionId)
    const stored = await this.#stageForwardedFile(stagingSessionId, data, name)
    if (stored.file === undefined) {
      // A `fileUploads` that answers only a receipt cannot serve this route. Said
      // as a capability-shaped refusal rather than a broken reference: the bytes
      // were stored, and what this host lacks is the half a child message needs.
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host stages forwarded files without reporting the stored attachment, so a subagent prompt cannot cite one',
      })
    }
    return stored.file
  }

  /**
   * Admit forwarded images as one prompt batch and answer their normalized
   * references, in the order the child's message cites them.
   *
   * `attachments.admitPromptContent` is the only admission that mints the
   * normalized `ImageAttachmentRef` a child's `image` block can name. It also
   * owns the per-message count and aggregate-byte limits, which is why every
   * image of the start goes through one call rather than one call per part:
   * admitting them separately would let a message past a limit the host
   * enforces per message. The service answers with content parts in the same
   * order, so the agent extracts the reference half and gives that to DSH.
   *
   * @param sessionId - Session the forwarded start targets.
   * @param images - encoded image parts in prompt order.
   * @returns the normalized image references in the same order.
   */
  async #admitForwardedImages(
    sessionId: string,
    images: readonly ForwardedImageInput[],
  ): Promise<readonly unknown[]> {
    const attachments = this.#attachmentAdmission()
    if (attachments === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host cannot admit forwarded image attachments',
        details: { sessionId },
      })
    }
    let admitted: readonly unknown[]
    try {
      admitted = await attachments.admitPromptContent(images.map(image => ({
        type: 'image',
        data: image.data,
        mediaType: image.mediaType,
        ...image.name === undefined ? {} : { name: image.name },
      })))
    } catch (error) {
      throw translateForwardedImageError(error, sessionId)
    }
    if (!Array.isArray(admitted) || admitted.length !== images.length) {
      throw new RemoteProtocolError({
        code: 'internal',
        message: `this host's attachment admission returned ${Array.isArray(admitted) ? String(admitted.length) : 'no'} `
          + `references for ${String(images.length)} forwarded images`,
        details: { sessionId },
      })
    }
    return admitted.map((part) => {
      if (typeof part !== 'object' || part === null
        || (part as { type?: unknown }).type !== 'image'
        || typeof (part as { attachment?: unknown }).attachment !== 'object'
        || (part as { attachment?: unknown }).attachment === null) {
        throw new RemoteProtocolError({
          code: 'internal',
          message: 'this host\'s attachment admission returned a non-image content part for a forwarded image',
          details: { sessionId },
        })
      }
      return (part as { attachment: unknown }).attachment
    })
  }

  /**
   * One forwarded file's promotion into this host's attachment store.
   *
   * Shared by {@link RemoteAgentService.#admitForwardedFile} and
   * {@link RemoteAgentService.#admitForwardedFileReference}, which differ only in
   * which half of the answer they need — so the resolution order, the refusal
   * translation and the staging call exist once.
   *
   * @param sessionId - Session the forwarded request targets.
   * @param data - canonical base64 of the exact file bytes.
   * @param name - optional display name.
   * @returns what the upload service answered: the receipt and, when it reports
   *   one, the durable reference.
   */
  async #stageForwardedFile(
    sessionId: string,
    data: string,
    name: string | undefined,
  ): Promise<{ readonly receiptId: unknown; readonly file?: unknown }> {
    const uploads = this.#fileUploadsService()
    if (uploads === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host cannot stage forwarded file attachments',
      })
    }
    try {
      return await uploads.uploadStream({
        sessionId: sessionId as never,
        data: singleChunk(Buffer.from(data, 'base64')),
        ...name === undefined ? {} : { name },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteProtocolError({ code: 'request/invalid', message: `attachment was refused: ${message}` })
    }
  }

  /**
   * The Host's file-upload service, when this profile composes it.
   *
   * Reached through {@link contextService} for the reason stated there: a profile
   * that omits `file-upload` must still run this agent for sessions and terminals.
   */
  #fileUploadsService(): ForwardedFileUploads | undefined {
    return contextService<ForwardedFileUploads>(this.ctx, 'fileUploads')
  }

  /**
   * The Host's attachment store, when this profile composes it.
   *
   * Same reasoning as {@link #fileUploadsService}: prompt images already depend
   * on it, but the reverse-sync route must be able to say "not supported" rather
   * than failing a mirrored Session's whole history.
   */
  #attachmentStore(): ForwardedAttachmentStore | undefined {
    return contextService<ForwardedAttachmentStore>(this.ctx, 'attachments')
  }

  /**
   * The Host's attachment service when it can admit prompt images.
   *
   * Same lookup as {@link #attachmentStore}; only the method the forwarded
   * start needs decides whether the service can serve that route, so a host
   * whose store predates `admitPromptContent` does not advertise images it
   * cannot admit.
   */
  #attachmentAdmission(): ForwardedAttachmentAdmission | undefined {
    const service = contextService<Partial<ForwardedAttachmentAdmission>>(this.ctx, 'attachments')
    return typeof service?.admitPromptContent === 'function'
      ? service as ForwardedAttachmentAdmission
      : undefined
  }

  /**
   * Read one durable attachment's bytes for reverse synchronization.
   *
   * A mirrored Session replays the remote log, and that log carries attachment
   * *references* — content-addressed ids whose bytes live only here. Rendering
   * the local transcript therefore needs this route: a file card draws from the
   * reference alone, but an image is the bytes, so without them the local
   * Session shows a permanently unloadable picture.
   *
   * Returns the stored bytes exactly as they are on disk. That is load-bearing
   * for images: an image's id is the sha256 of its normalized object, so the
   * local side must publish these bytes verbatim — any re-encode changes the
   * digest and the reference stops resolving.
   *
   * @param request - `kind` selecting the store, plus the reference to read.
   * @returns base64 bytes and the metadata the reference already carries.
   */
  async readAttachment(request: AttachmentReadRequest): Promise<AttachmentReadResult> {
    const store = this.#attachmentStore()
    if (store === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host has no attachment store',
      })
    }
    const name = typeof request.ref.name === 'string' ? request.ref.name : undefined
    // Refused before a byte is read, using the size the reference already carries.
    // The alternative — read it, then notice — allocates the very thing the cap
    // exists to prevent, and this process also serves every mirrored Session.
    const declared = typeof request.ref.bytes === 'number' ? request.ref.bytes : undefined
    if (declared !== undefined && declared > MAX_ATTACHMENT_READ_BYTES) {
      throw new RemoteProtocolError({
        code: 'request/too-large',
        message: `attachment is ${String(declared)} bytes; this host will not read back more than `
          + `${String(MAX_ATTACHMENT_READ_BYTES)} in one response`,
        details: { bytes: declared, limit: MAX_ATTACHMENT_READ_BYTES },
        httpStatus: 413,
      })
    }
    try {
      if (request.kind === 'image') {
        const stored = await store.readImage(request.ref as never)
        const mediaType = typeof request.ref.mediaType === 'string' ? request.ref.mediaType : undefined
        return {
          data: Buffer.from(stored.data).toString('base64'),
          bytes: stored.data.byteLength,
          ...mediaType === undefined ? {} : { mediaType },
          ...name === undefined ? {} : { name },
        }
      }
      const chunks: Uint8Array[] = []
      for await (const chunk of store.readFileStream(request.ref as never)) chunks.push(chunk)
      const data = Buffer.concat(chunks)
      return { data: data.toString('base64'), bytes: data.byteLength, ...name === undefined ? {} : { name } }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A reference whose bytes are gone is an ordinary outcome — the store is
      // content-addressed and may have been pruned — not an internal fault, so
      // the client can answer with the card it can still draw.
      throw new RemoteProtocolError({
        code: 'attachment/not-found',
        message: `attachment is not readable on this host: ${message}`,
        details: { kind: request.kind },
        httpStatus: 404,
      })
    }
  }

  // --------------------------------------------------------------------------
  // Approvals and questions
  //
  // Both are one-shot events with a pending record that a reconnecting bridge
  // replays; the difference is that an approval is answered by outcome, while a
  // question expires and leaves a tombstone. See `QuestionExpiry`.
  // --------------------------------------------------------------------------

  /** Pending approval questions, replayed when a follower connects. */
  approvalRequests(): RemoteApprovalRequest[] {
    return this.#approvals.requests()
  }

  /** Subscribe to new approval questions. */
  onApprovalRequest(listener: (request: RemoteApprovalRequest) => void): () => void {
    return this.#approvals.onRequest(listener)
  }

  /** Answer one pending approval. */
  answerApproval(id: string, outcome: ApprovalOutcome): AcceptedResult {
    return this.#approvals.answer(id, outcome)
  }

  #bindApprovals(): void {
    // `approval/request` is a waterfall: the first listener that settles the
    // decision vetoes every later one. `dsh-api-remotes` also listens (it
    // forwards the request to a remote browser carrier), so this bridge must
    // run *before* it — otherwise that carrier claims the decision and this
    // host's own agent never sees the question. Prepending keeps the bridge
    // outermost without disabling `api-remotes`, which the remote Web UI needs
    // for its client plugin tree.
    this.ctx.effect(
      () => this.ctx.on(
        'approval/request',
        async (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) =>
          this.#approvals.ask(request, next),
        { prepend: true },
      ),
      'dsh-waypoint-agent: approval bridge',
    )
  }


  /** Pending questions, replayed when a follower connects. */
  questionRequests(): RemoteQuestionRequest[] {
    return this.#questions.requests()
  }

  /** Recently expired questions, replayed after the pending ones. */
  questionExpiries(): Array<{ id: string; reason: string }> {
    return this.#questions.expiries()
  }

  /** Subscribe to new questions. */
  onQuestionRequest(listener: (request: RemoteQuestionRequest) => void): () => void {
    return this.#questions.onRequest(listener)
  }

  /** Subscribe to question expiries, so a local card can close itself. */
  onQuestionExpired(listener: (id: string, reason: string) => void): () => void {
    return this.#questions.onExpired(listener)
  }

  /**
   * Register one attached question stream.
   *
   * Registering is what makes {@link hasQuestionSubscriber} true, which decides
   * whether this agent claims a question at all.
   */
  attachQuestionStream(): () => void {
    return this.#questions.attachStream()
  }

  /**
   * Register one attached approval stream.
   *
   * Registering is what makes {@link hasApprovalSubscriber} true, which is what
   * lets this bridge claim an `approval/request` at all. The disposer is
   * idempotent so a stream whose socket closed twice cannot double-decrement.
   * @returns a disposer that removes this stream from the count.
   */
  attachApprovalStream(): () => void {
    return this.#approvals.attachStream()
  }

  /** Whether any local bridge is attached and able to answer an approval. */
  hasApprovalSubscriber(): boolean {
    return this.#approvals.hasSubscriber()
  }

  /** Whether any local bridge is attached and able to answer a question. */
  hasQuestionSubscriber(): boolean {
    return this.#questions.hasSubscriber()
  }

  /**
   * Answer, delegate or cancel one pending question.
   *
   * A question whose window closed is not pending, and says so: the expiry frame
   * closes the card, because `userQuestions.answer()` needs the live Agent that
   * asked and that instance is gone.
   */
  answerQuestion(id: string, outcome: RemoteQuestionOutcome): AcceptedResult {
    return this.#questions.answer(id, outcome)
  }

  /**
   * Bridge `ask_user_question` to the local mirror.
   *
   * Registered with `{ prepend: true }`: `dsh-api-remotes` also listens to this
   * waterfall to forward it to a browser carrier, and without prepending that
   * carrier claims the question first, so the local mirror never sees it.
   * Prepending keeps this bridge outermost while leaving `api-remotes` enabled
   * for the remote Web UI.
   */
  #bindQuestions(): void {
    // Same reasoning as `#bindApprovals`. See the method comment.
    this.ctx.effect(
      () => this.ctx.on(
        'user-questions/request',
        async (request: AskUserQuestionRequest, next: () => Promise<AskUserQuestionAnswer>) =>
          this.#questions.ask(request, next),
        { prepend: true },
      ),
      'dsh-waypoint-agent: user-question bridge',
    )
  }


  /** Cancel the active turn of one remote session. */
  cancelSession(sessionId: string): AcceptedResult {
    this.ctx.sessionController.cancel({ sessionId: sessionId as SessionId })
    return { accepted: true }
  }

  /**
   * Wake an idle Session to consume its already-pending inbox work in order,
   * through rc.1's own `sessionController.resumeQueue`.
   */
  async resumeQueueSession(sessionId: string): Promise<AcceptedResult> {
    await this.ctx.sessionController.resumeQueue({ sessionId: sessionId as SessionId })
    return { accepted: true }
  }

  // --------------------------------------------------------------------------
  // Goals, Team mode and jobs
  // --------------------------------------------------------------------------

  /**
   * Perform one goal operation on this host's own goal service.
   *
   * The service appends the `goal/change` event into the Session log, which is
   * the whole reason this route exists: the mirrored copy of that log replays the
   * event, so the local banner follows without a second writer and without the
   * local side having to know what a goal revision is.
   *
   * The Agent is resolved from the Session id rather than taken from the caller:
   * on this host it is the real Agent, and the goal service's own `assertLive`
   * compares identity (`ctx.agents.get(agent.id) === agent`), which a value
   * reconstructed from the wire could never satisfy.
   * @param sessionId - Session owning the goal.
   * @param request - operation plus the fields it needs.
   * @returns the resulting view, or the `clear` tombstone.
   */
  async goalOperation(sessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult> {
    const goals = this.#goalsService()
    if (goals === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host composes no goal service',
        details: { sessionId },
      })
    }
    const agent = await this.#agentFor(sessionId)
    switch (request.op) {
      case 'create': {
        const view = goals.create(agent, {
          objective: request.objective ?? '',
          ...request.maxGoalRounds === undefined ? {} : { maxGoalRounds: request.maxGoalRounds },
        })
        return { op: 'create', view }
      }
      case 'edit':
        return {
          op: 'edit',
          view: goals.edit(agent, this.#goalRef(request), {
            ...request.objective === undefined ? {} : { objective: request.objective },
            ...request.maxGoalRounds === undefined ? {} : { maxGoalRounds: request.maxGoalRounds },
          }),
        }
      case 'pause':
        return { op: 'pause', view: goals.pause(agent, this.#goalRef(request)) }
      case 'resume':
        return { op: 'resume', view: goals.resume(agent, this.#goalRef(request)) }
      case 'complete':
        return { op: 'complete', view: goals.complete(agent, this.#goalRef(request)) }
      case 'block':
        return {
          op: 'block',
          view: goals.block(agent, this.#goalRef(request), {
            code: request.reason?.code ?? '',
            message: request.reason?.message ?? '',
          }),
        }
      case 'clear':
        return { op: 'clear', cleared: goals.clear(agent, this.#goalRef(request)) }
      case 'get': {
        // The one read. It exists for a caller whose own fold may be wrong — a
        // mirrored Session latches the first goal event it could not place and
        // stays wrong for the rest of its life — so the answer has to be this
        // process's own goal service, resolved exactly like the mutations above.
        if (typeof goals.get !== 'function') {
          throw new RemoteProtocolError({
            code: 'internal',
            message: 'this host\'s goal service exposes no read',
            details: { sessionId },
          })
        }
        const view = goals.get(agent)
        // An absent goal is the answer, not a failure: a Session that never had
        // one, was cleared, or finished and was cleared has nothing to report and
        // the caller must be able to tell that apart from a transport error.
        return view === undefined ? { op: 'get' } : { op: 'get', view }
      }
    }
  }

  /**
   * Save one Session tree's Team selection on this host.
   *
   * Same reasoning as {@link goalOperation}: the selection is a `team/mode`
   * append, and only this process owns the tree it describes.
   * @param sessionId - Session whose tree receives the selection.
   * @param request - selected mode.
   * @returns the mode that took effect.
   */
  async setTeamMode(sessionId: string, request: RemoteTeamModeRequest): Promise<RemoteTeamModeResult> {
    const teams = this.#teamService()
    if (teams === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host composes no Team service',
        details: { sessionId },
      })
    }
    const agent = await this.#agentFor(sessionId)
    await teams.setEnabled(agent, request.enabled)
    return { enabled: request.enabled }
  }

  /**
   * Apply one queue mutation on this host's own Session.
   *
   * Delegated to the Host's `sessionController.updateQueue` rather than reimplemented:
   * it is the only code that knows where the item lives (it may be in the inbox the
   * loop is draining), whether a steer is still allowed, and which staged uploads a
   * removal retires. A copy here would eventually disagree with the remote Web UI
   * about all three.
   *
   * A refusal is translated, not swallowed: `session/queue-item-not-found` and
   * `session/steer-unavailable` are the answers the caller's queue dock branches on,
   * and a generic `internal` would turn "you already sent this" into a fault report.
   * @param sessionId - Session whose queue changes.
   * @param request - the pending item and the action to apply.
   * @returns the host's acceptance receipt.
   */
  async updateQueue(sessionId: string, request: RemoteQueueMutationRequest): Promise<RemoteQueueMutationResult> {
    const controller = this.ctx.get('sessionController') as
      | { updateQueue?(input: Record<string, unknown>): Promise<unknown> }
      | undefined
    if (controller?.updateQueue === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host composes no session controller that can edit a queue',
        details: { sessionId },
      })
    }
    try {
      await controller.updateQueue({
        sessionId,
        itemId: request.itemId,
        action: request.action,
      } as unknown as Record<string, unknown>)
    } catch (error) {
      const code = remoteErrorCode(error)
      const message = messageOf(error)
      // The two an ordinary dock can meet: the item left the queue because it
      // started sending, or the turn it would steer ended first. The Gateway's own
      // codes for a malformed edit (`gateway/bad-request`,
      // `session/attachment-invalid`) are not in this protocol's vocabulary, and the
      // local side refuses both before forwarding — so they arrive here only as a
      // bug, which is what `internal` reports.
      if (code === 'session/queue-item-not-found' || code === 'session/steer-unavailable') {
        throw new RemoteProtocolError({
          code,
          message: message === '' ? 'the queue mutation was refused' : message,
          details: { sessionId, itemId: request.itemId },
        })
      }
      throw new RemoteProtocolError({
        code: 'internal',
        message: message === '' ? 'the queue mutation failed' : message,
        details: { sessionId, itemId: request.itemId },
        cause: error,
      })
    }
    return { accepted: true }
  }

  /**
   * Report what one Session has accepted but not yet acted on.
   *
   * Both halves are process state that only this host holds: the queue is the
   * inbox the Agent loop drains at its own turn and step boundaries, and a pending
   * plan selection lives in the plan service's `pendingIntents` until the next
   * accepted pre-step writes `plan/mode`. Neither is derivable from the log — the
   * selection is not in it yet, and the queue's `agent/inbox/spliced` records are
   * this host's own history of its queue rather than the queue itself.
   *
   * Resolution is `#agentFor`, so a cold Session is resumed first and its pending
   * input is reported as it stood when the process last held it. A profile with no
   * plan service answers `{ active: false }` rather than failing: the queue half is
   * still true, and a missing plan plugin is not an error in a pending read.
   *
   * @param sessionId - Session whose pending input is wanted.
   * @returns the queue and the plan state, as this host reads them now.
   */
  async pendingState(sessionId: string): Promise<RemoteSessionPending> {
    const agent = await this.#agentFor(sessionId) as {
      readonly inbox: { readonly nextTurn: readonly unknown[]; readonly nextStep: readonly unknown[] }
    }
    const plan = this.#planModeService()?.get(agent) ?? { active: false }
    return {
      queue: {
        'next-turn': [...agent.inbox.nextTurn],
        'next-step': [...agent.inbox.nextStep],
      },
      plan: plan.pending === undefined ? { active: plan.active } : { active: plan.active, pending: plan.pending },
    }
  }

  /**
   * Apply one user edit to the remote Host's active Timeline storage.
   *
   * Forwarded verbatim to the in-process `timeline.edit(payload)`: that method
   * validates the request with the Timeline package's own Zod schema and writes
   * only when it holds the Session's durable persistence. `payload.sessionId` is
   * the remote Session id the caller already translated; this route neither
   * rewrites nor resolves it against local agents. Every ordinary outcome is the
   * `{ok, value | error}` business union (the route answers HTTP 200 for both),
   * while an absent service is the same named `timeline/unavailable` failure so
   * the local Timeline panel reads one predictable shape either way.
   *
   * @param payload - remote Timeline `editRequestSchema` shape, opaque here.
   * @returns the Timeline's `UserEditResult` or its named failure.
   */
  async timelineEdit(payload: unknown): Promise<RemoteTimelineEditResult> {
    const timeline = this.#timelineService()
    if (timeline === undefined) {
      return {
        ok: false,
        error: {
          code: 'timeline/unavailable',
          message: 'this host composes no writable Timeline service',
        },
      }
    }
    try {
      return { ok: true, value: await timeline.edit(payload) }
    } catch (error: unknown) {
      const message = messageOf(error)
      return {
        ok: false,
        error: {
          code: 'timeline/request-failed',
          message: message === '' ? 'Timeline request failed' : message,
        },
      }
    }
  }

  /**
   * List `@` session mention candidates from this Host's resolver.
   *
   * The addressed Session is resolved through `resolveReferenceAgent`: it
   * prefers `sessionController.resolveAgent` (resuming a cold Session the same
   * way the native UI does when opening one) and falls back to the live
   * registry (`ctx.agents.get`). An unknown Session or a profile without
   * `sessionReferenceResolver` answers `{ candidates: [] }`; a resolver
   * failure becomes the named `session/references-unavailable`.
   *
   * @param sessionId - remote Session id whose cwd ranks the candidates.
   * @param query - optional search text, passed to the resolver unchanged.
   * @param signal - caller cancellation.
   * @returns the trimmed remote candidates.
   */
  async sessionReferenceCandidates(
    sessionId: string,
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteSessionReferenceCandidatesResult> {
    return await sessionReferenceCandidates(this.ctx, sessionId, query, signal)
  }

  /**
   * Read one remote Session's exact registry projections, passively.
   *
   * Delegates to the remote Host's `sessionController.projections`, which reads
   * the live projection registry or a passive cold observation without letting
   * any Session event, and answers `null` for a Session that does not exist.
   * Any other controller failure (or a controller release without the read) is
   * normalised to the named protocol code `session/projections-unavailable` so
   * the local bridge gets a predictable JSON failure instead of an internal 500.
   *
   * @param sessionId - remote Session id to read projections for.
   * @returns the controller's `SessionProjectionsValue`, or `null` when absent.
   */
  async sessionProjections(sessionId: string): Promise<RemoteSessionProjectionsValue> {
    const controller = this.#sessionProjections()
    if (controller === undefined || typeof controller.projections !== 'function') {
      throw new RemoteProtocolError({
        code: 'session/projections-unavailable',
        message: 'this host composes no session controller that can read projections',
        details: { sessionId },
      })
    }
    try {
      const value = await controller.projections({ sessionId }, new AbortController().signal)
      // The remote controller's contract already returns this union or null;
      // forward the JSON exactly as the controller produced it.
      return value as RemoteSessionProjectionsValue
    } catch (error: unknown) {
      const reason = remoteErrorCode(error)
      if (reason === 'session/not-found' || reason === 'SESSION_QUERY_SESSION_NOT_FOUND') return null
      throw new RemoteProtocolError({
        code: 'session/projections-unavailable',
        message: messageOf(error) === '' ? 'Session projections could not be read' : messageOf(error),
        details: { sessionId, ...reason === undefined ? {} : { reason } },
        cause: error,
      })
    }
  }

  /**
   * Stream this host's job roster for one Session.
   *
   * Delegated to the Host's own `job` Remote owner rather than rebuilt here: its
   * frames are already whole-set projections, and a second implementation would
   * eventually disagree with the remote Web UI about coalescing and settlement.
   * @param sessionId - Session whose visible jobs to project.
   * @param signal - caller cancellation, forwarded to the owner.
   */
  followJobs(sessionId: string, signal: AbortSignal): AsyncIterable<RemoteJobListFrame> {
    const controller = this.#jobController()
    if (controller === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host composes no job controller',
        details: { sessionId },
      })
    }
    return controller.list({ sessionId }, signal) as AsyncIterable<RemoteJobListFrame>
  }

  /**
   * Stop one job in this host's registry.
   *
   * Forwarded to the owner rather than rebuilt: the id names a child *that*
   * process started, and the registry that can signal it lives there. A host
   * whose controller has no `kill` refuses with the same shape its roster refusal
   * uses, so the caller reads "this host cannot do it" rather than a generic
   * failure.
   *
   * @param sessionId - Session the job belongs to.
   * @param jobId - id in this host's registry.
   * @returns the accepted receipt once the registry took the request.
   */
  async killJob(sessionId: string, jobId: string): Promise<AcceptedResult> {
    const controller = this.#jobController()
    if (controller === undefined || typeof controller.kill !== 'function') {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host composes no job controller with kill',
        details: { sessionId, jobId },
      })
    }
    await controller.kill({ sessionId, jobId })
    return { accepted: true }
  }

  /**
   * Stream one job's retained output and settlement from this host.
   * @param sessionId - Session the job belongs to (the fenced read's caller).
   * @param jobId - id in this host's job registry.
   * @param from - absolute byte offset to resume from.
   * @param signal - caller cancellation.
   */
  followJobOutput(
    sessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncIterable<RemoteJobFollowFrame> {
    const controller = this.#jobController()
    if (controller === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'this host composes no job controller',
        details: { sessionId, jobId },
      })
    }
    return controller.follow({
      sessionId,
      jobId,
      ...from === undefined ? {} : { from },
    }, signal) as AsyncIterable<RemoteJobFollowFrame>
  }

  /**
   * Resolve the live Agent behind one Session id.
   *
   * Delegates to {@link resolveLiveAgent} so the forwarded working-directory
   * change can share the exact resolution (including the cold-Session resume)
   * and be exercised without booting Cordis.
   * @param sessionId - Session to resolve.
   * @returns the live Agent.
   * @throws RemoteProtocolError when the Session cannot be resolved.
   */
  async #agentFor(sessionId: string): Promise<unknown> {
    return resolveLiveAgent(this.ctx, sessionId)
  }

  /** The goal service this profile composes, if any. */
  #goalsService(): ForwardedGoalService | undefined {
    return contextService<ForwardedGoalService>(this.ctx, 'goals')
  }

  /** The Team service this profile composes, if any. */
  #teamService(): ForwardedTeamService | undefined {
    return contextService<ForwardedTeamService>(this.ctx, 'agentTeams')
  }

  /**
   * The plan-mode service this profile composes, if any.
   *
   * Reached through {@link contextService} for the reason stated there: a profile
   * that omits `plan-mode` must still run this agent, and a pending read then
   * answers "inactive" rather than failing the whole route.
   */
  #planModeService(): ForwardedPlanModeService | undefined {
    return contextService<ForwardedPlanModeService>(this.ctx, 'planMode')
  }

  /** The working-directory service this profile composes, if any. */
  #workingDirectoryService(): ForwardedWorkingDirectoryService | undefined {
    return contextService<ForwardedWorkingDirectoryService>(this.ctx, 'workingDirectory')
  }

  /**
   * The Timeline storage this profile composes, when it is writable from this
   * route.
   *
   * Timeline is an optional experimental package: this agent deliberately has no
   * import of it (not even type-only), so the service is probed structurally
   * through `ctx.get('timeline')`. Both the service and its `edit` method must
   * exist before the capability is advertised or the route can succeed.
   */
  #timelineService(): ForwardedTimelineService | undefined {
    const timeline = contextService<Partial<ForwardedTimelineService>>(this.ctx, 'timeline')
    return timeline !== undefined && typeof timeline.edit === 'function'
      ? timeline as ForwardedTimelineService
      : undefined
  }

  /** The Host's Session controller, when it exposes the passive projections read. */
  #sessionProjections(): ForwardedSessionProjections | undefined {
    return contextService<ForwardedSessionProjections>(this.ctx, 'sessionController')
  }

  /**
   * The optional `sessionReferenceResolver`, when this profile composes one with
   * a callable `remoteExportCandidates`. A resolver without that method cannot
   * answer the route, so it neither gets the capability nor is called.
   */
  #referenceResolver(): ForwardedSessionReferenceResolver | undefined {
    const resolver = contextService<Partial<ForwardedSessionReferenceResolver>>(this.ctx, 'sessionReferenceResolver')
    return resolver !== undefined && typeof resolver.remoteExportCandidates === 'function'
      ? resolver as ForwardedSessionReferenceResolver
      : undefined
  }

  /** The Host's `job` Remote owner, if this profile composes one. */
  #jobController(): ForwardedJobController | undefined {
    return contextService<ForwardedJobController>(this.ctx, 'jobController')
  }

  /** Require the compare-and-set reference a goal mutation names. */
  #goalRef(request: RemoteGoalRequest): RemoteGoalRef {
    const ref = request.ref
    if (ref === undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `goal operation ${request.op} requires the ref it expects`,
      })
    }
    return { id: ref.id, revision: ref.revision }
  }
  // --------------------------------------------------------------------------
  // Snapshots and event streams
  // --------------------------------------------------------------------------

  /**
   * Read one page of a session's event log.
   *
   * `limit` is how much *history* the caller wants, and this method honours it up
   * to `maxSnapshotEvents`. That ceiling is a bound on one reply rather than on
   * what a caller may ask for: a caller that wants more than one page's worth is
   * asking for a deeper window, not for an oversized body. The bound on the body
   * is what `maxSnapshotEvents` protects — a request cannot make this host
   * serialise an unbounded reply — so a larger ask is served by paging the
   * durable log instead of by silently truncating to the ceiling.
   *
   * Without `from` the page is the newest window, which is what a seed and a
   * compatibility caller expect. With `from` the page starts at that sequence
   * number and moves forward, so a mirror that already holds everything below it
   * asks for the delta instead of re-reading the same tail. `cursor` remains the
   * end of the whole log in both modes; `truncated` in forward mode means the
   * requested start was no longer readable (the next returned event starts later),
   * not that more events follow this page.
   */
  async snapshotSession(
    hostId: string,
    sessionId: string,
    limit?: number,
    from?: number,
    includePending = false,
  ): Promise<SessionSnapshot> {
    const snapshot = await this.#snapshotSessionPage(hostId, sessionId, limit, from)
    if (!includePending) return snapshot
    // Best effort and after the snapshot: a pending failure loses only this
    // response's freshness, never the snapshot it is travelling beside.
    try {
      return { ...snapshot, pending: await this.pendingState(sessionId) }
    } catch (error) {
      try {
        this.ctx.logger.debug(
          `dsh-waypoint-agent: snapshot pending read failed for ${sessionId}: ${messageOf(error)}`,
        )
      } catch {
        // Logging must not turn the optional half into a snapshot failure.
      }
      return snapshot
    }
  }

  async #snapshotSessionPage(
    hostId: string,
    sessionId: string,
    limit?: number,
    from?: number,
  ): Promise<SessionSnapshot> {
    if (from !== undefined && (!Number.isSafeInteger(from) || from < 0)) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'from must be a non-negative safe integer',
        details: { from },
      })
    }
    const wanted = Math.max(limit ?? this.config.defaultSnapshotEvents, 1)
    const pageSize = this.config.maxSnapshotEvents
    // A reply never exceeds one page, however much was asked for. Both branches
    // below read at most `pageSize` events, so the body stays bounded whatever
    // `wanted` says — and a caller that needs more asks again from the cursor.
    const bounded = Math.min(wanted, pageSize)
    const workspaceId = this.#workspaceIdForSession(sessionId)

    const live = this.ctx.sessions.get(sessionId as SessionId)
    if (live !== undefined) {
      const end = live.seq
      if (from !== undefined) {
        if (from >= end) {
          return {
            hostId,
            sessionId,
            cursor: end,
            live: true,
            workspaceId,
            cwd: live.header.cwd ?? null,
            events: [],
            truncated: false,
          }
        }
        const to = Math.min(end, from + bounded)
        const events = live.snapshotEvents(from as SessionLogOffset, to as SessionLogOffset).map(toWireEvent)
        return {
          hostId,
          sessionId,
          cursor: end,
          live: true,
          workspaceId,
          cwd: live.header.cwd ?? null,
          events,
          truncated: events.length > 0 && events[0]!.seq > from,
        }
      }
      const legacyFrom = Math.max(0, end - bounded)
      const events = live.snapshotEvents(legacyFrom as SessionLogOffset, end as SessionLogOffset).map(toWireEvent)
      return {
        hostId,
        sessionId,
        cursor: end,
        live: true,
        workspaceId,
        cwd: live.header.cwd ?? null,
        events,
        truncated: legacyFrom > 0,
      }
    }

    const snapshot = await this.ctx.sessionPersistence.stat(sessionId as SessionId)
    if (snapshot === undefined) {
      throw new RemoteProtocolError({
        code: 'session/not-found',
        message: `session ${sessionId} is not known on this host`,
        details: { sessionId },
      })
    }

    const handle = await this.ctx.sessionPersistence.open(sessionId as SessionId, 'read')
    try {
      if (snapshot.eventCount !== undefined) {
        if (from !== undefined) {
          const total = snapshot.eventCount
          if (from >= total) {
            return {
              hostId,
              sessionId,
              cursor: total,
              live: false,
              workspaceId,
              cwd: snapshot.header.cwd ?? null,
              events: [],
              truncated: false,
            }
          }
          const count = Math.min(bounded, total - from)
          const page = await handle.read(from, count)
          const events = page.events.map(toWireEvent)
          return {
            hostId,
            sessionId,
            cursor: total,
            live: false,
            workspaceId,
            cwd: snapshot.header.cwd ?? null,
            events,
            truncated: events.length > 0 && events[0]!.seq > from,
          }
        }
        const offset = Math.max(0, snapshot.eventCount - bounded)
        const page = await handle.read(offset, bounded)
        const events = page.events.map(toWireEvent)
        return {
          hostId,
          sessionId,
          cursor: events.length === 0 ? snapshot.eventCount : events[events.length - 1]!.seq + 1,
          live: false,
          workspaceId,
          cwd: snapshot.header.cwd ?? null,
          events,
          truncated: offset > 0,
        }
      }

      let offset = 0
      let total = 0
      const tail = new TailBuffer<SessionEvent>(bounded)
      const forward: SessionEvent[] = []
      for (;;) {
        const page = await handle.read(offset, COLD_SCAN_PAGE)
        if (page.events.length === 0) break
        total += page.events.length
        offset += page.events.length
        if (from === undefined) {
          for (const event of page.events) tail.push(event)
        } else if (forward.length < bounded) {
          for (const event of page.events) {
            if (event.seq >= from && forward.length < bounded) forward.push(event)
          }
        }
        if (total >= COLD_SCAN_LIMIT) {
          throw new RemoteProtocolError({
            code: 'request/too-large',
            message: `session ${sessionId} exceeds the no-metadata scan ceiling; use a persistence backend that reports eventCount`,
            details: { sessionId, scanned: total },
          })
        }
      }
      const selected = from === undefined ? tail.toArray() : forward
      const events = selected.map(toWireEvent)
      return {
        hostId,
        sessionId,
        cursor: from === undefined
          ? events.length === 0 ? total : events[events.length - 1]!.seq + 1
          : total,
        live: false,
        workspaceId,
        cwd: snapshot.header.cwd ?? null,
        events,
        truncated: from === undefined
          ? total > events.length
          : events.length > 0 && events[0]!.seq > from,
      }
    } finally {
      await handle.close()
    }
  }

  /**
   * Resolve the workspace owning one Session without building an intermediate index.
   *
   * Always read live from the registry — membership changes have no generic event
   * to invalidate a cache — but walk the workspace list once with no mapped copies.
   */
  #workspaceIdForSession(sessionId: string): string | null {
    for (const workspace of this.ctx.workspaceRegistry.list()) {
      for (const candidate of workspace.sessionIds) {
        if (String(candidate) === sessionId) return String(workspace.id)
      }
    }
    return null
  }

  /**

  /**
   * Read one explicit page of a Session's durable log.
   *
   * The live stream follows from a position and the snapshot answers "newest", so
   * neither can reach further back than the newest window. This reads the persisted
   * log between two positions and answers immediately, which is what a deeper seed
   * window and a compaction span that fell outside the window both need.
   *
   * Paging is bounded by `maxSnapshotEvents` per call for the same reason a
   * snapshot is: the reply is one JSON body, and no request may make this host
   * serialise an unbounded one. A caller that wants more asks again from `nextSeq`.
   *
   * @param sessionId - Session whose log is read.
   * @param from - first sequence number to include.
   * @param count - maximum events for this page.
   * @returns the events, where the next page starts, and whether more remain.
   * @throws `session/not-found` when this host has no durable log for the id.
   */
  async sessionEventPage(sessionId: string, from: number, count: number): Promise<RemoteSessionEventPage> {
    const bounded = Math.min(Math.max(count, 1), this.config.maxSnapshotEvents)
    const snapshot = await this.ctx.sessionPersistence.stat(sessionId as SessionId)
    if (snapshot === undefined) {
      throw new RemoteProtocolError({
        code: 'session/not-found',
        message: `session ${sessionId} has no durable log on this host`,
        details: { sessionId },
      })
    }
    const handle = await this.ctx.sessionPersistence.open(sessionId as SessionId, 'read')
    try {
      const page = await handle.read(Math.max(from, 0), bounded)
      const events = page.events.map(toWireEvent)
      const nextSeq = events.length === 0 ? Math.max(from, 0) : events[events.length - 1]!.seq + 1
      const total = snapshot.eventCount
      return {
        events,
        nextSeq,
        more: total !== undefined && nextSeq < total,
      }
    } finally {
      await handle.close()
    }

  }

  /**
   * Validate a follow request before the HTTP layer commits SSE headers.
   *
   * A cold Session — one this process has not resumed since it started, which is
   * the normal state of every Session after a remote `dsh web` restart — is
   * *resumed here* rather than refused. The refusal was written when resume was
   * believed to be the caller's problem ("resume is a Phase 2 capability"), and
   * the cost was that an already-mirrored Session could never be followed again:
   * its history stayed readable, so the mirror polled it forever, and the one
   * thing a user does with an old Session — open it and watch it work — was the
   * one thing unavailable.
   *
   * `resolveAgent` is the resume: it loads the Agent that owns the log, and once
   * it exists `ctx.sessions` answers. Resolving is not free (it replays a log), so
   * the *caller* decides when to ask — the local side only opens a stream for a
   * Session a client reported visible. This method does not try to guess.
   *
   * @returns the live session to follow.
   * @throws `session/not-live` when the Session exists neither live nor resumable.
   */
  async assertCanFollow(sessionId: string, cursor: number): Promise<Session> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'cursor must be a non-negative safe integer',
        details: { cursor },
      })
    }
    let live = this.ctx.sessions.get(sessionId as SessionId)
    if (live === undefined) {
      // Resume, then look again. A failure here is not fatal on its own: the
      // Session may simply not exist on this host, and that answer belongs to the
      // `not-live` branch below so the client reads one sentence, not two.
      await resolveLiveAgent(this.ctx, sessionId).catch(() => undefined)
      live = this.ctx.sessions.get(sessionId as SessionId)
    }
    if (live === undefined) {
      throw new RemoteProtocolError({
        code: 'session/not-live',
        message: `session ${sessionId} is not live on this host and could not be resumed`,
        details: { sessionId },
      })
    }
    if (cursor > live.seq) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `cursor ${cursor} is ahead of session end ${live.seq}`,
        details: { sessionId, cursor, end: live.seq },
      })
    }
    return live
  }

  /** Require one live Session without imposing a durable-event cursor. */
  assertLiveSession(sessionId: string): Session {
    const live = this.ctx.sessions.get(sessionId as SessionId)
    if (live === undefined) {
      throw new RemoteProtocolError({
        code: 'session/not-live',
        message: `session ${sessionId} is not live on this host`,
        details: { sessionId },
      })
    }
    return live
  }

  /** Follow dense process-local Assistant frames for one live Session. */
  async *followAssistantFrames(
    sessionId: string,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteAssistantFrame> {
    this.assertLiveSession(sessionId)
    const queue = new AsyncQueue<RemoteAssistantFrame>(2_048)
    const onFrame = (payload: unknown): void => {
      const record = payload as { agent?: { session?: { id?: unknown } }; frame?: unknown }
      if (String(record.agent?.session?.id) !== sessionId) return
      if (record.frame !== undefined) {
        queue.push(record.frame as RemoteAssistantFrame)
      }
    }
    const onDisposed = (session: Session): void => {
      if (String(session.id) !== sessionId) return
      queue.close()
    }
    const offFrame = this.ctx.on('agent/assistant-stream' as never, onFrame as never, { global: true } as never)
    const offDisposed = this.ctx.on('session/disposed' as never, onDisposed as never, { global: true } as never)
    const onAbort = (): void => { queue.close() }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      for await (const frame of queue) {
        if (signal.aborted) break
        yield frame
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      offFrame()
      offDisposed()
      queue.close()
    }
  }

  /**
   * Follow one session, resuming it first when this process has not loaded it.
   *
   * Asynchronous because resuming is: a cold Session has to be read off disk
   * before there is a log to follow. The stream itself is unchanged once the
   * Session exists.
   */
  async followSession(
    hostId: string,
    sessionId: string,
    cursor: number,
    signal: AbortSignal,
  ): Promise<AsyncIterable<SessionStreamFrame>> {
    const live = await this.assertCanFollow(sessionId, cursor)
    return followLiveSession(this.ctx, live, cursor, {
      hostId,
      heartbeat: this.#heartbeat,
      signal,
    })
  }

  /**
   * Browser-authenticated path of the remote DSH Web UI, relative to its origin.
   *
   * The Token plugin *publishes* the launch-token URL through
   * `webserver/entry-url` as `{ label, url, open }` entries. Only an address
   * carrying exactly one non-empty `token` parameter is accepted: an entry
   * contributed for another purpose must never be handed out as a credential.
   *
   * The base is the listener origin rather than `webApp.getAdvertisedUrl()`. The
   * tunnel maps its local root onto this listener's root, so a `publicUrl`
   * carrying a path prefix would name a path the tunnel does not serve.
   *
   * @throws RemoteProtocolError when DSH publishes no launch-token URL.
   */
  webUrl(): WebUrlResult {
    let origin: string
    try {
      origin = this.ctx.webServer.getOrigin()
    } catch (error) {
      throw new RemoteProtocolError({
        code: 'web/launch-url-unavailable',
        message: 'this host publishes no launch-token Web UI URL before the listener binds',
        cause: error,
      })
    }
    const url = this.#publishedEntryUrl(origin)
    if (url === undefined) {
      throw new RemoteProtocolError({
        code: 'web/launch-url-unavailable',
        message: 'this host publishes no launch-token Web UI URL',
      })
    }
    return { path: `${url.pathname}${url.search}` }
  }

  /** The launch-token URL DSH publishes for its own Web UI, when it publishes one. */
  #publishedEntryUrl(origin: string): URL | undefined {
    return publishedEntryUrl(this.ctx, origin)
  }

  // --------------------------------------------------------------------------
  // Model catalog
  // --------------------------------------------------------------------------

  /**
   * Describe the model catalog this host can actually route to.
   *
   * A local mirror Session runs on the *local* Host, so its model selector only
   * knows the local provider list. Reading the remote catalog lets the client
   * avoid forwarding a selection this host cannot serve, instead of learning
   * about it from a rejected prompt.
   */
  async modelCatalog(): Promise<ModelCatalogResult> {
    const llm = this.ctx.get('llm') as {
      listProviders(): readonly { id: string; name: string }[]
      listModels(provider: string): Promise<readonly { id: string; name?: string; description?: string; badge?: string }[]>
      resolveModelInfo?(provider: string, model: string): Promise<{
        reasoning?: { efforts: readonly { id: string; name: string; description?: string }[]; defaultEffort?: string }
      }>
    } | undefined
    const empty = (): ModelCatalogResult => ({
      default: { ...FALLBACK_CATALOG_DEFAULT },
      routableProviders: [],
      groups: [],
      failures: [],
    })
    try {
      if (llm === undefined) {
        throw new RemoteProtocolError({
          code: 'agent/not-ready',
          message: 'this host composes no llm registry, so it has no model catalog',
        })
      }
      const providers = llm.listProviders()
      const groups: RemoteModelGroup[] = []
      const failures: RemoteModelFailure[] = []
      for (const provider of providers) {
        try {
          const models = await llm.listModels(provider.id)
          const entries: RemoteModel[] = []
          for (const model of models) {
            let reasoning: RemoteModelReasoning | undefined
            try {
              const resolved = await llm.resolveModelInfo?.(provider.id, model.id)
              const source = resolved?.reasoning
              if (source !== undefined) {
                reasoning = {
                  efforts: source.efforts.map(effort => ({
                    id: effort.id,
                    name: effort.name,
                    ...effort.description === undefined ? {} : { description: effort.description },
                  })),
                  ...source.defaultEffort === undefined ? {} : { defaultEffort: source.defaultEffort },
                }
              }
            } catch {
              // Reasoning metadata is optional; a failure must not drop the model.
            }
            entries.push({
              id: model.id,
              name: model.name ?? model.id,
              ...model.description === undefined ? {} : { description: model.description },
              ...reasoning === undefined ? {} : { reasoning },
              ...model.badge === undefined ? {} : { badge: model.badge },
            })
          }
          if (entries.length > 0) groups.push({ id: provider.id, name: provider.name, models: entries })
        } catch (error) {
          failures.push({
            id: provider.id,
            name: provider.name,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (groups.length === 0) return { ...empty(), failures }
      const defaultSelection = this.#defaultSelectionForCatalog(groups)
      return {
        default: defaultSelection,
        routableProviders: groups.map(group => group.id),
        groups,
        failures,
      }
    } catch (error) {
      this.ctx.logger.warn('dsh-waypoint-agent: model catalog failed: %s', String(error))
      throw error
    }
  }

  /**
   * Deployment default when it is routable here, otherwise the first routable
   * model. {@link catalogDefaultSelection} owns the rule.
   */
  #defaultSelectionForCatalog(
    groups: readonly RemoteModelGroup[],
  ): { provider: string; model: string } {
    let current: { provider?: unknown; model?: unknown } | undefined
    try {
      const defaults = this.ctx.get('agentDefaultModel') as
        | { currentSelection?: () => { provider?: unknown; model?: unknown } }
        | undefined
      current = defaults?.currentSelection?.()
    } catch {
      // An unavailable default-model service is not a reason to advertise
      // nothing: the first routable model is still a truthful answer.
      current = undefined
    }
    return catalogDefaultSelection(groups, current)
  }

  /**
   * Dispose the runtime surfaces this service owns.
   *
   * The state file is deliberately left untouched: it records the last process
   * that bound a listener, and whether that process still serves is answered by
   * the host-side probe, not by a note written on the way out.
   */
  async dispose(): Promise<void> {
    this.#heartbeat.dispose()
    this.terminals.dispose()
    this.bundles.dispose()
  }

  async #bindListener(): Promise<void> {
    const port = this.ctx.webServer.port
    if (port === undefined) {
      throw new RemoteProtocolError({
        code: 'agent/not-ready',
        message: 'dsh-waypoint-agent requires an active web listener with a bound port',
      })
    }
    const url = this.ctx.webServer.getOrigin()
    this.#state = withListener(this.#baseState, { port, url })
    await writeState(this.config.stateFile, this.#state)
  }

  #archivedSessionIds(): Set<string> {
    return new Set(this.ctx.workspaceRegistry.archivedSessionIds.map(String))
  }

  async #persistedBySession(): Promise<Map<string, SessionPersistenceSnapshot>> {
    try {
      const snapshots = await this.ctx.sessionPersistence.list()
      return new Map(snapshots.map(snapshot => [String(snapshot.header.id), snapshot]))
    } catch (error) {
      this.ctx.logger.warn('dsh-waypoint-agent: session persistence list failed: %s', String(error))
      return new Map()
    }
  }

}

/**
 * Recognize DSH's model-availability rejection.
 *
 * `sessionController.selectModel` throws a `RemoteError` carrying
 * `code: 'session/model-unavailable'` and `{ provider, model }` details when the
 * requested provider/model is absent from this host's catalog. The class is not
 * exported, so the stable `code` field is the contract we match on.
 */
function isModelUnavailableError(error: unknown): error is { code: 'session/model-unavailable'; message?: unknown; details?: unknown } {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'session/model-unavailable'
}

/**
 * Translate a model-availability rejection into a protocol error.
 *
 * Any other error is returned untouched so genuine faults keep their own
 * reporting path instead of being mislabelled as a model problem.
 */
function translateModelSelectionError(error: unknown, request: SelectModelRequest): unknown {
  if (!isModelUnavailableError(error)) return error
  const details = typeof error.details === 'object' && error.details !== null
    ? error.details as { provider?: unknown; model?: unknown }
    : {}
  return new RemoteProtocolError({
    code: 'session/model-unavailable',
    message: `model ${request.provider}/${request.model} is not available on this remote host`,
    // Not retryable: resending the same selection cannot succeed.
    retryable: false,
    details: {
      provider: typeof details.provider === 'string' ? details.provider : request.provider,
      model: typeof details.model === 'string' ? details.model : request.model,
    },
  })
}

/**
 * Rename a Session on this host, translating the title service's refusal.
 *
 * The local plugin forwards a rename instead of writing its own projection, so
 * this function is where "the remote owns the title" becomes true: it goes
 * through `sessionController.rename`, which resumes a cold Session first and
 * then hands the text to `sessionTitle.rename` — the only writer of
 * `session/title`. Resuming matters: a mirror can be adopted from persistence
 * and be cold here, and a title service call on a Session that is not resident
 * would fail with "not live in this store" for a Session that plainly exists.
 *
 * Separated from {@link RemoteAgentService.renameSession} so the forwarding and
 * its two translations can be exercised without booting Cordis.
 *
 * @param ctx - host context carrying `sessionController`.
 * @param sessionId - Session to rename.
 * @param title - proposed title, unmodified.
 * @returns the title this host accepted.
 * @throws RemoteProtocolError for a rejected title or an unknown Session.
 */
export async function renameForwardedSession(
  ctx: Context,
  sessionId: string,
  title: string,
): Promise<RenameSessionResult> {
  try {
    const accepted = await ctx.sessionController.rename({ sessionId: sessionId as SessionId, title })
    return { title: accepted.title }
  } catch (error) {
    throw translateRenameError(error, sessionId)
  }
}

/**
 * Fork one Session on this host through its own Session controller.
 *
 * The cut is the owner's: `sessionController.fork` reads the source prefix from
 * *this* log, composes the source Agent's preset here, and attaches the child to
 * the source Session's workspace. That is precisely what a mirrored client cannot
 * do from its replay, and why the operation travels instead of being emulated.
 *
 * Separated from {@link RemoteAgentService.forkSession} so the forwarding and its
 * two refusals can be exercised without booting Cordis.
 *
 * @param ctx - host context carrying `sessionController`.
 * @param sessionId - Session to fork.
 * @param request - optional inclusive boundary in this log's numbering, plus
 *   permission to migrate the source as a side effect.
 * @returns the new Session's remote id.
 * @throws RemoteProtocolError when this host will not fork the source.
 */
export async function forkForwardedSession(
  ctx: Context,
  sessionId: string,
  request: ForkSessionRequest,
): Promise<ForkSessionResult> {
  const controller = (ctx as unknown as {
    sessionController?: {
      fork?: (request: {
        readonly sessionId: SessionId
        readonly atSeq?: number
        readonly allowMigration?: boolean
      }) => Promise<{ readonly sessionId: SessionId }>
    }
  }).sessionController
  if (controller?.fork === undefined) {
    throw new RemoteProtocolError({
      code: 'session/fork-unavailable',
      message: `this host's DSH cannot fork a Session; ${sessionId} was not forked`,
      details: { sessionId },
    })
  }
  try {
    const child = await controller.fork({
      sessionId: sessionId as SessionId,
      ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
      ...request.allowMigration === undefined ? {} : { allowMigration: request.allowMigration },
    })
    return { sessionId: String(child.sessionId) }
  } catch (error) {
    throw translateForkError(error, sessionId)
  }
}

/**
 * Translate the controller's rename rejections into protocol codes.
 *
 * `sessionController.rename` answers two codes a caller can act on:
 * `session/title-invalid` when the title service refuses the text, and
 * `session/not-found` when persistence cannot produce the Session. Both are
 * reported as themselves, because the local side distinguishes them: the first
 * is the user's to fix, the second means the mirror is stale. Everything else is
 * returned untouched so a genuine fault keeps its own reporting path rather than
 * being mislabelled as a bad title.
 */
function translateRenameError(error: unknown, sessionId: string): unknown {
  const code = remoteErrorCode(error)
  const message = error instanceof Error && error.message !== ''
    ? error.message
    : `failed to rename session "${sessionId}"`
  if (code === 'session/title-invalid') {
    return new RemoteProtocolError({ code: 'session/title-invalid', message, details: { sessionId } })
  }
  if (code === 'session/not-found') {
    return new RemoteProtocolError({ code: 'session/not-found', message, details: { sessionId } })
  }
  return error
}

/**
 * Translate the workspace registry's archive rejections into protocol codes.
 *
 * `workspaceRegistry.archiveSession` refuses for two reasons a caller can act
 * on, and neither may arrive as `internal` with HTTP 409:
 *
 * - `WorkspaceUnknownSessionError`: the id is in neither the live set nor
 *   session persistence. That is a permanent miss, and `internal` advertises
 *   `retryable: true` (`errors.ts`, `isRetryableCode`), so the mirror retried an
 *   archive that could never succeed.
 * - `WorkspaceActiveSessionError`: nothing was written because a
 *   `workspace/session-activity` listener reports running work. Retrying is
 *   pointless until that work stops, which is a fact about the Session rather
 *   than a fault in this host.
 *
 * These are matched by `error.name`, not by `remoteErrorCode`: neither class
 * carries a `code` property (see `@deepseek-ai/dsh-workspace`'s
 * `lib/index.js`), so the code path every other translator uses returns
 * `undefined` for both. Their `name` is the stable identifier — the classes are
 * declared `class WorkspaceUnknownSessionError extends Error` and DSH sets
 * `this.name` in the constructor.
 *
 * The unknown-session case maps to the existing `session/not-found` (404,
 * `retryable: false`). The active case has no protocol code of its own:
 * `session/agent-busy` means "a continuation was refused, retry after the turn
 * ends", which would tell the client the opposite of what happened, and
 * `session/not-live` is documented as the cold-Session answer to routes that
 * need the live log. A new code would be a client-visible protocol change
 * requiring `docs/internals/protocol.md` and the `protocol-surface.mjs`
 * export-inventory gate, so this maps to `session/not-found` too and lets the
 * sentence name the actual state.
 *
 * Everything else is returned untouched, so a genuine storage fault keeps its
 * own reporting path instead of being mislabelled as a missing Session.
 *
 * @param error - whatever `workspaceRegistry` rejected with.
 * @param sessionId - the Session the operation named.
 * @param verb - the operation, for the fallback sentence.
 * @returns the error to throw: a translated `RemoteProtocolError`, or the original.
 */
function translateArchiveError(error: unknown, sessionId: string, verb: 'archive' | 'unarchive'): unknown {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error && error.message !== ''
    ? error.message
    : `failed to ${verb} session "${sessionId}"`
  if (name === 'WorkspaceUnknownSessionError' || name === 'WorkspaceActiveSessionError') {
    return new RemoteProtocolError({
      code: 'session/not-found',
      message,
      details: { sessionId },
    })
  }
  return error
}

/**
 * Translate the controller's fork rejections into protocol codes.
 *
 * DSH answers a fork it will not perform with facts about its own log:
 * `session/fork-unavailable` (no completed turn, or an `atSeq` that names no
 * event), `session/migration-required` (the source log is from an older format
 * and `allowMigration` is false) and `session/not-found`. All three are answers
 * a client acts on rather than faults, so they travel as themselves; the host's
 * sentence goes with them, because "no completed turn to fork from" is the only
 * useful thing to show. Everything else — a workspace attach failure, a
 * composition error — is this host's own fault and is reported as `internal`
 * with its message intact instead of being flattened into a generic sentence.
 *
 * @param error - whatever `sessionController.fork` rejected with.
 * @param sessionId - Session the caller asked to fork.
 * @returns the error to throw.
 */
function translateForkError(error: unknown, sessionId: string): unknown {
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (code === 'session/not-found') {
    return new RemoteProtocolError({ code: 'session/not-found', message, details: { sessionId } })
  }
  // Both fork refusals travel as themselves. They are not interchangeable: the
  // browser offers "open the source Session and finish migrating" for the second
  // one and only reports "no completed turn" for the first, so folding them here
  // would take an actionable failure and present it as a dead end.
  if (code === 'session/fork-unavailable' || code === 'session/migration-required') {
    return new RemoteProtocolError({
      code,
      message: message === '' ? `session "${sessionId}" could not be forked on this host` : message,
      details: { sessionId },
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `failed to fork session "${sessionId}"` : message,
    details: { sessionId },
    cause: error,
  })
}

/**
 * The subagent runtime as far as one start needs it.
 *
 * Structural rather than an import: this package deliberately carries no
 * dependency on `dsh-subagent`, and a profile that composes none must fail the
 * route instead of the module.
 */
interface ForwardedSubagentRuntime {
  getProvider?(name: string): unknown
  startActivation(spec: {
    readonly provider: string
    readonly label: string
    readonly prompt: readonly { readonly type: string; readonly [key: string]: unknown }[]
    readonly delivery: 'parent' | 'caller'
    readonly parent: unknown
    readonly signal: AbortSignal
    readonly name?: string
    readonly cwd?: string
    readonly agentPreset?: string
    readonly maxDepth?: number
    readonly outputSchema?: unknown
  }): Promise<ForwardedSubagentActivation>
}

/** Admits one forwarded file for a start and answers the reference it stored. */
export type AdmitForwardedFileReference = (
  sessionId: string,
  data: string,
  name: string | undefined,
) => Promise<unknown>

/** One forwarded image for a start: canonical base64 plus the declared media type. */
export interface ForwardedImageInput {
  readonly data: string
  readonly mediaType: string
  readonly name?: string
}

/**
 * Admits a start's forwarded images as one batch and answers the normalized
 * references the child's content blocks cite, in the same order.
 */
export type AdmitForwardedImages = (
  sessionId: string,
  images: readonly ForwardedImageInput[],
) => Promise<readonly unknown[]>

/**
 * Start one subagent under a Session on this host.
 *
 * The child belongs here: DSH binds it to the live parent Agent, seeds a `fork`
 * child from that Session's own log, and runs the child's tools in this
 * execution world. Separated from the route so the start and its translations
 * can be exercised without booting Cordis, and so a cold parent goes through the
 * same {@link resolveLiveAgent} resolution every other session-scoped write uses.
 *
 * @param ctx - host context carrying `subagents`, `sessionController` and `agents`.
 * @param sessionId - Session that becomes the child's parent.
 * @param request - backend, first prompt and the optional task options.
 * @param receipts - registry the returned activation is kept in, so its result and
 *   its `dispose` stay reachable after this request answers.
 * @param admitFile - admits one forwarded file's bytes on this host and answers
 *   the reference the child's message cites. Injected rather than read from `ctx`
 *   because the admission lives on {@link RemoteAgentService}, which owns the
 *   `fileUploads` lookup and the refusal translation; a caller without one may
 *   only send text, which is what the module-level tests exercise.
 * @param admitImages - admits every forwarded image of the start through this
 *   host's `attachments.admitPromptContent` and answers the normalized
 *   references in prompt order. Separate from `admitFile` because the two are
 *   different admission paths, and optional for the same reason: a caller
 *   without one can still send text and files.
 * @returns the child's Session id, the name DSH assigned it, and its first message.
 * @throws RemoteProtocolError for an incapable host, an unknown backend, a
 *   refused start, a parent that cannot be resolved, or a file this host will not
 *   admit.
 */
export async function startForwardedSubagent(
  ctx: Context,
  sessionId: string,
  request: StartSubagentRequest,
  receipts: SubagentReceipts,
  admitFile?: AdmitForwardedFileReference,
  admitImages?: AdmitForwardedImages,
): Promise<StartSubagentResult> {
  const subagents = ctx.get('subagents') as ForwardedSubagentRuntime | undefined
  if (subagents === undefined || typeof subagents.startActivation !== 'function') {
    throw new RemoteProtocolError({
      code: 'subagent/unsupported',
      message: `this host's DSH composes no subagent runtime; no child was started for ${sessionId}`,
      details: { sessionId },
    })
  }
  // Ask the registry first when this release exposes one: the answer can name the
  // backend the caller asked for, while DSH's own refusal sentence is the same
  // for every absent name.
  if (typeof subagents.getProvider === 'function' && subagents.getProvider(request.provider) === undefined) {
    throw unknownSubagentProvider(request.provider, sessionId)
  }
  // Nothing is admitted before the start is known to be possible: an unknown
  // backend used to leave the bytes stored under a child that never existed.
  // Text is passed through as it arrived; a file is admitted here, after the
  // backend check and before the parent is resolved, because admission is the
  // step that may resume a cold parent.
  // Images of one start are admitted as one batch before any of them is cited,
  // because the host's per-message count and byte limits apply to the batch.
  const imageParts = request.prompt.filter(
    (part): part is Extract<StartSubagentRequest['prompt'][number], { type: 'image' }> => part.type === 'image',
  )
  let imageRefs: readonly unknown[] = []
  if (imageParts.length > 0) {
    if (admitImages === undefined) {
      throw new RemoteProtocolError({
        code: 'subagent/unsupported',
        message: 'this host cannot admit a forwarded image for a subagent prompt',
        details: { sessionId },
      })
    }
    imageRefs = await admitImages(sessionId, imageParts.map(part => ({
      data: part.data,
      mediaType: part.mediaType,
      ...part.name === undefined ? {} : { name: part.name },
    })))
    if (imageRefs.length !== imageParts.length) {
      throw new RemoteProtocolError({
        code: 'internal',
        message: `this host returned ${String(imageRefs.length)} image references for ${String(imageParts.length)} forwarded images`,
        details: { sessionId },
      })
    }
  }
  let nextImage = 0
  const prompt = await Promise.all(request.prompt.map(async (part) => {
    if (part.type === 'text') return { type: 'text' as const, text: part.text }
    if (part.type === 'image') {
      return { type: 'image' as const, attachment: imageRefs[nextImage++] }
    }
    if (admitFile === undefined) {
      throw new RemoteProtocolError({
        code: 'subagent/unsupported',
        message: 'this host cannot admit a forwarded file for a subagent prompt',
        details: { sessionId },
      })
    }
    return {
      type: 'file' as const,
      attachment: await admitFile(sessionId, part.data, part.name),
    }
  }))
  const parent = await resolveLiveAgent(ctx, sessionId)
  let reservation
  try {
    reservation = receipts.reserve(sessionId)
  } catch (error) {
    if (error instanceof SubagentReceiptCapacityError) {
      throw new RemoteProtocolError({
        code: 'subagent/refused',
        message: error.message,
        details: { sessionId, provider: request.provider, reason: 'RECEIPT_LIMIT_REACHED' },
        cause: error,
      })
    }
    throw error
  }
  let recorded = false
  let activation: ForwardedSubagentActivation
  try {
    activation = await subagents.startActivation({
      provider: request.provider,
      label: request.label,
      prompt,
      delivery: request.delivery,
      parent,
      // Publication happens inside this call, and the child is closed later through
      // `dispose()` on the activation this returns — which the caller reaches over
      // `POST …/subagents/:childId/dispose`, not as a cancel of the child's turn. A
      // signal that never fires is therefore the honest value: aborting it would
      // cancel the caller's request rather than the child it already started.
      signal: new AbortController().signal,
      ...request.name === undefined ? {} : { name: request.name },
      ...request.cwd === undefined ? {} : { cwd: request.cwd },
      ...request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset },
      ...request.maxDepth === undefined ? {} : { maxDepth: request.maxDepth },
      ...request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema },
    })
  } catch (error) {
    receipts.release(reservation)
    throw translateSubagentStartError(error, sessionId, request)
  }
  const childId = String(activation.childId)
  // Keep the handle. `result` and `dispose` are the verbs the caller owns, and
  // neither can be rebuilt later from the child's log: one is DSH's computed
  // contract value, the other closes *this* activation rather than a turn.
  try {
    receipts.record(sessionId, activation, reservation)
    recorded = true
  } finally {
    if (!recorded) receipts.release(reservation)
  }
  // The name is display text only; a runtime that answers without one still gets
  // a usable address back rather than an empty label in the client.
  return {
    childId,
    name: typeof activation.name === 'string' && activation.name !== '' ? activation.name : childId,
    ...typeof activation.messageId === 'string' ? { messageId: activation.messageId } : {},
  }
}

/**
 * Report one activation this host started.
 *
 * A missing receipt is not a fault to retry: the activation was never created
 * here, or this process restarted and the handle died with it, so its result is
 * no longer obtainable at all.
 *
 * @param receipts - this process's activation handles.
 * @param sessionId - Session that owns the child.
 * @param childId - the child Session id the start answered with.
 * @returns the observation.
 * @throws RemoteProtocolError `subagent/unknown-child` when no receipt is addressable.
 */
export function observeForwardedSubagent(
  receipts: SubagentReceipts,
  sessionId: string,
  childId: string,
): SubagentObservation {
  return receipts.observe(sessionId, childId) ?? (() => { throw unknownSubagentChild(sessionId, childId) })()
}

/**
 * Close one activation this host started — `activation.dispose()` on the process
 * that owns it.
 *
 * A teardown failure travels as `subagent/refused` with DSH's own sentence: the
 * child may still be running, and hiding that would leave it running invisibly.
 *
 * @param receipts - this process's activation handles.
 * @param sessionId - Session that owns the child.
 * @param childId - the child Session id the start answered with.
 * @throws RemoteProtocolError `subagent/unknown-child`, or `subagent/refused`.
 */
export async function disposeForwardedSubagent(
  receipts: SubagentReceipts,
  sessionId: string,
  childId: string,
): Promise<void> {
  const outcome = await closeForwardedSubagent(receipts, sessionId, childId)
  if (outcome === 'unknown') throw unknownSubagentChild(sessionId, childId)
}

/**
 * Close one activation and say what the host could prove about it.
 *
 * `terminal` is a handle whose run already settled or was already closed by a
 * caller; its full receipt may have been evicted while a tombstone remembers it,
 * and repeating `dispose` is still the accepted no-op DSH promises. `disposed`
 * is an activation closed by this request. `unknown` is neither: this process
 * holds no handle and no terminal proof, so the caller must not report release
 * as confirmed.
 * @param receipts - this process's activation handles.
 * @param sessionId - Session that owns the child.
 * @param childId - the child Session id the start answered with.
 * @returns the outcome of this close.
 * @throws RemoteProtocolError `subagent/refused` for a teardown failure.
 */
export async function closeForwardedSubagent(
  receipts: SubagentReceipts,
  sessionId: string,
  childId: string,
): Promise<'disposed' | 'terminal' | 'unknown'> {
  try {
    return await receipts.closeActivation(sessionId, childId)
  } catch (error) {
    if (error instanceof RemoteProtocolError) throw error
    throw new RemoteProtocolError({
      code: 'subagent/refused',
      message: messageOf(error) === '' ? `could not close the subagent activation ${childId}` : messageOf(error),
      details: { sessionId, childId },
      cause: error,
    })
  }
}

/** The refusal for an activation this process does not hold for that parent. */
function unknownSubagentChild(sessionId: string, childId: string): RemoteProtocolError {
  return new RemoteProtocolError({
    code: 'subagent/unknown-child',
    message: `this host holds no activation for subagent ${childId} under ${sessionId}`,
    details: { sessionId, childId },
  })
}

/** The refusal for a backend this host's composition does not mount. */
function unknownSubagentProvider(provider: string, sessionId: string): RemoteProtocolError {
  return new RemoteProtocolError({
    code: 'subagent/unknown-provider',
    message: `this host composes no subagent backend named "${provider}"; no child was started for ${sessionId}`,
    details: { sessionId, provider },
  })
}

/**
 * Verify that a forwarded child belongs to the parent the route names.
 *
 * DSH's `subagents.prompt` authorizes the target through the child's own
 * creation ancestry, but it never sees the parent this route carries; an
 * address that named the wrong parent would otherwise be accepted and land on a
 * child the caller was not authorized for. The header is the durable statement
 * of that relationship, so a live child is read from `ctx.sessions` and a cold
 * one from persistence without resuming it.
 *
 * @param ctx - host context carrying `sessions` and `sessionPersistence`.
 * @param parentSessionId - parent Session named by the route.
 * @param childId - child Session named by the route.
 * @throws RemoteProtocolError `subagent/not-resumable` when the host holds no
 *   such child, or `subagent/unauthorized` when the child's durable parent is
 *   another Session.
 */
async function assertSubagentChild(
  ctx: Context,
  parentSessionId: string,
  childId: string,
): Promise<void> {
  const header = await readSessionHeader(ctx, childId)
  if (header === undefined) {
    throw new RemoteProtocolError({
      code: 'subagent/not-resumable',
      message: `subagent ${childId} is not available on this host`,
      details: { childSessionId: childId },
    })
  }
  if (String(header.parentSession ?? '') !== parentSessionId) {
    throw new RemoteProtocolError({
      code: 'subagent/unauthorized',
      message: `subagent ${childId} is not a child of ${parentSessionId}`,
      details: { childSessionId: childId },
    })
  }
}

/**
 * Read one Session header from the live table or persistence without resuming.
 *
 * Both lookups are structural because a profile can compose them separately;
 * a missing service or a persistence error answers `undefined` rather than
 * turning an authorization check into a server fault.
 *
 * @param ctx - host context carrying `sessions` and/or `sessionPersistence`.
 * @param sessionId - Session to inspect.
 * @returns the durable header, when either source holds it.
 */
async function readSessionHeader(ctx: Context, sessionId: string): Promise<SessionHeader | undefined> {
  const sessions = ctx.get('sessions') as
    | { get?(id: SessionId): { readonly header: SessionHeader } | undefined }
    | undefined
  const live = sessions?.get?.(sessionId as SessionId)
  if (live?.header !== undefined) return live.header
  const persistence = ctx.get('sessionPersistence') as
    | { stat?(id: SessionId): Promise<{ readonly header: SessionHeader } | undefined> }
    | undefined
  if (typeof persistence?.stat !== 'function') return undefined
  try {
    return (await persistence.stat(sessionId as SessionId))?.header
  } catch {
    return undefined
  }
}

/**
 * Resolve the Session a forwarded file should be staged under.
 *
 * `fileUploads.uploadStream` admits only ordinary Sessions (`origin` is not
 * `subagent`), while a nested child's direct parent is itself a child. Files
 * are stored content-addressed, so staging under the subtree's ordinary
 * ancestor produces the exact reference the child message cites.
 *
 * @param ctx - host context for live and persisted headers.
 * @param sessionId - Session the forwarded subagent route names.
 * @returns the first non-subagent Session up the parent chain, or the input
 *   when no header proves a different one.
 */
async function ordinaryStagingSession(ctx: Context, sessionId: string): Promise<string> {
  const seen = new Set<string>()
  let current = sessionId
  for (let depth = 0; depth < 64; depth++) {
    if (seen.has(current)) break
    seen.add(current)
    const header = await readSessionHeader(ctx, current)
    if (header === undefined) break
    if (header.origin !== 'subagent') return current
    const parent = header.parentSession === undefined ? '' : String(header.parentSession)
    if (parent === '') break
    current = parent
  }
  return current
}

/** The subagent control methods this composition provides, or undefined. */
function subagentControlOf(ctx: Context): ForwardedSubagentControl | undefined {
  return contextService<ForwardedSubagentControl>(ctx, 'subagents')
}

/**
 * Deliver one browser-authored message to a continuable child on this host.
 *
 * The image parts travel as encoded bytes and are admitted by the host's own
 * `subagents.prompt` (which calls `admitPromptContent`), so this function never
 * pre-admits images: doing so would mint a reference its own call cannot
 * resolve. A `file` part is admitted here through the caller's `admitFile`
 * (the host stages its bytes under an ordinary ancestor Session and returns a
 * content-addressed reference), because `subagents.prompt` passes a file
 * reference through `admitPromptContent` without touching its own store.
 *
 * @param ctx - host context carrying `subagents`.
 * @param parentSessionId - parent Session named by the route.
 * @param childId - child Session named by the route.
 * @param request - identity, delivery, content and optional browser zone.
 * @param signal - caller cancellation, forwarded to the host.
 * @param admitFile - stages one forwarded file's bytes and returns its
 *   reference; absent on a host that cannot admit files, in which case a file
 *   part is refused before anything is sent.
 * @returns the accepted message's inbox identity.
 * @throws RemoteProtocolError for an incapable host, a wrong parent, or a
 *   refusal translated into the subagent error vocabulary.
 */
export async function promptForwardedSubagent(
  ctx: Context,
  parentSessionId: string,
  childId: string,
  request: SubagentPromptRequest,
  signal?: AbortSignal,
  admitFile?: AdmitForwardedFileReference,
): Promise<SubagentPromptReceipt> {
  const control = subagentControlOf(ctx)
  if (typeof control?.prompt !== 'function') {
    throw new RemoteProtocolError({
      code: 'subagent/unsupported',
      message: `this host's DSH cannot prompt a subagent; nothing was sent to ${childId}`,
      details: { childSessionId: childId },
    })
  }
  await assertSubagentChild(ctx, parentSessionId, childId)
  const hasFile = request.content.some(part => (part as { type?: unknown }).type === 'file')
  if (hasFile && admitFile === undefined) {
    throw new RemoteProtocolError({
      code: 'subagent/unsupported',
      message: `this host cannot admit a forwarded file for a subagent prompt; nothing was sent to ${childId}`,
      details: { childSessionId: childId },
    })
  }
  let content: readonly unknown[] = request.content
  if (hasFile && admitFile !== undefined) {
    content = await Promise.all(
      request.content.map(async part => {
        const record = part as { type?: unknown; data?: unknown; name?: unknown }
        if (record.type !== 'file') return part
        if (typeof record.data !== 'string') {
          throw new RemoteProtocolError({
            code: 'request/invalid',
            message: 'file part is invalid',
          })
        }
        const attachment = await admitFile(
          parentSessionId,
          record.data,
          typeof record.name === 'string' ? record.name : undefined,
        )
        return { type: 'file' as const, attachment }
      }),
    )
  }
  try {
    const receipt = await control.prompt(
      { ...request, childSessionId: childId, content },
      signal ?? new AbortController().signal,
    )
    return { messageId: String(receipt.messageId) }
  } catch (error) {
    throw translateSubagentPromptError(error, childId, signal)
  }
}

/**
 * Interrupt a running child's turn on this host.
 *
 * DSH's `interruptByUser` is synchronous; wrapping the value in a resolved
 * promise keeps the route's shape uniform. An absent service or missing child
 * is refused before anything is called, for the same reason as a prompt.
 *
 * @param ctx - host context carrying `subagents`.
 * @param parentSessionId - parent Session named by the route.
 * @param childId - child Session named by the route.
 * @returns the host's admission receipt.
 */
export async function interruptForwardedSubagent(
  ctx: Context,
  parentSessionId: string,
  childId: string,
): Promise<SubagentInterruptReceipt> {
  const control = subagentControlOf(ctx)
  if (typeof control?.interruptByUser !== 'function') {
    throw new RemoteProtocolError({
      code: 'subagent/unsupported',
      message: `this host's DSH cannot interrupt a subagent; nothing was sent to ${childId}`,
      details: { childSessionId: childId },
    })
  }
  await assertSubagentChild(ctx, parentSessionId, childId)
  try {
    await control.interruptByUser(childId)
    return { accepted: true }
  } catch (error) {
    throw translateSubagentInterruptError(error, childId)
  }
}

/**
 * Record one user-authority model selection on a durable child of this host.
 *
 * The child must belong to the parent the route names. The call goes to DSH's
 * own `selectModelByUser`, never to the Session-level controller or an ancestor
 * authority; DSH validates the choice and confirms its persistence barrier.
 */
export async function selectForwardedSubagentModel(
  ctx: Context,
  parentSessionId: string,
  childId: string,
  request: SelectModelRequest,
  signal?: AbortSignal,
  ): Promise<SelectedModelResult> {
  const control = subagentControlOf(ctx)
  if (typeof control?.selectModelByUser !== 'function') {
    throw new RemoteProtocolError({
      code: 'subagent/unsupported',
      message: `this host's DSH cannot select a model for a subagent; nothing changed for ${childId}`,
      details: { childSessionId: childId },
    })
  }
  await assertSubagentChild(ctx, parentSessionId, childId)
  try {
    const receipt = await control.selectModelByUser(
      {
        childSessionId: childId,
        provider: request.provider,
        model: request.model,
        ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
      },
      signal ?? new AbortController().signal,
    )
    const selected = receipt.selected
    return {
      selected: {
        provider: selected.provider,
        model: selected.model,
        ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort },
      },
    }
  } catch (error) {
    throw translateSubagentModelError(error, childId)
  }
}

/** Map DSH's selection refusal to the wire without turning uncertainty into success. */
function translateSubagentModelError(error: unknown, childId: string): unknown {
  if (error instanceof RemoteProtocolError) return error
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (code === 'gateway/cancelled') {
    return new RemoteProtocolError({
      code: 'request/invalid',
      message: 'subagent model selection was cancelled',
      details: { childSessionId: childId },
      cause: error,
    })
  }
  const mapped = code === 'subagent/model-selection-unconfirmed'
    ? 'subagent/model-unconfirmed'
    : code === 'subagent/model-unavailable'
      ? 'subagent/model-unavailable'
      : code === 'subagent/model-selection-unavailable'
        ? 'subagent/model-selection-unavailable'
        : code === 'subagent/unauthorized'
          ? 'subagent/unauthorized'
          : code === 'subagent/not-resumable'
            ? 'subagent/not-resumable'
            : code === 'gateway/bad-request'
                ? 'request/invalid'
                : undefined
  if (mapped !== undefined) {
    return new RemoteProtocolError({
      code: mapped,
      message: message === '' ? (mapped === 'subagent/model-unconfirmed'
        ? 'the child model choice may have changed, but persistence could not be confirmed'
        : mapped === 'request/invalid'
          ? 'the subagent model selection was cancelled or malformed'
          : 'the host refused the subagent model selection') : message,
      details: { childSessionId: childId, ...code === undefined ? {} : { remoteCode: code } },
      cause: error,
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `failed to select a model for subagent ${childId}` : message,
    details: { childSessionId: childId },
    cause: error,
  })
}

/** Map one host refusal from `subagents.prompt` into this protocol's codes. */
function translateSubagentPromptError(
  error: unknown,
  childId: string,
  signal: AbortSignal | undefined,
): unknown {
  if (error instanceof RemoteProtocolError) return error
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (signal?.aborted === true || code === 'gateway/cancelled') {
    return new RemoteProtocolError({
      code: 'request/invalid',
      message: 'subagent prompt was cancelled',
      details: { childSessionId: childId },
      cause: error,
    })
  }
  if (code === 'gateway/bad-request') {
    return new RemoteProtocolError({
      code: 'request/invalid',
      message: message === '' ? 'invalid subagent prompt request' : message,
      details: { childSessionId: childId },
      cause: error,
    })
  }
  if (
    code === 'subagent/not-resumable'
    || code === 'subagent/unauthorized'
    || code === 'subagent/delivery-unavailable'
    || code === 'subagent/attachment-invalid'
    || code === 'subagent/invalid-time-zone'
  ) {
    return new RemoteProtocolError({
      code,
      message: message === '' ? 'the subagent prompt was refused' : message,
      details: { childSessionId: childId },
      cause: error,
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `failed to prompt subagent ${childId}` : message,
    details: { childSessionId: childId },
    cause: error,
  })
}

/** Map one host refusal from `subagents.interruptByUser` into this protocol's codes. */
function translateSubagentInterruptError(error: unknown, childId: string): unknown {
  if (error instanceof RemoteProtocolError) return error
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (code === 'gateway/bad-request') {
    return new RemoteProtocolError({
      code: 'request/invalid',
      message: message === '' ? 'invalid subagent interrupt request' : message,
      details: { childSessionId: childId },
      cause: error,
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `failed to interrupt subagent ${childId}` : message,
    details: { childSessionId: childId },
    cause: error,
  })
}

/**
 * Create or replace per-message feedback on a remote Session.
 *
 * The host's result is passed through verbatim, including a business failure
 * such as `version-conflict` with its authoritative item: that union is DSH's
 * vocabulary, and the local side branches on it to let the user retry against
 * the current value.
 */
export async function putForwardedMessageFeedback(
  ctx: Context,
  sessionId: string,
  request: RemoteMessageFeedbackPutRequest,
): Promise<RemoteMessageFeedbackPutResult> {
  const feedback = contextService<ForwardedMessageFeedback>(ctx, 'messageFeedback')
  if (feedback === undefined || typeof feedback.put !== 'function') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host composes no message-feedback service',
      details: { sessionId },
    })
  }
  try {
    return await feedback.put({ ...request, sessionId }) as RemoteMessageFeedbackPutResult
  } catch (error) {
    throw messageFeedbackError(error, sessionId)
  }
}

/** Delete per-message feedback on a remote Session, passing the host's result through. */
export async function deleteForwardedMessageFeedback(
  ctx: Context,
  sessionId: string,
  request: RemoteMessageFeedbackDeleteRequest,
): Promise<RemoteMessageFeedbackDeleteResult> {
  const feedback = contextService<ForwardedMessageFeedback>(ctx, 'messageFeedback')
  if (feedback === undefined || typeof feedback.delete !== 'function') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host composes no message-feedback service',
      details: { sessionId },
    })
  }
  try {
    return await feedback.delete({ ...request, sessionId }) as RemoteMessageFeedbackDeleteResult
  } catch (error) {
    throw messageFeedbackError(error, sessionId)
  }
}

/** Record Session-level feedback on a remote Session, passing the host's result through. */
export async function recordForwardedSessionFeedback(
  ctx: Context,
  sessionId: string,
  request: RemoteSessionFeedbackRequest,
): Promise<RemoteSessionFeedbackResult> {
  const feedback = contextService<ForwardedSessionFeedback>(ctx, 'sessionFeedback')
  if (feedback === undefined || typeof feedback.record !== 'function') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host composes no session-feedback service',
      details: { sessionId },
    })
  }
  try {
    return await feedback.record({ ...request, sessionId }) as RemoteSessionFeedbackResult
  } catch (error) {
    throw messageFeedbackError(error, sessionId)
  }
}

/** A thrown feedback-service failure: a genuine fault, keeping the host's sentence. */
function messageFeedbackError(error: unknown, sessionId: string): unknown {
  if (error instanceof RemoteProtocolError) return error
  const message = messageOf(error)
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `feedback operation failed for session ${sessionId}` : message,
    details: { sessionId },
    cause: error,
  })
}

/**
 * Translate the runtime's rejections into codes the caller can act on.
 *
 * A missing or invalid child directory is the caller's to fix and keeps the
 * working-directory vocabulary the panel already has. Everything DSH refuses for
 * its own reasons — depth and concurrency caps, a duplicate child, a parent that
 * stopped being live, a replaced provider — travels as `subagent/refused` with
 * its own sentence, because only that sentence says which limit was hit.
 * Anything else is this host's fault and keeps its normal reporting path.
 */
function translateSubagentStartError(
  error: unknown,
  sessionId: string,
  request: StartSubagentRequest,
): unknown {
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (code === 'NO_PROVIDER') return unknownSubagentProvider(request.provider, sessionId)
  if (code === 'WORKING_DIRECTORY_NOT_FOUND') {
    return new RemoteProtocolError({
      code: 'working-directory/not-found',
      message: message === '' ? `no such directory for the child of ${sessionId}` : message,
      details: { sessionId, cwd: request.cwd ?? null },
    })
  }
  if (code === 'WORKING_DIRECTORY_INVALID') {
    return new RemoteProtocolError({
      code: 'working-directory/invalid',
      message: message === '' ? `invalid directory for the child of ${sessionId}` : message,
      details: { sessionId, cwd: request.cwd ?? null },
    })
  }
  if (code === 'DUPLICATE_CHILD' || code === 'UNAUTHORIZED' || code === 'UNSUPPORTED_CAPABILITY'
    || code === 'PROVIDER_CHANGED' || code === 'CONTINUATION_UNAVAILABLE'
    || code === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
    return new RemoteProtocolError({
      code: 'subagent/refused',
      message: message === '' ? `this host refused to start a subagent for ${sessionId}` : message,
      details: { sessionId, provider: request.provider, reason: code },
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `failed to start a subagent for ${sessionId}` : message,
    details: { sessionId },
    cause: error,
  })
}

/**
 * Resolve the live Agent behind one Session id.
 *
 * Through `sessionController.resolveAgent` when this release offers it, which
 * resumes a cold Session exactly as a prompt would; otherwise the registry
 * lookup alone, because an older release has no resolver to call. Both answer
 * with the *live* instance, which is what the goal, Team and working-directory
 * services check.
 *
 * Module-level rather than a private method so a forwarded change shares the
 * exact resolution and can be exercised without booting Cordis.
 *
 * @param ctx - host context carrying `sessionController` and `agents`.
 * @param sessionId - Session to resolve.
 * @returns the live Agent.
 * @throws RemoteProtocolError when the Session cannot be resolved.
 */
export async function resolveLiveAgent(ctx: Context, sessionId: string): Promise<unknown> {
  const controller = ctx.get('sessionController') as
    | { resolveAgent?(id: SessionId): Promise<{ agent?: unknown; error?: unknown }> }
    | undefined
  if (controller?.resolveAgent !== undefined) {
    const resolved = await controller.resolveAgent(sessionId as SessionId)
    if (resolved.agent !== undefined) return resolved.agent
    const failure = resolved.error
    throw new RemoteProtocolError({
      code: failure !== undefined && isSessionNotFound(failure) ? 'session/not-found' : 'session/not-live',
      message: `session ${sessionId} could not be resolved on this host: ${messageOf(failure)}`,
      details: { sessionId },
    })
  }
  const live = (ctx.agents as unknown as { get(id: string): unknown }).get(sessionId)
  if (live !== undefined) return live
  throw new RemoteProtocolError({
    code: 'session/not-live',
    message: `session ${sessionId} is not live on this host`,
    details: { sessionId },
  })
}

/**
 * Change one Session's working directory on this host.
 *
 * The owning working-directory service resolves the path against the Session's
 * current directory, validates it, and appends `workspace-root/change` —
 * which the mirror replays. Separated from the route so the forwarding and its
 * translations can be exercised without booting Cordis.
 *
 * @param ctx - host context carrying `workingDirectory` and `sessionController`.
 * @param sessionId - Session whose directory changes.
 * @param path - directory this host resolves and validates.
 * @returns the canonical directory committed here.
 * @throws RemoteProtocolError for a rejected path or an unknown Session.
 */
export async function setForwardedWorkingDirectory(
  ctx: Context,
  sessionId: string,
  path: string,
): Promise<RemoteWorkingDirectoryResult> {
  const directory = ctx.get('workingDirectory') as
    | ForwardedWorkingDirectoryService
    | undefined
  if (directory === undefined) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host composes no working-directory service',
      details: { sessionId },
    })
  }
  const agent = await resolveLiveAgent(ctx, sessionId)
  try {
    return { cwd: await directory.set(agent, path) }
  } catch (error) {
    throw translateWorkingDirectoryError(error, sessionId, path)
  }
}

/**
 * Record one approval policy on the Session that owns it.
 *
 * The policy is a Session-log fact (`approval/policy`) the agent loop reads on its
 * next step, and the notice explaining the change is injected into the remote
 * conversation — which is why a mirror that recorded it locally instead would show
 * a policy this host never adopted. A cold Session is resumed rather than refused,
 * exactly like a prompt or a working-directory change.
 *
 * Module-level so the resume is exercised without booting Cordis.
 *
 * @param ctx - host context carrying the approval service and the agent registry.
 * @param sessionId - Session whose policy changes.
 * @param policy - the policy to record.
 * @throws RemoteProtocolError when the host composes no approval service or the
 *   Session cannot be resolved.
 */
export async function setForwardedApprovalPolicy(
  ctx: Context,
  sessionId: string,
  policy: RemoteApprovalPolicy,
): Promise<void> {
  const approvals = ctx.get('approval') as
    | { setPolicy(agent: unknown, policy: RemoteApprovalPolicy): void }
    | undefined
  if (approvals === undefined || typeof approvals.setPolicy !== 'function') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host composes no approval service',
      details: { sessionId },
    })
  }
  const agent = await resolveLiveAgent(ctx, sessionId)
  try {
    approvals.setPolicy(agent, policy)
  } catch (error) {
    throw new RemoteProtocolError({
      code: 'internal',
      message: messageOf(error) === '' ? `failed to record the approval policy of ${sessionId}` : messageOf(error),
      details: { sessionId },
      cause: error,
    })
  }
}

/**
 * Switch one Session's agent preset on this host.
 *
 * The registry's own `select` is the only writer of `agent-preset/selected`, and
 * it recomposes the Agent as part of the switch — so calling it here is what makes
 * the change a fact of *this* log rather than a mirror's guess. It also refuses a
 * Session that has already started (`agent-preset/locked`); that refusal is
 * translated rather than swallowed, because it is the answer the user needs
 * ("this Session has begun") and not a route that is missing.
 *
 * @param ctx - host context owning the preset registry.
 * @param sessionId - Session whose preset is changing.
 * @param preset - preset id this host advertises.
 * @returns the preset id the host committed.
 * @throws RemoteProtocolError `agent-preset/locked` when the Session has started,
 *   `request/invalid` when this composition has no registry or no such preset.
 */
export async function selectForwardedPreset(
  ctx: Context,
  sessionId: string,
  preset: string,
): Promise<string> {
  const registry = ctx.get('agentPresets') as
    | { select(agent: unknown, preset: string): Promise<string>; list?(): readonly { id: string }[] }
    | undefined
  if (registry === undefined || typeof registry.select !== 'function') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host composes no agent-preset registry',
      details: { sessionId },
    })
  }
  const agent = await resolveLiveAgent(ctx, sessionId)
  try {
    return await registry.select(agent, preset)
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    // `agent-preset/locked` is the answer, not a failure of this route: the
    // registry refuses a switch on a Session that already ran a turn, which is
    // exactly the sentence the caller should read.
    if (code === 'agent-preset/locked') {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: messageOf(error) === '' ? `the preset of ${sessionId} is locked: this Session has already started` : messageOf(error),
        details: { sessionId, preset, reason: 'locked' },
        cause: error,
      })
    }
    throw new RemoteProtocolError({
      code: 'internal',
      message: messageOf(error) === '' ? `failed to switch the preset of ${sessionId}` : messageOf(error),
      details: { sessionId, preset },
      cause: error,
    })
  }
}

/**
 * Translate a refused generation continuation into the caller's own vocabulary.
 *
 * `session/agent-busy` is the answer for "nothing to continue, or input is already
 * queued" — a state the user acts on, not a fault — so it travels as itself with
 * the host's sentence. A missing Session keeps its own code for the same reason.
 *
 * @param error - whatever the host's prompt path rejected with.
 * @param sessionId - Session the continuation named.
 * @returns the error to throw.
 */
function translateContinuationError(error: unknown, sessionId: string): unknown {
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (code === 'session/agent-busy' || code === 'session/not-found' || code === 'session/not-live') {
    return new RemoteProtocolError({
      code,
      message: message === '' ? `session "${sessionId}" cannot continue` : message,
      details: { sessionId },
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? `failed to continue session "${sessionId}"` : message,
    details: { sessionId },
    cause: error,
  })
}

/**
 * Translate the working-directory service's refusals into protocol codes.
 *
 * `WORKING_DIRECTORY_INVALID` and `WORKING_DIRECTORY_NOT_FOUND` are the two a
 * caller can act on: the first is a malformed request, the second a path the
 * owning host does not have. Everything else keeps its own reporting path.
 */
function translateWorkingDirectoryError(error: unknown, sessionId: string, path: string): unknown {
  const code = remoteErrorCode(error)
  const message = error instanceof Error && error.message !== ''
    ? error.message
    : `failed to change the working directory of session "${sessionId}"`
  if (code === 'WORKING_DIRECTORY_INVALID') {
    return new RemoteProtocolError({ code: 'working-directory/invalid', message, details: { sessionId, path } })
  }
  if (code === 'WORKING_DIRECTORY_NOT_FOUND') {
    return new RemoteProtocolError({ code: 'working-directory/not-found', message, details: { sessionId, path } })
  }
  return error
}

/**
 * Read the stable `code` off a DSH `RemoteError`.
 *
 * The class is not this package's to import: `dsh-typert-protocol` is a peer of
 * whatever profile composes the controller, and matching on the code is the
 * same contract `translateModelSelectionError` above relies on.
 */
function remoteErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * Translate a host attachment admission refusal into a named protocol error.
 *
 * DSH answers an inadmissible image with an `AttachmentError` carrying a stable
 * code: non-canonical base64, an unsupported type, a per-image or per-batch
 * limit. Its own sentence says which, so it travels; the code maps onto the
 * protocol vocabulary so a caller can tell an oversized payload (`request/too-large`)
 * from a malformed one (`request/invalid`). Any error that is already a
 * protocol error is passed through unchanged.
 *
 * @param error - whatever `admitPromptContent` rejected with.
 * @param sessionId - Session the forwarded start targets.
 * @returns the error to throw.
 */
function translateForwardedImageError(error: unknown, sessionId: string): unknown {
  if (error instanceof RemoteProtocolError) return error
  const code = remoteErrorCode(error)
  const message = messageOf(error)
  if (code === 'IMAGE_TOO_LARGE' || code === 'IMAGES_TOO_LARGE'
    || code === 'IMAGE_TOO_MANY_PIXELS' || code === 'IMAGE_DIMENSION_TOO_LARGE'
    || code === 'IMAGE_REQUEST_TOO_LARGE') {
    return new RemoteProtocolError({
      code: 'request/too-large',
      message: message === '' ? 'the forwarded image exceeds this host\'s attachment limit' : message,
      details: { sessionId, reason: code },
      cause: error,
    })
  }
  if (code !== undefined && code !== '') {
    return new RemoteProtocolError({
      code: 'request/invalid',
      message: message === '' ? 'the forwarded image was refused by this host\'s attachment admission' : message,
      details: { sessionId, reason: code },
      cause: error,
    })
  }
  return new RemoteProtocolError({
    code: 'internal',
    message: message === '' ? 'the forwarded image could not be admitted on this host' : message,
    details: { sessionId },
    cause: error,
  })
}

/**
 * Present already-held bytes as the one-chunk stream `uploadStream` consumes.
 *
 * The forwarded payload arrives as a single base64 string, so the stream exists
 * only to satisfy the store's streaming contract; it never splits the file, and
 * a zero-byte file still yields one empty chunk rather than an empty stream that
 * the store would reject.
 * @param data - exact file bytes.
 * @returns an async iterable of exactly one chunk.
 */
async function* singleChunk(data: Uint8Array): AsyncIterable<Uint8Array> {
  yield data
}

/**
 * Run one async task per item with at most `limit` tasks in flight.
 *
 * Archived title reads are independent I/O-bound log scans; this keeps one
 * archive page from opening every log at once without serialising a list that
 * may hold several Sessions.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await run(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { await worker() }))
  return results
}

/** The directory a workspace starts its Sessions in, as rc.1 models it. */
function workspaceDirectory(registry: { readonly environments: Pick<EnvironmentStore, 'mainDirectory'> }, workspace: Workspace): string {
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
}

function toWorkspaceLike(
  workspace: Workspace,
  archived: ReadonlySet<string>,
  registry: { readonly environments: Pick<EnvironmentStore, 'mainDirectory'> },
): WorkspaceLike {
  const sessionIds = workspace.sessionIds.map(String)
  const visible = sessionIds.filter(id => !archived.has(id))
  return {
    id: String(workspace.id),
    path: workspaceDirectory(registry, workspace),
    title: workspace.title,
    // Two facts from one read: the grouping surface gets the unarchived
    // account, and the difference is reported rather than dropped. Archiving
    // never touches the durable account, so `sessionIds` keeps the slot and
    // the subtraction is exact.
    sessionIds: visible,
    archivedSessionCount: sessionIds.length - visible.length,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  }
}

function toHeaderLike(header: SessionHeader): SessionHeaderLike {
  return {
    id: String(header.id),
    createdAt: header.createdAt,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...header.parentSession === undefined ? {} : { parentSession: header.parentSession },
  }
}


/** Re-exported for tests that exercise the cold path without a real host. */
export { COLD_SCAN_LIMIT }
export { takeTail } from './projection.ts'
/**
 * Exported for tests that pin the two rules a bridged answer must satisfy.
 *
 * Reaching them through a live `RemoteAgentService` would require booting
 * Cordis, a workspace registry, and a session store for what is a pure check.
 */
export { assertCompleteBatch, pruneQuestionExpiries, toRemoteQuestionItem } from './questions.ts'
export type { QuestionExpiry } from './questions.ts'
