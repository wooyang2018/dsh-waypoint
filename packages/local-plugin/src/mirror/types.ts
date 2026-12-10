/**
 * The data shapes the mirror passes around, declared away from its state machine.
 *
 * They live here rather than in `mirror/service.ts` because both sides of that
 * file need them: `service.ts` owns the records, and `events.ts` — the pure
 * projection half — reads the runtime they describe. Declaring them in one of the
 * two made the pair a type-only cycle, so any third module that wanted a record's
 * shape had to import it from the largest file in the package. Here they are a
 * leaf: this module imports no sibling, and both halves import it.
 *
 * Nothing in here is executable, so moving a declaration between this file and
 * the service cannot change behaviour; it only widens the visibility of shapes
 * that were already reachable through the declarations they appear in.
 *
 * @module dsh-waypoint/mirror/types
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { RemoteAssistantFrame, RemoteSessionPending } from '@dsh-waypoint/protocol'

/** One remote model choice, as the mirror forwards it. */
export interface MirrorModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

/** What the mirror remembers about one mirrored Session, across restarts. */
export interface MirrorRecord {
  readonly hostId: string
  readonly remoteSessionId: string
  localSessionId: string
  readonly remoteWorkspaceId: string | null
  readonly anchor: string
  /** Local parent Session id when this record mirrors a remote subagent child. */
  readonly parentSessionId?: string
  /**
   * Whether the owning host reports this Session as archived.
   *
   * The remote keeps the log and drops the Session from every grouping surface,
   * so the local mirror keeps its history but the host will refuse its next
   * prompt. Persisted so the flag survives a restart, and refreshed by every sync
   * pass that can read the host's archive set.
   */
  remoteArchived?: boolean
  lastSeq: number
  /**
   * The local log's length at the moment `lastSeq` last advanced.
   *
   * `lastSeq` alone cannot be checked: it says where the mirror had got to, not
   * whether the transcript it describes is the one still loaded. A mount that
   * replays from a `lastSeq` the log has already passed appends history a second
   * time, and a second `goal/change` create is enough to freeze the local goal
   * projection for good. This number is the evidence a later mount needs to see
   * the log grow past what the record accounts for, and the only durable witness
   * a mirror has — its Session log lives in memory.
   *
   * Absent on records written before this field existed; such a record cannot be
   * checked, so it is trusted as it stands rather than rewritten.
   */
  localSeqAtLastSeq?: number
  /**
   * The tail of the remote→local seq table, as it stood at the last save.
   *
   * A re-attach has to place a replaying replacement, and cut a fork boundary, in
   * the numbering of a log this process did not build. Rebuilding that table
   * positionally (`local[i] ↔ remote[i]`) is wrong — the local log carries events
   * the remote never sent — so the mirror keeps the table it actually recorded and
   * verifies it against both logs before using it ({@link RemoteMirrorService.#restoredMapping}).
   * Contiguous by construction; absent when the table had a hole.
   */
  replayWindow?: ReadonlyArray<readonly [remoteSeq: number, localSeq: number]>
  updatedAt: string
}

/** The two queues of one Session's pending input. */
export interface MirrorQueues {
  readonly 'next-turn': readonly unknown[]
  readonly 'next-step': readonly unknown[]
}

/** One queue a splice can address. */
export type MirrorQueueTarget = 'next-turn' | 'next-step'

/**
 * The queue surface one mirrored Agent exposes to the Host.
 *
 * The kebab-case and camelCase spellings are the same two lists:
 * `createMirrorInbox` answers `'next-turn'` and `nextTurn` with one list and
 * `'next-step'` and `nextStep` with the other. DSH's queue API addresses a list by
 * the kebab-case target, so both spellings have to exist; neither is a stale copy
 * of the other.
 *
 * Read-only by construction. The queue is the *remote* Agent's inbox, and it
 * reaches this side two ways: the owning host's pending answer, and the
 * `agent/inbox/spliced` events that host wrote, folded by the Session's `inbox`
 * projection. A composition with no projection service (the test doubles) falls
 * back to an empty pair, which is the honest answer for a Session nobody has
 * replayed.
 *
 * The mutators exist because DSH's `Agent` contract has them — `agent.cancel`
 * clears the inbox, the queue dock replaces and removes items, the loop splices at
 * a step boundary — and each answers "not here". A queue this side wrote used to
 * be indistinguishable from the remote's, and that is what made an edit land in a
 * list the remote had never heard of.
 */
