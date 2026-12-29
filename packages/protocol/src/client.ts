/**
 * Typed HTTP client for the remote agent API.
 *
 * This is transport, not policy: it validates envelopes and protocol
 * version, surfaces stable error codes, and offers a streaming session
 * follower. Reconnection, backoff, host lookup, and credential storage live
 * in the local plugin's service layer.
 *
 * @module @dsh-waypoint/protocol/client
 */

import { EventCursor } from './cursor.ts'
import { RemoteProtocolError } from './errors.ts'
import {
  sessionAssistantEventsPath,
  sessionCancelPath,
  sessionResumeQueuePath,
  sessionForkPath,
  sessionSubagentStartPath,
  sessionSubagentPath,
  sessionSubagentDisposePath,
  sessionSubagentPromptPath,
  sessionSubagentInterruptPath,
  sessionSubagentModelPath,
  sessionMessageFeedbackPath,
  sessionMessageFeedbackDeletePath,
  sessionFeedbackPath,
  sessionArchivePath,
  sessionEventPagePath,
  sessionEventsPath,
  sessionModelPath,
  sessionRenamePath,
  sessionWorkingDirectoryPath,
  sessionApprovalPath,
  sessionPresetPath,
  sessionPath,
  sessionPromptPath,
  sessionUnarchivePath,
  sessionGoalsPath,
  sessionProjectionsPath,
  sessionJobsPath,
  sessionJobFollowPath,
  sessionJobKillPath,
  sessionTeamPath,
  sessionPendingPath,
  sessionQueuePath,
  workspaceDeletePath,
  workspaceRenamePath,
  workspaceEnvironmentPath,
  workspaceResourcesCheckPath,
  workspaceSessionsPath,
  directoryListPath,
  fileWatchPath,
  terminalAttachPath,
  terminalActivityPath,
  terminalClosePath,
  terminalEnvironmentPath,
  terminalHandBackPath,
  terminalInputPath,
  terminalListPath,
  terminalRenamePath,
  terminalRetainPath,
  terminalReadScreenPath,
  terminalShellsPath,
  terminalWatchPath,
  forgePanelCallPath,
  forgePanelWatchPath,
  worktreeUiCallPath,
  worktreeUiWatchPath,
  bundlesEnsurePath,
  AGENT_ROUTES,
} from './routes.ts'
import {
  ForgePanelNativeFailure,
  isForgePanelOutcome,
  isForgePanelWatchRefusal,
  type ForgePanelOutcome,
  type ForgePanelRequest,
} from './forge.ts'
import {
  WorktreeUiNativeFailure,
  isWorktreeUiOutcome,
  isWorktreeUiWatchRefusal,
  type WorktreeUiOutcome,
  type WorktreeUiRequest,
} from './worktree.ts'
import {
  isManagedBundleEnsureResult,
  type ManagedBundleEnsureRequest,
  type ManagedBundleEnsureResult,
  type ManagedBundleId,
} from './bundles.ts'
import { parseSseStream } from './sse.ts'
import type {
  RemoteCatalogRequest,
  RemoteCatalogEventFrame,
  RemoteCommandCatalogResult,
  RemoteCommandExecuteRequest,
  RemoteCommandExecuteResult,
  RemoteSkillCatalogResult,
} from './catalog.ts'
import type {
  AcceptedPreset,
  AcceptedResult,
  AttachmentReadRequest,
  AttachmentReadResult,
  ApprovalOutcome,
  RemoteApprovalFrame,
  RemoteAssistantFrame,
  RemoteQuestionFrame,
  RemoteQuestionOutcome,
  CreateSessionRequest,
  CreateSessionResult,
  CreateWorkspaceRequest,
  DeleteWorkspaceResult,
  ForkSessionRequest,
  ForkSessionResult,
  HostInfo,
  WorkspaceSessionsResult,
  ListSessionsResult,
  ModelCatalogResult,
  RemoteSessionEvent,
  RemoteSessionEventPage,
  PromptSessionRequest,
  SelectModelRequest,
  SetApprovalPolicyRequest,
  RemoteWorkspace,
  RemoteEnvironmentCheckRequest,
  RemoteEnvironmentCheckResult,
  RemoteEnvironmentUpdateRequest,
  RemoteEnvironmentValue,
  RemoteWorkspaceEnvironment,
  RenameSessionResult,
  RenameWorkspaceRequest,
  RenameWorkspaceResult,
  RemoteSessionProjectionsValue,
  RemoteSessionReferenceCandidatesResult,
  RemoteGoalActivationFrame,
  RemoteTimelineEditResult,
  SessionSnapshot,
  SessionSnapshotOptions,
  SessionStreamFrame,
  StartSubagentRequest,
  StartSubagentResult,
  SubagentInterruptReceipt,
  SelectedModelResult,
  SubagentObservation,
  SubagentPromptReceipt,
  SubagentPromptRequest,
  RemoteMessageFeedbackDeleteRequest,
  RemoteMessageFeedbackDeleteResult,
  RemoteMessageFeedbackPutRequest,
  RemoteMessageFeedbackPutResult,
  RemoteSessionFeedbackRequest,
  RemoteSessionFeedbackResult,
  WebUrlResult,
} from './types.ts'
import type {
  RemoteDirectoryListing,
  RemoteFileBytes,
  RemoteFileListing,
  RemoteFileStat,
  RemoteFileText,
  RemoteFileWatchFrame,
  RemoteFileSearchRequest,
  RemoteFileSearchResult,
} from './files.ts'
import type { RemoteFileReferenceRequest, RemoteFileReferenceResult } from './file-references.ts'
import type {
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteQueueMutationRequest,
  RemoteQueueMutationResult,
  RemoteSessionPending,
  RemoteTeamModeRequest,
  RemoteTeamModeResult,
  RemoteWorkingDirectoryRequest,
  RemoteWorkingDirectoryResult,
} from './session-state.ts'
import type { RemoteJobFollowFrame, RemoteJobListFrame } from './jobs.ts'
import type {
  RemoteTerminalActivity,
  RemoteTerminalCreateRequest,
  RemoteTerminalEnvironment,
  RemoteTerminalFrame,
  RemoteTerminalHandBackOutcome,
  RemoteTerminalInfo,
  RemoteTerminalInput,
  RemoteTerminalInputBatch,
  RemoteTerminalInputWindow,
  RemoteTerminalListResult,
  RemoteTerminalRetentionFrame,
  RemoteTerminalScreenPage,
  RemoteTerminalScreenRequest,
  RemoteTerminalShell,
} from './terminal.ts'
import type { RemoteGitRequest, RemoteGitResult } from './git.ts'
import type {
  RemoteChangesDiffRequest,
  RemoteChangesSummaryRequest,
  RemoteWorkspaceChangesSummary,
  RemoteWorkspaceFileDiff,
} from './workspace-changes.ts'
import { isRemoteChangesDiff, isRemoteChangesSummary } from './workspace-changes.ts'
import type {
  RemoteScheduleCreateRequest,
  RemoteScheduleDeleteInactiveResult,
  RemoteScheduleDeliveryLimits,
  RemoteScheduleEditRequest,
  RemoteScheduleEditResult,
  RemoteScheduleEntry,
  RemoteScheduleEventFrame,
  RemoteScheduleHistoryRequest,
  RemoteScheduleHistoryResult,
  RemoteScheduleListRequest,
  RemoteScheduleListResult,
  RemoteScheduleRunResult,
  RemoteScheduleViewRequest,
  RemoteScheduleViewResult,
} from './schedule.ts'
import {
  isRemoteScheduleCatalog,
  isRemoteScheduleEntry,
  isRemoteScheduleEventFrame,
  isRemoteScheduleHistoryResult,
  isRemoteScheduleListResult,
  isRemoteScheduleViewResult,
  isRemoteScheduleDeleteInactive,
  isRemoteScheduleDeliveryLimits,
  isRemoteScheduleEditResult,
  isRemoteScheduleRunResult,
} from './validation.ts'
import {
  isAcceptedPreset,
  isAcceptedResult,
  isRemoteApprovalFrame,
  isRemoteAssistantFrame,
  isRemoteGitResult,
  isRemoteQuestionFrame,
  isRenameSessionResult,
  isRemoteSessionProjectionsValue,
  isRemoteSessionReferenceCandidatesResult,
  isRemoteTimelineEditResult,
  isApiFailure,
  isCreateSessionResult,
  isForkSessionResult,
  isStartSubagentResult,
  isSubagentObservation,
  isSubagentPromptReceipt,
  isSubagentInterruptReceipt,
  isSelectedModelResult,
  isRemoteMessageFeedbackPutResult,
  isRemoteMessageFeedbackDeleteResult,
  isRemoteSessionFeedbackResult,
  isHostInfoValue,
  isListSessionsResult,
  isListWorkspacesResult,
  isDeleteWorkspaceResult,
  isRenameWorkspaceResult,
  isRemoteEnvironmentCheckResult,
  isRemoteEnvironmentValue,
  isRemoteWorkspaceEnvironment,
  isRecord,
  isRemoteWorkspace,
  isWorkspaceSessionsResult,
  isRemoteSessionEventPage,
  isSessionSnapshot,
  isSessionStreamFrame,
  isModelCatalogResult,
  isAttachmentReadResult,
  isRemoteCommandCatalogResult,
  isRemoteCatalogEventFrame,
  isRemoteGoalActivationFrame,
  isRemoteCommandExecuteResult,
  isRemoteSkillCatalogResult,
  isWebUrlResult,
  isRemoteDirectoryListing,
  isRemoteFileBytes,
  isRemoteFileListing,
  isRemoteFileStat,
  isRemoteFileText,
  isRemoteFileWatchFrame,
  isRemoteFileSearchResult,
  isRemoteFileReferenceResult,
  isRemoteGoalResult,
  isRemoteQueueMutationResult,
  isRemoteSessionPending,
  isRemoteTeamModeResult,
  isRemoteWorkingDirectoryResult,
  isRemoteJobListFrame,
  isRemoteJobFollowFrame,
  isRemoteTerminalFrame,
  isRemoteTerminalInfo,
  isRemoteTerminalActivityResult,
  isRemoteTerminalEnvironment,
  isRemoteTerminalHandBackResult,
  isRemoteTerminalListResult,
  isRemoteTerminalRetentionFrame,
  isRemoteTerminalRoster,
  isRemoteTerminalScreenPage,
  isRemoteTerminalShells,
} from './validation.ts'
import { isProtocolErrorCode } from './errors.ts'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  HEADER_HOST_ID,
  HEADER_PROTOCOL_VERSION,
  HEADER_SERVER_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  isProtocolSupported,
} from './version.ts'

