/**
 * The narrow surfaces a caller of the mirror needs, split by concern.
 *
 * These are contracts, not ports. This tree uses "port" twice: a hex port is the
 * seam a caller depends on and the implementation satisfies, and a forwarded TCP
 * port is a dev server published over the tunnel (`ssh/forward.ts`,
 * `service.ts`'s `publishPort`). This module is only the first, and while it was
 * named `ports.ts` a reader looking for the forwarding implementation found a set
 * of interfaces instead.
 *
 * Every adapter was typed against `RemoteMirrorService`, so an fs patch, a
 * terminal patch and a goal bridge all named the class that owns approvals,
 * questions, polling and attribution — 50-odd members to call one or two. That
 * coupling is invisible until the class changes: the caller's own needs are what
 * should decide, and the compiler cannot say so while the parameter is the class.
 *
 * The first four contracts are what the `remote/*` adapters ask for: attribution
 * (which host and workspace a path belongs to), session routing (which mirror a
 * local Session is), archive/rename bookkeeping, and forwarding a local action to
 * the host that owns the Session. A module that needs two of them names both
 * (`ArchivePort & SessionRoutingPort`), which is still a statement of the two
 * things it asks for and nothing else. The `*Port` suffixes stay: they are the
 * hexagonal name for this seam, and it was the file's name rather than the type
 * names that carried the ambiguity.
 *
 * The last three are the Settings page's side of the mirror, and they exist for
 * one reason: `host-api/handler.ts` drives the page through fourteen members that
 * belong to three different jobs — the mirrored-workspace inventory, launching a
 * mirrored Session, and the claim/notice exchange a client performs. Keeping them
 * as one interface would have been the 14-method god-interface the split is meant
 * to avoid.
 *
 * These are type-level only: `index.ts` passes the real `RemoteMirrorService`,
 * and structure is what makes it fit. Every shape named here comes from
 * `types.ts` or `host-api/contract.ts`, so the dependency runs one way —
 * callers → contracts → the shapes they name. It did not, before: five of these
 * shapes lived in `service.ts`, which made the pair a type-only cycle through
 * `attribution.ts`'s `MirrorClock`.
 *
 * @module dsh-waypoint/mirror/contracts
 */

