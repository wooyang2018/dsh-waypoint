/**
 * Remote-backed `workspaceChanges` for the conversation tail's change card.
 *
 * The card asks the Host service two questions, addressed by the LOCAL sequence
 * of the `workspace/changes` event it is rendering:
 *
 *     summary(sessionId, seq): WorkspaceChangesSummary | undefined   // synchronous
 *     diff(sessionId, seq, index, signal): Promise<WorkspaceFileDiff | undefined>
 *
 * For a mirrored workspace those records live in the remote process, so both
 * answers have to cross the link.
 *
 * WHY A PREFETCH CACHE
 * `summary` is synchronous by contract, so it cannot await a round trip. The
 * mirror therefore fetches the summary while it is still in an async context —
 * right before it appends the announcing event — and this module serves the
 * cached copy. Because the fetch completes before the append, a reader that has
 * the event always has the summary: there is no window where the card renders
 * "no changes" and then fills in.
 *
 * A missing `workspace.changes` capability is refused with the named
 * outdated-agent error. A cold cache or a disposed Session still answers
 * `undefined`, matching the stock service's "no card" shape.
 *
 * @module dsh-waypoint/remote/workspace-changes
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace-changes/types'
import type {
  WorkspaceChanges,
  WorkspaceChangesSummary,
  WorkspaceFileDiff,
} from '@deepseek-ai/dsh-workspace-changes/types'
import type { RemoteWorkspaceChangesSummary, RemoteWorkspaceFileDiff } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import type { RemoteChangeTarget } from '../mirror/types.ts'
import type { ForwardingPort } from '../mirror/contracts.ts'
import { installReplacements } from './install.ts'
import { REQUIRED_WORKSPACE_CHANGES_METHODS, WORKSPACE_CHANGES_SIGNATURES } from './patch-contract.ts'
import { outdatedAgent } from './namespace-policy.ts'

/** Cached summaries; one entry per `(localSessionId, turn)`. */
interface CacheEntry {
  readonly sessionId: string
  readonly turn: number
  readonly summary: RemoteWorkspaceChangesSummary
}

/** Maximum summaries retained across every mirrored Session. */
const MAX_CACHED_SUMMARIES = 256

/** Per-fetch bound; a slow host must not stall the mirror's event stream. */
const PREFETCH_TIMEOUT_MS = 5_000

/** The slice of `ctx.workspaceChanges` this installer replaces. */
interface WorkspaceChangesLike {
  summary(sessionId: string, seq: number): unknown
  diff(sessionId: string, seq: number, index: number, signal: AbortSignal): Promise<unknown>
}

/** The cache, shared between the installer and the mirror's prefetch hook. */
export class RemoteChangesCache {
  readonly #entries = new Map<string, CacheEntry>()

  /** Stable key for one announcement. */
  static key(sessionId: string, turn: number): string {
    return `${sessionId}:${turn}`
  }

  /**
   * Store one summary, evicting the oldest when full.
   * @param sessionId - the mirrored local Session.
   * @param turn - the summarized turn.
   * @param summary - the remote summary.
   */
  set(sessionId: string, turn: number, summary: RemoteWorkspaceChangesSummary): void {
    const key = RemoteChangesCache.key(sessionId, turn)
    // Delete first so an update moves to the back of insertion order, which is
    // what makes the eviction below least-recently-written rather than
    // arbitrary.
    this.#entries.delete(key)
    this.#entries.set(key, { sessionId, turn, summary })
    while (this.#entries.size > MAX_CACHED_SUMMARIES) {
      const oldest = this.#entries.keys().next()
      if (oldest.done === true) break
      this.#entries.delete(oldest.value)
    }
  }

  /** Read one cached summary. */
  get(sessionId: string, turn: number): RemoteWorkspaceChangesSummary | undefined {
    return this.#entries.get(RemoteChangesCache.key(sessionId, turn))?.summary
  }

  /** Drop every summary belonging to one Session. */
  forgetSession(sessionId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.sessionId === sessionId) this.#entries.delete(key)
    }
  }
}

/** Copy a remote summary into the Host service's shape. */
function toHostSummary(summary: RemoteWorkspaceChangesSummary): WorkspaceChangesSummary {
  return {
    turn: summary.turn,
    // The card's "open this file" path reads this to resolve an absolute path,
    // so it must be the REMOTE working directory: the Host's `workspaceFiles`
    // replacement already speaks remote paths, and a local anchor here would
    // resolve to a file that does not exist.
    cwd: summary.cwd,
    files: summary.files.map(file => file),
    total: summary.total,
    added: summary.added,
    deleted: summary.deleted,
  }
}