export interface MirrorInbox {
  readonly 'next-turn': readonly unknown[]
  readonly 'next-step': readonly unknown[]
  readonly nextTurn: readonly unknown[]
  readonly nextStep: readonly unknown[]
  readonly hasPending: boolean
  /** Always `false`: a removal belongs to the owning host. */
  remove(id: unknown): boolean
  /** Always `false`: an edit belongs to the owning host. */
  replace(id: unknown, message: unknown): boolean
  /** Always empty: an insertion belongs to the owning host. */
  splice(target: string, start: number, deleteCount: number, inserted: unknown[]): unknown[]
  /** Always a no-op: the remote cancel already preserves the queue. */
  clear(): void
}

/**
 * One prompt this side forwarded, waiting for the remote to echo it back.
 *
 * It is **not** a local copy of the message: `#sendPrompt` appends nothing, so
 * this entry exists only to answer "was this prompt accepted or cancelled?" and
 * to recognise the echo so the sender is not left thinking the user cancelled.
 * Nothing here is ever rendered.
 */
export interface PendingUser {
  /**
   * Flattened text of the prompt, used to tell which remote `user/message`
   * this optimistic entry belongs to.
   *
   * Pairing by position alone is what let a cancelled prompt claim the next
   * message another client sent: the queue shifted whatever arrived. Matching
   * on text cannot bind the wrong entry, and an unmatched remote message then
   * falls through to a normal append instead of overwriting a local one.
   *
   * Mutable because the forwarded text is not always the composed text: a local
   * file reference is replaced on the way out, and the remote echoes the
   * replacement. `#sendPrompt` settles this to the text it actually sent before
   * the request leaves, so the echo still pairs with this entry.
   *
   * It is empty for a prompt that carries only attachments, which is why
   * {@link PendingUser.signature} exists.
   */
  text: string
  /**
   * Stable signature of the parts this prompt sent, so a prompt with no text
   * still has an identity the echo can be matched against.
   *
   * A prompt carrying only an image has `text === ''`, so the text comparison
   * cannot bind it and the replayed `user/message` used to be appended as a
   * second node — one image, two bubbles. The empty-text guard cannot simply be
   * dropped: an empty entry would then claim the first empty-text remote
   * message whatever it carried, which is worse than the duplicate.
   *
   * Derived from {@link attachmentSignature}, which both sides compute from the
   * same parts, so the two agree by construction — until the remote re-encodes
   * the image on admission, which is exactly what {@link PendingUser.shape} is
   * for.
   */
  signature: string
  /**
   * The ordered *kinds* of attachment parts, with no media type and no name.
   *
   * The exact signature above names the media type and display name, and the
   * remote is entitled to change both: admission normalizes an image (alpha
   * routing picks JPEG or WebP) and may sanitize a name. For a prompt that also
   * carries text that drift is harmless, because text alone identifies it — but
   * an attachment-only prompt has no text to fall back on, so a strict signature
   * would duplicate every image the remote re-encoded. This tier survives that:
   * a re-encode changes the media type, not the fact that the prompt carried one
   * image.
   */
  shape: string
  /**
   * The remote echo consumed this entry before `promptSession` answered.
   *
   * Both sides race: the pump is an independent async iterator, so the replayed
   * `user/message` can arrive while the send is still awaiting its RPC. The echo
   * path cannot return a local seq yet (`localSeq` is still -1), so it records the
   * fact here instead of leaving the sender to conclude, from an array the entry
   * has already left, that the user cancelled.
   */
  echoed?: boolean
  /**
   * A cancel invalidated this entry before its RPC answered.
   *
   * Set by `cancel()` just before it clears the queue: without it, "the entry is
   * gone" would have to mean both "cancelled" and "echoed", and the sender could
   * not tell a stopped prompt from a successfully forwarded one.
   */
  cancelled?: boolean
}

