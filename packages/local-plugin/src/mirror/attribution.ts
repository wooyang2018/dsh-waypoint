/**
 * Path attribution: which host, and which workspace, a path belongs to.
 *
 * Three layers, and the order is the rule (`docs/mirror-host-resolution.md`): a
 * real workspace claims the path, or two tie and only the Session can settle it,
 * or no real workspace names it and the Session's own host answers through any
 * record. The catch-all record a Session started in an uncovered directory gets
 * exists to host that Session — it must never answer "which workspace owns this
 * path", or `/data/home/user00` claims every project beneath it.
 *
 * Read-only by construction: the records arrive through a closure, and the
 * predicate that decides whether one was removed is the caller's, because that
 * predicate has a side effect (it retires the record) which stays with the class
 * that owns retirement. Nothing here writes.
 *
 * @module dsh-waypoint/mirror/attribution
 */

import { canonicalPath } from './events.ts'
import type { RemoteFileContext } from './ports.ts'
import type { WorkspaceRecord } from './types.ts'

/** What the attribution reads, as closures because it holds no state. */
export interface AttributionDeps {
  /** The workspace records to attribute against, in table order. */
  readonly records: () => WorkspaceRecord[]
  /** Whether a record was removed locally; the check's side effect is the caller's. */
  readonly isRemoved: (record: WorkspaceRecord) => boolean
  /** The host a Session's own path resolves to, answered by the memory half. */
  readonly hostForPathOnBehalfOf: (path: string, sessionId?: string) => string | undefined
}

/** Answer the three attribution layers over one workspace table. */
export class WorkspaceAttribution {
  readonly #records: AttributionDeps['records']
  readonly #isRemoved: AttributionDeps['isRemoved']
  readonly #hostForPathOnBehalfOf: AttributionDeps['hostForPathOnBehalfOf']

  constructor(deps: AttributionDeps) {
    this.#records = deps.records
    this.#isRemoved = deps.isRemoved
    this.#hostForPathOnBehalfOf = deps.hostForPathOnBehalfOf
  }

  /** Resolve a local workspace anchor to its remote filesystem context. */
  remoteFileContext(workspaceRoot: string): RemoteFileContext | undefined {
    const root = canonicalPath(workspaceRoot)
    for (const record of this.#records()) {
      if (record.remoteRoot === undefined || this.#isRemoved(record)) continue
      const anchor = canonicalPath(record.anchor)
      // `canonicalPath` is `realpathSync`, which returns backslash paths on
      // Windows. Without the second form a child of an anchor looks unrelated,
      // and the adapters serve it from the empty local anchor instead of the
      // remote checkout the Forge panel needs to read.
      if (root === anchor || root.startsWith(`${anchor}/`) || root.startsWith(`${anchor}\\`)) {
        return { hostId: record.hostId, remoteRoot: record.remoteRoot, anchor }
      }
    }
    return undefined
  }

  /**
   * Whether a workspace record is a real remote workspace rather than the
   * catch-all created for a Session that started in an uncovered directory.
   *
   * An `ungrouped` record names no remote workspace, and its `remoteRoot` is
   * whatever directory that Session began in — often an entire home directory.
   * It exists to host Sessions and to appear in the sidebar; it names no
   * checkout, so it must never answer "which workspace does this remote path
   * belong to". Treating it as an ordinary root is what let `/data/home/user00`
   * claim every project beneath it on every host.
   *
   * Both markers are checked because the record shape differs by origin: a
   * synthesized record carries no remote workspace id, while one discovered from
   * a remote listing keeps the `ungrouped:` id it was registered under.
   *
   * @param record - the workspace record to classify.
   * @returns whether the record describes a real remote workspace.
   */
  #isRealWorkspace(record: WorkspaceRecord): boolean {
    if (record.remoteRoot === undefined) return false
    if (record.remoteWorkspaceId === null) return false
    return !record.remoteWorkspaceId.startsWith('ungrouped:')
  }

  /**
   * Resolve a *remote* absolute path on one known host to the workspace that mirrors it.
   *
   * The Forge panel canonicalizes the paths Git printed on the remote host
   * (`--show-toplevel`, `--git-common-dir`). Those strings are in the remote
   * namespace, so `remoteFileContext` cannot see them: it matches local anchors.
   *
   * WHY `hostId` IS REQUIRED
   * A remote path alone does not identify a host. Two hosts can serve the same
   * directory name — `/data/home/user00/my-trex-skills` exists on two of them —
   * so the string cannot separate them. The caller knows which host it means,
   * from the Session it is working for; this method does not guess.
   *
   * @param path - an absolute POSIX path in that host's execution world.
   * @param hostId - the host whose workspaces may answer for this path.
   * @returns the workspace roots, when that host mirrors this path.
   */
  remoteContextForRemotePath(path: string, hostId: string): RemoteFileContext | undefined {
    return this.contextForPathOnHost(path, hostId, false)
  }

