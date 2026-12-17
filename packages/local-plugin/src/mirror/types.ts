/**
 * The data shapes the mirror passes around, declared away from its state machine.
 *
 * They live here rather than in `mirror/service.ts` because both sides of that
 * file need them: `service.ts` owns the records, and `events.ts` — the pure
 * projection half — reads the runtime they describe. Declaring them in one of the
 * two made the pair a type-only cycle, so any third module that wanted a record's
 * shape had to import it from the largest file in the package. Here they are a
 * leaf in the sense that matters: nothing here is a runtime dependency of the
 * state machine, and both halves import it.
 *
 * Nothing in here is executable, so moving a declaration between this file and
 * the service cannot change behaviour; it only widens the visibility of shapes
 * that were already reachable through the declarations they appear in.
 *
 * The one sibling reference is the pair of Agent classes `PendingBlankSession`
 * names. It is an `import type`, erased from the build, so it adds no runtime
 * edge; keeping the record here rather than beside the classes is what lets
 * `contracts.ts` and the tests name a draft without importing `service.ts`.
 *
 * @module dsh-waypoint/mirror/types
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { RemoteAssistantFrame, RemoteSessionPending } from '@dsh-waypoint/protocol'
import type { LazyRemoteMirrorAgent, RemoteMirrorAgent } from './agents.ts'

/** One remote model choice, as the mirror forwards it. */
export interface MirrorModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
  /**
   * Neither side has stated a route, so this is a placeholder rather than a pick.
   *
   * A blank draft's Agent must expose an `options` object (the selector reads it
   * and `Object.assign` mutates it), but inventing a provider there is what sent
   * a first prompt to `deepseek-official` on hosts that never had such a route.
   * A selection carrying this flag means "no opinion": nothing forwards it, and
   * the host runs its own default until a replayed `request/header` replaces it.
   */
  unstated?: true
}

/**
 * What one forwarded choice did with the caller.
 *
 * Three answers, not a boolean: a promise that resolves is not the same fact as a
 * choice the host adopted, and the draft case is a third thing again — the choice
 * was recorded here and will travel with the first prompt.
 */
export type ForwardOutcome = 'forwarded' | 'draft' | 'not-mirror'

/**
 * What forwarding one agent-preset switch answered.
 *
 * Three states rather than a boolean because the three causes need three
 * sentences: `not-mirror` keeps the stock method, `switched` reports the id the
 * host committed (it may resolve an alias), and `refused` carries the host's own
 * reason — a Session that has already started cannot switch its preset, and that
 * is the remote registry's judgement of its own log rather than anything this
 * machine could infer from a replay.
 */
export type ForwardedPreset =
  | { readonly kind: 'not-mirror' }
  | { readonly kind: 'switched'; readonly preset: string }
  | { readonly kind: 'refused'; readonly message: string; readonly hostId: string }

/**
 * The permission choices a draft hands to the host when it materializes.
 *
 * `PendingBlankSession` satisfies this as it stands, because a blank draft keeps
 * both values on its record. The native-draft path assembles one instead: that
 * Session's own log already carries the events the stock picker appended, and the
 * draft is archived rather than reused, so the values have to be read out of it —
 * alongside the id of the *mirror* they are handed to, which is a different
 * Session from the draft.
 */
export interface DraftPermissionHandoff {
  /** Local Session that is now the mirror the values are forwarded for. */
  readonly localSessionId: string
  /** Preset the user picked, as the catalog spelled it. */
  readonly permissionPreset?: string
  /** Approval policy the user picked. */
  readonly approvalPolicy?: 'ask' | 'never'
}

