/**
 * Protocol error taxonomy and the one error class both sides throw.
 *
 * Error codes are part of the wire contract: the local UI and the remote
 * agent switch on them, so they are stable strings rather than HTTP status
 * codes or free-form messages.
 *
 * @module @dsh-waypoint/protocol/errors
 */

import type { RemoteFailure } from './types.ts'

/** Every stable error code understood by the local plugin and remote agent. */
export const PROTOCOL_ERROR_CODES = [
  'protocol/version-mismatch',
  'auth/missing',
  'auth/invalid',
  'auth/forbidden',
  'request/invalid',
  'request/too-large',
  'route/not-found',
  /**
   * The remote DSH did not publish a launch-token Web UI URL.
   *
   * The route is present and the Web UI may still require sign-in; the
   * launch-token URL is the only entry this plugin opens. Retrying cannot make
   * the host publish one, so the caller reports it instead of opening a page.
   */
  'web/launch-url-unavailable',
  'workspace/not-found',
  /**
   * The environment a workspace's default environment id names is not stored on
   * the Host (`details.environmentId`). The stock workspace controller answers
   * the same code for the same condition.
   */
  'workspace/environment-not-found',
  /**
   * A folder list submitted for a saved environment was empty, repeated a
   * directory, or named a new entry that is not an existing directory on the
   * Host. `details.resources` carries the list the caller sent, exactly as the
   * stock `workspaceController.updateEnvironment` reports it.
   */
  'workspace/environment-resources-invalid',
  /**
   * The path a registration named exists but is not a directory.
   *
   * Its own code rather than `request/invalid`: nothing about the request was
   * malformed — the caller named a real path, and the answer is that a workspace
   * can only own a directory. `details: { path }`.
   */
  'workspace/not-a-directory',
  /**
   * The directory a registration asked for could not be created.
   *
   * A permission or space failure on the owning host, not a bad request. Kept
   * apart from `workspace/not-a-directory` because the fix differs: one needs a
   * different path, the other needs the account allowed to write where it asked.
   * `details: { path }`.
   */
  'workspace/directory-unwritable',
  /** The Host's Schedule service rejected the request values. `details.code` carries its code. */
  'schedule/input-invalid',
  /** A delivery target Session is archived on the Host. `details.sessionId` names it. */
  'schedule/target-archived',
  'session/not-found',
  'session/not-live',
  /**
   * The host refused a generation continuation on a Session it will not continue.
   *
   * DSH answers `session/agent-busy` when there is no failed turn to continue, or
   * when the inbox already holds input the continuation would skip past. Its own
   * code and message travel because the caller's next move depends on which one
   * it is: wait for the turn to end, or read the queued message.
   */
  'session/agent-busy',
  'session/model-unavailable',
  /**
   * The remote refused a title.
   *
   * Its own code rather than `request/invalid` because the two are not the same
   * failure: a malformed body is this plugin's bug, while a rejected title is
   * DSH's own rule (`session-title`'s normalization) answering a human's input.
   * A caller that collapsed them would tell the user their rename was malformed
   * when the host simply will not store that text.
   */
  'session/title-invalid',
  /**
   * The remote could not cut the requested fork.
   *
   * DSH refuses a fork for facts about its own log — no completed turn to cut
   * after, an `atSeq` that names no event, or a source that needs migration while
   * `allowMigration` is false — and none of those is a malformed request. Kept
   * apart from `request/invalid` so the caller can tell "the host will not fork
   * here" from "this plugin sent nonsense", and so the host's own sentence
   * travels with it.
   */
  'session/fork-unavailable',
  /**
   * The source log is from an older format and the caller withheld permission to
   * migrate it.
   *
   * A distinct code rather than another `session/fork-unavailable` because the
   * browser branches on it: `dsh-client-ui-workspace` shows "open the source
   * Session to finish migrating, then fork" and offers that Session as an action,
   * while an unavailable cut only reports that there is no completed turn. Merging
   * the two would silently turn the actionable case into a dead end.
   */
  'session/migration-required',
  /**
   * The host composes no subagent backend under the requested name.
   *
   * Which backends exist (`spawn`, `fork`, …) is a property of that profile's
   * composition, not of this plugin, so the name a caller asked for can be
   * perfectly valid and still absent there. Its own code because the caller's
   * next move differs from every other failure: retrying cannot help, and the
   * answer to "why can't I hand off from this Session" is "that host never
   * mounted the backend", not "this request was wrong".
   */
  'subagent/unknown-provider',
  /**
   * The host cannot start a subagent at all — no `subagents` service, or a
   * release whose runtime has no start method.
   *
   * Separate from `subagent/unknown-provider`: this one means upgrading or
   * re-provisioning the host fixes it, while the other names a backend that must
   * be composed.
   */
  'subagent/unsupported',
  /**
   * The host's own subagent runtime refused the start.
   *
   * Depth and concurrency limits, a duplicate child id, a replaced provider and a
   * child that needs its parent live all arrive as DSH's own rejection; the
   * host's sentence travels with the code, because only it can say which limit
   * was hit.
   */
  'subagent/refused',
  /**
   * The host holds no activation for this child.
   *
   * It was never started by this host process, or the process restarted and the
   * receipt died with it. Separate from `subagent/unknown-provider` because the
   * caller's move differs: there the backend must be composed, here the activation
   * is simply gone and its result is no longer obtainable.
   */
  'subagent/unknown-child',
  /**
   * The addressed child cannot take a continuation.
   *
   * DSH answers this for a one-shot child, a child with no continuation state,
   * or one whose log cannot be restored. Retrying the same prompt cannot help.
   */
  'subagent/not-resumable',
  /**
   * The child exists but its inbox cannot admit the message now.
   *
   * A draining or closing activation, a reached concurrency limit, or a
   * persistence failure on the owning host. The caller may retry once the
   * condition clears.
   */
  'subagent/delivery-unavailable',
  /**
   * The child's model refused the content, or image admission failed.
   *
   * Kept apart from `request/invalid`: the request was well formed, and the
   * host's own reason says whether the image bytes or the model's capability
   * was the problem.
   */
  'subagent/attachment-invalid',
  /**
   * The child is not a member of the tree the address names.
   *
   * DSH verifies the parent-child relationship on the host; this code reports
   * that verification failed, not that the address was malformed.
   */
  'subagent/unauthorized',
  /**
   * A browser-supplied time zone is neither UTC nor a canonical IANA name.
   *
   * `details.value` names the rejected string.
   */
  'subagent/invalid-time-zone',
  /**
   * The child's model choice may have landed, but DSH could not confirm the
   * child's durable log. Reload that child before retrying or assuming the old
   * choice still applies.
   */
  'subagent/model-unconfirmed',
  /** The child cannot select a model, or the selected model is unavailable. */
  'subagent/model-unavailable',
  /** The child is closing or its persistence cannot accept a pick now. */
  'subagent/model-selection-unavailable',
  /**
   * The remote rejected a working-directory change: the path is empty or
   * otherwise malformed.
   */
  'working-directory/invalid',
  /**
   * The directory the remote resolved does not exist, or is not a directory.
   *
   * Its own code rather than `request/invalid`: a malformed body is this
   * plugin's bug, while a missing directory is the caller's path naming a
   * directory the owning host does not have.
   */
  'working-directory/not-found',
  /**
   * The host has no such item waiting in its queue.
   *
   * The queue is the owning host's inbox, and an item leaves it either because it
   * started a turn or because somebody else removed it. Both are ordinary answers
   * to a stale dock, not faults, and the browser already branches on this code.
   */
  'session/queue-item-not-found',
  /**
   * The running turn no longer accepts a steer.
   *
   * A steer is only legal on a `next-turn` item while the Agent is running; the
   * turn ending between the render and the click is not an error the user caused.
   */
  'session/steer-unavailable',
  'agent/not-ready',
  'workspace-file/not-found',
  'workspace-file/not-regular-file',
  'workspace-file/not-text',
  'workspace-file/not-directory',
  'workspace-file/too-large',
  'workspace-file/outside-workspace',
  'workspace-file/search-failed',
  'workspace-file/watch-unsupported',
  'attachment/not-found',
  'directory/unreadable',
  'git/unavailable',
  'git/rejected',
  'changes/unavailable',
  'terminal/unavailable',
  'terminal/error',
  'terminal/limit-reached',
  /**
   * The remote Host cannot answer a Session projection read.
   *
   * Its profile composes no Session controller with a `projections` method, or
   * the read failed for a reason other than an absent Session (which is the
   * ordinary `null` answer). `details: { sessionId, reason? }`, where `reason`
   * is the remote's own error code when it supplied one.
   */
  'session/projections-unavailable',
  /**
   * The remote Host cannot answer a Session reference candidate read.
   *
   * Its profile composes no `sessionReferenceResolver` with a callable
   * `remoteExportCandidates` method, or the resolver threw while listing.
   * `details: { sessionId }`. A cold Session is not an error: the route answers
   * an empty candidate list without resuming it, because opening the `@` menu
   * must not activate a Session.
   */
  'session/references-unavailable',
  /**
   * The remote Host cannot apply a Timeline edit.
   *
   * The profile composes no `timeline` service with a callable `edit` method.
   * `POST /timeline/edit` normally reports this inside its `{ok:false}` business
   * union; the code is also part of the protocol vocabulary so a local caller
   * can name the same condition when it refuses before sending.
   */
  'timeline/unavailable',
  /**
   * The remote Timeline refused the edit itself.
   *
   * The request reached the remote Timeline storage and was rejected there (its
   * Zod schema, persistence or domain rules). The business union carries the
   * storage's own sentence; this code names the same condition for local callers.
   */
  'timeline/request-failed',
  /**
   * A Timeline edit needs owner access the caller does not have.
   *
   * The remote Timeline RPC channel answers this for a non-owner principal; the
   * agent's bearer-authenticated route only carries it through when a storage
   * composition reports it.
   */
  'timeline/forbidden',
  /** No native Forge panel or worktree bridge is available on the remote DSH Host. */
  'forge/unavailable',
  /** No native worktree UI controller or gateway bridge is available on the remote DSH Host. */
  'worktree/unavailable',
  'internal',
] as const