  /**
   * The workspace a Session's own remote path resolves to, catch-all records included.
   *
   * `remoteContextForRemotePath` answers "which of this host's *real* workspaces
   * mirrors the path" — the right question for attribution, and the wrong one for
   * a Session that started inside an `ungrouped` record: no real workspace names
   * that directory, yet the Session demonstrably lives there. The host comes from
   * the Session (layer 3), and only then is that one host asked. The path never
   * picks a host.
   *
   * @param sessionId - the Session the work is for.
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns that Session's host and the workspace covering the path, when known.
   */
  remoteContextForSessionPath(sessionId: string, path: string): RemoteFileContext | undefined {
    const hostId = this.#hostForPathOnBehalfOf(path, sessionId)
    if (hostId === undefined) return undefined
    // A real workspace answers first — that is the checkout the user sees. Only
    // when this host names none does its catch-all record answer, which is sound
    // because the Session is known to be on this host and the path is in its world.
    return this.contextForPathOnHost(path, hostId, false)
      ?? this.contextForPathOnHost(path, hostId, true)
  }

  /**
   * The longest workspace root on one host that covers a remote path.
   *
   * @param path - an absolute POSIX path in that host's execution world.
   * @param hostId - the host whose records may answer.
   * @param includeUngrouped - whether catch-all records may answer too.
   * @returns the covering workspace, when one exists.
   */
  contextForPathOnHost(path: string, hostId: string, includeUngrouped: boolean): RemoteFileContext | undefined {
    if (!path.startsWith('/')) return undefined
    let best: RemoteFileContext | undefined
    for (const record of this.#records()) {
      if (record.hostId !== hostId || this.#isRemoved(record)) continue
      if (!includeUngrouped && !this.#isRealWorkspace(record)) continue
      if (record.remoteRoot === undefined) continue
      const remoteRoot = record.remoteRoot
      const root = remoteRoot.endsWith('/') ? remoteRoot : `${remoteRoot}/`
      if (path !== remoteRoot && !path.startsWith(root)) continue
      if (best !== undefined && remoteRoot.length <= best.remoteRoot.length) continue
      best = { hostId: record.hostId, remoteRoot, anchor: canonicalPath(record.anchor) }
    }
    return best
  }

  /**
   * The hosts whose *real* workspaces claim a remote path.
   *
   * This is layers 1–2 of the routing rule and its single source: a caller that
   * needs one host asks whether the answer is a single entry, and one that needs to
   * tell a genuine tie from "no real workspace names this" reads the length. It is
   * the unfurled form on purpose — collapsing it here left every caller re-deriving
   * the distinction it had thrown away.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns one entry per claiming host, after the exact-then-longest match.
   */
  remotePathClaimants(path: string): string[] {
    return this.realClaimants(path)
  }

  /**
   * The claiming hosts for a remote path, before any Session is consulted.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns the distinct claiming hosts, in no particular order.
   */
  realClaimants(path: string): string[] {
    if (!path.startsWith('/')) return []
    const real = this.#records().filter(record => !this.#isRemoved(record) && this.#isRealWorkspace(record))
    // An exact root names one workspace outright; prefer it over any root that
    // merely encloses the path.
    const exact = real.filter(record => record.remoteRoot === path)
    const candidates = exact.length > 0 ? exact : this.#longestEnclosing(real, path)
    return [...new Set(candidates.map(record => record.hostId))]
  }

  /** The records sharing the longest root that encloses a path. */
  #longestEnclosing(records: readonly WorkspaceRecord[], path: string): WorkspaceRecord[] {
    const enclosing = records.filter(record => {
      const root = (record.remoteRoot as string).endsWith('/') ? record.remoteRoot as string : `${record.remoteRoot}/`
      return path.startsWith(root)
    })
    if (enclosing.length === 0) return []
    const longest = Math.max(...enclosing.map(record => (record.remoteRoot as string).length))
    return enclosing.filter(record => (record.remoteRoot as string).length === longest)
  }

  /**
   * Whether any mirrored workspace claims a remote absolute path.
   *
   * A different question from "whose is it": diagnostics and confinement checks
   * need to know that a path belongs to *some* mirror without deciding which
   * host, since they never route anything. Ungrouped records count here — a
   * confinement decision must still recognise a path inside one.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns whether at least one mirrored workspace encloses it.
   */
  ownsMirroredRemotePath(path: string): boolean {
    if (!path.startsWith('/')) return false
    return this.#records().some(record => {
      if (record.remoteRoot === undefined || this.#isRemoved(record)) return false
      const root = record.remoteRoot.endsWith('/') ? record.remoteRoot : `${record.remoteRoot}/`
      return path === record.remoteRoot || path.startsWith(root)
    })
  }
}