/** What the mirror remembers about one mirrored Session, across restarts. */
export interface MirrorRecord {
  readonly hostId: string
  readonly remoteSessionId: string
  localSessionId: string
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
 * a step boundary — and each answers "not here". A queue this side wrote would be
 * indistinguishable from the remote's, and that is what would make an edit land in
 * a list the remote had never heard of.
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
   * The identity the prompt already had when it reached this side, forwarded to
   * the host that writes the durable message.
   *
   * A message carries it in `source.rpcId`, and the host records the id it is
   * given as that message's own `source.rpcId` — so the replayed `user/message`
   * comes back carrying the id that was forwarded, and that is what the echo is
   * recognised by. Absent for a message that never had one (an automatic turn, a
   * relay from another agent): nothing is waiting for those, and such an entry
   * can only be retired by a cancel or by the send's own failure.
   *
   * Pairing by *resemblance* — text, then an attachment signature, then a looser
   * attachment shape — is what a local copy would force, and each tier would be a
   * guess about what the remote is entitled to change (it re-encodes an image, it
   * sanitizes a name); a wrong guess claims another client's message. An id is not a
   * guess: either it is this prompt's or it is not.
   */
  rpcId?: string
  /**
   * The remote echo consumed this entry before `promptSession` answered.
   *
   * Both sides race: the pump is an independent async iterator, so the replayed
   * `user/message` can arrive while the send is still awaiting its RPC. The entry
   * is removed from the queue when that happens, so without this flag the sender
   * would conclude, from an array its entry has already left, that the user
   * cancelled.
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
  // --- Identity: what this runtime is for. ---
  readonly record: MirrorRecord
  readonly agent: MirrorAgent
  readonly session: Session

  // --- Following lifecycle: whether work is scheduled, streaming or settled. ---
  timer: NodeJS.Timeout | undefined
  stream: AbortController | undefined
  assistant: AbortController | undefined
  running: boolean
  stopped: boolean
  lastError: string | null
  waiters: Array<() => void>

  // --- Position and replay: the remote↔local numbering and its proof. ---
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
  /**
   * Historical remote ranges this mount proved by backfilling their events.
   *
   * `replayWindow` describes the contiguous tail a re-attach restored; a
   * compaction checkpoint whose span reaches before that tail used to be refused
   * even after its missing events had been fetched from the host's explicit page
   * route. Each entry is a remote range whose every event this mount has seen
   * (mapped, or filtered by design), so a replacement wholly inside one can be
   * placed without stretching `replayWindow` backwards.
   */
  backfilledSpans: { first: number; last: number }[]
  /**
   * The compaction transaction currently open in the local log, with the
   * coordinates its synthetic failure close must repeat when the remote
   * summary cannot be represented locally.
   */
  activeCompaction?: { compactionId: string; sourceCommandId?: string; turn: number | null }
  /**
   * Compaction transactions this mount closed with a synthetic error because
   * their summary could not be replayed; their remaining checkpoint/end events
   * must be skipped rather than closing the transaction twice.
   */
  suppressedCompactions?: Set<string>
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
  applyingRemote: boolean
  latestTurn: number
  awaitingTurn: number | null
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

  // --- Streaming assistant: frame-level state and its durable de-duplication. ---
  /**
   * Assistant end frames waiting for the local seq their remote seq maps to.
   *
   * An end frame carries the **remote** seq, and the mapping may not have reached
   * it yet, so it waits here until `#flushAssistantEnd` can translate it. Bounded
   * because it can only be emptied from there: a seq the mirror skips never
   * appears in `remoteToLocalSeq`, so its entry would otherwise live as long as
   * the mount — and a later re-adoption of that number would emit a stale end for
   * a turn that already finished.
   */
  pendingAssistantEnds: Map<number, RemoteAssistantFrame>
  assistantAttempt: { attemptId: string; revision: number; turn: number; step: number; index: number; ended: boolean; settled: boolean; emitted: boolean } | undefined
  durableAssistantSteps: Set<string>

  // --- Pending sends, the host's queue and the in-flight model pick. ---
  pendingUsers: PendingUser[]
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
  /**
   * The model pick this mirror is forwarding but has not seen replayed yet.
   *
   * The host owns the choice: it records it as a `model/selection` event in its
   * own log, and the replay is what makes it this mirror's answer too. Until that
   * echo arrives, though, the picker has to show the model the user just chose
   * rather than the one it is replacing, and a second pick of the same model must
   * not become a second round trip. Both questions are answered by this field
   * alone, and it is deliberately not a log entry: a local `model/selection` was
   * the second writer that made every later prompt re-impose a stale choice on
   * the remote.
   *
   * Cleared when the replayed echo lands, when the forward fails, and with the
   * runtime. Losing it costs one round trip, never a wrong transcript.
   */
  pendingSelection?: MirrorModelSelection

  // --- Card de-duplication across the local and remote answer paths. ---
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

