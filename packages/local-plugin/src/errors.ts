/**
 * Local plugin error taxonomy.
 *
 * These codes are surfaced to the Settings UI and to agent tools; they are
 * never sent to a remote host as-is.
 *
 * @module dsh-waypoint/errors
 */

import type { UiText } from './messages.ts'
import type { ForgeWaypointUnavailableReason, WorktreeUiUnavailableReason } from '@dsh-waypoint/protocol'

/** Stable local error codes. */
export type LocalErrorCode =
  | 'request/invalid'
  | 'host/invalid'
  | 'host/duplicate'
  | 'host/not-found'
  | 'host/not-connected'
  | 'host/connect-failed'
  | 'ssh/probe-failed'
  | 'ssh/tunnel-failed'
  | 'agent/unavailable'
  /**
   * The agent is installed (a valid state record names the last bound listener)
   * but its process or port is not currently serving.
   *
   * Its own code because the remedy is starting the remote DSH, not installing
   * it. The state file carries no stop note: a host-side probe answers whether
   * the recorded process and port are live, and this code reports the result
   * when automatic starting is not possible or not allowed.
   */
  | 'agent/not-running'
  /**
   * A manual restart script returned but the new listener did not become ready
   * within the wait budget. This is a timeout, not a statement about the state
   * file; reporting it as `agent/stopped` made a slow start look like a stop.
   */
  | 'agent/restart-timeout'
  /**
   * The state file exists but cannot be read as a state.
   *
   * Usually a torn read of a file being rewritten, occasionally an agent too old
   * to have written every field. Distinct from `agent/unavailable` because
   * nothing is missing from the host: the next probe normally answers, so this
   * must not trigger a reinstall.
   */
  | 'agent/state-unreadable'
  | 'agent/error'
  /** The remote published no launch-token Web UI URL to open. */
  | 'web/launch-url-unavailable'
  /**
   * A Remote operation a mirrored Session cannot answer honestly.
   *
   * Its own code rather than `request/invalid`: the request was well formed and
   * the local service would have accepted it, so the refusal is about *where*
   * the state lives, not about what the caller asked for. Every use pairs it with
   * a `ui` key that names the operation, because "unsupported" alone is not
   * something a user can act on.
   */
  | 'mirror/unsupported'
  /**
   * This installation composes no attachment store, so an attachment cannot be
   * forwarded at all.
   *
   * Its own code rather than `mirror/unsupported`: the mirror supports
   * attachments, this host simply has nothing to read them from, and the fix is
   * on the local side (the request itself is well formed). Paired with
   * `error.mirrorAttachmentServiceUnavailable` so the panel names the cause
   * instead of the generic "not forwarded" sentence.
   */
  | 'mirror/attachments-unavailable'
  /**
   * A forwarded subagent's result cannot be obtained any more.
   *
   * DSH's contract for an activation whose result was lost is a rejected result,
   * not an invented value. Its own code so a caller can tell "the child's answer
   * is gone" (the host restarted, or could not capture it) from "this operation is
   * not supported on a mirror" — the first is about a run that existed, the second
   * about one that never could.
   */
  | 'subagent/receipt-lost'
  /**
   * A forwarded activation's handle is gone and the host could not prove it had
   * already ended. Repeating `dispose` is not a confirmed release: the child may
   * still be running on the host, and only the host can tell.
   */
  | 'subagent/release-unconfirmed'
  /** The child model pick may have applied, but DSH could not confirm its durable outcome. */
  | 'subagent/model-unconfirmed'
  | 'subagent/model-unavailable'
  | 'subagent/model-selection-unavailable'
  | 'directory/unreadable'
  | 'workspace-file/not-found'
  | 'workspace-file/not-regular-file'
  | 'workspace-file/too-large'
  | 'workspace-file/not-directory'
  | 'workspace-file/outside-workspace'
  | 'workspace-file/watch-unsupported'
  | 'workspace-file/search-failed'
  | 'port/invalid'
  | 'port/disabled'
  | 'port/forward-failed'
  | 'terminal/disabled'
  | 'terminal/unavailable'
  | 'terminal/limit-reached'
  | 'model/credentials-disabled'
  | 'internal'

