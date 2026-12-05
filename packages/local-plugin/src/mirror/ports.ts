/**
 * The narrow surfaces the `remote/*` adapters need from the mirror.
 *
 * Every adapter was typed against `RemoteMirrorService`, so an fs patch, a
 * terminal patch and a goal bridge all named the class that owns approvals,
 * questions, polling and attribution — 50-odd members to call one or two. That
 * coupling is invisible until the class changes: the adapter's own needs are what
 * should decide, and the compiler cannot say so while the parameter is the class.
 *
 * Four ports, split by concern rather than by file: attribution (which host and
 * workspace a path belongs to), session routing (which mirror a local Session
 * is), archive/rename bookkeeping, and forwarding a local action to the host
 * that owns the Session. A module that needs two of them names both
 * (`ArchivePort & SessionRoutingPort`), which is still a statement of the two
 * things it asks for and nothing else.
 *
 * These are type-level only: `index.ts` passes the real `RemoteMirrorService`,
 * and structure is what makes it fit. `service.ts` does not import this module,
 * so the dependency runs one way — adapters → ports → the shapes they name.
 *
 * @module dsh-waypoint/mirror/ports
 */

import type {
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteJobFollowFrame,
  RemoteJobListFrame,
} from '@dsh-waypoint/protocol'
import type { MirrorQueueMutationRequest, MirrorQueueMutationValue, RemoteChangeTarget } from './service.ts'
import type { MirrorRuntime } from './types.ts'

/** One workspace's remote filesystem context, as attribution answers it. */
export interface RemoteFileContext {
  hostId: string
  remoteRoot: string
  anchor: string
}

/**
 * One routing miss, as `service.ts` records it under
 * `plugin:dsh-waypoint/routing-miss`.
 *
 * Declared here structurally rather than imported: the interface is module-private
 * to the service, and exporting it would widen that module's public surface for a
 * caller that only passes the value back.
 */
export interface RoutingMiss {
  readonly operation: string
  readonly path: string
  readonly base: string
  /** The host the caller had already pinned this base to, when it had one. */
  readonly hostId?: string
}

/** The remote composition a mirrored Session's catalogs answer from. */
export interface CatalogAddress {
  readonly hostId: string
  readonly remoteSessionId?: string
  readonly agentPreset?: string
  readonly cwd?: string
}

/**
 * Which host and workspace own a path, and what to remember about it.
 *
 * Three layers decide attribution and none of them guesses: a local anchor, a
 * remote string with its host named, and a Session's own host. Reading a path is
 * the common case; `note*` records what a caller observed so a later read can
 * answer for a string that names no host by itself.
 */
export interface PathAttributionPort {
  /** Resolve a local workspace anchor to its remote filesystem context. */
  remoteFileContext(workspaceRoot: string): RemoteFileContext | undefined
  /** Resolve a *remote* absolute path on one known host to its workspace. */
  remoteContextForRemotePath(path: string, hostId: string): RemoteFileContext | undefined
  /** The workspace a Session's own remote path resolves to, catch-all records included. */
  remoteContextForSessionPath(sessionId: string, path: string): RemoteFileContext | undefined
  /** The hosts whose real workspaces claim a remote path. */
  remotePathClaimants(path: string): string[]
  /** Whether any mirrored workspace claims a remote absolute path. */
  ownsMirroredRemotePath(path: string): boolean
  /** Remember that a remote absolute path was observed inside one host's world. */
  noteMintedRemotePath(path: string, hostId: string): void
  /** Record that a mirrored workspace's path was served locally. */
  noteRoutingMiss(miss: RoutingMiss): void
  /** Record that a Session's sandbox policy was resolved, keyed by its anchor. */
  noteSessionAnchor(sessionId: string, anchor: string): void
  /** The workspace that covers a remote path, on the host that produced it. */
  mintedContextForPath(path: string): RemoteFileContext | undefined
  /** The host to attribute a remote path to, on behalf of one Session. */
  hostForRemotePathOnBehalfOf(path: string, sessionId?: string): string | undefined
  /** The Session whose sandbox policy was resolved recently enough to mean this work. */
  lastResolvedSession(now?: number): string | undefined
}