/** The Agent façade the mirror registers in place of a local Agent. */
export interface MirrorAgent {
  readonly id: SessionId
  readonly session: Session
  readonly options: MirrorModelSelection
  readonly model: {
    current(): MirrorModelSelection | undefined
    select(selection: MirrorModelSelection): void
  }
  readonly ctx: Context
  readonly inbox: MirrorInbox
  readonly status: 'idle' | 'running'
  cancel(cause?: unknown): void
  whenIdle(): Promise<void>
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  send(message: unknown, target?: unknown, wakeup?: boolean): void
  followup(message: unknown): void
  steer(message: unknown): void
  inject(message: unknown): void
}

/** Everything one mounted mirror keeps for its local Session. */
export interface MirrorRuntime {
  readonly record: MirrorRecord
  readonly agent: MirrorAgent
  readonly session: Session
  timer: NodeJS.Timeout | undefined
  stream: AbortController | undefined
  assistant: AbortController | undefined
  remoteToLocalSeq: Map<number, number>
  /**
   * The contiguous remote range `remoteToLocalSeq` was restored for, when the
   * table was rebuilt from the record instead of from this process's own seed.
   *
   * A restored table covers the tail of the remote log and nothing before it, so
   * a layering decision must not be taken outside this range: a replacement whose
   * span reaches past `first` would be shrunk to the part of the log that happens
   * to be mapped, and a fork cut asked for below `first` would translate to no
   * remote seq at all. Both are answered by refusing rather than guessing.
   *
   * `last` is not fixed at restore time: it follows the events this mount
   * consumes, one contiguous seq at a time (see `#consumed`). Everything above
   * the restored end was placed by this process, so it is proved.
   */
  replayWindow?: { readonly first: number; readonly last: number }
  pendingAssistantEnds: Map<number, RemoteAssistantFrame>
  assistantAttempt: { attemptId: string; revision: number; turn: number; step: number; index: number; ended: boolean; settled: boolean; emitted: boolean } | undefined
  durableAssistantSteps: Set<string>
  latestTurn: number
  awaitingTurn: number | null
  applyingRemote: boolean
  running: boolean
  stopped: boolean
  lastError: string | null
  /**
   * The last write of this mirror's record failed, and no later one has succeeded.
   *
   * `mirrors.json` is what tells a later mount where the transcript had got to, so
   * while this is set the record describes an older position than the runtime does.
   * Two readers care. `#followStream` keeps following the remote instead of ending
   * the stream on a write fault (a full disk must not stop the mirror), and
   * `#detectDivergence` refuses to read "the cursor is behind the record" as proof
   * the remote's log moved backwards — that conclusion stops the mirror for good,
   * and it would be drawn from a file this side failed to write.
   *
   * Cleared by the next write that lands.
   */
  persistDegraded: boolean
  /** Consecutive poll failures; 0 after any poll the remote answered. */
  pollFailures: number
  /** Consecutive `session/not-found` answers, so one transient read is not a death sentence. */
  notFoundStreak: number
  pendingUsers: PendingUser[]
  waiters: Array<() => void>
  /**
   * Selections this mirror already learned the remote cannot serve, keyed by
   * `provider/model`.
   *
   * This is a **display-only** record: it keeps the model selector from
   * offering a model the remote just refused. It must never decide whether a
   * prompt is sent — that is the remote catalog's job (`#selectionUnavailable`)
   * with the rejection fallback as the backstop. Cache-only by design: it dies
   * with the runtime, and losing it costs nothing but showing a stale option
   * again. An explicit choice clears its entry (`forgetRejectedSelection`).
   */
  rejectedSelections: Set<string>
  /**
   * True while this mirror is installing a selection it will forward itself.
   *
   * A selection is recorded locally first — the log entry is what a prompt sent a
   * moment later reads — and the service's `#onLocalSessionEvent` forwards every
   * such append. When the installer is about to forward the same selection itself,
   * that flag keeps the listener from sending it twice.
   */
  handlingSelection: boolean
  /**
   * Remote seqs this mirror deliberately did not project.
   *
   * Two things land here: an event whose local append threw (a poison event
   * must not freeze every later one), and a remote `turn/end` for a turn this
   * mirror already closed itself. Both are consumed when remapping
   * `sourceEventSeqs`, so an event citing a skipped seq degrades instead of
   * pointing at a node that never existed.
   */
  skippedRemoteSeqs: Set<number>
  /**
   * Whether this runtime already reported a dropped `user/message`.
   *
   * A filtered event normally logs at debug, but a dropped *conversation*
   * message is a different order of mistake: the replay filter decides what a
   * non-human source means, and getting it wrong silently corrupts whatever
   * projection folds that message — a goal round is the one that freezes the
   * goal fold for good. The warning is therefore a warning, but once per
   * runtime: a source the table forgot would otherwise print on every poll, and
   * a log nobody can read is how the first occurrence stayed invisible.
   */
  noiseWarned: boolean
  /**
   * The latched-goal report was already sent for this runtime.
   *
   * The poll re-checks every tick and the projection never recovers on its own, so
   * without this the user would get one toast per poll for a condition that has
   * not changed. Reset only by a rebuild, which is a different runtime.
   */
  latchedGoalNoticed?: boolean
  /**
   * Local sequence of each projected `workspace/changes` event, and the turn it
   * announced.
   *
   * The native change card is addressed by `(sessionId, seq)`, and that seq is
   * the LOCAL one — the card reads it off the event it is rendering. The remote
   * recorder, however, is addressed by its own seq, which the mirror does not
   * keep in the local log. This map is the bridge: it records the pairing while
   * the mapping is still fresh, so a later summary read can reverse it without
   * scanning the whole log.
   */
  changesTurns: Map<number, number>
  /**
   * Turns this mirror closed on its own behalf, so the remote's own `turn/end`
   * for the same turn is skipped rather than closing it twice.
   */
  closedTurns: Set<number>
  /**
   * Remote question ids the host reported closed while the local card was up.
   *
   * A closed question is answered by nobody: the remote dropped its record, so a
   * submission would be rejected as `not pending`. Listing the id here keeps the
   * abort path from reporting `cancelled` for a wait it did not cause.
   */
  expiredQuestions: Set<string>
  /**
   * Requests a browser answered while this mirror's own card was still up.
   *
   * With `dualAnswer: both` a bridge on the host claims the request *and* shows
   * it in the remote Web UI, so the two cards describe one pending decision and
   * either may settle it. When the browser's card wins, the Host writes its
   * decision into the Remote Session log (`approval/decided`, or the
   * `tool/result` that closes an `ask_user_question`) and the replay reaches this
   * side a poll later. Listing the id here is what lets the local card close
   * without reporting an outcome — the Host already has one, and answering again
   * would be refused as `not pending`.
   *
   * Keyed by the local card's own id: the remote approval id for approvals, the
   * tool call id for questions.
   */
  remoteAnswered: Set<string>
  /**
   * Host audit id → tool call id, for the approvals that have not decided yet.
   *
   * `approval/asked` carries both and `approval/decided` carries only the Host's
   * own id, so the pair has to be correlated as it replays. The mirror's card is
   * keyed by the tool call (that is what the wire request names), which is why the
   * mapping exists rather than the ids being interchangeable.
   */
  approvalCalls: Map<string, string>
  /**
   * The pending input the owning host last reported for this Session.
   *
   * The queue is the remote Agent's own, so this is a read of that process rather
   * than anything this log can produce: `pendingUsers` is the optimistic send
   * bookkeeping and the `inbox` projection is what the remote has already spilled
   * into its log. `undefined` means no read has succeeded — a draft with no remote
   * Session, a host that cannot be asked, or one that answered before this runtime
   * existed — and the reader then falls back to the projection.
   *
   * Refreshed by every poll and immediately after a queue mutation, because the
   * dock must not show a guess in either direction.
   */
  pending: RemoteSessionPending | undefined
  /** When `pending` was last refreshed, for the staleness a reader reports. */
  pendingAt: number | undefined
  /**
   * Set once the remote log is observed moving backwards.
   *
   * A remote that restarts can resume its sequence numbers from the start. That
   * is a different history under the same session id, so the mirror stops
   * following and says so instead of silently overwriting what the user already
   * read. Cleared only by re-mounting the mirror.
   */
  diverged: { readonly reason: string } | undefined
}