/** Error carrying a stable code and JSON-safe details. */
export class LocalError extends Error {
  readonly code: LocalErrorCode
  readonly details: Record<string, unknown>
  readonly retryable: boolean
  /** Stable localized message key; raw messages are for logs/tools only. */
  readonly ui: UiText | undefined

  constructor(code: LocalErrorCode, message: string, options: {
    readonly details?: Record<string, unknown>
    readonly retryable?: boolean
    readonly cause?: unknown
    readonly ui?: UiText
  } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LocalError'
    this.code = code
    this.details = options.details ?? {}
    this.retryable = options.retryable ?? (
      code === 'agent/unavailable'
      || code === 'agent/not-running'
      || code === 'agent/restart-timeout'
      || code === 'agent/state-unreadable'
      || code === 'internal'
    )
    this.ui = options.ui
  }
}

/**
 * A Forge failure produced by waypoint itself, never by the native controller.
 *
 * The Gateway only keeps a failure's code when it carries the structural
 * `RemoteError` marker. These failures therefore use the gateway-facing shape
 * even though their code is ours: `waypoint/forge-unavailable` can never be
 * mistaken for a native `forgePanel/*` refusal. The message is already in the
 * plugin's UI language; `details` names the cause and whether reconnecting helps.
 */
export class ForgeUnavailableError extends Error {
  readonly code = 'waypoint/forge-unavailable' as const
  readonly isDSHRemoteError = true as const
  readonly details: { readonly reason: ForgeWaypointUnavailableReason; readonly retryable: boolean; readonly [key: string]: unknown }

  constructor(
    reason: ForgeWaypointUnavailableReason,
    message: string,
    options: { readonly retryable?: boolean; readonly details?: Readonly<Record<string, unknown>>; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RemoteError'
    this.details = {
      ...options.details,
      reason,
      retryable: options.retryable ?? (
        reason === 'not-connected' || reason === 'transport-failed'
        || reason === 'ensure-not-ready' || reason === 'materialize-failed'
      ),
    }
  }
}

/** Whether a failure is waypoint's own Forge refusal rather than a native code. */
export function isForgeUnavailableError(error: unknown): error is ForgeUnavailableError {
  return error instanceof ForgeUnavailableError
}

/**
 * A worktree UI failure produced by waypoint itself, never by the native controller.
 *
 * Mirrors {@link ForgeUnavailableError}: the gateway only keeps a failure's code
 * when it carries the structural `RemoteError` marker, so these failures use the
 * gateway-facing shape with our own `waypoint/worktree-unavailable` code, which
 * can never be mistaken for a native `worktreeUi/*` refusal. `details.reason`
 * names the cause and whether reconnecting helps.
 */
export class WorktreeUiUnavailableError extends Error {
  readonly code = 'waypoint/worktree-unavailable' as const
  readonly isDSHRemoteError = true as const
  readonly details: { readonly reason: WorktreeUiUnavailableReason; readonly retryable: boolean; readonly [key: string]: unknown }

  constructor(
    reason: WorktreeUiUnavailableReason,
    message: string,
    options: { readonly retryable?: boolean; readonly details?: Readonly<Record<string, unknown>>; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RemoteError'
    this.details = {
      ...options.details,
      reason,
      retryable: options.retryable ?? (
        reason === 'not-connected' || reason === 'transport-failed' || reason === 'materialize-failed'
      ),
    }
  }
}

/** Whether a failure is waypoint's own worktree UI refusal rather than a native code. */
export function isWorktreeUiUnavailableError(error: unknown): error is WorktreeUiUnavailableError {
  return error instanceof WorktreeUiUnavailableError
}

/** Normalize unknown failures without leaking stack traces to the browser. */
export function asLocalError(error: unknown, fallback: LocalErrorCode = 'internal'): LocalError {
  if (error instanceof LocalError) return error
  const message = error instanceof Error && error.message !== '' ? error.message : 'remote host operation failed'
  return new LocalError(fallback, message, { cause: error })
}