/** Stable error code union. */
export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number]

/**
 * Whether a string is a recognized protocol error code.
 *
 * The single source of truth for the code list; `client.ts` validates response
 * codes through this instead of keeping its own copy of the set.
 */
export function isProtocolErrorCode(value: string): value is ProtocolErrorCode {
  return (PROTOCOL_ERROR_CODES as readonly string[]).includes(value)
}

/** HTTP status used for a code when the failure crosses HTTP. */
export function httpStatusForCode(code: ProtocolErrorCode): number {
  switch (code) {
    case 'protocol/version-mismatch':
      return 409
    case 'auth/missing':
    case 'auth/invalid':
      return 401
    case 'auth/forbidden':
    case 'subagent/unauthorized':
      return 403
    case 'request/invalid':
    case 'workspace/environment-resources-invalid':
    case 'session/model-unavailable':
    case 'subagent/model-unavailable':
    case 'subagent/model-selection-unavailable':
    case 'session/title-invalid':
    case 'working-directory/invalid':
    case 'git/rejected':
    case 'schedule/input-invalid':
    case 'subagent/attachment-invalid':
    case 'subagent/invalid-time-zone':
      return 400
    case 'request/too-large':
    case 'workspace-file/too-large':
      return 413
    case 'route/not-found':
    case 'workspace/not-found':
    case 'workspace/environment-not-found':
    // A path that exists but cannot be a workspace is still "there is no usable
    // directory there", which is what the caller asked for.
    case 'workspace/not-a-directory':
    case 'session/not-found':
    case 'session/queue-item-not-found':
    case 'workspace-file/not-found':
    case 'workspace-file/not-regular-file':
    case 'workspace-file/not-text':
    case 'workspace-file/not-directory':
    case 'workspace-file/outside-workspace':
    case 'subagent/unknown-provider':
    case 'subagent/unknown-child':
    case 'working-directory/not-found':
    case 'attachment/not-found':
    case 'directory/unreadable':
      return 404
    case 'session/not-live':
    case 'session/agent-busy':
    case 'session/steer-unavailable':
    case 'session/fork-unavailable':
    case 'session/migration-required':
    case 'subagent/refused':
    case 'subagent/not-resumable':
    case 'subagent/delivery-unavailable':
    case 'subagent/model-unconfirmed':
    case 'changes/unavailable':
    case 'terminal/unavailable':
    case 'terminal/limit-reached':
    case 'session/projections-unavailable':
    case 'session/references-unavailable':
    case 'timeline/unavailable':
    case 'schedule/target-archived':
      return 409
    case 'forge/unavailable':
    case 'worktree/unavailable':
      return 503
    case 'agent/not-ready':
    case 'web/launch-url-unavailable':
    case 'git/unavailable':
      return 503
    // The host exists and answered; the account could not write where it was
    // told. Retrying the same path cannot help, and it is not the caller's fault.
    case 'workspace/directory-unwritable':
      return 500
    case 'subagent/unsupported':
      return 501
    case 'terminal/error':
    case 'timeline/request-failed':
    case 'workspace-file/search-failed':
      return 500
    case 'workspace-file/watch-unsupported':
      return 501
    case 'timeline/forbidden':
      return 403
    case 'internal':
      return 500
  }
}