/**
 * One open question card: the wait to abort, and the runtime its marker belongs on.
 *
 * The runtime travels with the controller because both callers that abort a card —
 * an `expired` frame and a `snapshot` that omits it — have to mark exactly that
 * card's runtime. Marking every runtime of the host instead left a tombstone on
 * Sessions that never had the card, and nothing ever removed those.
 */
export interface QuestionWait {
  readonly controller: AbortController
  readonly runtime: MirrorRuntime
  /**
   * The tool call this card was opened for, when the wire request carried one.
   *
   * Present for every card opened from a `wait.callId`, which is the only shape
   * an `ask_user_question` call has. It is how a replayed `tool/result` finds the
   * card a browser just answered — see `QuestionBridge.noteAnswered`.
   */
  readonly callId?: string
  /** The remote question id this wait belongs to, for the abort-side bookkeeping. */
  readonly questionId: string
}

/**
 * Where the mirror reads time from.
 *
 * Two entries rather than one. `now` drives cooldowns, TTLs and how fresh a
 * resolved Session is, all of which a test has to be able to move without
 * waiting for real seconds. `stamp` is what a persisted record field is written
 * from, and it keeps writing real wall-clock time: a test that moves the clock
 * must not rewrite `mirrors.json` with dates from 1970 and break every ordering
 * assertion that reads it.
 *
 * Declared here rather than in `service.ts` because two collaborators that read it
 * (`attribution.ts`, `client-claim.ts`) imported the largest module in the package
 * only for this shape, which made a type-only cycle. `service.ts` re-exports it, so
 * callers that already import the class can keep reaching it in the same statement.
 */
