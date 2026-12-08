/**
 * Path attribution: which host, and which workspace, a path belongs to.
 *
 * Three layers, and the order is the rule (`docs/internals/mirror-host-resolution.md`): a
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

import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { anchorContains, isRemoteAbsolute, remoteRootContains } from './anchor-path.ts'
import { canonicalPath, isSessionLike } from './events.ts'
import type { RemoteFileContext, RoutingMiss } from './contracts.ts'
import type { MirrorRecord, MirrorRuntime, WorkspaceRecord } from './types.ts'
import type { MirrorClock } from './service.ts'

/**
 * Cap on remote paths remembered as "observed on this host".
 *
 * One panel refresh produces on the order of twenty and a Session sees a handful
 * of checkouts, so the cap guards against a runaway producer rather than a real
 * bound. The oldest entry goes first: it names the least recent work.
 */
const MINTED_PATH_LIMIT = 1024

/**
 * How long the most recent sandbox-policy resolve may still answer for a spawn.
 *
 * Forge resolves a Session's policy and binds its Git runner in one synchronous
 * step, so a fresh value names the Session whose commands are about to run. An
 * older one names whoever resolved before it, which is a different Session's work.
 */
const LAST_RESOLVED_TTL_MS = 5_000

/**
 * How many routing misses may be remembered at once.
 *
 * The set exists so a polling panel cannot append the same record on every tick, so
 * its real job is deduplication rather than storage. A session with a permanently
 * unmappable directory and a moving path underneath it — a log tail, a build
 * directory — would otherwise grow this set without limit for as long as the panel
 * stays open.
 */
const ROUTING_MISS_LIMIT = 512

/** A routing miss's identity, spelled with lengths so no field can absorb another. */
type RoutingMissKey = string

/**
 * A path that belonged to a mirrored workspace but was served by the local
 * service anyway.
 *
 * The reads then describe the empty anchor, which is why Forge concludes there is
 * no checkout and hides the changed-files card without raising. Kept in the
 * Session log because the only other signal is a console the desktop app does not
 * keep.
 */
const ROUTING_RECORD = 'plugin:dsh-waypoint/routing-miss' as const

/** What the attribution reads, as closures because it holds no state. */
export interface AttributionDeps {
  readonly ctx: Context
  readonly clock: MirrorClock
  /** The workspace records to attribute against, in table order. */
  readonly records: () => WorkspaceRecord[]
  /** The Session records to attribute a Session id through. */
  readonly sessionRecords: () => MirrorRecord[]
  /** The mounted runtimes, so a routing miss reaches its Session. */
  readonly runtimes: () => Iterable<MirrorRuntime>
  /** Whether a record was removed locally; the check's side effect is the caller's. */
  readonly isRemoved: (record: WorkspaceRecord) => boolean
}

/** Answer the three attribution layers over one workspace table. */
export class WorkspaceAttribution {
  readonly #ctx: Context
  readonly #clock: MirrorClock
  readonly #records: AttributionDeps['records']
  readonly #sessionRecords: AttributionDeps['sessionRecords']
  readonly #runtimes: AttributionDeps['runtimes']
  readonly #isRemoved: AttributionDeps['isRemoved']
  /** Remote paths observed in a host's world, oldest first, keyed by spelling. */
  readonly #mintedPaths = new Map<string, string>()
  /** Session id to host, learned from each mirror Session's anchor. */
  readonly #sessionHosts = new Map<string, string>()
  /** Misses already recorded, so a polling panel cannot repeat them. */
  readonly #routingMisses = new Set<string>()
  /**
   * The Session whose sandbox policy was resolved most recently, and when.
   *
   * A pair rather than a bare id because the value is only meaningful while it is
   * fresh — see {@link lastResolvedSession}.
   */
  #lastResolved: { readonly sessionId: string; readonly at: number } | undefined

  constructor(deps: AttributionDeps) {
    this.#ctx = deps.ctx
    this.#clock = deps.clock
    this.#records = deps.records
    this.#sessionRecords = deps.sessionRecords
    this.#runtimes = deps.runtimes
    this.#isRemoved = deps.isRemoved
  }