/**
 * Which mirror a local Session is, and what the Host's routing surfaces need to
 * address it.
 *
 * `undefined` from the lookups means "not a mirror", which is the answer that
 * leaves the stock implementation in place; nothing here creates a remote Session
 * except `remoteSessionForCommand`, which exists for a draft that must be
 * materialized before a command can be forwarded.
 */
export interface SessionRoutingPort {
  /** The host and remote Session behind one local mirror. */
  mirrorFor(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined
  /** The live runtime of one mirror. */
  runtimeForLocalSession(localSessionId: string): MirrorRuntime | undefined
  /** The remote Session id behind a mirror, creating it when the mirror is still a draft. */
  remoteSessionForCommand(localSessionId: string): Promise<string>
  /** The remote composition a mirrored Session's catalogs answer from. */
  catalogAddressFor(localSessionId: string): CatalogAddress | undefined
  /** Apply one queue mutation to a mirrored Session's inbox. */
  applyMirrorQueueMutation(runtime: MirrorRuntime, request: MirrorQueueMutationRequest): MirrorQueueMutationValue
}

/**
 * Archive and rename, as the host-side interposers need them.
 *
 * The `can*` predicates are capability checks on the host, and the `isLocalOnly*`
 * pair keeps the plugin's own bookkeeping from waking the remote.
 */
export interface ArchivePort {
  /** Archive the remote Session behind one local mirror, and stop its mirror. */
  archiveRemoteFor(localSessionId: string): Promise<string | undefined>
  /** Unarchive the remote Session behind one local mirror. */
  unarchiveRemoteFor(localSessionId: string): Promise<void>
  /** Whether this host can archive on behalf of a mirrored Session. */
  canArchiveRemote(hostId: string): boolean
  /** Whether an archive of this Session in flight is the plugin's own bookkeeping. */
  isLocalOnlyArchive(localSessionId: string): boolean
  /** Whether an unarchive of this Session in flight is the plugin's own bookkeeping. */
  isLocalOnlyUnarchive(localSessionId: string): boolean
  /** Re-mount one mirror after its remote Session was restored. */
  remountMirror(localSessionId: string): Promise<boolean>
  /** Whether this host can write a title on behalf of a mirrored Session. */
  canRenameRemote(hostId: string): boolean
  /** Rename the remote Session behind one local mirror. */
  renameRemoteFor(localSessionId: string, title: string): Promise<{ title: string; seq: number }>
}

/**
 * Local actions the host that owns the Session has to perform, plus the two
 * mirror-side hooks a patch needs to register.
 *
 * Every one of these exists because the local side cannot answer: a fork has to
 * be cut in the process that owns the log, a goal change has to land in the
 * remote's own projection, and a job roster is a remote registry. `changesEvent`
 * and `setChangesPrefetch` are the reverse direction — the mirror tells a patch
 * where a change summary lives and when to fetch one.
 */
export interface ForwardingPort {
  /** Fork one mirrored Session on the host that owns it, then mirror the child. */
  forwardFork(
    localSessionId: string,
    request: { readonly atSeq?: number; readonly allowMigration?: boolean },
  ): Promise<{ readonly sessionId: string } | undefined>
  /** Perform one goal operation on the host that owns the Session. */
  forwardGoal(localSessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult | undefined>
  /** Save one Team mode selection on the host that owns the Session. */
  forwardTeamMode(localSessionId: string, enabled: boolean): Promise<boolean | undefined>
  /** Stream the remote host's job roster for one mirrored Session. */
  forwardJobs(localSessionId: string, signal: AbortSignal): AsyncIterable<RemoteJobListFrame> | undefined
  /** Stream one remote job's retained output and settlement. */
  forwardJobOutput(
    localSessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncIterable<RemoteJobFollowFrame> | undefined
  /** Resolve one announced `workspace/changes` event to the remote recorder that can answer. */
  changesEvent(
    localSessionId: string,
    localSeq: number,
  ): { hostId: string; remoteSessionId: string; turn: number } | undefined
  /** Install the change-summary prefetch hook. */
  setChangesPrefetch(hook: (sessionId: string, target: RemoteChangeTarget) => Promise<void>): void
}