/** Options accepted by {@link RemoteAgentClient}. */
export interface RemoteAgentClientOptions {
  /** Agent origin, for example `http://127.0.0.1:41234`. */
  readonly baseUrl: string
  /** Bearer token read from the remote agent's private state file. */
  readonly token: string
  /** Logical host id echoed to the agent for diagnostics and future ACLs. */
  readonly hostId?: string
  /** Per-request timeout for non-streaming calls. */
  readonly timeoutMs?: number
  /** Injection point for tests and alternate transports. */
  readonly fetchImpl?: typeof fetch
}

/** Envelope guard type. */
type Guard<T> = (value: unknown) => value is T

/** Strip a trailing slash and reject an unparsable base URL. */
function normalizeBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`remote agent base URL must be http(s), got ${url.protocol}`)
  }
  return url.origin
}

/** Combine an optional caller signal with a timeout for one fetch. */
function fetchWithTimeout(
  input: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
): Promise<Response> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs)
  timer.unref?.()
  const signal = callerSignal === undefined
    ? timeout.signal
    : AbortSignal.any([callerSignal, timeout.signal])
  return fetchImpl(input, { ...init, signal }).finally(() => clearTimeout(timer))
}

/** Targeted client for one remote host. */
export class RemoteAgentClient {
  readonly baseUrl: string
  readonly hostId: string | undefined

  readonly #token: string
  readonly #timeoutMs: number
  readonly #fetch: typeof fetch

  constructor(options: RemoteAgentClientOptions) {
    if (options.token.trim() === '') throw new TypeError('remote agent token must not be empty')
    this.baseUrl = normalizeBaseUrl(options.baseUrl)
    this.hostId = options.hostId
    this.#token = options.token
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#fetch = options.fetchImpl ?? globalThis.fetch
  }

  /** Fetch and validate the agent health document. */
  health(): Promise<HostInfo> {
    return this.#request(AGENT_ROUTES.health, isHostInfoValue)
  }

  /** Alias for `health`, named after the protocol capability. */
  hostInfo(): Promise<HostInfo> {
    return this.#request(AGENT_ROUTES.host, isHostInfoValue)
  }

  /** List workspaces visible on the remote host. */
  async listWorkspaces(): Promise<readonly RemoteWorkspace[]> {
    const result = await this.#request(AGENT_ROUTES.workspaces, isListWorkspacesResult)
    return result.workspaces
  }

  /**
   * List sessions, optionally scoped to one remote workspace.
   *
   * Returns the whole wire result rather than its `sessions` array: the archive
   * set beside it is what lets a mirror tell "archived on the host" from "gone",
   * and a caller that only forwards `sessions` must still opt in to carrying it.
   */
  listSessions(workspaceId?: string): Promise<ListSessionsResult> {
    const path = workspaceId === undefined ? AGENT_ROUTES.sessions : workspaceSessionsPath(workspaceId)
    return this.#request(path, isListSessionsResult)
  }

  /** List every Session in one workspace, active and archived, on demand. */
  listWorkspaceSessions(workspaceId: string): Promise<WorkspaceSessionsResult> {
    return this.#request(`${workspaceSessionsPath(workspaceId)}/all`, isWorkspaceSessionsResult)
  }

  /**
   * Read a page of a session's event log.
   *
   * Without `from` this is the newest window. With `from` it is the first page
   * starting at that sequence number, which lets a mirror poll only the events
   * it has not consumed yet.
   */
  snapshotSession(sessionId: string, options: SessionSnapshotOptions = {}): Promise<SessionSnapshot> {
    const query: string[] = []
    if (options.limit !== undefined) query.push(`limit=${encodeURIComponent(String(options.limit))}`)
    if (options.from !== undefined) query.push(`from=${encodeURIComponent(String(options.from))}`)
    if (options.includePending === true) query.push('includePending=1')
    const suffix = query.length === 0 ? '' : `?${query.join('&')}`
    return this.#request(`${sessionPath(sessionId)}${suffix}`, isSessionSnapshot)
  }

  /**
   * Read one explicit page of a Session's durable log.
   *
   * Unlike {@link snapshotSession}, this reaches wherever the caller names rather
   * than only the newest window, which is what a deeper seed and a compaction span
   * that fell outside the window need.
   *
   * @param sessionId - Session whose log is read.
   * @param from - first sequence number to include.
   * @param count - maximum events for this page.
   * @returns the page, where the next one starts, and whether more remain.
   */
  sessionEventPage(sessionId: string, from: number, count: number): Promise<RemoteSessionEventPage> {
    return this.#request(sessionEventPagePath(sessionId, from, count), isRemoteSessionEventPage)
  }

  /** Register a remote workspace over the agent API. */
  createWorkspace(request: CreateWorkspaceRequest): Promise<RemoteWorkspace> {
    return this.#request(AGENT_ROUTES.workspaces, isRemoteWorkspace, { method: 'POST', body: request })
  }