  /** Resolve a local workspace anchor to its remote filesystem context. */
  remoteFileContext(workspaceRoot: string): RemoteFileContext | undefined {
    const root = canonicalPath(workspaceRoot)
    for (const record of this.#records()) {
      if (record.remoteRoot === undefined || this.#isRemoved(record)) continue
      const anchor = canonicalPath(record.anchor)
      // `anchorContains` normalizes both spellings, because `canonicalPath` is
      // `realpathSync`: it returns backslash paths on Windows, and without that
      // normalization a child of an anchor looks unrelated and the adapters serve
      // it from the empty local anchor instead of the remote checkout the Forge
      // panel needs to read.
      if (anchorContains(anchor, root)) {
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
    const hostId = this.hostForRemotePathOnBehalfOf(path, sessionId)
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
    if (!isRemoteAbsolute(path)) return undefined
    let best: RemoteFileContext | undefined
    for (const record of this.#records()) {
      if (record.hostId !== hostId || this.#isRemoved(record)) continue
      if (!includeUngrouped && !this.#isRealWorkspace(record)) continue
      if (record.remoteRoot === undefined) continue
      const remoteRoot = record.remoteRoot
      if (!remoteRootContains(remoteRoot, path)) continue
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
    if (!isRemoteAbsolute(path)) return []
    const real = this.#records().filter(record => !this.#isRemoved(record) && this.#isRealWorkspace(record))
    // An exact root names one workspace outright; prefer it over any root that
    // merely encloses the path.
    const exact = real.filter(record => record.remoteRoot === path)
    const candidates = exact.length > 0 ? exact : this.#longestEnclosing(real, path)
    return [...new Set(candidates.map(record => record.hostId))]
  }

  /**
   * The records sharing the longest root that encloses a path.
   *
   * Enclosure is {@link remoteRootContains}, not `path.startsWith(root)`: a bare
   * prefix test also accepts a sibling that merely shares the characters, so a
   * record rooted at `/srv/project` claimed `/srv/project-backup` and a backup
   * directory was served — and written to — as if it were the checkout.
   */
  #longestEnclosing(records: readonly WorkspaceRecord[], path: string): WorkspaceRecord[] {
    const enclosing = records.filter(record => remoteRootContains(record.remoteRoot as string, path))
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
    if (!isRemoteAbsolute(path)) return false
    return this.#records().some(record => {
      if (record.remoteRoot === undefined || this.#isRemoved(record)) return false
      const root = record.remoteRoot.endsWith('/') ? record.remoteRoot : `${record.remoteRoot}/`
      return path === record.remoteRoot || path.startsWith(root)
    })
  }

  /**
   * Record that a mirrored workspace's path was served locally.
   *
   * Called by the fs adapter, which cannot write to the Session itself. Reported
   * once per path — a polling panel would otherwise append the same record on every
   * tick — into the Session whose workspace owns the base, so the transcript showing
   * the empty card is the one that explains it.
   *
   * A miss that names no host cannot be attributed to a Session: an ambiguous
   * remote path is exactly the case where no Session owns it, so there is nothing to
   * write and the caller's own warning is the whole record. The subprocess adapter
   * is in that position for a path only a catch-all record encloses, which is why it
   * logs instead of recording.
   *
   * @param miss - the operation, the path, the base it did not map against, and
   *   the host the caller had already pinned down, when it had one.
   */
  noteRoutingMiss(miss: RoutingMiss): void {
    if (this.#rememberRoutingMiss(miss)) return
    const local = this.remoteFileContext(miss.base)
    const hostId = local?.hostId ?? miss.hostId
    if (hostId === undefined) return
    for (const runtime of this.#runtimes()) {
      if (hostId !== runtime.record.hostId) continue
      const detail = { operation: miss.operation, path: miss.path, base: miss.base }
      try {
        appendPluginRecord(runtime.session, ROUTING_RECORD, detail)
        return
      } catch (error) {
        // Same reasoning as `#appendPlaceholder`: a real Session cannot fail here for
        // a reason this fallback could fix, and a double implements only the public
        // surface. A diagnostic that quietly fails is worse than none.
        if (!isSessionLike(runtime.session)) {
          try {
            const append = runtime.session.append.bind(runtime.session) as (...args: unknown[]) => unknown
            append(ROUTING_RECORD, detail)
            return
          } catch {
            // Fall through to the warning below.
          }
        }
        this.#ctx.logger.warn(
          'dsh-waypoint: could not record a routing miss for %s: %s',
          runtime.record.remoteSessionId,
          String(error),
        )
        return
      }
    }
  }

  /**
   * Note one routing miss as already reported, for its own fields.
   *
   * The key is structural, not a concatenation: `operation + "\0" + path + "\0" +
   * base` lets a path containing `\u0000` shift the boundary, so
   * `{ op: 'stat', path: 'a\0b', base: 'c' }` and `{ op: 'stat', path: 'a', base:
   * 'b\0c' }` produced one key and the second miss was never recorded. A remote
   * filename may contain any byte but `/`, so that is reachable rather than
   * theoretical, and the failure is a *missing* diagnostic on exactly the paths that
   * are already going wrong.
   *
   * The set is bounded: one panel refresh produces on the order of twenty misses and
   * a poll repeats them, so this guards a runaway producer rather than a real bound.
   * The oldest entry goes first, which is the least recent work — the same rule the
   * minted-path map uses.
   *
   * @param miss - the miss to remember.
   * @returns whether it was already remembered (so the caller must not re-record).
   */
  #rememberRoutingMiss(miss: RoutingMiss): boolean {
    const key: RoutingMissKey = `${String(miss.operation.length)}:${miss.operation}`
      + `${String(miss.path.length)}:${miss.path}`
      + `${String(miss.base.length)}:${miss.base}`
    if (this.#routingMisses.has(key)) return true
    this.#routingMisses.add(key)
    if (this.#routingMisses.size > ROUTING_MISS_LIMIT) {
      const oldest = this.#routingMisses.values().next()
      if (!oldest.done) this.#routingMisses.delete(oldest.value)
    }
    return false
  }

  /**
   * Remember that a remote absolute path was observed inside one host's world.
   *
   * A remote string cannot name a host: two hosts can serve the same directory,
   * and in an isomorphic deployment even a local path can collide with a remote
   * one. What the string *can* carry is provenance — who produced it here. The
   * adapters are in that position constantly: `remote/fs.ts` canonicalizes the
   * paths Git printed while it knows which workspace's anchor it was called from,
   * and `remote/subprocess.ts` later receives that same string as a `cwd` with no
   * workspace attached.
   *
   * Recording the pair turns "which host does this string name" into a fact for
   * every later use of it. It is keyed on the path rather than on a moment in
   * time, so the seven Git commands a panel refresh issues concurrently cannot be
   * attributed to each other's Session the way a "most recent resolve" can.
   *
   * Evidence, not authority: layering still decides first when the string alone
   * names one real workspace, so this cannot reopen the defect where a Session
   * overruled a longer root. It settles only what the string could not.
   *
   * @param path - the remote absolute path an adapter produced.
   * @param hostId - the host whose world it was produced in.
   */
  noteMintedRemotePath(path: string, hostId: string): void {
    if (!isRemoteAbsolute(path)) return
    // Re-inserting moves the entry to the newest position, so the eviction order
    // below stays "least recently produced".
    this.#mintedPaths.delete(path)
    this.#mintedPaths.set(path, hostId)
    if (this.#mintedPaths.size <= MINTED_PATH_LIMIT) return
    const oldest = this.#mintedPaths.keys().next()
    if (!oldest.done) this.#mintedPaths.delete(oldest.value)
  }

  /**
   * The workspace that covers a remote path, on the host that produced it.
   *
   * The persistent counterpart of {@link noteMintedRemotePath}: unlike a resolve,
   * it needs no Session, because the producer of the string is the fact being
   * recalled. It is still validated against the live workspace table, so a removed
   * workspace cannot keep answering for its old paths.
   *
   * Catch-all records *are* consulted here, which is the one place they may
   * answer: the host is an input (it was observed), and the record only confirms
   * that the path is still inside that host's world. That is what lets a Session
   * started in an uncovered directory route its own checkout.
   *
   * @param path - a remote absolute path, typically a subprocess `cwd`.
   * @returns its covering workspace on the producing host, or undefined when
   *   nothing produced it, or its workspace is gone.
   */
  mintedContextForPath(path: string): RemoteFileContext | undefined {
    const hostId = this.#mintedPaths.get(path)
    if (hostId === undefined) return undefined
    return this.contextForPathOnHost(path, hostId, true)
  }

  /**
   * The host that produced a remote absolute path, whether or not a workspace covers it.
   *
   * {@link mintedContextForPath} answers "which workspace", so it drops a path
   * outside every one — correct for routing a `cwd`, wrong for the question the
   * `@` menu asks. The menu exists partly to offer paths *outside* the mirrored
   * workspace (a file the user can see on the host but not through any mounted
   * root), and such a path must still be forwarded as text instead of read from
   * this disk. Containment cannot answer that, because the answer is "no workspace
   * covers it" for every menu offer outside one and for every mistyped local path
   * alike; only provenance separates them.
   *
   * No workspace check on purpose, and no validation against the workspace table:
   * this is a statement about who produced the string, not about what it resolves
   * to today. A caller that needs routing still goes through
   * {@link mintedContextForPath}.
   *
   * @param path - a remote absolute path a host produced.
   * @returns the producing host, or undefined when nothing here produced it.
   */
  mintedHostForPath(path: string): string | undefined {
    return this.#mintedPaths.get(path)
  }

  /**
   * Remember the directory a replayed `working-directory/change` commits to.
   *
   * The event is the remote's own commit, and the host is the record's, so both
   * halves of the pair are in hand at the moment it is projected. That pair matters
   * because this path becomes the panel's runner directory afterwards
   * (`inspectCheckout` runs in `workingDirectory.get`, whose answer is this
   * projection) and after a restart the seeded projection answers the same string.
   * It reaches `spawn` as a `cwd` with no Session attached, exactly like the paths
   * `remote/fs.ts` mints.
   *
   * Records and decides nothing: `mintedContextForPath` drops a path outside every
   * workspace when it is read, so a `/cd` to somewhere unmirrored keeps today's
   * fallback. Cannot throw — it writes one map entry.
   *
   * @param hostId - the host whose Session committed the change.
   * @param event - the remote event about to be projected.
   */
  noteReplayedDirectory(hostId: string, event: RemoteSessionEvent): void {
    if (event.type !== 'working-directory/change') return
    const cwd = (event.data as { cwd?: unknown } | undefined)?.cwd
    if (typeof cwd !== 'string') return
    this.noteMintedRemotePath(cwd, hostId)
  }

  /**
   * Record that a Session's sandbox policy was resolved, keyed by its anchor.
   *
   * A mirror Session's `header.cwd` is its local anchor, and an anchor maps to
   * exactly one host — which is how a Session whose record is still being
   * written can still be attributed. The Session is also remembered as the most
   * recent asker, which is the only signal available to a spawn that starts from
   * a remote path none of this plugin's code chose.
   *
   * @param sessionId - the Session's id.
   * @param anchor - the Session's current working directory.
   */
  noteSessionAnchor(sessionId: string, anchor: string): void {
    const context = this.remoteFileContext(anchor)
    if (context === undefined) return
    this.#sessionHosts.set(sessionId, context.hostId)
    this.#lastResolved = { sessionId, at: this.#clock.now() }
  }

  /**
   * The Session whose sandbox policy was resolved recently enough to mean this work.
   *
   * Used only where the path cannot decide on its own: to break a tie between hosts
   * that serve the same exact directory, and to confirm a Session's own host covers
   * a path only a catch-all record encloses. Forge resolves a Session's policy and
   * binds its Git runner in one synchronous step, so the most recent asker is the
   * Session whose commands are about to run.
   *
   * The value expires because that ordering is the whole argument: another
   * Session's policy resolve a minute ago says nothing about who is spawning now,
   * and using it would let one Session's catch-all root attribute another Session's
   * command.
   *
   * @param now - clock override for tests and diagnostics.
   * @returns the Session id, or undefined when none resolved one recently enough.
   */
  lastResolvedSession(now = this.#clock.now()): string | undefined {
    const last = this.#lastResolved
    if (last === undefined) return undefined
    return now - last.at > LAST_RESOLVED_TTL_MS ? undefined : last.sessionId
  }

  /**
   * The host a Session belongs to, when its anchor has been seen.
   *
   * @param sessionId - the Session's id.
   * @returns the host id, or undefined when this Session is not mirrored.
   */
  hostIdForSession(sessionId: string): string | undefined {
    const record = this.recordForSession(sessionId)
    return record?.hostId ?? this.#sessionHosts.get(sessionId)
  }

  /**
   * The host to attribute a remote path to, for work done on a Session's behalf.
   *
   * Three layers, in the order `docs/internals/mirror-host-resolution.md` fixes:
   *
   * 1. One real workspace claims the path — exact root first, then the longest
   *    enclosing one. That answer wins outright; a Session on another host that
   *    merely encloses the path must not overrule it, which is what made Git and
   *    file reads disagree about the same directory.
   * 2. Two real workspaces tie on the winning root. Only the Session can settle
   *    that, and only by naming one of the claimants — a Session on a third host
   *    proves nothing about a tie it is not part of.
   * 3. No real workspace claims it. The Session's own host still answers when it
   *    mirrors the path through any record, `ungrouped` included: that record
   *    never names a checkout, but the host here is an input, not an inference.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @param sessionId - the Session the work is for, when known.
   * @returns the host id, or undefined when it cannot be established.
   */
  hostForRemotePathOnBehalfOf(path: string, sessionId?: string): string | undefined {
    const claimants = this.realClaimants(path)
    if (claimants.length === 1) return claimants[0]
    const own = sessionId === undefined ? undefined : this.hostIdForSession(sessionId)
    if (claimants.length > 1) {
      return own !== undefined && claimants.includes(own) ? own : undefined
    }
    if (own !== undefined && this.contextForPathOnHost(path, own, true) !== undefined) return own
    return undefined
  }

  /**
   * The mirror record for a local Session id.
   *
   * A Session's own record is the strongest statement available about which
   * host it is working on: it was created for that host and carries that host's
   * anchor. Resolutions for the Session's paths should use it rather than
   * matching the path against every host at once.
   *
   * @param sessionId - the local Session id.
   * @returns the record, or undefined when this Session is not mirrored.
   */
  recordForSession(sessionId: string): MirrorRecord | undefined {
    for (const record of this.#sessionRecords()) {
      if (record.localSessionId === sessionId) return record
    }
    return undefined
  }
}
