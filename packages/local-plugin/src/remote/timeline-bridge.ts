/**
 * Forward one mirrored Timeline edit to the host that owns the Session.
 *
 * The rc5 Timeline panel sends every edit to the generic Connection RPC channel
 * `POST /timeline/edit`; the local `dsh-timeline` route answers it for local
 * Sessions. For a mirrored Session the owning host is the only writer of the
 * Timeline log, so the guard decodes the RPC envelope, replaces the local
 * Session id with the remote one and calls the remote agent's `timelineEdit`
 * route. The returned `UserEditResult` is a wire-JSON value that the guard puts
 * verbatim into the Connection `server-response` envelope; nothing is written to
 * the local mirror.
 *
 * A draft mirror has no remote Session yet, and the Timeline package's own rule
 * is that the conversation must be open before editing Timeline. The bridge
 * refuses that case by name rather than materialising a remote Session behind
 * the user's back or folding the edit into the local placeholder log.
 *
 * Everything here is structural so the bridge can be tested without a live Host:
 * `hosts` is the slice of the plugin's host registry that `src/index.ts` already
 * passes to the other adapters.
 *
 * @module dsh-waypoint/remote/timeline-bridge
 */

import type { RemoteAgentClient, RemoteTimelineEditResult } from '@dsh-waypoint/protocol'
import type { HttpGuardMirrors } from './http-guard.ts'

/** One Timeline edit already decoded from the Connection client request. */
export type TimelineEditPayload = Readonly<Record<string, unknown>>

/** The host-registry slice the bridge uses for a forwarded Timeline edit. */
export interface HostTimelinePort {
  /** Connected agent client for one host; throws when the host is not connected. */
  agentFor(hostId: string): Pick<RemoteAgentClient, 'timelineEdit'>
  /** Whether the connected agent advertises one capability. */
  supportsAgent?(hostId: string, capability: 'session.timeline'): boolean
}

/** Result of routing one decoded Timeline edit. */
export type TimelineEditOutcome =
  | { readonly kind: 'not-mirror' }
  | { readonly kind: 'answered'; readonly result: RemoteTimelineEditResult }

/** Stable remote Timeline capability name. */
const TIMELINE_CAPABILITY = 'session.timeline'

/** Construct one named Timeline business failure. */
function failure(code: string, message: string, details?: Record<string, unknown>): RemoteTimelineEditResult {
  return {
    ok: false,
    error: { code, message, ...details === undefined ? {} : { details } },
  }
}

/**
 * Route one decoded `UserEdit` to its owner.
 *
 * `not-mirror` means the Session id does not belong to any mirror (neither a
 * materialised one nor a pending draft), and the caller must hand the request
 * back to the local Timeline route. Otherwise the returned result is the
 * business union the remote answered, or a local named refusal (draft,
 * disconnected host, outdated agent, transport failure), and the local route
 * must not run.
 *
 * @param payload - the decoded `UserEdit` object; `sessionId` is the local id.
 * @param mirrors - mirror registry, read only for `mirrorFor`.
 * @param hosts - host registry exposing connected agent clients.
 * @param signal - cancellation of the triggering HTTP request.
 * @returns whether this id is a mirror and what to answer.
 */
export async function forwardTimelineEdit(
  payload: TimelineEditPayload,
  mirrors: Pick<HttpGuardMirrors, 'mirrorFor'>,
  hosts: HostTimelinePort,
  signal?: AbortSignal,
): Promise<TimelineEditOutcome> {
  const localSessionId = payload['sessionId']
  if (typeof localSessionId !== 'string') return { kind: 'not-mirror' }
  const mirror = mirrors.mirrorFor(localSessionId)
  if (mirror === undefined) return { kind: 'not-mirror' }
  if (mirror.remoteSessionId === '') {
    return {
      kind: 'answered',
      result: failure(
        'timeline/request-failed',
        'This mirrored Session is still a draft; send a message to open the conversation before editing Timeline.',
        { reason: 'draft' },
      ),
    }
  }
  if (signal?.aborted === true) {
    return {
      kind: 'answered',
      result: failure('timeline/request-failed', 'Timeline request was cancelled'),
    }
  }
  // Only the remote Session id changes; every other field, including unknown
  // future action fields, travels verbatim for the remote Timeline to validate.
  const forwarded: Record<string, unknown> = { ...payload, sessionId: mirror.remoteSessionId }
  let result: RemoteTimelineEditResult
  try {
    if (hosts.supportsAgent !== undefined && !hosts.supportsAgent(mirror.hostId, TIMELINE_CAPABILITY)) {
      return {
        kind: 'answered',
        result: failure(
          'timeline/unavailable',
          'The remote agent does not offer Timeline edits (its host composes no writable Timeline); update the remote agent or enable Timeline on that host.',
          { reason: 'capability' },
        ),
      }
    }
    const client = hosts.agentFor(mirror.hostId)
    result = await client.timelineEdit(forwarded, signal)
  } catch (error: unknown) {
    return { kind: 'answered', result: normalizeTimelineFailure(error) }
  }
  return { kind: 'answered', result }
}

/**
 * Convert a thrown transport failure into the Timeline business union.
 *
 * A `RemoteProtocolError` keeps its protocol code and message; any other thrown
 * value is a failed request with its message when one is readable. This keeps a
 * disconnected host or an old agent from surfacing as an unhandled HTTP 400/500
 * in the waterfall.
 *
 * @param error - whatever the client call rejected with.
 * @returns the `{ok:false, error}` result to put into the RPC envelope.
 */
export function normalizeTimelineFailure(error: unknown): RemoteTimelineEditResult {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    const code = String((error as { code: string }).code)
    const message = 'message' in error && typeof (error as { message?: unknown }).message === 'string' && (error as { message: string }).message !== ''
      ? (error as { message: string }).message
      : 'Timeline request failed'
    return failure(code, message)
  }
  const message = error instanceof Error && error.message !== '' ? error.message : 'Timeline request failed on the remote host'
  return failure('timeline/request-failed', message)
}
