/**
 * Which host owns one remote absolute path — decided once.
 *
 * The ladder lived three times: `remote/fs.ts` (file reads and writes),
 * `remote/subprocess.ts` (Git), and `remote/working-directory.ts` (the Session's
 * `cwd`). Each carried its own copy of the reasoning, so a change to the rule meant
 * three edits and three chances for the prose to drift. This module is
 * `docs/internals/mirror-host-resolution.md` as one function; the adapters translate its
 * answer into their own exit (a workspace, an error, a callback).
 *
 * A remote path cannot name a host on its own: two hosts can serve the same
 * directory, and an `ungrouped` record rooted at a home directory encloses every
 * project below it. Only evidence can decide, and there are three kinds:
 *
 * - **claims** — real workspaces whose roots cover the path, exact root first and
 *   then the longest enclosing root. One claimant decides outright.
 * - **session** — the Session the work is for. Its own records answer when they cover
 *   the path, which is the one place an `ungrouped` catch-all may speak: the host is
 *   an input there (the Session's), not an inference from the string. The Session
 *   also settles a tie only by naming one of the claimants; the source methods
 *   enforce both halves.
 * - **provenance** — this string was produced inside one host's world: a path Git
 *   printed, a replayed `/cd`, or the workspace the caller resolved it against.
 *
 * The order is a parameter because the adapters legitimately disagree about which
 * evidence they have: files accept both kinds of provenance and never see a Session,
 * Git puts the Session before provenance, and the working directory never consults
 * provenance. Writing the order down is the point; it used to be implicit in each
 * adapter's branch shape, which is how the three drifted.
 *
 * Provenance is consulted last, so it cannot overrule a claimant or a Session that
 * already answered. When it is consulted on a path that several real workspaces
 * claim, it picks the host that produced the string — which is what keeps a `cwd`
 * that came out of one host's Git run on that host.
 *
 * @module dsh-waypoint/mirror/path-owner
 */

import { isRemoteAbsolute } from './anchor-path.ts'

/** One mirrored workspace, in the shape every adapter passes around. */
export type RemoteWorkspace = {
  readonly hostId: string
  readonly remoteRoot: string
  readonly anchor: string
}

/**
 * The three-way answer.
 *
 * `unattributed` carries whether a mirror encloses the path at all: a caller that
 * records routing misses wants to report "inside a mirror, but no host names it"
 * without treating it as a tie between hosts, which named hosts that were not in
 * conflict.
 */
export type RemotePathOutcome =
  | { readonly kind: 'owned', readonly workspace: RemoteWorkspace }
  | { readonly kind: 'tie', readonly claimants: readonly string[] }
  | { readonly kind: 'unattributed', readonly enclosed: boolean }

/** One kind of evidence the decision may consult. */
export type PathEvidence = 'claims' | 'session' | 'provenance'

/**
 * The live facts a decision is made from.
 *
 * Implemented over the mirror service's public lookups by
 * {@link mirroredPathWorld}; tests supply a literal. Nothing here throws or mutates.
 */
export interface RemotePathWorld {
  /** Hosts whose real workspaces claim the path, after the exact-then-longest match. */
  claimants(path: string): readonly string[]
  /** The covering *real* workspace on that host, if one exists. */
  claimantContext(path: string, hostId: string): RemoteWorkspace | undefined
  /** The workspace that produced this string, validated against the live table. */
  mintedContext(path: string): RemoteWorkspace | undefined
  /**
   * The Session's own workspace covering the path, catch-all records included.
   *
   * Omitted by a caller with no Session to offer (the file adapter).
   */
  sessionContext?(path: string, sessionId: string): RemoteWorkspace | undefined
  /** Whether any mirrored workspace, catch-all included, encloses the path. */
  ownsEnclosed(path: string): boolean
}

/**
 * The mirror service lookups the world is built from.
 *
 * All five are existing public methods, so an adapter — or a test double — needs no
 * new surface to make a decision.
 */
export interface MirrorPathSource {
  remotePathClaimants(path: string): readonly string[]
  remoteContextForRemotePath(path: string, hostId: string): RemoteWorkspace | undefined
  mintedContextForPath(path: string): RemoteWorkspace | undefined
  remoteContextForSessionPath?(sessionId: string, path: string): RemoteWorkspace | undefined
  ownsMirroredRemotePath(path: string): boolean
}

/** Build the world for one decision from the mirror service's own lookups. */
export function mirroredPathWorld(source: MirrorPathSource): RemotePathWorld {
  return {
    claimants: path => source.remotePathClaimants(path),
    claimantContext: (path, hostId) => source.remoteContextForRemotePath(path, hostId),
    mintedContext: path => source.mintedContextForPath(path),
    ...source.remoteContextForSessionPath === undefined ? {} : {
      sessionContext: (path: string, sessionId: string): RemoteWorkspace | undefined =>
        source.remoteContextForSessionPath?.(sessionId, path),
    },
    ownsEnclosed: path => source.ownsMirroredRemotePath(path),
  }
}

/**
 * Attribute one remote absolute path to the workspace that owns it.
 *
 * @param path - an absolute POSIX path in some host's execution world.
 * @param world - the live facts.
 * @param options - the evidence order this adapter accepts, its Session when it has
 *   one, and the workspace it resolved the path against.
 * @returns owned, a tie between hosts, or unattributed with the enclosure flag.
 */
export function attributeRemotePath(
  path: string,
  world: RemotePathWorld,
  options: {
    readonly order: readonly PathEvidence[]
    readonly sessionId?: string
    readonly base?: RemoteWorkspace
  },
): RemotePathOutcome {
  if (!isRemoteAbsolute(path)) return { kind: 'unattributed', enclosed: false }
  const claimants = world.claimants(path)
  for (const evidence of options.order) {
    if (evidence === 'claims') {
      if (claimants.length !== 1) continue
      const hostId = claimants[0] as string
      const workspace = world.claimantContext(path, hostId)
      if (workspace !== undefined) return { kind: 'owned', workspace }
      continue
    }
    if (evidence === 'session') {
      if (options.sessionId === undefined || world.sessionContext === undefined) continue
      const workspace = world.sessionContext(path, options.sessionId)
      if (workspace === undefined) continue
      // A Session settles a tie only by naming one of its claimants. With no
      // claimants its own host answers outright — that is layer 3, where the host is
      // an input rather than an inference from the string.
      if (claimants.length > 0 && !claimants.includes(workspace.hostId)) continue
      return { kind: 'owned', workspace }
    }
    const produced = world.mintedContext(path) ?? options.base
    if (produced !== undefined) return { kind: 'owned', workspace: produced }
  }
  if (claimants.length > 1) return { kind: 'tie', claimants }
  return { kind: 'unattributed', enclosed: world.ownsEnclosed(path) }
}