export interface MirrorClock {
  /** Epoch milliseconds, for cooldowns and TTLs. */
  readonly now: () => number
  /** ISO wall-clock stamp for a persisted record field. */
  readonly stamp: () => string
}

/**
 * The clock a running mirror uses unless one is injected.
 *
 * Exported so a test can replace one entry and keep the other, which is what
 * "the fake clock must not touch what is persisted" means in practice.
 */
export const SYSTEM_CLOCK: MirrorClock = {
  now: Date.now,
  stamp: () => new Date().toISOString(),
}

/**
 * One locally mirrored remote workspace.
 *
 * Declared here rather than in the service because attribution reads it: a
 * path is answered from these records, and a module that decides which host a
 * path belongs to should not have to name the class that also polls.
 */
export interface WorkspaceRecord {
  readonly hostId: string
  readonly remoteWorkspaceId: string | null
  localWorkspaceId?: string
  /** A native local removal pauses discovery until an explicit remote workspace add. */
  removed?: boolean
  readonly anchor: string
  remoteRoot?: string
  /** Local sidebar title, `<host label> · <remote title>`. */
  title: string
  /**
   * The remote title this record was last seen under.
   *
   * Absent for records written before this field existed, which is what keeps a
   * user's local rename safe: only a title that actually changed on the host
   * rewrites the local row. A rename performed here sets it explicitly.
   */
  remoteTitle?: string
  readonly updatedAt: string
}