import type {
  RemoteCommandExecuteResult,
  RemoteCommandAttachment,
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteGoalView,
  RemoteMessageFeedbackDeleteRequest,
  RemoteMessageFeedbackDeleteResult,
  RemoteMessageFeedbackPutRequest,
  RemoteMessageFeedbackPutResult,
  RemoteSessionPending,
  RemoteSessionFeedbackRequest,
  RemoteSessionFeedbackResult,
  RemoteJobFollowFrame,
  RemoteJobListFrame,
  SubagentInterruptReceipt,
  SubagentPromptReceipt,
  SubagentResultValue,
  SelectedModelResult,
} from '@dsh-waypoint/protocol'
import type {
  ForwardOutcome,
  ForwardedPreset,
  ForwardedSubagentSpec,
  ForwardedSubagentStart,
  ForwardedSubagentPrompt,
  MirrorModelSelection,
  MirrorQueueMutationRequest,
  MirrorQueueMutationValue,
  MirrorRuntime,
  RemoteChangeTarget,
} from './types.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import type {
  ArchiveWorkspaceSessionResult,
  HostNotice,
  MirrorWorkspaceState,
  SubagentAttachmentStageResult,
  SubagentPromptPartPosition,
  SubagentPromptPartsResult,
  SyncHostResult,
  UnarchiveArchivedResult,
} from '../host-api/contract.ts'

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
  /**
   * The remote Session id behind a mirror, creating a draft through the same
   * single-flight as its first prompt. Only Forge calls enter here; a client
   * that merely opens a Session without Forge never creates anything.
   */
  remoteSessionForForgePanel(localSessionId: string): Promise<string>
  /** The remote composition a mirrored Session's catalogs answer from. */
  catalogAddressFor(localSessionId: string): CatalogAddress | undefined
  /**
   * Run one slash command on the Session that owns it.
   *
   * The one entry point a test has, and it goes through the same path the browser
   * does: a command that acts on the Session log belongs to the process holding
   * that log, so `/goal` cannot be executed locally on a mirror without writing a
   * second copy of a fact the host owns.
   */
  executeCommandOnHost(
    localSessionId: string,
    line: string,
    signal?: AbortSignal,
    attachments?: readonly RemoteCommandAttachment[],
  ): Promise<RemoteCommandExecuteResult>
  /** Map one remote sequence number into this mirror's local log numbering. */
  mapRemoteEventSeq(localSessionId: string, remoteSeq: number): number | undefined
  /** Apply one queue mutation on the host that owns the Session. */
  applyMirrorQueueMutation(
    runtime: MirrorRuntime,
    request: MirrorQueueMutationRequest,
  ): Promise<MirrorQueueMutationValue>
  /**
   * Remember that a remote absolute path was produced by a host, not found here.
   *
   * The `@` menu is the one producer that hands out paths *outside* the mirrored
   * workspace, and a prompt carrying one has to be forwarded as text rather than
   * read from this disk. Recording the producer is what makes that decidable: the
   * path is absent here either way, so the disk cannot tell a menu offer from a
   * typo, and `MirrorService#isRemoteReference` asks this table instead.
   */
  noteMintedRemotePath(path: string, hostId: string): void
  /**
   * The host that produced a remote absolute path, whether or not a workspace covers it.
   *
   * The counterpart to {@link noteMintedRemotePath} as a question: a menu offer
   * outside every mirrored workspace is still the host's, and only provenance can
   * say so — containment answers "no workspace covers it" for that and for a typo
   * alike.
   */
  mintedHostForPath(path: string): string | undefined
  /**
   * The owning host's goal view for one mirrored Session, or `undefined` when the
   * Session is not a materialized mirror.
   *
   * Read for exactly one field: `activation`, which exists only in the process
   * running the conversation. The goal's own state is projected locally from the
   * replay and is never taken from this answer.
   */
  remoteGoal(localSessionId: string): Promise<{ readonly view?: RemoteGoalView } | undefined>
  /**
   * Stage one browser-picked attachment for a materialized mirrored subagent.
   *
   * DSH's local `fileUploads` refuses a `subagent`-origin Session, so a browser
   * upload aimed at a mirrored child is stored by this plugin and its receipt
   * registered for the next continuation. `handled: false` means the child is
   * not a materialized mirror and the caller keeps DSH's own upload path.
   */
  stageSubagentAttachment(
    localChildId: string,
    request: {
      readonly type: 'file' | 'image'
      readonly data: string
      readonly name?: string
      readonly mediaType?: string
    },
  ): Promise<SubagentAttachmentStageResult>
  /** Register one continuation's staged upload positions; `handled: false` for a non-mirror child. */
  associateSubagentPromptParts(
    localChildId: string,
    requestId: string,
    parts: readonly SubagentPromptPartPosition[],
  ): SubagentPromptPartsResult
  /** Drop one continuation's staged association and receipts; `handled: false` for a non-mirror child. */
  discardSubagentPromptParts(localChildId: string, requestId: string): SubagentPromptPartsResult

}

/**
 * What a host can do about an archive, in the three cases a caller must tell apart.
 *
 * `not-connected` is not a shade of `unsupported`: one is a state the user fixes by
 * reconnecting and the other needs a reinstall, and a caller that receives only a
 * boolean has to guess which — wrongly, because the capability answer is read off a
 * health document that a disconnect clears. See
 * `RemoteMirrorService.archiveSupport`.
 */
export type ArchiveSupport = 'ok' | 'not-connected' | 'unsupported'

/**
 * What one remote-archive attempt actually did.
 *
 * The previous answer was the archived remote Session id, or `undefined` — and
 * `undefined` meant three different things at once: no mirror at all, a draft that
 * never had a remote Session, and a genuine failure to archive one. The interposer
 * read all three as "nothing was archived anywhere" and refused, which is why
 * archiving a pending blank (a normal thing to do with a draft nobody sent) was
 * reported as a remote failure and never archived locally. Eleven such drafts were
 * left in one real profile, each one invisible in the sidebar and impossible to
 * remove through it.
 */
export type RemoteArchiveOutcome =
  /** The remote Session was archived and its mirror stopped. */
  | { readonly kind: 'archived'; readonly remoteSessionId: string }
  /**
   * A pending blank was abandoned. Nothing existed on the host, so nothing was
   * forwarded and nothing failed; the local archive is the whole job.
   */
  | { readonly kind: 'no-remote-session' }
  /** No mirror owns this id, so this side had nothing to do. */
  | { readonly kind: 'not-mirrored' }
  /**
   * A remote Session existed and could not be archived. Nothing was written
   * anywhere and a notice was queued — refusing is the caller's job, so the row
   * stays where the person can retry it.
   */
  | { readonly kind: 'failed' }

