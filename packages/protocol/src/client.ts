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
  sessionArchivePath,
  sessionEventsPath,
  sessionModelPath,
  sessionRenamePath,
  sessionWorkingDirectoryPath,
  sessionSandboxModePath,
  sessionPath,
  sessionPromptPath,
  sessionUnarchivePath,
  sessionGoalsPath,
  sessionJobsPath,
  sessionJobFollowPath,
  sessionTeamPath,
  workspaceDeletePath,
  workspaceRenamePath,
  workspaceSessionsPath,
  directoryListPath,
  fileWatchPath,
  terminalAttachPath,
  terminalClosePath,
  terminalInputPath,
  terminalRenamePath,
  AGENT_ROUTES,
} from './routes.ts'
import { parseSseStream } from './sse.ts'
import { isRemoteAssistantFrame } from './types.ts'
import type {
  RemoteCatalogRequest,
  RemoteCommandCatalogResult,
  RemoteCommandExecuteRequest,
  RemoteCommandExecuteResult,
  RemoteSkillCatalogResult,
} from './catalog.ts'
import type {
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
  HostInfo,
  ListSessionsResult,
  ModelCatalogResult,
  RemoteSessionEvent,
  PromptSessionRequest,
  SelectModelRequest,
  SetSandboxModeRequest,
  RemoteWorkspace,
  RenameSessionResult,
  RenameWorkspaceRequest,
  RenameWorkspaceResult,
  SessionSnapshot,
  SessionSnapshotOptions,
  SessionStreamFrame,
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
  RemoteTeamModeRequest,
  RemoteTeamModeResult,
  RemoteWorkingDirectoryRequest,
  RemoteWorkingDirectoryResult,
} from './session-state.ts'
import type { RemoteJobFollowFrame, RemoteJobListFrame } from './jobs.ts'
import type {
  RemoteTerminalCreateRequest,
  RemoteTerminalFrame,
  RemoteTerminalInfo,
  RemoteTerminalInput,
  RemoteTerminalListResult,
} from './terminal.ts'
import type { RemoteGitRequest, RemoteGitResult } from './git.ts'
import { isRemoteGitResult } from './git.ts'
import type {
  RemoteChangesDiffRequest,
  RemoteChangesSummaryRequest,
  RemoteWorkspaceChangesSummary,
  RemoteWorkspaceFileDiff,
} from './workspace-changes.ts'
import { isRemoteChangesDiff, isRemoteChangesSummary } from './workspace-changes.ts'
import {
  isAcceptedResult,
  isRemoteApprovalFrame,
  isRemoteQuestionFrame,
  isRenameSessionResult,
  isApiFailure,
  isCreateSessionResult,
  isHostInfoValue,
  isListSessionsResult,
  isListWorkspacesResult,
  isDeleteWorkspaceResult,
  isRenameWorkspaceResult,
  isRecord,
  isRemoteWorkspace,
  isSessionSnapshot,
  isSessionStreamFrame,
  isModelCatalogResult,
  isAttachmentReadResult,
  isRemoteCommandCatalogResult,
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
  isRemoteTeamModeResult,
  isRemoteWorkingDirectoryResult,
  isRemoteJobListFrame,
  isRemoteJobFollowFrame,
  isRemoteTerminalFrame,
  isRemoteTerminalInfo,
  isRemoteTerminalListResult,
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

  /** Read the newest page of a session's event log. */
  snapshotSession(sessionId: string, options: SessionSnapshotOptions = {}): Promise<SessionSnapshot> {
    const suffix = options.limit === undefined ? '' : `?limit=${encodeURIComponent(String(options.limit))}`
    return this.#request(`${sessionPath(sessionId)}${suffix}`, isSessionSnapshot)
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

  /** Create a remote session in a workspace or directory. */
  createSession(request: CreateSessionRequest): Promise<CreateSessionResult> {
    return this.#request(AGENT_ROUTES.sessions, isCreateSessionResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Select the model and reasoning effort for one remote session. */
  async selectModel(sessionId: string, request: SelectModelRequest): Promise<void> {
    await this.#request(sessionModelPath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Set the file-effect sandbox mode for one remote session. */
  async setSandboxMode(sessionId: string, request: SetSandboxModeRequest): Promise<void> {
    await this.#request(sessionSandboxModePath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Send a text prompt to a remote session. */
  async promptSession(sessionId: string, request: PromptSessionRequest): Promise<void> {
    await this.#request(sessionPromptPath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: request,
    })
  }

  /** Cancel a remote session's active turn. */
  async cancelSession(sessionId: string): Promise<void> {
    await this.#request(sessionCancelPath(sessionId), isAcceptedResult, {
      method: 'POST',
      body: {},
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
   * Commit one new working directory on the Session's owning host.
   *
   * The host resolves and validates the path and appends
   * `working-directory/change`; the mirror replays that event, so this side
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
   * Read one SSE stream of validated JSON frames.
   *
   * The single place the two frame streams decode and validate, so a malformed
   * remote frame fails the same way whichever stream carried it.
   * @param path - agent route, including its query.
   * @param signal - caller cancellation.
   * @param guard - frame validator.
   * @param subject - what the stream carries, for the failure message.
   */
  async *#openFrames<T>(
    path: string,
    signal: AbortSignal,
    guard: (value: unknown) => value is T,
    subject: string,
  ): AsyncGenerator<T> {
    const response = await this.#openStream(path, signal)
    const body = response.body
    if (body === null) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `remote agent returned an empty ${subject} stream` })
    }
    for await (const message of parseSseStream(body)) {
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
  async *followApprovals(signal: AbortSignal): AsyncGenerator<RemoteApprovalFrame> {
    const response = await this.#openStream(AGENT_ROUTES.approvalEvents, signal)
    const body = response.body
    if (body === null) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned an empty approval stream' })
    }
    for await (const message of parseSseStream(body)) {
      // The agent keeps this stream open with transport-level pings (`event: heartbeat`,
      // `data: {}`) that carry no approval frame; they are not protocol violations.
      if (message.event === 'heartbeat') continue
      if (message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent malformed approval JSON', cause: error })
      }
      if (!isRemoteApprovalFrame(frame)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent an unknown approval frame' })
      }
      yield frame
    }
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
    const response = await this.#openStream(AGENT_ROUTES.questionEvents, signal)
    const body = response.body
    if (body === null) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned an empty question stream' })
    }
    for await (const message of parseSseStream(body)) {
      // Transport-level keepalives carry no question frame.
      if (message.event === 'heartbeat') continue
      if (message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent malformed question JSON', cause: error })
      }
      if (!isRemoteQuestionFrame(frame)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent an unknown question frame' })
      }
      yield frame
    }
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
    const response = await this.#openStream(sessionEventsPath(sessionId, cursor), signal)
    const body = response.body
    if (body === null) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'remote agent returned an empty event stream',
      })
    }

    for await (const message of parseSseStream(body)) {
      if (message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: 'remote agent sent malformed event JSON',
          cause: error,
        })
      }
      if (!isSessionStreamFrame(frame)) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: 'remote agent sent an unknown event frame',
        })
      }
      yield frame
    }
  }

  /** Follow one session's dense process-local Assistant frames. */
  async *followAssistantFrames(
    sessionId: string,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteAssistantFrame> {
    const response = await this.#openStream(sessionAssistantEventsPath(sessionId), signal)
    const body = response.body
    if (body === null) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'remote agent returned an empty assistant stream',
      })
    }
    for await (const message of parseSseStream(body)) {
      if (message.data === '') continue
      let frame: unknown
      try {
        frame = JSON.parse(message.data)
      } catch (error) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: 'remote agent sent malformed assistant JSON',
          cause: error,
        })
      }
      if (!isRemoteAssistantFrame(frame)) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: 'remote agent sent an unknown assistant frame',
        })
      }
      yield frame
    }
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
    const response = await this.#openStream(fileWatchPath(path), signal)
    const body = response.body
    if (body === null) throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned an empty file watch stream' })
    for await (const message of parseSseStream(body)) {
      if (message.data === '') continue
      let frame: unknown
      try { frame = JSON.parse(message.data) } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent malformed file watch JSON', cause: error })
      }
      if (!isRemoteFileWatchFrame(frame)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent an unknown file watch frame' })
      }
      yield frame
    }
  }

  /** Allocate one remote PTY. */
  createTerminal(request: RemoteTerminalCreateRequest): Promise<RemoteTerminalInfo> {
    return this.#request(AGENT_ROUTES.terminals, isRemoteTerminalInfo, { method: 'POST', body: request })
  }

  /** List remote PTYs owned by the agent. */
  async listTerminals(): Promise<readonly RemoteTerminalInfo[]> {
    const result: RemoteTerminalListResult = await this.#request(AGENT_ROUTES.terminals, isRemoteTerminalListResult)
    return result.terminals
  }

  /** Send input or resize to one remote PTY. */
  async terminalInput(id: string, input: RemoteTerminalInput): Promise<void> {
    await this.#request(terminalInputPath(id), isAcceptedResult, { method: 'POST', body: input })
  }

  /** Rename one remote PTY. */
  async renameTerminal(id: string, title: string): Promise<void> {
    await this.#request(terminalRenamePath(id), isAcceptedResult, { method: 'POST', body: { title } })
  }

  /** Close one remote PTY. */
  async closeTerminal(id: string): Promise<void> {
    await this.#request(terminalClosePath(id), isAcceptedResult, { method: 'POST', body: {} })
  }

  /** Follow one terminal attachment stream. */
  async *attachTerminal(id: string, signal: AbortSignal): AsyncGenerator<RemoteTerminalFrame> {
    const response = await this.#openStream(terminalAttachPath(id), signal)
    const body = response.body
    if (body === null) throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent returned an empty terminal stream' })
    for await (const message of parseSseStream(body)) {
      if (message.data === '') continue
      let frame: unknown
      try { frame = JSON.parse(message.data) } catch (error) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent malformed terminal JSON', cause: error })
      }
      if (!isRemoteTerminalFrame(frame)) throw new RemoteProtocolError({ code: 'request/invalid', message: 'remote agent sent an unknown terminal frame' })
      yield frame
    }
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