/** Copy a remote comparison into the Host service's shape. */
function toHostDiff(diff: RemoteWorkspaceFileDiff): WorkspaceFileDiff {
  if (diff.kind !== 'text') return { kind: diff.kind, path: diff.path, display: diff.display }
  return {
    kind: 'text',
    path: diff.path,
    display: diff.display,
    before: diff.before,
    after: diff.after,
    hunks: diff.hunks as WorkspaceFileDiff extends { hunks: infer H } ? H : never,
    coarse: diff.coarse,
  }
}

/**
 * Fetch and cache one turn's summary.
 *
 * Awaited by the mirror *before* it projects the announcing event, so the
 * synchronous `summary()` read that follows always finds an entry: there is no
 * window in which the card is visible but empty.
 *
 * A missing capability or a failed request is refused rather than turned into
 * a silently missing card. The caller records the event as skipped, which leaves
 * a visible gap in the transcript instead of an event that claims to have a
 * summary no client can load.
 *
 * @param hosts - remote agent clients.
 * @param cache - the shared summary cache.
 * @param localSessionId - the mirrored Session the card belongs to.
 * @param target - host, remote Session and turn, resolved by the caller.
 * @returns after the cache is populated, or already had the entry.
 */
export async function prefetchChangesSummary(
  hosts: RemoteHostsService,
  cache: RemoteChangesCache,
  localSessionId: string,
  target: RemoteChangeTarget,
): Promise<void> {
  // A replay can carry the same turn more than once (the recorder replaces an
  // earlier announcement for a turn), and a reconnect can replay a turn already
  // fetched. Either way one round trip is enough.
  if (cache.get(localSessionId, target.turn) !== undefined) return
  if (!hosts.supportsAgent(target.hostId, 'workspace.changes')) {
    throw outdatedAgent('workspace changes summary', target.hostId, localSessionId)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, PREFETCH_TIMEOUT_MS)
  try {
    const summary = await hosts.agentFor(target.hostId)
      .changesSummary({ sessionId: target.remoteSessionId, turn: target.turn }, controller.signal)
    cache.set(localSessionId, target.turn, summary)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Install the remote routing over the host's `workspaceChanges` service.
 *
 * @param ctx - host context whose `workspaceChanges` service is patched.
 * @param mirrors - resolves an announcement to its remote Session.
 * @param hosts - remote agent clients.
 * @param cache - the shared summary cache.
 * @returns a restorer that puts back exactly the properties it replaced.
 */
export function installRemoteWorkspaceChanges(
  ctx: Context,
  mirrors: ForwardingPort,
  hosts: RemoteHostsService,
  cache: RemoteChangesCache,
): () => void {
  const service = ctx.get('workspaceChanges') as unknown as WorkspaceChangesLike | undefined
  if (service === undefined) return () => {}

  const originalSummary = service.summary.bind(service)
  const originalDiff = service.diff.bind(service)

  const summary = (sessionId: string, seq: number): unknown => {
    const target = mirrors.changesEvent(sessionId, seq)
    if (target === undefined) return originalSummary(sessionId, seq)
    if (!hosts.supportsAgent(target.hostId, 'workspace.changes')) {
      throw outdatedAgent('workspace changes summary', target.hostId, sessionId)
    }
    const summary = cache.get(sessionId, target.turn)
    // `undefined` is the documented "this Host does not serve that summary"
    // answer; the card renders no card for it, which is the honest state when
    // the prefetch has not landed or the remote record is gone.
    return summary === undefined ? undefined : toHostSummary(summary)
  }

  const diff = async (
    sessionId: string,
    seq: number,
    index: number,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const target = mirrors.changesEvent(sessionId, seq)
    if (target === undefined) return await originalDiff(sessionId, seq, index, signal)
    if (!hosts.supportsAgent(target.hostId, 'workspace.changes')) {
      throw outdatedAgent('workspace file comparison', target.hostId, sessionId)
    }
    try {
      const diff = await hosts.agentFor(target.hostId)
        .changesDiff({ sessionId: target.remoteSessionId, turn: target.turn, index }, signal)
      return toHostDiff(diff)
    } catch (error: unknown) {
      signal.throwIfAborted()
      throw error
    }
  }

  return installReplacements(
    service as unknown as object,
    { summary, diff },
    WORKSPACE_CHANGES_SIGNATURES,
    REQUIRED_WORKSPACE_CHANGES_METHODS,
    { allowAsyncOverSync: ['diff'] },
  )
}

/** Keep the exported service type referenced for readers of this module. */
export type RemoteWorkspaceChangesService = WorkspaceChanges