/**
 * The request/answer shapes the mirror's adapters exchange with it.
 *
 * These five were declared in `service.ts`, which is why `contracts.ts` had to
 * import from the largest module in the package and the pair formed a type-only
 * cycle (`contracts.ts` → `service.ts` → `attribution.ts` → `service.ts` for
 * `MirrorClock`). `contracts.ts`'s module comment claimed the dependency ran one
 * way; it did not. Nothing here is executable and nothing is specific to the
 * state machine, so the leaf module — the one both halves already import — is
 * where they belong.
 *
 * `MirrorClock`, declared above, left the same way and for the same reason: both
 * `attribution.ts` and `client-claim.ts` imported `service.ts` only for it, so that
 * half of the cycle is now closed too. The one edge left — `agents.ts` importing
 * the service class for a constructor parameter — is a real dependency rather than
 * a misplaced declaration, and it is deliberately not chased: `RemoteMirrorAgent`
 * is constructed by the mirror and calls back into it, so the class *is* its
 * collaborator's type. Moving the class to break that edge would move the state
 * machine, which is the thing every earlier attempt at splitting this module failed
 * to do.
 */

/** Where one remote change summary lives, as the mirror knows it. */
export interface RemoteChangeTarget {
  /** Host owning the remote Session. */
  readonly hostId: string
  /** Remote Session the turn belongs to. */
  readonly remoteSessionId: string
  /** Summarized turn. */
  readonly turn: number
}

/**
 * One mutation of an item still waiting in a mirror's queue.
 *
 * The shape is the request `sessionController.updateQueue` already receives, and
 * the browser's queue dock sends exactly this for every one of its three
 * actions. Declared structurally — rather than imported from the Session
 * controller package — for the same reason every adapter in `remote/` declares
 * its target: this is an instance patch, so the plugin must compile without the
 * owning package's nominal types, and `patch-contract.ts` is what keeps the
 * method name honest.
 */
export interface MirrorQueueMutationRequest {
  /** Local Session the item belongs to. */
  readonly sessionId: string
  /** Identity of the queued message, as the inbox and the projection both name it. */
  readonly itemId: string
  readonly action: MirrorQueueAction
}

/** One queue action, narrowed to the three variants the protocol defines. */
export type MirrorQueueAction =
  /** Replace the queued text; attachments are not editable (native rule). */
  | { readonly kind: 'edit'; readonly content: readonly MirrorQueueTextBlock[] }
  | { readonly kind: 'remove' }
  /** Hand the item to the turn that is already running. */
  | { readonly kind: 'steer' }

/**
 * One replacement content block of an edit.
 *
 * `type` stays a plain string instead of the literal `'text'`: the Gateway hands
 * this bundle untyped JSON, and a caller that ignores the contract must reach
 * the refusal in `RemoteMirrorService.applyMirrorQueueMutation` rather than be
 * silently dropped by this type.
 */
export interface MirrorQueueTextBlock {
  readonly type: string
  readonly text?: string
}

/** Receipt one committed queue mutation returns. */
export interface MirrorQueueMutationValue {
  readonly accepted: true
}

/**
 * The part of DSH's activation spec a forwarded start carries.
 *
 * Structural, because this package carries no dependency on `dsh-subagent`: the
 * live parent Agent and the cancellation signal stay on the calling side, and
 * everything here is what survives JSON.
 */
export interface ForwardedSubagentSpec {
  readonly provider: string
  readonly label: string
  readonly prompt: readonly ForwardedSubagentPromptPart[]
  readonly delivery: 'parent' | 'caller'
  readonly name?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly maxDepth?: number
  readonly outputSchema?: unknown
}

/** One block of a forwarded subagent prompt, as DSH hands it over. */
export interface ForwardedSubagentPromptPart {
  readonly type: string
  readonly text?: string
  /**
   * Whatever else a content block carries (an attachment's bytes and media type,
   * for instance). Only text is forwardable, so the rest is read but never sent.
   */
  readonly [key: string]: unknown
}

/** One child this side started on a host, as the interposer needs it. */
export interface ForwardedSubagentStart {
  /** Host that owns the child. */
  readonly hostId: string
  /** The Session on that host which owns the activation. */
  readonly parentRemoteSessionId: string
  /** The child's Session id on that host. */
  readonly remoteSessionId: string
  /** The child's mirrored Session id here, which the caller opens. */
  readonly localSessionId: string
  /** Model-facing name the host assigned. */
  readonly name: string
  /** Inbox message id of the child's first prompt, when the backend has one. */
  readonly messageId?: string
}