  /** Rename one remote workspace registration. */
  renameWorkspace(workspaceId: string, request: RenameWorkspaceRequest): Promise<RenameWorkspaceResult> {
    return this.#request(workspaceRenamePath(workspaceId), isRenameWorkspaceResult, {
      method: 'POST',
      body: request,
    })
  }

  /**
   * Remove one remote workspace registration.
   *
   * `deleted: false` is a successful idempotent answer, not a miss to retry: the
   * registry no longer holds the id, which is the state the caller asked for.
   */
  deleteWorkspace(workspaceId: string): Promise<DeleteWorkspaceResult> {
    return this.#request(workspaceDeletePath(workspaceId), isDeleteWorkspaceResult, { method: 'POST', body: {} })
  }

  /**
   * Read one remote workspace's title and default environment.
   *
   * A dedicated read rather than a field on `RemoteWorkspace`: the list stays
   * cheap, and the local mirror never keeps a copy of the remote resource list.
   */
  getWorkspaceEnvironment(workspaceId: string): Promise<RemoteWorkspaceEnvironment> {
    return this.#request(workspaceEnvironmentPath(workspaceId), isRemoteWorkspaceEnvironment, { method: 'GET' })
  }

  /**
   * Replace one remote workspace's default environment resource list.
   *
   * The owning Host resolves new paths and checks that each is an existing
   * directory; nothing is written here when it refuses.
   */
  updateWorkspaceEnvironment(
    workspaceId: string,
    request: RemoteEnvironmentUpdateRequest,
  ): Promise<RemoteEnvironmentValue> {
    return this.#request(workspaceEnvironmentPath(workspaceId), isRemoteEnvironmentValue, {
      method: 'POST',
      body: request,
    })
  }

  /** Report which folders of a draft list are unavailable on the Host now. */
  checkWorkspaceResources(request: RemoteEnvironmentCheckRequest): Promise<RemoteEnvironmentCheckResult> {
    return this.#request(workspaceResourcesCheckPath(), isRemoteEnvironmentCheckResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Every Schedule task the remote Host stores. */
  scheduleCatalog(): Promise<RemoteScheduleEntry[]> {
    return this.#request(AGENT_ROUTES.scheduleCatalog, isRemoteScheduleCatalog, { method: 'GET' })
  }

  /** One page of the remote Host's Schedule tasks. */
  scheduleList(request: RemoteScheduleListRequest): Promise<RemoteScheduleListResult> {
    return this.#request(AGENT_ROUTES.scheduleList, isRemoteScheduleListResult, { method: 'POST', body: request })
  }

  /** One remote Schedule task, or its miss. */
  scheduleView(request: RemoteScheduleViewRequest): Promise<RemoteScheduleViewResult> {
    return this.#request(AGENT_ROUTES.scheduleView, isRemoteScheduleViewResult, { method: 'POST', body: request })
  }

  /** One page of saved deliveries for a remote Schedule task. */
  scheduleHistory(request: RemoteScheduleHistoryRequest): Promise<RemoteScheduleHistoryResult> {
    return this.#request(AGENT_ROUTES.scheduleHistory, isRemoteScheduleHistoryResult, { method: 'POST', body: request })
  }

  /** Create one task in the remote Host's registry. */
  scheduleCreate(request: RemoteScheduleCreateRequest): Promise<RemoteScheduleEntry> {
    return this.#request(AGENT_ROUTES.scheduleCreate, isRemoteScheduleEntry, { method: 'POST', body: request })
  }

  /** Update or delete one remote Schedule task. */
  scheduleEdit(request: RemoteScheduleEditRequest): Promise<RemoteScheduleEditResult> {
    return this.#request<RemoteScheduleEditResult>(AGENT_ROUTES.scheduleEdit, isRemoteScheduleEditResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Queue one remote Schedule task for immediate delivery. */
  scheduleRun(request: RemoteScheduleViewRequest): Promise<RemoteScheduleRunResult> {
    return this.#request<RemoteScheduleRunResult>(AGENT_ROUTES.scheduleRun, isRemoteScheduleRunResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Clear the remote Host's ended tasks. */
  scheduleDeleteInactive(): Promise<RemoteScheduleDeleteInactiveResult> {
    return this.#request<RemoteScheduleDeleteInactiveResult>(
      AGENT_ROUTES.scheduleDeleteInactive,
      isRemoteScheduleDeleteInactive,
      { method: 'POST', body: {} },
    )
  }

  /** The remote Host's minimum new-Session delivery interval. */
  scheduleDeliveryLimits(): Promise<RemoteScheduleDeliveryLimits> {
    return this.#request<RemoteScheduleDeliveryLimits>(
      AGENT_ROUTES.scheduleDeliveryLimits,
      isRemoteScheduleDeliveryLimits,
      { method: 'GET' },
    )
  }

  /** Follow Schedule invalidation frames for the remote Host's registry. */
  async *followSchedule(signal: AbortSignal): AsyncGenerator<RemoteScheduleEventFrame> {
    yield* this.#openFrames(AGENT_ROUTES.scheduleEvents, signal, isRemoteScheduleEventFrame, 'Schedule', true)
  }

  /** Follow remote command/plugin catalog invalidations. */
  async *followCatalogEvents(signal: AbortSignal): AsyncGenerator<RemoteCatalogEventFrame> {
    yield* this.#openFrames(AGENT_ROUTES.catalogEvents, signal, isRemoteCatalogEventFrame, 'catalog events', true)
  }

  /** Follow live goal activation edges on the remote Host. */
  async *followGoalActivationEvents(signal: AbortSignal): AsyncGenerator<RemoteGoalActivationFrame> {
    yield* this.#openFrames(AGENT_ROUTES.goalActivationEvents, signal, isRemoteGoalActivationFrame, 'goal activation events', true)
  }

  /** Create a remote session in a workspace or directory. */
  createSession(request: CreateSessionRequest): Promise<CreateSessionResult> {
    return this.#request(AGENT_ROUTES.sessions, isCreateSessionResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Select the model and reasoning effort for one remote session. */
  async selectModel(sessionId: string, request: SelectModelRequest, signal?: AbortSignal): Promise<SelectedModelResult> {
    const result = await this.#request(sessionModelPath(sessionId), (value): value is SelectedModelResult | AcceptedResult =>
      isSelectedModelResult(value) || isAcceptedResult(value), {
      method: 'POST',
      body: request,
      ...signal === undefined ? {} : { signal },
    })
    // An older host answered only `{accepted:true}` after it persisted the
    // requested choice. Keep that release interoperable; a current host's
    // receipt carries the normalized choice and is returned unchanged.
    return isSelectedModelResult(result)
      ? result
      : { selected: { provider: request.provider, model: request.model,
          ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort } } }
  }

  /**
   * Record one approval policy on the Session that owns it.
   *
   * The policy is a Session-log fact the host's agent loop reads on its next step,
   * and the host injects the notice that explains the change into the remote
   * conversation — which the mirror then replays. A local record would instead
   * show a policy that host never adopted.
   */
  async setApprovalPolicy(sessionId: string, request: SetApprovalPolicyRequest): Promise<void> {
    await this.#request(sessionApprovalPath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: request,
    })
  }

  /**
   * Switch one remote Session's agent preset.
   *
   * Returns the id the host committed rather than echoing the request: the
   * host's registry may resolve or normalize it, and a caller that showed its own
   * string would display a value no log contains. The host refuses a Session that
   * has already started, and that refusal arrives as an ordinary protocol error
   * for the caller to translate.
   *
   * @param sessionId - remote Session whose preset is changing.
   * @param preset - preset id the host advertises.
   * @returns the receipt carrying the committed id.
   */
  async selectPreset(sessionId: string, preset: string): Promise<AcceptedPreset> {
    return await this.#request(sessionPresetPath(sessionId), isAcceptedPreset, {
      method: 'POST',
      body: { preset },
    })
  }

  /**
   * Send a text prompt to a remote session.
   *
   * The body is the request, forwarded whole, so a field added to
   * {@link PromptSessionRequest} reaches the host without an edit here. Before
   * this forwarded the struct, it re-listed every field by hand, and the two
   * copies happened to agree — which is exactly the state from which the next
   * added field is silently dropped: the type checker sees a `body` of type
   * `unknown`, the host's guard accepts the shorter object, and the feature
   * degrades with nothing failing.
   *
   * The one transformation is the one the wire demands: a non-continuation
   * prompt carries `text`, and `undefined` is not JSON, so an absent text
   * becomes `''` — the value the host's own non-empty check then judges.
   */
  async promptSession(sessionId: string, request: PromptSessionRequest): Promise<void> {
    await this.#request(sessionPromptPath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: { ...request, text: request.text ?? '' },
    })
  }

  /** Cancel a remote session's active turn. */
  async cancelSession(sessionId: string): Promise<void> {
    await this.#request(sessionCancelPath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: {},
    })
  }

  /**
   * Wake an idle remote Session to consume its already-pending inbox work in
   * order, without inserting a new message (rc.1 `session/resumeQueue`).
   */
  async resumeQueueSession(sessionId: string): Promise<void> {
    await this.#request(sessionResumeQueuePath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: {},
    })
  }

  /**
   * Fork one Session on its owning host.
   *
   * The host cuts the child out of its own event prefix and composes the source
   * preset there, so this is the only way to obtain a child that can run. The
   * request's `atSeq` is in the remote Session's numbering; a caller holding a
   * mirrored projection must translate its own boundary first.
   *
   * @param sessionId - remote Session to fork.
   * @param request - optional inclusive boundary and migration permission.
   * @returns the new remote Session's id.
   */
  forkSession(sessionId: string, request: ForkSessionRequest): Promise<ForkSessionResult> {
    // Forwarded whole for the reason `promptSession` documents: a hand-copied
    // body is a field whitelist that the type checker does not compare with the
    // interface.
    return this.#request(sessionForkPath(sessionId), isForkSessionResult, {
      method: 'POST',
      body: request,
    })
  }

  /**
   * Start one subagent under a Session on the host that owns it.
   *
   * A subagent is bound to the live parent Agent and runs in its execution world,
   * so a child created anywhere else would carry this machine's directory and
   * none of the parent's tools. The host resolves the parent Session itself and
   * reports the child's remote Session id, which the caller mirrors before it
   * answers its own caller.
   *
   * @param sessionId - remote Session that becomes the child's parent.
   * @param request - backend name, first prompt, and the optional task options.
   * @returns the child's remote Session id and the name the host assigned.
   */
  startSubagent(sessionId: string, request: StartSubagentRequest): Promise<StartSubagentResult> {
    // Forwarded whole — see `promptSession`. The optional fields are omitted by
    // JSON.stringify when they are `undefined`, so a hand-built body only ever
    // subtracted the ability to notice a field added to the interface.
    return this.#request(sessionSubagentStartPath(sessionId), isStartSubagentResult, {
      method: 'POST',
      body: request,
    })
  }

  /**
   * Observe the activation a start created on the host.
   *
   * `running` means the host still holds it and its run has not settled; `settled`
   * carries DSH's own result. A `subagent/unknown-child` answer is not an error to
   * retry: the activation was never created here, or the host restarted and the
   * receipt died with it, so its result is no longer obtainable at all.
   *
   * @param sessionId - remote Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns the observation.
   */
  observeSubagent(sessionId: string, childId: string): Promise<SubagentObservation> {
    return this.#request(sessionSubagentPath(sessionId, childId), isSubagentObservation, { method: 'GET' })
  }

  /**
   * Close one forwarded child's activation on the host.
   *
   * This is `activation.dispose()` on the process that owns it — release the run
   * and its slot — not a cancel of the child Session's current turn. Idempotent
   * for a finished activation whose handle the host still remembers or has
   * proven terminal. A host that holds no handle and no terminal proof answers
   * `subagent/unknown-child`: the release cannot be confirmed.
   *
   * @param sessionId - remote Session that owns the child.
   * @param childId - the child Session id the start answered with.
   */
  async disposeSubagent(sessionId: string, childId: string): Promise<void> {
    await this.#request(sessionSubagentDisposePath(sessionId, childId), isAcceptedResult, { method: 'POST' })
  }

  /**
   * Deliver one browser-authored message to a continuable child on its host.
   *
   * The request is forwarded whole — see `promptSession` — so a field added to
   * the interface reaches the host without a second edit here. The host validates
   * the parent-child address and admits image parts into its own store.
   *
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @param request - identity, delivery, content and optional browser zone.
   * @param signal - caller cancellation, forwarded with the prompt.
   * @returns the accepted message's inbox identity.
   */
  promptSubagent(
    sessionId: string,
    childId: string,
    request: SubagentPromptRequest,
    signal?: AbortSignal,
  ): Promise<SubagentPromptReceipt> {
    return this.#request(sessionSubagentPromptPath(sessionId, childId), isSubagentPromptReceipt, {
      method: 'POST',
      body: request,
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * Interrupt a running child's turn on its host.
   *
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id the start answered with.
   * @returns the host's admission receipt.
   */
  interruptSubagent(
    sessionId: string,
    childId: string,
  ): Promise<SubagentInterruptReceipt> {
    return this.#request(sessionSubagentInterruptPath(sessionId, childId), isSubagentInterruptReceipt, {
      method: 'POST',
      body: {},
    })
  }

  /**
   * Apply a user-selected model to a durable child on the host that owns it.
   *
   * The returned choice is the host's normalized value after DSH confirmed the
   * child's persistence barrier; callers display that value rather than echoing
   * their request. `subagent/model-unconfirmed` is never a safe retry signal.
   *
   * @param sessionId - remote parent Session that owns the child.
   * @param childId - the child Session id.
   * @param request - provider, model, and optional reasoning effort.
   * @param signal - caller cancellation for this selection call.
   * @returns the normalized model choice the host recorded.
   */
  selectSubagentModel(
    sessionId: string,
    childId: string,
    request: SelectModelRequest,
    signal?: AbortSignal,
  ): Promise<SelectedModelResult> {
    return this.#request(sessionSubagentModelPath(sessionId, childId), isSelectedModelResult, {
      method: 'POST',
      body: request,
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * Create or replace per-message feedback on a remote Session.
   *
   * The result is a strict DSH business union, not a thrown refusal: a
   * version conflict carries the authoritative item so the caller can retry
   * against what the host actually holds.
   *
   * @param sessionId - remote Session that owns the target message.
   * @param request - target, desired value and observed item version.
   */
  putMessageFeedback(
    sessionId: string,
    request: RemoteMessageFeedbackPutRequest,
  ): Promise<RemoteMessageFeedbackPutResult> {
    return this.#request(sessionMessageFeedbackPath(sessionId), isRemoteMessageFeedbackPutResult, {
      method: 'POST',
      body: request,
    })
  }

  /**
   * Delete per-message feedback on a remote Session.
   *
   * @param sessionId - remote Session that owns the feedback.
   * @param request - message and observed item version.
   */
  deleteMessageFeedback(
    sessionId: string,
    request: RemoteMessageFeedbackDeleteRequest,
  ): Promise<RemoteMessageFeedbackDeleteResult> {
    return this.#request(sessionMessageFeedbackDeletePath(sessionId), isRemoteMessageFeedbackDeleteResult, {
      method: 'POST',
      body: request,
    })
  }

  /**
   * Record Session-level feedback on a remote Session.
   *
   * @param sessionId - remote Session the remark describes.
   * @param request - optional remark and category.
   */
  recordSessionFeedback(
    sessionId: string,
    request: RemoteSessionFeedbackRequest,
  ): Promise<RemoteSessionFeedbackResult> {
    return this.#request(sessionFeedbackPath(sessionId), isRemoteSessionFeedbackResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Archive a remote session so it no longer appears in the workspace list. */
  async archiveSession(sessionId: string, stopActivity = true): Promise<void> {
    await this.#request(sessionArchivePath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: { stopActivity },
    })
  }

  /**
   * Unarchive a remote session so it appears again.
   *
   * Idempotent: a session that is not archived resolves without a write, which
   * is what lets the caller forward every local unarchive without first
   * tracking who archived the remote Session.
   */
  async unarchiveSession(sessionId: string): Promise<void> {
    await this.#request(sessionUnarchivePath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: {},
    })
  }

  /**
   * Rename a remote Session, which writes its `session/title`.
   *
   * A blank title is refused here rather than at the far end. The remote would
   * reject it too, but only after a round trip, and a caller that forks the
   * request per keystroke would pay that cost on input the remote can never
   * accept. DSH's own title service owns the substantive rules — it normalizes
   * whitespace and truncates to its byte budget — so this is a framing check,
   * not a second copy of them.
   *
   * @param sessionId - remote Session to rename.
   * @param title - proposed title; must contain a non-whitespace character.
   * @returns the title the remote accepted, after its own normalization.
   */
  async renameSession(sessionId: string, title: string): Promise<RenameSessionResult> {
    if (title.trim() === '') {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'title must contain a non-whitespace character',
      })
    }
    return this.#request(sessionRenamePath(sessionId), isRenameSessionResult, {
      method: 'POST',
      body: { title },
    })
  }

  /**
   * Run one goal operation on the Session's owning host.
   *
   * The owning process appends the `goal/change` event itself, so the mirrored
   * copy of the log receives it as an ordinary replayed event and no second
   * writer exists on this side.
   * @param sessionId - remote Session that owns the goal.
   * @param request - the operation plus the fields it needs.
   * @returns the owning host's resulting goal (or the `clear` tombstone).
   */
  goalOperation(sessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult> {
    return this.#request(sessionGoalsPath(sessionId), isRemoteGoalResult, {
      method: 'POST',
      body: request as unknown as Record<string, unknown>,
    })
  }

  /**
   * Apply one user edit to the remote host's Timeline storage.
   *
   * The Timeline panel's browser actions normally call the Host's `/timeline`
   * RPC channel, which exists only on the process that owns the Session. For a
   * mirrored Session the edit must reach the remote Timeline instead of folding
   * into this machine's copy. `payload` is the remote timeline package's
   * `editRequestSchema` shape (`{sessionId, action, ...}`) forwarded whole: the
   * remote storage validates it itself, and `sessionId` is the **remote**
   * Session id — no field is inspected or rewritten here.
   *
   * The ordinary outcomes — success, `timeline/unavailable`,
   * `timeline/request-failed` — travel inside the route's `{ok,value|error}`
   * business union over HTTP 200, so a Timeline refusal is a value the panel
   * can display, not a transport failure.
   *
   * @param payload - remote Timeline edit request, forwarded verbatim.
   * @param signal - caller cancellation, forwarded with the round trip.
   * @returns the remote Timeline's `UserEditResult`, or its named failure.
   */
  timelineEdit(payload: unknown, signal?: AbortSignal): Promise<RemoteTimelineEditResult> {
    return this.#request(AGENT_ROUTES.timelineEdit, isRemoteTimelineEditResult, {
      method: 'POST',
      body: payload,
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * Read the remote Host's Session projection registry for one Session.
   *
   * A passive, non-activating read: the remote Session controller returns its
   * exact `sequenced` values at `asOfSeq`, migration cache hints, or `null` when
   * the Session does not exist there. The value map is forwarded verbatim; a
   * host that cannot answer at all fails with `session/projections-unavailable`.
   *
   * @param remoteSessionId - the remote Session's id (not a local mirror id).
   * @param signal - caller cancellation, forwarded with the round trip.
   * @returns the remote `SessionProjectionsValue`, or `null` when absent.
   */
  sessionProjections(remoteSessionId: string, signal?: AbortSignal): Promise<RemoteSessionProjectionsValue> {
    return this.#request(sessionProjectionsPath(remoteSessionId), isRemoteSessionProjectionsValue, {
      method: 'GET',
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * List `@` session mention candidates from the remote `sessionReferenceResolver`.
   *
   * The resolver lists the remote Host's own session index, so every returned
   * `sessionId` and canonical `mention` names a remote Session. `sessionId` is
   * the **remote** Session whose working directory ranks the answer (and which
   * is excluded from its own candidates). The route never resumes that Session:
   * a cold Session answers an empty list rather than activating for a menu. A
   * remote Host without the resolver, or a resolver that fails, reports
   * `session/references-unavailable`.
   *
   * @param sessionId - remote Session id (not a local mirror id).
   * @param query - optional search text; omitted or empty is the menu's opening state.
   * @param signal - caller cancellation, forwarded with the round trip.
   * @returns the remote candidates, already carrying their canonical mentions.
   */
  sessionReferenceCandidates(
    sessionId: string,
    query = '',
    signal?: AbortSignal,
  ): Promise<RemoteSessionReferenceCandidatesResult> {
    return this.#request(AGENT_ROUTES.sessionReferenceCandidates, isRemoteSessionReferenceCandidatesResult, {
      method: 'POST',
      body: { sessionId, query },
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * Set one remote Session tree's Team mode on its owning host.
   *
   * A local `team/mode` append would toggle a mirrored banner and leave the
   * remote's own Team machinery untouched, which is the worst of both.
   * @param sessionId - remote Session whose tree receives the selection.
   * @param enabled - selected Team mode.
   */
  setTeamMode(sessionId: string, enabled: boolean): Promise<RemoteTeamModeResult> {
    return this.#request(sessionTeamPath(sessionId), isRemoteTeamModeResult, {
      method: 'POST',
      body: { enabled } satisfies RemoteTeamModeRequest,
    })
  }

  /**
   * Apply one queue mutation on the Session's owning host.
   *
   * The item id is that host's own, minted when the message was queued, which is
   * why the mutation travels: an id invented here would name nothing on the
   * machine whose queue is being edited.
   * @param sessionId - remote Session whose queue changes.
   * @param request - the pending item and the action to apply.
   * @returns the host's acceptance receipt.
   */
  updateQueue(sessionId: string, request: RemoteQueueMutationRequest): Promise<RemoteQueueMutationResult> {
    return this.#request(sessionQueuePath(sessionId), isRemoteQueueMutationResult, {
      method: 'POST',
      body: { itemId: request.itemId, action: request.action } as unknown as Record<string, unknown>,
    })
  }

  /**
   * Read what one Session has accepted but not yet acted on.
   *
   * The mirror keeps no queue and no pending plan selection of its own: both are
   * process state on the host that runs the conversation. This read is how a
   * queued message reaches this side before any event describes it, and how a
   * plan change awaiting the next pre-step becomes visible at all — that selection
   * is not written to the log.
   * @param sessionId - remote Session whose pending input is wanted.
   * @returns the queue and the plan state, as the owner reads them now.
   */
  pendingState(sessionId: string): Promise<RemoteSessionPending> {
    return this.#request(sessionPendingPath(sessionId), isRemoteSessionPending, { method: 'GET' })
  }

  /**
   * Commit one new working directory on the Session's owning host.
   *
   * The host resolves and validates the path and appends
   * `workspace-root/change`; the mirror replays that event, so this side
   * writes nothing and a later projection read is the replayed value.
   * @param sessionId - remote Session whose directory changes.
   * @param path - directory the owner resolves; a relative one is resolved
   *   against the owner's current directory.
   * @param signal - caller cancellation, forwarded to the carrier.
   * @returns the canonical directory the owner committed.
   */
  setWorkingDirectory(
    sessionId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<RemoteWorkingDirectoryResult> {
    return this.#request(sessionWorkingDirectoryPath(sessionId), isRemoteWorkingDirectoryResult, {
      method: 'POST',
      body: { path } satisfies RemoteWorkingDirectoryRequest,
      signal,
    })
  }

  /**
   * Follow one remote Session's job roster.
   *
   * The stream never ends on its own: the remote panel's roster is live, and the
   * carrier closes it when the caller is done. A caller that drops the stream
   * must abort it.
   * @param sessionId - remote Session whose visible job set to mirror.
   * @param signal - caller cancellation, forwarded to the carrier.
   */
  async *followJobs(sessionId: string, signal: AbortSignal): AsyncGenerator<RemoteJobListFrame> {
    for await (const frame of this.#openFrames(
      sessionJobsPath(sessionId),
      signal,
      isRemoteJobListFrame,
      `job roster of ${sessionId}`,
    )) {
      yield frame
    }
  }

  /**
   * Follow one remote job's retained output, then its settlement.
   *
   * `jobId` is foreign to this process: it names a job in the remote registry,
   * and only that registry can report its output or its end.
   * @param sessionId - remote Session the job belongs to.
   * @param jobId - remote registry id (`bash-1a2b…`).
   * @param from - absolute byte offset to resume from, or `undefined` for the retained head.
   * @param signal - caller cancellation.
   */
  async *followJobOutput(
    sessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteJobFollowFrame> {
    for await (const frame of this.#openFrames(
      sessionJobFollowPath(sessionId, jobId, from),
      signal,
      isRemoteJobFollowFrame,
      `output of job ${jobId}`,
    )) {
      yield frame
    }
  }

  /**
   * Stop one job in the remote registry.
   *
   * The id names a child the remote process started, so there is nothing this
   * side can signal: the request is forwarded and the registry answers. A host
   * that composes a roster but no kill refuses with `request/invalid`, which the
   * caller translates rather than guessing from the roster it already has.
   * @param sessionId - remote Session the job belongs to.
   * @param jobId - remote registry id.
   * @returns the accepted receipt.
   */
  async killJob(sessionId: string, jobId: string): Promise<AcceptedResult> {
    return await this.#request(sessionJobKillPath(sessionId, jobId), isAcceptedResult, { method: 'POST' })
  }

  /**
   * Read one SSE stream of validated JSON frames.
   *
   * The single place the frame streams decode and validate, so a malformed
   * remote frame fails the same way whichever stream carried it.
   * @param path - agent route, including its query.
   * @param signal - caller cancellation.
   * @param guard - frame validator.
   * @param subject - what the stream carries, for the failure message.
   * @param skipKeepalives - drop `event: heartbeat` frames, for the two streams
   *   that send them. The session stream carries a *frame* called `heartbeat`
   *   (`{ type: 'heartbeat' }` inside its data), which is a different thing and
   *   must reach the guard; that is why this is a parameter rather than a rule.
   */
  async *#openFrames<T>(
    path: string,
    signal: AbortSignal,
    guard: (value: unknown) => value is T,
    subject: string,
    skipKeepalives = false,
  ): AsyncGenerator<T> {
    const response = await this.#openStream(path, signal)
    const body = response.body
    if (body === null) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `remote agent returned an empty ${subject} stream` })
    }
    for await (const message of parseSseStream(body)) {
      // Transport-level keepalive: `event: heartbeat` with `data: {}`. Only the
      // approval and question streams write one, because they can stay open for
      // minutes without a frame; every other stream uses an SSE comment (`:`),
      // which `parseSseStream` already drops.
      if (skipKeepalives && message.event === 'heartbeat') continue
      if (message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: `remote agent sent malformed ${subject} JSON`, cause: error })
      }
      if (!guard(frame)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: `remote agent sent an unknown ${subject} frame` })
      }
      yield frame
    }
  }

  /** Follow the remote approval question stream. */
  followApprovals(signal: AbortSignal): AsyncGenerator<RemoteApprovalFrame> {
    return this.#openFrames(AGENT_ROUTES.approvalEvents, signal, isRemoteApprovalFrame, 'approval', true)
  }

  /** Answer one pending remote approval. */
  answerApproval(id: string, outcome: ApprovalOutcome): Promise<AcceptedResult> {
    return this.#request(AGENT_ROUTES.approvalAnswer, isAcceptedResult, {
      method: 'POST',
      body: { id, outcome },
    })
  }

  /**
   * Follow the remote question stream.
   *
   * The counterpart of {@link followApprovals}: the remote agent mints one
   * request per pending `ask_user_question` call and replays every unanswered
   * one on connect, so a reconnecting bridge sees the same questions again.
   */
  async *followQuestions(signal: AbortSignal): AsyncGenerator<RemoteQuestionFrame> {
    yield* this.#openFrames(AGENT_ROUTES.questionEvents, signal, isRemoteQuestionFrame, 'question', true)
  }

  /** Answer, delegate or cancel one pending remote question. */
  answerQuestion(id: string, outcome: RemoteQuestionOutcome): Promise<AcceptedResult> {
    return this.#request(AGENT_ROUTES.questionAnswer, isAcceptedResult, {
      method: 'POST',
      body: { id, outcome },
    })
  }

  /** Fetch a browser-authenticated path for the remote Web UI. */
  webUrl(): Promise<WebUrlResult> {
    return this.#request(AGENT_ROUTES.webUrl, isWebUrlResult)
  }

  /** Read the model catalog this remote host can actually route to. */
  modelCatalog(): Promise<ModelCatalogResult> {
    return this.#request(AGENT_ROUTES.modelCatalog, isModelCatalogResult)
  }

  /**
   * Follow one session's live events from `cursor`.
   *
   * The caller owns reconnection. If the stream drops mid-turn the caller
   * should request a fresh snapshot and resume from its cursor.
   */
  async *followSession(
    sessionId: string,
    cursor: number,
    signal: AbortSignal,
  ): AsyncGenerator<SessionStreamFrame> {
    yield* this.#openFrames(sessionEventsPath(sessionId, cursor), signal, isSessionStreamFrame, 'event')
  }

  /** Follow one session's dense process-local Assistant frames. */
  async *followAssistantFrames(
    sessionId: string,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteAssistantFrame> {
    yield* this.#openFrames(sessionAssistantEventsPath(sessionId), signal, isRemoteAssistantFrame, 'assistant')
  }

  /** Validate an event sequence against a cursor. */
  static guardEvent(cursor: EventCursor, event: RemoteSessionEvent): 'applied' | 'duplicate' | 'gap' {
    return cursor.accept(event)
  }

  /** Stat one remote file. */
  fileStat(path: string, signal?: AbortSignal): Promise<RemoteFileStat> {
    return this.#request(AGENT_ROUTES.fileStat, isRemoteFileStat, { method: 'POST', body: { path }, signal })
  }

  /** List one remote directory. */
  fileList(path: string, signal?: AbortSignal): Promise<RemoteFileListing> {
    return this.#request(AGENT_ROUTES.fileList, isRemoteFileListing, { method: 'POST', body: { path }, signal })
  }

  /** Read one text page from a remote file. */
  fileRead(path: string, offset?: number, limit?: number, signal?: AbortSignal): Promise<RemoteFileText> {
    return this.#request(AGENT_ROUTES.fileRead, isRemoteFileText, {
      method: 'POST',
      body: { path, ...offset === undefined ? {} : { offset }, ...limit === undefined ? {} : { limit } },
      signal,
    })
  }

  /** Read one byte window from a remote file. */
  fileBytes(path: string, offset?: number, length?: number, signal?: AbortSignal): Promise<RemoteFileBytes> {
    return this.#request(AGENT_ROUTES.fileBytes, isRemoteFileBytes, {
      method: 'POST',
      body: { path, ...offset === undefined ? {} : { offset }, ...length === undefined ? {} : { length } },
      signal,
    })
  }

  /** List child directories for the workspace-creation picker. */
  listDirectories(path: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
    return this.#request(directoryListPath(path), isRemoteDirectoryListing, { signal })
  }

  /**
   * Read one durable attachment's exact bytes by reference.
   *
   * The reverse direction of prompt forwarding: a mirrored Session replays the
   * remote log, whose attachment references name bytes that exist only on the
   * remote host. Images cannot render without them.
   * @param request - attachment kind plus the durable reference.
   * @param signal - caller cancellation.
   * @returns base64 bytes and the reference's display metadata.
   */
  readAttachment(request: AttachmentReadRequest, signal?: AbortSignal): Promise<AttachmentReadResult> {
    return this.#request(AGENT_ROUTES.attachmentRead, isAttachmentReadResult, {
      method: 'POST',
      body: request as unknown as Record<string, unknown>,
      signal,
    })
  }

  /**
   * Search one remote workspace by entry name or workspace-relative path.
   *
   * `request.query` is trimmed and must be non-empty; the agent refuses an empty
   * query rather than answering with the whole tree, which a caller would render
   * as a result set.
   */
  fileSearch(request: RemoteFileSearchRequest, signal?: AbortSignal): Promise<RemoteFileSearchResult> {
    return this.#request(AGENT_ROUTES.fileSearch, isRemoteFileSearchResult, { method: 'POST', body: request, signal })
  }

  /**
   * Ask the remote Host for its `@` file-reference candidates.
   *
   * A route of its own rather than a `fileSearch` call: this answers the Host's
   * `fileReferences` provider, whose prefix grammar, ignore rules and result cap
   * belong to the remote. Translating one request shape into the other would
   * move those rules into this repository, and the two would drift.
   *
   * `query` travels exactly as the composer holds it. The remote provider is the
   * only authority on what a prefix means, and a query may legitimately be empty
   * — that is the menu's opening state.
   * @param request - the remote Session whose directory bounds discovery, plus
   *   the raw query text.
   * @param signal - cancels the round trip and the remote walk behind it.
   * @returns the remote provider's candidates, unmapped and in its own order.
   */
  fileReferences(request: RemoteFileReferenceRequest, signal?: AbortSignal): Promise<RemoteFileReferenceResult> {
    return this.#request(AGENT_ROUTES.fileReferences, isRemoteFileReferenceResult, {
      method: 'POST',
      body: request,
      signal,
    })
  }

  /**
   * Read the command catalog one remote Session composition exposes.
   *
   * Addressing a draft (`agentPreset` + `cwd`) resolves the preset's standing
   * composition without creating a Session, which is what lets a mirrored
   * conversation show a populated `/` menu before its first message.
   * @param request - the existing Session, or the draft's preset and directory.
   * @param signal - caller cancellation.
   */
  commandCatalog(request: RemoteCatalogRequest, signal?: AbortSignal): Promise<RemoteCommandCatalogResult> {
    return this.#request(AGENT_ROUTES.catalogCommands, isRemoteCommandCatalogResult, {
      method: 'POST',
      body: request,
      signal,
    })
  }

  /**
   * Read the user-invocable skill catalog one remote Session composition exposes.
   * @param request - the existing Session, or the draft's preset and directory.
   * @param signal - caller cancellation.
   */
  skillCatalog(request: RemoteCatalogRequest, signal?: AbortSignal): Promise<RemoteSkillCatalogResult> {
    return this.#request(AGENT_ROUTES.catalogSkills, isRemoteSkillCatalogResult, {
      method: 'POST',
      body: request,
      signal,
    })
  }

  /**
   * Execute one slash-command line on a remote Session.
   *
   * The remote runs its own definition, logs the `command/run`/`command/done`
   * lifecycle, and answers with the settled outcome. `timeoutMs` is per-call
   * because a handler may run for minutes — `/compact` performs a summarization
   * call — and the request timeout that suits a metadata read would report a
   * failure for work still in progress.
   * @param request - target Session, complete line, and ordered attachments.
   * @param signal - caller cancellation; forwarded to the remote handler.
   * @param timeoutMs - override for this call's request timeout.
   */
  executeCommand(
    request: RemoteCommandExecuteRequest,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<RemoteCommandExecuteResult> {
    return this.#request(AGENT_ROUTES.commandExecute, isRemoteCommandExecuteResult, {
      method: 'POST',
      body: request,
      signal,
      ...timeoutMs === undefined ? {} : { timeoutMs },
    })
  }

  /**
   * Run one read-only Git command in the remote host's execution world.
   * @param request - directory, subcommand argv, environment overlay, and bound.
   * @param signal - cancels the round trip.
   * @returns collected output, exit code, and the truncation flag.
   */
  gitExec(request: RemoteGitRequest, signal?: AbortSignal): Promise<RemoteGitResult> {
    return this.#request(AGENT_ROUTES.gitExec, isRemoteGitResult, { method: 'POST', body: request, signal })
  }

  /**
   * Read the change summary one remote turn announced.
   * @param request - remote Session and the summarized turn.
   * @param signal - cancels the round trip.
   * @returns the summary, including the remote `cwd`.
   */
  changesSummary(request: RemoteChangesSummaryRequest, signal?: AbortSignal): Promise<RemoteWorkspaceChangesSummary> {
    return this.#request(AGENT_ROUTES.changesSummary, isRemoteChangesSummary, { method: 'POST', body: request, signal })
  }

  /**
   * Compare one listed file's turn-start and turn-end contents on the remote.
   * @param request - remote Session, turn, and the file's index in the summary.
   * @param signal - cancels the round trip.
   * @returns the comparison.
   */
  changesDiff(request: RemoteChangesDiffRequest, signal?: AbortSignal): Promise<RemoteWorkspaceFileDiff> {
    return this.#request(AGENT_ROUTES.changesDiff, isRemoteChangesDiff, { method: 'POST', body: request, signal })
  }

  /** Follow one remote file or directory watch. */
  async *followFileChanges(path: string, signal: AbortSignal): AsyncGenerator<RemoteFileWatchFrame> {
    yield* this.#openFrames(fileWatchPath(path), signal, isRemoteFileWatchFrame, 'file watch')
  }

  /** Allocate one terminal in a remote Session. */
  createTerminal(sessionId: string, request: RemoteTerminalCreateRequest): Promise<RemoteTerminalInfo> {
    return this.#request(terminalListPath(sessionId), isRemoteTerminalInfo, { method: 'POST', body: request })
  }

  /** List one remote Session's retained terminals. */
  async listTerminals(sessionId: string): Promise<readonly RemoteTerminalInfo[]> {
    const result: RemoteTerminalListResult = await this.#request(terminalListPath(sessionId), isRemoteTerminalListResult)
    return result.terminals
  }

  /** Read one remote Session's current directory and native terminal limits. */
  terminalEnvironment(sessionId: string): Promise<RemoteTerminalEnvironment> {
    return this.#request(terminalEnvironmentPath(sessionId), isRemoteTerminalEnvironment)
  }

  /** Discover the shells available in one remote Session's execution environment. */
  terminalShells(sessionId: string): Promise<readonly RemoteTerminalShell[]> {
    return this.#request(terminalShellsPath(sessionId), isRemoteTerminalShells)
  }

  /** Follow one remote Session's terminal roster stream. */
  async *watchTerminals(sessionId: string, signal: AbortSignal): AsyncGenerator<readonly RemoteTerminalInfo[]> {
    yield* this.#openFrames(terminalWatchPath(sessionId), signal, isRemoteTerminalRoster, 'terminal roster')
  }

  /** Send one ordered batch of input/resize commands to one attachment. */
  async terminalInput(
    sessionId: string,
    id: string,
    attachment: string,
    commands: readonly RemoteTerminalInput[],
  ): Promise<void> {
    const body: RemoteTerminalInputBatch = { commands }
    await this.#request(terminalInputPath(sessionId, id, attachment), isAcceptedResult, { method: 'POST', body })
  }

  /** Rename one remote terminal. */
  async renameTerminal(sessionId: string, id: string, title: string): Promise<void> {
    await this.#request(terminalRenamePath(sessionId, id), isAcceptedResult, { method: 'POST', body: { title } })
  }

  /** Close one remote terminal. */
  async closeTerminal(sessionId: string, id: string): Promise<void> {
    await this.#request(terminalClosePath(sessionId, id), isAcceptedResult, { method: 'POST', body: {} })
  }

  /** Hold one terminal for a window until the stream is cancelled. */
  async *retainTerminal(sessionId: string, id: string, signal: AbortSignal): AsyncGenerator<RemoteTerminalRetentionFrame> {
    yield* this.#openFrames(terminalRetainPath(sessionId, id), signal, isRemoteTerminalRetentionFrame, 'terminal retention')
  }

  /** Follow one terminal attachment stream. */
  async *attachTerminal(
    sessionId: string,
    id: string,
    attachment: string,
    signal: AbortSignal,
    window?: RemoteTerminalInputWindow,
  ): AsyncGenerator<RemoteTerminalFrame> {
    yield* this.#openFrames(terminalAttachPath(sessionId, id, attachment, window), signal, isRemoteTerminalFrame, 'terminal')
  }

  /** Render one newest-relative screen page of a remote terminal. */
  readTerminalScreen(
    sessionId: string,
    id: string,
    request: RemoteTerminalScreenRequest,
  ): Promise<RemoteTerminalScreenPage> {
    return this.#request(terminalReadScreenPath(sessionId, id), isRemoteTerminalScreenPage, { method: 'POST', body: request })
  }

  /** Observe whether a remote terminal's shell is running a command. */
  async terminalActivity(sessionId: string, id: string): Promise<RemoteTerminalActivity> {
    const result = await this.#request(
      terminalActivityPath(sessionId, id),
      isRemoteTerminalActivityResult,
      { method: 'POST', body: {} },
    )
    return result.activity
  }

  /** Return input control of a remote Agent terminal to its Agent. */
  async terminalHandBack(sessionId: string, id: string, confirmed: boolean): Promise<RemoteTerminalHandBackOutcome> {
    const result = await this.#request(
      terminalHandBackPath(sessionId, id),
      isRemoteTerminalHandBackResult,
      { method: 'POST', body: { confirmed } },
    )
    return result.outcome
  }

  async #openStream(path: string, signal: AbortSignal): Promise<Response> {
    const headers = this.#headers()
    headers.set('accept', 'text/event-stream')
    const response = await this.#fetch(`${this.baseUrl}${path}`, { headers, signal })
    if (!response.ok) await this.#throwResponseError(response)
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.startsWith('text/event-stream')) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `remote agent returned ${JSON.stringify(contentType)} instead of text/event-stream`,
      })
    }
    return response
  }

  /**
   * Call one allowed native Forge panel method on a remote Session.
   *
   * The route supplies `sessionId`; `request.args` are the other wire fields.
   * A native refusal returns its outcome instead of being thrown, so its code
   * and message reach the browser unchanged.
   */
  async callForgePanel(
    sessionId: string,
    request: ForgePanelRequest,
    signal?: AbortSignal,
  ): Promise<ForgePanelOutcome> {
    return await this.#request(
      forgePanelCallPath(sessionId),
      isForgePanelOutcome,
      { method: 'POST', body: request, ...(signal === undefined ? {} : { signal }) },
    )
  }

  /**
   * Watch one native Forge panel stream on a remote Session.
   *
   * The response is SSE (`event: frame` carrying one native JSON frame each) or
   * a JSON refusal for a native failure before the first frame. After the first
   * frame, an error or end simply ends this iterable; it is never converted
   * into a made-up success state.
   */
  async *watchForgePanel(
    sessionId: string,
    request: ForgePanelRequest,
    signal: AbortSignal,
  ): AsyncGenerator<unknown> {
    const headers = this.#headers()
    headers.set('accept', 'text/event-stream, application/json')
    headers.set('content-type', 'application/json')
    let response: Response
    try {
      response = await this.#fetch(`${this.baseUrl}${forgePanelWatchPath(sessionId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (signal.aborted) return
      throw error
    }
    if (!response.ok) await this.#throwResponseError(response)
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.startsWith('application/json')) {
      const envelope: unknown = await response.json().catch((error: unknown) => {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned invalid JSON', cause: error })
      })
      if (isForgePanelWatchRefusal(envelope)) throw new ForgePanelNativeFailure(envelope.error)
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned an unrecognized envelope' })
    }
    if (!contentType.startsWith('text/event-stream')) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `remote agent returned ${JSON.stringify(contentType)} instead of text/event-stream`,
      })
    }
    const body = response.body
    if (body === null) return
    for await (const message of parseSseStream(body)) {
      if (message.event !== 'frame' || message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent malformed forge panel JSON', cause: error })
      }
      yield frame
    }
  }

  /**
   * Call one native `worktreeUi` method on a remote Session.
   *
   * The route supplies `sessionId`; `request.args` are the other wire fields.
   * A native refusal returns its outcome instead of being thrown, so its code
   * and message reach the browser unchanged.
   */
  async callWorktreeUi(
    sessionId: string,
    request: WorktreeUiRequest,
    signal?: AbortSignal,
  ): Promise<WorktreeUiOutcome> {
    return await this.#request(
      worktreeUiCallPath(sessionId),
      isWorktreeUiOutcome,
      { method: 'POST', body: request, ...(signal === undefined ? {} : { signal }) },
    )
  }

  /**
   * Watch one native `worktreeUi` stream on a remote Session.
   *
   * The response is SSE (`event: frame` carrying one native JSON frame each) or
   * a JSON refusal for a native failure before the first frame. After the first
   * frame, an error or end simply ends this iterable; it is never converted
   * into a made-up success state.
   */
  async *watchWorktreeUi(
    sessionId: string,
    request: WorktreeUiRequest,
    signal: AbortSignal,
  ): AsyncGenerator<unknown> {
    const headers = this.#headers()
    headers.set('accept', 'text/event-stream, application/json')
    headers.set('content-type', 'application/json')
    let response: Response
    try {
      response = await this.#fetch(`${this.baseUrl}${worktreeUiWatchPath(sessionId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (signal.aborted) return
      throw error
    }
    if (!response.ok) await this.#throwResponseError(response)
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.startsWith('application/json')) {
      const envelope: unknown = await response.json().catch((error: unknown) => {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned invalid JSON', cause: error })
      })
      if (isWorktreeUiWatchRefusal(envelope)) throw new WorktreeUiNativeFailure(envelope.error)
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned an unrecognized envelope' })
    }
    if (!contentType.startsWith('text/event-stream')) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `remote agent returned ${JSON.stringify(contentType)} instead of text/event-stream`,
      })
    }
    const body = response.body
    if (body === null) return
    for await (const message of parseSseStream(body)) {
      if (message.event !== 'frame' || message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent malformed worktree JSON', cause: error })
      }
      yield frame
    }
  }

  /** Read or reconcile one managed optional bundle through the remote native manager. */
  async ensureManagedBundle(bundle: ManagedBundleId, signal?: AbortSignal): Promise<ManagedBundleEnsureResult> {
    const body: ManagedBundleEnsureRequest = { bundle }
    return await this.#request(
      bundlesEnsurePath(),
      isManagedBundleEnsureResult,
      { method: 'POST', body, ...(signal === undefined ? {} : { signal }) },
    )
  }

  async #request<T>(
    path: string,
    guard: Guard<T>,
    init: {
      readonly method?: 'GET' | 'POST'
      readonly body?: unknown
      readonly signal?: AbortSignal
      /**
       * Override this client's default request timeout for one call.
       *
       * A command handler runs arbitrary work on the remote — `/compact` runs a
       * summarization call — so the 15 s default that suits metadata reads
       * would abort a healthy execution and report a timeout for work that is
       * still finishing.
       */
      readonly timeoutMs?: number
    } = {},
  ): Promise<T> {
    const headers = this.#headers()
    if (init.body !== undefined) headers.set('content-type', 'application/json')
    const response = await fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method: init.method ?? 'GET',
        headers,
        redirect: 'error',
        ...init.body === undefined ? {} : { body: JSON.stringify(init.body) },
      },
      this.#fetch,
      init.timeoutMs ?? this.#timeoutMs,
      init.signal,
    )
    if (!response.ok) await this.#throwResponseError(response)

    const envelope: unknown = await response.json().catch((error: unknown) => {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'remote agent returned invalid JSON',
        cause: error,
      })
    })

    if (isApiFailure(envelope)) {
      throw new RemoteProtocolError({
        code: isProtocolErrorCode(envelope.error.code) ? envelope.error.code : 'internal',
        message: envelope.error.message,
        retryable: envelope.error.retryable,
        // Keep the wire code even when this client does not know it: a failure
        // from a newer agent still names its cause instead of collapsing into
        // `internal`. `isSelectionRejection` in the mirror already reads
        // `details.remoteCode`, so this is the same convention, applied at the
        // one place every response passes through.
        details: withRemoteCode(envelope.error.code, envelope.error.details),
      })
    }

    if (!isRecord(envelope) || envelope.ok !== true) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'remote agent returned an unrecognized envelope',
      })
    }

    const serverVersion = typeof envelope.protocolVersion === 'number'
      ? envelope.protocolVersion
      : Number(response.headers.get(HEADER_SERVER_PROTOCOL_VERSION))
    if (!isProtocolSupported(serverVersion)) {
      throw new RemoteProtocolError({
        code: 'protocol/version-mismatch',
        message: `remote agent speaks protocol ${String(serverVersion)}, this client speaks ${PROTOCOL_VERSION}`,
        details: { clientVersion: PROTOCOL_VERSION, serverVersion },
      })
    }

    if (!guard(envelope.data)) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'remote agent returned an unexpected response shape',
      })
    }
    return envelope.data
  }

  async #throwResponseError(response: Response): Promise<never> {
    const body: unknown = await response.json().catch(() => undefined)
    if (isApiFailure(body)) {
      throw new RemoteProtocolError({
        code: isProtocolErrorCode(body.error.code) ? body.error.code : 'internal',
        message: body.error.message,
        retryable: body.error.retryable,
        details: withRemoteCode(body.error.code, body.error.details),
        httpStatus: response.status,
      })
    }
    throw new RemoteProtocolError({
      code: response.status === 401 ? 'auth/invalid' : 'internal',
      message: `remote agent request failed with HTTP ${response.status}`,
      httpStatus: response.status,
    })
  }

  #headers(): Headers {
    const headers = new Headers({
      accept: 'application/json',
      authorization: `Bearer ${this.#token}`,
      [HEADER_PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
    })
    if (this.hostId !== undefined) headers.set(HEADER_HOST_ID, this.hostId)
    return headers
  }
}

function isDetails(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
}

/**
 * Attach the wire error code to the details of a failure this client raised.
 *
 * A code the client does not recognise becomes `internal`, which is right for
 * control flow — there is no handler to dispatch to — but it erases what the
 * agent actually said. Recording it under `remoteCode` keeps the cause
 * available to a caller that does know it, which is how the mirror distinguishes
 * a model the host cannot serve (`session/model-unavailable`) from a real
 * failure.
 *
 * @param code the code from the wire envelope.
 * @param details the envelope's own details, if any.
 * @returns details carrying `remoteCode`.
 */
function withRemoteCode(code: string, details: unknown): Record<string, unknown> {
  return { ...(isDetails(details) ? details : {}), remoteCode: code }
}

export { isApiFailure }