/** Whether replaying the same operation may succeed later. */
export function isRetryableCode(code: ProtocolErrorCode): boolean {
  // A model the remote does not advertise stays unavailable until the caller
  // picks another one, so replaying the same selection cannot recover.
  return code === 'agent/not-ready' || code === 'internal'
    // A continuation refused for a busy inbox becomes available once that turn
    // ends, which is exactly what "retry" means for it.
    || code === 'session/agent-busy'
}

/** Fields accepted by {@link RemoteProtocolError}. */
export interface RemoteProtocolErrorInit {
  readonly code: ProtocolErrorCode
  readonly message: string
  readonly retryable?: boolean
  readonly details?: Record<string, unknown>
  readonly httpStatus?: number
  readonly cause?: unknown
}

/** Error transported between the agent and the local plugin. */
export class RemoteProtocolError extends Error {
  readonly code: ProtocolErrorCode
  readonly retryable: boolean
  readonly details: Record<string, unknown> | undefined
  readonly httpStatus: number

  constructor(init: RemoteProtocolErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'RemoteProtocolError'
    this.code = init.code
    this.retryable = init.retryable ?? isRetryableCode(init.code)
    this.details = init.details
    this.httpStatus = init.httpStatus ?? httpStatusForCode(init.code)
  }

  /** JSON-safe failure body. */
  toFailure(): RemoteFailure {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details as unknown as RemoteFailure['details'] }),
    }
  }
}
