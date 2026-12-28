/**
 * Remote-side `@` session reference candidate discovery.
 *
 * The `@` session source in the browser asks the Host's
 * `sessionReferenceResolver.remoteExportCandidates` for sessions the user can
 * cite. On a mirrored Session's remote the resolver lives here, on the process
 * that owns the remote session index, so this module is the remote face the
 * agent route calls.
 *
 * Two rules shape it:
 *
 * - **Native open semantics.** rc5's reference UI asks for candidates only
 *   after the Session is open, and opening a Session resumes a cold Agent. The
 *   route therefore resolves through `sessionController.resolveAgent` (falling
 *   back to the live registry) so a cold mirrored Session gets the same
 *   candidates as the native UI. An unknown Session or a profile without the
 *   resolver still answers an empty candidate list.
 * - **No rewriting.** The resolver already returns candidates for the remote
 *   session index, with remote `sessionId`s and canonical remote mentions.
 *   Entries are trimmed to the wire fields and malformed entries are dropped
 *   rather than failing the whole read; nothing is translated into a local id.
 *
 * @module dsh-waypoint-agent/session-references
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  type RemoteSessionReferenceCandidate,
  type RemoteSessionReferenceCandidatesResult,
} from '@dsh-waypoint/protocol'
import { contextService } from './forwarded.ts'
import { resolveReferenceAgent } from './reference-agent.ts'

/**
 * The slice of the Host's `sessionReferenceResolver` this route borrows.
 *
 * Declared structurally rather than imported: the resolver is a separate,
 * optional package, and this agent must load on a profile that simply lacks it.
 */
interface SessionReferenceResolverLike {
  remoteExportCandidates?(
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly unknown[]>
}

/** Non-empty string test for the fields a candidate cannot do without. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * Trim one resolver entry to the wire candidate, or reject it.
 *
 * `sessionId`, `label` and `mention` must be non-empty strings, `sameWorkspace`
 * a boolean, and `createdAt` a safe finite number. `displayTitle` and `cwd` are
 * kept only when strings and are omitted otherwise; unknown extra keys are
 * dropped so the answer carries exactly the protocol's shape.
 */
export function toRemoteSessionReferenceCandidate(
  value: unknown,
): RemoteSessionReferenceCandidate | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const { sessionId, label, mention, sameWorkspace, createdAt, displayTitle, cwd } = raw
  if (!isNonEmptyString(sessionId) || !isNonEmptyString(label) || !isNonEmptyString(mention)) return undefined
  if (typeof sameWorkspace !== 'boolean') return undefined
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt)) return undefined
  return {
    sessionId,
    label,
    ...typeof displayTitle === 'string' ? { displayTitle } : {},
    ...typeof cwd === 'string' ? { cwd } : {},
    sameWorkspace,
    createdAt,
    mention,
  }
}

/** Message text of an unknown thrown value. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : ''
}

/**
 * List `@` session reference candidates from this Host's resolver, passively.
 *
 * Resolves the Session through `sessionController.resolveAgent` (the native
 * open path) and falls back to the live registry. An unknown Session, an absent
 * resolver, or a resolver without `remoteExportCandidates` answers
 * `{ candidates: [] }`. A resolver
 * failure is reported as the named `session/references-unavailable` so the
 * caller gets a predictable JSON envelope instead of an internal 500.
 *
 * @param ctx - Host context carrying `agents` and the optional resolver.
 * @param sessionId - **remote** Session id whose cwd ranks the candidates.
 * @param query - optional search text, passed to the resolver unchanged.
 * @param signal - caller cancellation, forwarded to the resolver.
 * @returns the trimmed remote candidates.
 * @throws RemoteProtocolError `session/references-unavailable` when the resolver throws.
 */
export async function sessionReferenceCandidates(
  ctx: Context,
  sessionId: string,
  query: string,
  signal: AbortSignal,
): Promise<RemoteSessionReferenceCandidatesResult> {
  const agent = await resolveReferenceAgent(ctx, sessionId)
  if (agent === undefined) return { candidates: [] }
  const resolver = contextService<SessionReferenceResolverLike>(ctx, 'sessionReferenceResolver')
  if (resolver === undefined || typeof resolver.remoteExportCandidates !== 'function') {
    return { candidates: [] }
  }
  let raw: readonly unknown[]
  try {
    raw = await resolver.remoteExportCandidates(agent, query, signal)
    if (!Array.isArray(raw)) {
      throw new Error('session reference resolver returned a non-array candidate list')
    }
  } catch (error: unknown) {
    const message = messageOf(error)
    throw new RemoteProtocolError({
      code: 'session/references-unavailable',
      message: message === '' ? 'Session reference candidates could not be read' : message,
      details: { sessionId },
      cause: error,
    })
  }
  const candidates: RemoteSessionReferenceCandidate[] = []
  for (const entry of raw) {
    const candidate = toRemoteSessionReferenceCandidate(entry)
    if (candidate !== undefined) candidates.push(candidate)
  }
  return { candidates }
}