  // --- Convergence and terminal states, plus once-per-runtime warnings. ---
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
 * One locally mirrored remote place.
 *
 * A record is one of two kinds. A `workspace` record mirrors a registration on
 * the host: it owns a local Workspace row that the sidebar lists and groups its
 * Sessions under. An `ungrouped` record is the local home of top-level Sessions
 * the host leaves outside every workspace: it owns no Workspace row, its
 * Sessions appear under DSH's Ungrouped bucket, and it only gives path
 * attribution a root for a Session whose host is already known.
 */
export interface WorkspaceRecord {
  readonly hostId: string
  /** The remote registration for a `workspace`; the host-chosen key for an `ungrouped` home. */
  readonly remoteWorkspaceId: string
  /** The host's own registration id; present only on a `workspace` record. */
  readonly registrationId?: string
  /** Whether this record is a sidebar Workspace or the home of ungrouped Sessions. */
  readonly kind: 'workspace' | 'ungrouped'
  /**
   * The registration whose Sessions this ungrouped home holds because the host
   * deleted it. A restore attaches them to that registration again; a home for
   * Sessions the host never attributed carries no such link.
   */
  fromWorkspaceId?: string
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
   * Only a title that actually changed on the host rewrites the local row. A
   * rename performed here sets it explicitly.
   */
  remoteTitle?: string
  readonly updatedAt: string
}

/** A locally-created blank Session whose remote counterpart is created on the first prompt. */
export interface PendingBlankSession {
  readonly hostId: string
  readonly localSessionId: string
  readonly localWorkspaceId: string
  readonly remoteWorkspaceId: string
  readonly remoteRoot: string
  readonly anchor: string
  readonly workspace: Workspace
  readonly session: Session
  agent: LazyRemoteMirrorAgent
  remoteSessionId?: string
  delegate?: RemoteMirrorAgent
  materializing?: Promise<RemoteMirrorAgent>
  /**
   * The permission preset the user picked on the draft.
   *
   * A draft has no remote Session to address, and its own log is not a place to
   * keep the choice: materialization reuses that log as the mirror's transcript,
   * so a `permission/preset` written here would replay into it as a remote fact
   * the host never recorded. The record carries the choice instead and
   * `#materializeBlankOnce` hands it over once, before the first prompt.
   */
  permissionPreset?: string
  /**
   * The approval policy the user picked on the draft, recorded for the same reason.
   *
   * `never` and `ask` are the two the Host's approval surface offers; the host is
   * told through its own route at materialization rather than through a local
   * `approval/policy`.
   */
  approvalPolicy?: 'ask' | 'never'
  /**
   * The model the user picked on the draft, recorded for the same reason.
   *
   * Read back by `selectionForBlank` while the Session is still a draft, and
   * forwarded — before the first prompt, never as a prompt field — once the
   * remote Session exists.
   */
  selection?: MirrorModelSelection
  /**
   * The user archived (or disposed) this draft while its first prompt was still
   * being materialized.
   *
   * Set before the entry leaves `#pendingBlanks`, and read after every await in
   * `#materializeBlankOnce`: the materialization holds this object by reference,
   * so the marker survives the map removal that `#abandonBlank` performs.
   */
  abandoned?: boolean
}

/** In-flight promotion state for a native draft, retained across a failed retry. */
export interface PromotionState {
  readonly hostId: string
  readonly remoteWorkspaceId: string
  remoteSessionId?: string
  mirrorLocalId?: string
  readonly sentMessageIds: Set<string>
  /**
   * The draft was archived (or the plugin released it) while its first prompt
   * was still being promoted.
   *
   * Set by `agent/disposed` and by {@link dispose}, and read after every await in
   * `#promoteNativeDraft`: the promotion holds this object by reference, so the
   * marker survives the map removal that both paths perform. Without it the
   * promotion carried on after the draft was gone and mounted a mirror — and a
   * remote Session — that nothing could ever show.
   */
  abandoned?: boolean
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
 * half of the cycle is now closed too.
 *
 * `PendingBlankSession` and `PromotionState` followed: the service declares them,
 * but they are records rather than state machine, and a caller that only wants to
 * know what a draft holds should not have to name the 7 000-line class. The one
 * edge left — `agents.ts` importing the service class for a constructor parameter —
 * is a real dependency rather than a misplaced declaration, and it is deliberately
 * not chased: `RemoteMirrorAgent` is constructed by the mirror and calls back into
 * it, so the class *is* its collaborator's type. Moving the class to break that
 * edge would move the state machine, which is the thing every earlier attempt at
 * splitting this module failed to do.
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
   * The staged attachment a `file` or `image` part names, as the local store
   * keys it.
   *
   * Named here rather than left to the index signature because it is the one
   * non-text field this route now *reads*: a `file` part's bytes live in the
   * local attachment store behind this reference, and forwarding them is what
   * replaced this route's old text-only refusal. An `image` part carries one
   * too: its bytes are read from the same store and the host normalizes them
   * through `attachments.admitPromptContent`.
   */
  readonly attachment?: unknown
  /** Optional display name a part carries beside its attachment. */
  readonly name?: string
  /**
   * Whatever else a content block carries (a media type, for instance). Only a
   * `file`'s attachment and a text part's `text` are forwarded; the rest is read
   * but never sent.
   */
  readonly [key: string]: unknown
}

/**
 * One continuation prompt a mirrored child receives, as DSH handed it over.
 *
 * Text is the child's message text; an image part names the local attachment
 * the composer staged, which `forwardSubagentPrompt` reads from the local store
 * and carries as encoded bytes. `requestId`, `delivery` and `clientTimeZone`
 * travel unchanged, so the host persists the identity the client minted and the
 * zone it sampled.
 */
export interface ForwardedSubagentPrompt {
  readonly requestId: string
  readonly delivery: 'queue' | 'steer'
  readonly content: readonly ForwardedSubagentPromptPart[]
  readonly clientTimeZone?: string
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