/**
 * Archive and rename, as the host-side interposers need them.
 *
 * The `archiveSupport` question is asked before anything is written, and the
 * `isLocalOnly*` pair keeps the plugin's own bookkeeping from waking the remote.
 */
export interface ArchivePort {
  /** Archive the remote Session behind one shadow, then delete the shadow. */
  archiveRemoteFor(localSessionId: string): Promise<RemoteArchiveOutcome>
  /**
   * Whether this host can archive on behalf of a mirrored Session, and if not, why.
   *
   * A disconnected host answers `not-connected`, an agent missing either half of
   * the capability pair answers `unsupported`.
   */
  archiveSupport(hostId: string): ArchiveSupport
  /** Rename the remote Session behind one local mirror. */
  renameRemoteFor(localSessionId: string, title: string): Promise<{ title: string; seq: number }>
}

/**
 * Ownership classification local title services and Session-level guards ask.
 *
 * A titled mirror and an unsent draft of a mirrored workspace are distinct
 * resources, but neither may receive a title written by DSH's local titler.
 * The port stays narrow so the title service adapter cannot learn anything
 * about hosts, remote logs or model routing.
 */
export interface TitleOwnershipPort {
  /** Whether this exact Session already belongs to a mirror. */
  titleOwnedSession(session: Session): boolean
  /** Whether a Session id belongs to a mirror or a native draft in a mirrored workspace. */
  titleOwnedSessionId(localSessionId: string): boolean
  /** Whether this exact Session is still a native draft in a mirrored workspace. */
  titleOwnedNativeDraft(session: Session): boolean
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
  /**
   * Start one subagent under a mirrored Session on the host that owns it.
   *
   * `undefined` means this Session is not a mirror, which is the answer that
   * leaves DSH's own local start in place.
   */
  forwardSubagentStart(
    localSessionId: string,
    spec: ForwardedSubagentSpec,
    signal?: AbortSignal,
  ): Promise<ForwardedSubagentStart | undefined>
  /**
   * Deliver one browser-authored message to a mirrored child on its host.
   *
   * `undefined` means the child is not a materialized mirror, which leaves the
   * stock local prompt in place. A materialized child forwards and returns the
   * host's inbox receipt.
   */
  forwardSubagentPrompt(
    localChildId: string,
    request: ForwardedSubagentPrompt,
  ): Promise<SubagentPromptReceipt | undefined>
  /**
   * Interrupt a running mirrored child's turn on its host.
   *
   * `undefined` means the child is not a materialized mirror; the adapter then
   * keeps DSH's synchronous local interrupt.
   */
  forwardSubagentInterrupt(localChildId: string): Promise<SubagentInterruptReceipt | undefined>
  /**
   * Apply a user-selected model to a materialized subagent on its owning host.
   *
   * `undefined` means the Session is not a materialized subagent. The host's
   * normalized choice comes back after its persistence barrier; refusal throws.
   */
  forwardSubagentModel?(
    localChildId: string,
    request: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string },
    signal?: AbortSignal,
  ): Promise<SelectedModelResult | undefined>
  /**
   * Write per-message feedback on the host that owns the mirrored Session.
   *
   * `undefined` means the Session is not a materialized mirror (a local Session
   * or a draft), so the caller keeps the stock write.
   */
  forwardMessageFeedbackPut(
    localSessionId: string,
    request: RemoteMessageFeedbackPutRequest,
  ): Promise<RemoteMessageFeedbackPutResult | undefined>
  /** Delete per-message feedback on the host that owns the mirrored Session. */
  forwardMessageFeedbackDelete(
    localSessionId: string,
    request: RemoteMessageFeedbackDeleteRequest,
  ): Promise<RemoteMessageFeedbackDeleteResult | undefined>
  /** Record Session-level feedback on the host that owns the mirrored Session. */
  forwardSessionFeedback(
    localSessionId: string,
    request: RemoteSessionFeedbackRequest,
  ): Promise<RemoteSessionFeedbackResult | undefined>
  /** Wait for one forwarded child's mirrored turn to end, and report what it said. */
  awaitForwardedSubagent(start: ForwardedSubagentStart): Promise<SubagentResultValue>
  /** Cancel one forwarded child on its host and settle the promise its caller holds. */
  stopForwardedSubagent(start: ForwardedSubagentStart): Promise<void>
  /**
   * Record one approval policy on the host that runs a mirrored Session.
   *
   * Three answers, not a boolean: a draft cannot address a remote Session yet, so
   * its policy is recorded locally and travels with the first prompt. The adapter
   * has to tell that apart from "not a mirror at all", which keeps the stock
   * method.
   */
  forwardApprovalPolicy(localSessionId: string, policy: 'ask' | 'never'): Promise<ForwardOutcome>
  /**
   * Switch one mirrored Session's agent preset on the host that owns it.
   *
   * `not-mirror` keeps the stock method (a local Session, whose preset this
   * machine owns). Two more answers are needed because the host decides, not this
   * side: `{kind: 'switched'}` carries the id the host committed, and
   * `{kind: 'refused'}` carries the host's own reason — DSH refuses a switch on a
   * Session that has already started, and that sentence belongs to the remote
   * registry that decided it, not to a local guess about a replayed log.
   */
  forwardPreset(localSessionId: string, preset: string): Promise<ForwardedPreset>
  /** Whether this Host mirrors the Session, answered synchronously. */
  isMirrored(localSessionId: string): boolean
  /** Perform one goal operation on the host that owns the Session. */
  forwardGoal(localSessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult | undefined>
  /** Save one Team mode selection on the host that owns the Session. */
  forwardTeamMode(localSessionId: string, enabled: boolean): Promise<boolean | undefined>
  /**
   * Read one Session's pending input — its queue and a plan selection awaiting the
   * next pre-step — from the host that owns the Session.
   *
   * `undefined` means "read the replayed projections instead": a local Session, or
   * a host that cannot be asked. Both halves are process state on the owner, so the
   * local answer is a fallback rather than a second opinion.
   */
  forwardPending(localSessionId: string): Promise<RemoteSessionPending | undefined>
  /** Stream the remote host's job roster for one mirrored Session. */
  forwardJobs(localSessionId: string, signal: AbortSignal): AsyncIterable<RemoteJobListFrame> | undefined
  /**
   * Stop one job in the host that owns it.
   *
   * Answers whether the host took the request rather than a boolean "was it
   * running": only the registry knows that, and the roster it already published is
   * how the caller learns the job ended.
   */
  forwardJobKill(localSessionId: string, jobId: string): Promise<'forwarded' | 'not-mirror'>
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

/**
 * The mirrored workspaces a Settings row is built from, and the operations that
 * follow a change on the host's side of one.
 *
 * `mirroredWorkspaces`, `mirrorState`, `isTestHidden` and `localWorkspaceId`
 * answer "what does this side hold for that host's workspace", and the three
 * actions are the outcomes the page can ask for or report: reconcile the host
 * now, drop a mirror whose workspace the host no longer registers, and adopt a
 * title the host accepted. They stay together because each of the actions is only
 * meaningful next to the state it edits.
 */
export interface WorkspaceMirrorPort {
  /** Reconcile one host immediately, on request. */
  syncHostNow(hostId: string): Promise<SyncHostResult>
  /** Rebuild one workspace mirror locally from the remote, without writing to the host. */
  restoreWorkspaceMirror(hostId: string, remoteWorkspaceId: string): Promise<SyncHostResult>
  /** Active mirrored workspaces with the titles shown in the local sidebar. */
  mirroredWorkspaces(): Array<{ id: string; hostId: string; title: string }>
  /** How one remote workspace stands against the local mirror. */
  mirrorState(hostId: string, remoteWorkspaceId: string, remotePath: string): MirrorWorkspaceState
  /** Whether the test-only manifest excludes this remote workspace from UI listings. */
  isTestHidden(remoteWorkspaceId: string, remotePath: string): boolean
  /** Find the local mirror workspace for one remote workspace. */
  localWorkspaceId(hostId: string, remoteWorkspaceId: string): string | undefined
  /** Find the mirror for one remote Session without creating it. */
  localSessionId(hostId: string, remoteSessionId: string): string | undefined
  /** Every mirrored place record of one host, with its anchor and root. */
  mirroredPlaces(hostId: string): Array<{
    readonly kind: 'workspace' | 'ungrouped'
    readonly anchor: string
    readonly remoteRoot: string | undefined
    readonly remoteWorkspaceId: string | undefined
    readonly fromWorkspaceId: string | undefined
  }>
  /** Whether a local anchor belongs to a record the user removed. */
  isAnchorRemoved(hostId: string, anchor: string): boolean
  /**
   * The host and remote registration behind one *local* workspace id.
   *
   * `undefined` means the id is not a mirror, which is the answer that leaves the
   * stock implementation in place. The direction is the reverse of
   * {@link localWorkspaceId} because the Host's `workspaceController.rename` is
   * addressed the way its own registry is: by the id this machine allocated.
   */
  remoteWorkspaceFor(localWorkspaceId: string): { hostId: string; remoteWorkspaceId: string } | undefined
  /** Retire the local mirror of a workspace the host no longer registers. */
  remoteWorkspaceGone(hostId: string, remoteWorkspaceId: string): Promise<void>
  /** Apply a title the host accepted for one workspace rename. */
  applyRemoteTitle(hostId: string, remoteWorkspaceId: string, remoteTitle: string): Promise<void>
}

/** Unarchiving an archived remote Session from the Settings archive browser. */
export interface ArchivedSessionPort {
  /**
   * Archive one active remote Session first, then delete its shadow when one
   * exists. The remote call is the only write; no local archive registry method
   * is called, and the returned shadow result reports local cleanup honestly.
   */
  archiveWorkspaceSession(hostId: string, remoteSessionId: string): Promise<ArchiveWorkspaceSessionResult>
  /**
   * Restore the remote archive state first, then recreate a shadow on demand.
   *
   * The remote unarchive is the only write; no local archive registry method is
   * called. The returned `rebuild` says whether a shadow exists afterwards.
   */
  unarchiveArchivedSession(hostId: string, remoteSessionId: string): Promise<UnarchiveArchivedResult>
}

/**
 * Bringing one mirrored Session into existence, and recording the model it runs.
 *
 * A Session the host created, and a blank draft this side asked for, arrive by
 * different routes but end the same way: a local mirror that the sidebar can
 * open. `isSessionWorkspaceRemoved` is the guard both share — a workspace the user
 * deleted locally must not be resurrected by a prompt — and the two selection
 * writes are what the page, and the Host's own `selectModel`, send back to it:
 * `installSelection` for a user pick (it decides whether the host must hear about
 * it), `setSelection` for the record-only half.
 */
export interface SessionLaunchPort {
  /** Whether a remote session belongs to a workspace that was removed locally. */
  isSessionWorkspaceRemoved(
    hostId: string,
    remoteWorkspaceId?: string | null,
    cwd?: string | null,
  ): boolean
  /** Create a mirror on demand and return its local session id. */
  ensureRemoteSession(hostId: string, remoteSessionId: string): Promise<string | undefined>
  /** Create a blank local Session for a mirrored workspace. */
  startBlankSession(
    hostId: string,
    request: { localWorkspaceId?: string; workspaceId?: string; agentPreset?: string },
  ): Promise<{ localSessionId: string }>
  /** Record a model selection chosen for one mirrored Session. */
  setSelection(localSessionId: string, selection: MirrorModelSelection): void
  /** Whether the newest model pick is uncertain rather than a usable current value. */
  selectionUnconfirmed?(localSessionId: string): boolean
  /**
   * Install one model selection on the Session that owns it.
   *
   * `false` means this Session is not a mirror, which is the answer that leaves
   * the stock implementation in place.
   */
  installSelection(localSessionId: string, selection: MirrorModelSelection, signal?: AbortSignal): Promise<SelectedModelResult | false>
}

/**
 * The exchange a client performs when it claims a Session.
 *
 * Three answers, all produced by the same heartbeat: which Session the person is
 * looking at (which is what makes its approvals and questions dispatchable), the
 * notices queued since the last claim, and any mirror that should be revealed
 * after a promotion. They are grouped because a caller that does one of them is
 * always the caller that does the other two.
 */
export interface ClientClaimPort {
  /** Record the local Session a client currently shows. */
  reportVisibleSession(sessionId: string | undefined): void
  /**
   * Consume the notices for one Session, leaving the rest queued.
   *
   * `undefined` asks for every Session's notices and is for tests only: a client
   * that drains another Session's entries destroys them, because the returned
   * entries are removed from the queue.
   */
  takeNotices(localSessionId?: string): HostNotice[]
  /** Consume one mirror Session that should be revealed after promotion. */
  takeOpenSession(): { localSessionId?: string; sourceSessionId?: string }
}
