/**
 * Native remote-session mirror.
 *
 * A remote DSH session is replayed into a local Session and registered with a
 * custom Agent. The existing local client therefore lists it beside local
 * workspaces and renders it with the ordinary Conversation UI, while prompts
 * and cancellation are routed back to the remote agent.
 *
 * This is a mirror, not a second agent loop: the local Session is a durable
 * projection of the remote log, and the remote DSH remains the execution owner.
 *
 * The class is long because these jobs share one state file and one view of the
 * host. In file order it covers: discovery and mounting (`#ensureWorkspace`,
 * `#ensureMirrorOnce`), attribution of a remote path to its host
 * (`hostForRemotePathOnBehalfOf`, `remoteContextForRemotePath`), the prompt /
 * question / approval bridge (`#sendPrompt`), event replay into the local log,
 * and workspace retirement (`remoteWorkspaceGone`, `#retireWorkspace`).
 * `syncHostNow` is the one entry point a client calls to walk a host now.
 *
 * The functions after the class are projections and prompt-matching helpers.
 * The boundary is mechanical: they never read this instance's maps, which is
 * why they take their input as arguments.
 *
 * @module dsh-waypoint/mirror
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget, type Scope } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceId, WorkspaceDomainState } from '@deepseek-ai/dsh-workspace'
import type {
  ApprovalOutcome,
  RemoteApprovalRequest,
  RemoteQuestionAnswerItem,
  RemoteQuestionOutcome,
  RemoteQuestionRequest,
  RemoteAssistantFrame,
  RemoteSessionEvent,
  RemoteSessionSummary,
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteJobFollowFrame,
  RemoteJobListFrame,
  SessionSnapshot,
  RemoteWorkspace,
  PromptContentPart,
  PromptDeliveryMode,
  PromptFilePart,
  StartSubagentRequest,
} from '@dsh-waypoint/protocol'
import { resolveDshHome, type ResolvedConfig } from '../config.ts'
import { LocalError, asLocalError } from '../errors.ts'
import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_FILE_MB } from '../limits.ts'
import { syncRemoteAttachment } from '../remote/attachments.ts'
import { outdatedAgent } from '../remote/namespace-policy.ts'
import { singleFlight } from './inflight.ts'
import { belowAnchor } from './anchor-path.ts'
import { isTestHidden, loadTestVisibility, type TestVisibility } from './test-visibility.ts'
import { abandonedTurnEnd } from './recovery.ts'
import type { HostView } from '../hosts/types.ts'
import type { HostNotice, MirrorWorkspaceState, SyncHostResult } from '../host-api/contract.ts'
import type { RemoteHostsService } from '../service.ts'
import { FALLBACK_MODEL, appendRemoteEvent, seedWindow,
  attachmentIdentity,
  attachmentShape,
  attachmentSignature,
  canonicalPath,
  declaresTimedQuestions,
  deliveredQueuedInput,
  type QueuedInputEvent,
  isCompactionCheckpoint,
  isLocalAbsolutePath,
  isMirrorNoise,
  isNoLocalAnswerer,
  isSelectionRejection,
  isSessionLike,
  isUserPromptMessage,
  key,
  latestRemoteSandboxMode,
  latestSelection,
  latestTitle,
  localPathReferences,
  localQuestionHeader,
  localSpan,
  messageData,
  messageIdentity,
  messageIdentityOf,
  modelOptions,
  noLocalAnswerer,
  promptParts,
  promptText,
  readAllBytes,
  rejectSelection,
  remapRemoteEvent,
  safe,
  selectionKey,
  selectionRejected,
  toSeedEvent,
  unplaceableCheckpoint,
} from './events.ts'


const MIRROR_VERSION = 1
/** How long a client's last visible-Session report keeps approvals eligible to dispatch. */
const VISIBLE_SESSION_TTL_MS = 5_000
/** How long a queued notice waits for a client to collect it. */
const NOTICE_TTL_MS = 60_000
/** Cap on queued notices, so a failing host cannot flood the next poll. */
const MAX_PENDING_NOTICES = 5
/**
 * How long the "archived on the host" notice stays quiet after one showing.
 *
 * The open heartbeat repeats every 500 ms, so the notice is keyed by Session and
 * shown once per window instead of on every claim. Long enough not to nag while a
 * user reads the conversation they just opened, short enough that reopening the
 * Session later says why a prompt is refused.
 */
const ARCHIVED_NOTICE_COOLDOWN_MS = 5 * 60_000
/**
 * How long the most recent sandbox-policy resolve may still answer for a spawn.
 *
 * Forge resolves a Session's policy and binds its Git runner in one synchronous
 * step, so a fresh value names the Session whose commands are about to run. An
 * older one names whoever resolved before it, which is a different Session's work.
 */
const LAST_RESOLVED_TTL_MS = 5_000
/**
 * Cap on remote paths remembered as "observed on this host".
 *
 * One panel refresh produces on the order of twenty and a Session sees a handful
 * of checkouts, so the cap guards against a runaway producer rather than a real
 * bound. The oldest entry goes first: it names the least recent work.
 */
const MINTED_PATH_LIMIT = 1024

/**
 * Event types whose payload can carry an attachment reference.
 *
 * The gate asks "can this event type carry a reference?", not "is it the one
 * type that happens to today". It was the latter, so a remote `read_image`
 * result — whose `tool/result` payload carries an `ImageAttachmentRef` — never
 * had its bytes fetched: the local tool card rendered from the reference, found
 * nothing in the local store, and stayed blank for the life of the Session.
 *
 * `assistant/message` is listed although nothing produces an assistant image
 * reference yet. The cost is one `Array.isArray` check per event; the
 * alternative is a third silent omission the next time an event type gains a
 * reference. The accessor table below is keyed by the same union, so a new
 * member cannot arrive without its content entry.
 */
const ATTACHMENT_BEARING_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result'])

/** The event types {@link ATTACHMENT_BEARING_EVENTS} names. */
type AttachmentBearingEvent = 'user/message' | 'assistant/message' | 'tool/result'

/**
 * Where each attachment-bearing event type keeps its content blocks.
 *
 * Reading the wrong field is indistinguishable from "this event has no
 * attachments", which is why this is a table rather than a guess: a
 * `user/message` *is* the message and keeps `content` on the payload, while an
 * `assistant/message` and a `tool/result` wrap theirs in `message.content`
 * (`SessionEventMap` in `@deepseek-ai/dsh-session`).
 */
const ATTACHMENT_CONTENT: Readonly<Record<AttachmentBearingEvent, (data: unknown) => unknown>> = {
  'user/message': data => eventRecord(data)?.content,
  'assistant/message': data => eventMessageContent(data),
  'tool/result': data => eventMessageContent(data),
}

/** One event payload as a plain record, or undefined when it is not one. */
function eventRecord(data: unknown): Record<string, unknown> | undefined {
  return typeof data === 'object' && data !== null && !Array.isArray(data)
    ? data as Record<string, unknown>
    : undefined
}

/** `data.message.content` of an event that wraps its blocks in a message. */
function eventMessageContent(data: unknown): unknown {
  const message = eventRecord(eventRecord(data)?.message)
  return message?.content
}

/**
 * The content blocks one event carries, when its type can carry a reference.
 *
 * Shared by the live and seed paths, and by every member of
 * {@link ATTACHMENT_BEARING_EVENTS}: a type whose payload does not look the way
 * the table expects answers `undefined`, which the caller treats as "nothing to
 * sync" rather than as an error. A shape disagreement must never cost an event
 * its projection.
 *
 * @param type - remote event type.
 * @param data - the event's payload.
 * @returns the blocks, or undefined when this event cannot carry one.
 */
function attachmentEventContent(type: string, data: unknown): readonly unknown[] | undefined {
  if (!ATTACHMENT_BEARING_EVENTS.has(type)) return undefined
  const read = ATTACHMENT_CONTENT[type as AttachmentBearingEvent]
  if (read === undefined) return undefined
  const content = read(data)
  return Array.isArray(content) ? content : undefined
}

interface MirrorRecord {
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
   * verifies it against both logs before using it ({@link #restoredMapping}).
   * Contiguous by construction; absent when the table had a hole.
   */
  replayWindow?: ReadonlyArray<readonly [remoteSeq: number, localSeq: number]>
  updatedAt: string
}

/** Local placement for one mirror; a subagent child shares its parent's anchor. */
interface MirrorTarget {
  /** Workspace row a top-level mirror attaches to; a subagent child stays unattached. */
  readonly workspace?: Workspace
  readonly anchor: string
}

interface WorkspaceRecord {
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

interface MirrorState {
  readonly version: number
  sessions: Record<string, MirrorRecord>
  workspaces: Record<string, WorkspaceRecord>
  /** Mirror keys hidden by the test-only manifest; used to restore on unhide. */
  testHidden: string[]
}

/**
 * What one reconciliation pass declined to mirror, and why.
 *
 * The periodic pass ignores it; a manual pass hands it to the Settings page so a
 * report of "0 added" can explain itself. Every field is a decision the user (or
 * the test manifest) already made, never an error.
 */
interface SyncPassStats {
  removedWorkspaces: number
  archivedSessions: number
  hiddenWorkspaces: number
}

/**
 * One thing the UI should tell the user, queued for the next client poll.
 *
 * These are memory-only and never persisted: a notice describes an action the
 * user just took, so replaying one after a restart would be confusing rather
 * than helpful. `kind` is a stable code, not prose — the client owns the
 * translation, exactly as `messages.ts` documents for host-side text.
 *
 * The shape itself is declared in `host-api/contract.ts`, which the browser
 * type graph also includes; re-exporting it keeps one definition instead of two
 * that could drift.
 */
export type MirrorNotice = HostNotice

/** A queued notice plus the moment it stops being worth showing. */
type QueuedNotice = MirrorNotice & { readonly expiresAt: number }

export interface PendingUser {
  readonly message: unknown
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
  localSeq: number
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

/**
 * Where one remote change summary lives, as the mirror knows it.
 *
 * Resolved by the mirror and handed to the prefetch hook. Passing this rather
 * than a local sequence is deliberate: `changesTurns` is written by the very
 * event append that the prefetch has to precede, so a lookup there always
 * missed when the fetch ran first.
 */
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
 * actions. Declared here — structurally, rather than imported from the Session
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
 * this bundle untyped JSON, and a caller that ignores the contract must reach the
 * refusal in {@link RemoteMirrorService.applyMirrorQueueMutation} rather than be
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
 * One open question card: the wait to abort, and the runtime its marker belongs on.
 *
 * The runtime travels with the controller because both callers that abort a card —
 * an `expired` frame and a `snapshot` that omits it — have to mark exactly that
 * card's runtime. Marking every runtime of the host instead left a tombstone on
 * Sessions that never had the card, and nothing ever removed those.
 */
interface QuestionWait {
  readonly controller: AbortController
  readonly runtime: MirrorRuntime
}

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
   */
  replayWindow?: { readonly first: number; readonly last: number }
  pendingAssistantEnds: Map<number, RemoteAssistantFrame>
  assistantAttempt: { attemptId: string; revision: number; turn: number; step: number; index: number; ended: boolean; settled: boolean; emitted: boolean } | undefined
  durableAssistantSteps: Set<string>
  latestTurn: number
  awaitingTurn: number | null
  awaitingStarted: boolean
  applyingRemote: boolean
  running: boolean
  stopped: boolean
  lastError: string | null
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
   * moment later reads — and `#onLocalSessionEvent` forwards every such append.
   * When the installer is about to forward the same selection itself, that flag
   * keeps the listener from sending it twice.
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
   * Set once the remote log is observed moving backwards.
   *
   * A remote that restarts can resume its sequence numbers from the start. That
   * is a different history under the same session id, so the mirror stops
   * following and says so instead of silently overwriting what the user already
   * read. Cleared only by re-mounting the mirror.
   */
  diverged: { readonly reason: string } | undefined
}

type ReasoningEffort = NonNullable<ModelSelection['reasoningEffort']>

/**
 * Model selection used only when neither the remote log nor this deployment
 * names one — an empty remote tail on a session that never ran a request.
 */

/**
 * Whether an Agent registration failed because that id is already taken.
 *
 * `AgentRegistry.enter` throws a plain `Error` carrying `agent "<id>" is already
 * registered`; DSH exposes no dedicated error class for it, so the message is the
 * only signal. The mirror needs the answer for one narrow case: its own stale
 * façade still occupying the id can be detached and the mount retried, while any
 * other collision must stay loud. A future message change degrades to "not a
 * duplicate", which keeps the old behaviour.
 */
function isAlreadyRegisteredError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('is already registered')
}

/**
 * A hole in the mirrored log, recorded as a local plugin record.
 *
 * `gap` — the remote log moved past a range the mirror never saw (a truncated
 * snapshot window, or a real jump). `event-skipped` — the remote sent an event
 * the local projection rejected. `diverged` — the remote's sequence numbers
 * moved backwards, so the log is a different history under the same id.
 * `record-behind` — the transcript already held remote events past `lastSeq`, so
 * the replay floor was moved past them instead of appending them again.
 */
export interface MirrorLogGap {
  readonly reason: 'gap' | 'event-skipped' | 'diverged' | 'record-behind'
  /** First remote seq the mirror does not have. */
  readonly fromSeq: number
  /** Last remote seq the mirror does not have; equal to `fromSeq` for one event. */
  readonly toSeq: number
  /** Remote event type, for `event-skipped`. */
  readonly eventType?: string
}

/** The plugin-record name carrying {@link MirrorLogGap}. */
const PLUGIN_RECORD = 'plugin:dsh-waypoint/log-gap' as const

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

/** Every plugin record this mirror writes is local-only, by definition. */
const PLUGIN_RECORD_PREFIX = 'plugin:dsh-waypoint/' as const

/**
 * Event types a mirrored Session's log can hold that the mirror appended itself.
 *
 * Used to read the transcript backwards: everything in this set can appear in a
 * local log without the remote having sent it, so its presence says nothing
 * about whether the record's `lastSeq` is up to date. Everything *outside* it
 * (an assistant message, a tool call, a goal change, a turn start) can only have
 * arrived from the remote, so finding one above `localSeqAtLastSeq` proves the
 * record under-reports where the mirror had got to.
 *
 * `user/message` and `turn/end` belong here because the mirror writes both: an
 * optimistic prompt appended before the remote echoes it, and the closed turn an
 * interrupted one leaves behind. Membership is deliberately generous — a false
 * member costs a missed detection, while a false non-member would stop the
 * mirror from replaying a legitimate history.
 */
const MIRROR_LOCAL_APPENDS: ReadonlySet<string> = new Set([
  'agent/inbox/spliced',
  'model/selection',
  'request/header',
  'turn/end',
  'user/message',
])

/**
 * How many remote seqs of the replay table a record keeps.
 *
 * Bounded by the same window a mount is served (`mirrorMaxEvents`), because that
 * is the only range a re-attach can be asked about: a snapshot never spans more,
 * so a longer table would describe events the restore has no way to verify.
 */
const MIRROR_REPLAY_WINDOW = 2_000

/**
 * Take the contiguous tail of a replay table, for storage.
 *
 * The table is keyed by remote seq and a gap means an event the mirror
 * deliberately skipped, so only the run ending at the newest entry is contiguous
 * enough to be trusted later. A record with a hole gets no window at all rather
 * than a window that would translate a spacing the remote does not have.
 *
 * @param mapping - the runtime's remote→local table.
 * @param limit - how many entries to keep at most.
 * @returns the pairs, oldest first, or undefined when there is nothing to keep.
 */
function replayWindowPairs(
  mapping: ReadonlyMap<number, number>,
  limit: number,
): Array<[number, number]> | undefined {
  if (mapping.size === 0) return undefined
  const entries = [...mapping.entries()].sort((left, right) => left[0] - right[0])
  const pairs: Array<[number, number]> = []
  let previousRemote: number | undefined
  for (let index = entries.length - 1; index >= 0 && pairs.length < limit; index -= 1) {
    const [remote, local] = entries[index]!
    if (previousRemote !== undefined && previousRemote - remote !== 1) break
    // A window is only meaningful while it is strictly increasing on both sides.
    const next = pairs[0]
    if (next !== undefined && next[1] <= local) break
    pairs.unshift([remote, local])
    previousRemote = remote
  }
  return pairs.length === 0 ? undefined : pairs
}

/** One routing miss: the operation, the path, and the base it did not map against. */
interface MirrorRoutingMiss {
  readonly operation: string
  readonly path: string
  readonly base: string
  /**
   * The host the caller had already pinned this base to, when it had one.
   *
   * `undefined` means the base could not be attributed at all — an ambiguous
   * remote path names no host — and then nothing is written to any Session.
   */
  readonly hostId?: string
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    /** Written by the mirror when a range of the remote log cannot be projected. */
    'plugin:dsh-waypoint/log-gap': MirrorLogGap
    /**
     * A path belonging to a mirrored workspace that was served by the local
     * service, which reads the empty anchor. This is the condition that hides
     * the Forge panel's changed-files card with no error anywhere.
     */
    'plugin:dsh-waypoint/routing-miss': MirrorRoutingMiss
  }
}

export interface MirrorModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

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

/** In-flight promotion state for a native draft, retained across a failed retry. */
interface PromotionState {
  readonly hostId: string
  readonly remoteWorkspaceId: string
  remoteSessionId?: string
  mirrorLocalId?: string
  readonly sentMessageIds: Set<string>
}

/** A locally-created blank Session whose remote counterpart is created on the first prompt. */
interface PendingBlankSession {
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
   * The user archived (or disposed) this draft while its first prompt was still
   * being materialized.
   *
   * Set before the entry leaves `#pendingBlanks`, and read after every await in
   * `#materializeBlankOnce`: the materialization holds this object by reference,
   * so the marker survives the map removal that `#abandonBlank` performs.
   */
  abandoned?: boolean
}

/** The two queues of one Session's pending input. */
interface MirrorQueues {
  readonly 'next-turn': readonly unknown[]
  readonly 'next-step': readonly unknown[]
}

/** One queue a splice can address. */
type MirrorQueueTarget = 'next-turn' | 'next-step'

/**
 * The queue surface one mirrored Agent exposes to the Host.
 *
 * The kebab-case and camelCase spellings are the same two lists:
 * `createMirrorInbox` answers `'next-turn'` and `nextTurn` with one list and
 * `'next-step'` and `nextStep` with the other. `locateQueuedItem` and
 * `remove`/`replace` read the camelCase names; `splice` addresses a list by the
 * kebab-case target DSH's queue API passes in. Reading either spelling shows
 * writes made through the other, so neither is a stale copy.
 *
 * The lists come from the Session's own `inbox` projection — the fold over the
 * persisted `agent/inbox/spliced` events, which is also what the client's queue
 * dock renders. A composition with no projection service (the test doubles)
 * falls back to arrays this inbox owns, exactly as it worked before
 * (`createMirrorInbox`). A private array used to be the only queue, and that
 * made the two disagree the moment the process changed: a row queued before a
 * restart stayed on screen while this side had forgotten it, so nothing could
 * edit, remove or send it. Reading the projection removes that second owner
 * wherever the Host provides one.
 */
interface MirrorInbox {
  readonly 'next-turn': readonly unknown[]
  readonly 'next-step': readonly unknown[]
  readonly nextTurn: readonly unknown[]
  readonly nextStep: readonly unknown[]
  readonly hasPending: boolean
  remove(id: unknown): boolean
  replace(id: unknown, message: unknown): boolean
  splice(target: string, start: number, deleteCount: number, inserted: unknown[]): unknown[]
  clear(): void
}

/**
 * Find one queued item the way the native command does: next-turn first, then
 * next-step.
 *
 * The target is returned with the message because `steer` is only legal on a
 * next-turn item, and the caller must name the list it is about to touch rather
 * than search a second time.
 *
 * @param inbox the mirror's queue.
 * @param itemId identity the caller named.
 * @returns the list it is in and the message itself, or undefined.
 */
function locateQueuedItem(
  inbox: MirrorInbox,
  itemId: unknown,
): { readonly target: 'next-turn' | 'next-step'; readonly message: unknown } | undefined {
  for (const target of ['next-turn', 'next-step'] as const) {
    const list = target === 'next-turn' ? inbox.nextTurn : inbox.nextStep
    const message = list.find(candidate => messageIdentity(candidate) === itemId)
    if (message !== undefined) return { target, message }
  }
  return undefined
}

/**
 * Build one queue refusal in the shape the Gateway's `RemoteError` has.
 *
 * Discrimination is structural — the marker plus a string `code` — never
 * `instanceof`; that is `dsh-typert-protocol`'s own contract (`remoteErrorOf`),
 * written so a bundle that does not share the Gateway's copy of the class can
 * still answer a typed failure. It cannot be imported here: the package is not a
 * dependency of this plugin, and pulling one in for four refusals would be a
 * runtime dependency the released bundle does not need.
 *
 * @param code stable failure code the client already branches on.
 * @param message human diagnostic carried across the wire.
 * @param details structured payload typed by the code.
 * @returns the error to throw.
 */
function queueMutationError(code: string, message: string, details: Record<string, unknown>): Error {
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    code,
    details,
    isDSHRemoteError: true as const,
  })
}

/**
 * The refusal for a queue change the Session log would not accept.
 *
 * The queue is durable only through the splice events, so a mutation whose event
 * was refused has not happened. Answering success anyway would leave the dock
 * showing a row the mirror no longer tracks, which is the failure this seam
 * exists to prevent; a LocalError-shaped refusal lets the client say so.
 *
 * @param itemId - the queued item the caller named.
 * @returns the error to throw.
 */
function queueRecordError(itemId: unknown): Error {
  return queueMutationError(
    'gateway/internal',
    `queued item ${String(itemId)} could not be updated because the Session log refused the change`,
    {},
  )
}

/**
 * The fork refusals whose code the browser branches on.
 *
 * `dsh-client-ui-workspace` reads them off `SessionForkError.rpcError.code`:
 * `migration-required` raises "open the source Session to finish migrating" with
 * that Session as an action, and `fork-unavailable` only reports the missing
 * completed turn. A third code, `session/not-found`, is carried too so a stale
 * mirror reports a stale Session rather than a generic failure.
 */
const FORK_REFUSAL_CODES = [
  'session/fork-unavailable',
  'session/migration-required',
  'session/not-found',
] as const

/** One code from {@link FORK_REFUSAL_CODES}. */
type ForkRefusalCode = (typeof FORK_REFUSAL_CODES)[number]

/**
 * The result of translating one projection boundary into the host's numbering.
 *
 * A discriminated union rather than a nullable number because "no boundary was
 * named" and "the boundary cannot be expressed" are different answers: the first
 * lets the host apply its own latest-completed-turn rule, the second must refuse
 * rather than cut somewhere else.
 */
type ForkBoundary =
  | { readonly kind: 'none' }
  | { readonly kind: 'seq'; readonly seq: number }
  | { readonly kind: 'refused'; readonly reason: string }

/** Whether one value is a fork code the browser knows how to present. */
function isForkRefusalCode(value: unknown): value is ForkRefusalCode {
  return typeof value === 'string' && (FORK_REFUSAL_CODES as readonly string[]).includes(value)
}

/**
 * The fork code a forwarded failure carries, wherever it was preserved.
 *
 * The host client turns a `RemoteProtocolError` into a `LocalError` whose
 * `details.remoteCode` names the wire code (`#remoteFailure`), while a caller that
 * bypasses that wrapper still holds the protocol error itself. Both shapes are read
 * here so the refusal cannot be lost to which layer answered.
 * @param error - whatever the forwarded call rejected with.
 * @returns the fork code, or undefined for a failure the browser has no branch for.
 */
function forkRefusalCodeOf(error: unknown): ForkRefusalCode | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const direct = (error as { code?: unknown }).code
  if (isForkRefusalCode(direct)) return direct
  const details = (error as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const remote = (details as { remoteCode?: unknown }).remoteCode
  return isForkRefusalCode(remote) ? remote : undefined
}

/**
 * Rebuild one forwarded fork refusal in the shape the Gateway preserves a code in.
 *
 * Discrimination is structural — `isDSHRemoteError` plus a string `code` — never
 * `instanceof`: `dsh-typert-protocol`'s own contract (`remoteErrorOf`) exists so a
 * bundle that does not share the Gateway's class copy can still answer a typed
 * failure, and this package deliberately carries no value dependency on it. The
 * host's own sentence travels as the message, because the browser renders the
 * local copy for these codes and the message is what reaches the log.
 *
 * @param error - the forwarded failure.
 * @param remoteSessionId - remote Session the fork addressed, for `details`.
 * @returns the error to throw, or undefined when the failure is not a fork refusal.
 */
function forkRefusalFor(error: unknown, remoteSessionId: string): Error | undefined {
  const code = forkRefusalCodeOf(error)
  if (code === undefined) return undefined
  const cause = (error as { cause?: unknown }).cause
  const message = cause instanceof Error && cause.message !== ''
    ? cause.message
    : error instanceof Error && error.message !== ''
      ? error.message
      : `session "${remoteSessionId}" could not be forked on its host`
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    code,
    details: { sessionId: remoteSessionId },
    isDSHRemoteError: true as const,
  })
}

/**
 * Move one mirror's queued messages onto another Agent's queue.
 *
 * A draft mirror and its materialized counterpart are different Agent objects with
 * separate `MirrorInbox` instances over the same Session, so a message queued
 * before the first prompt lives in the one the flush will never read. Moving the
 * items across — in order, oldest first, through the inbox API so the splice is
 * announced — is what keeps "edit a queued message" true across materialization.
 *
 * @param from - the draft Agent's inbox, drained.
 * @param to - the runtime Agent's inbox, which the flush reads.
 */
function migrateMirrorInbox(from: MirrorInbox, to: MirrorInbox): void {
  const nextTurn = [...from.nextTurn]
  const nextStep = [...from.nextStep]
  if (nextTurn.length === 0 && nextStep.length === 0) return
  from.clear()
  if (nextTurn.length > 0) to.splice('next-turn', to.nextTurn.length, 0, nextTurn)
  if (nextStep.length > 0) to.splice('next-step', to.nextStep.length, 0, nextStep)
}

/**
 * Build the queue surface for one mirrored Session.
 *
 * @param session - local Session the splices are recorded in.
 * @param readQueues - the Session's `inbox` projection, or undefined when this
 *   composition has none (test doubles). The arrays handed back are then the
 *   inbox's own, exactly as before the projection became the owner.
 */
function createMirrorInbox(session: Session, readQueues: () => MirrorQueues | undefined): MirrorInbox {
  const own: { 'next-turn': unknown[]; 'next-step': unknown[] } = { 'next-turn': [], 'next-step': [] }
  const queues = (): MirrorQueues => readQueues() ?? own
  /** Whether no projection answers for this Session, so this inbox owns the arrays. */
  const local = (): boolean => readQueues() === undefined
  const list = (target: MirrorQueueTarget): readonly unknown[] => queues()[target]
  const locate = (id: unknown): { target: MirrorQueueTarget; index: number } | undefined => {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = list(target).findIndex(message => messageIdentity(message) === id)
      if (index >= 0) return { target, index }
    }
    return undefined
  }
  /**
   * Record one splice in the Session log.
   *
   * The log is the queue when a projection answers: a removal this call cannot
   * persist must not be reported as done, or the dock would keep a row the
   * mirror no longer holds — the "bad queued message" this owner exists to
   * prevent.
   * @returns whether the event was accepted.
   */
  const record = (target: MirrorQueueTarget, start: number, inserted: unknown[], removedCount = 0): boolean => {
    try {
      ;(session as unknown as { append(type: string, data: unknown): unknown }).append('agent/inbox/spliced', {
        target,
        start,
        ...removedCount === 0 ? {} : { removedCount },
        inserted,
      })
      return true
    } catch {
      // The local Session may be disposing; leave the projection untouched.
      return false
    }
  }
  const inbox: MirrorInbox = {
    get 'next-turn'() { return list('next-turn') },
    get 'next-step'() { return list('next-step') },
    get nextTurn() { return list('next-turn') },
    get nextStep() { return list('next-step') },
    get hasPending() {
      const current = queues()
      return current['next-turn'].length > 0 || current['next-step'].length > 0
    },
    remove(id) {
      const found = locate(id)
      if (found === undefined) return false
      if (!record(found.target, found.index, [], 1)) return false
      if (local()) own[found.target].splice(found.index, 1)
      return true
    },
    replace(id, message) {
      const found = locate(id)
      if (found === undefined) return false
      if (!record(found.target, found.index, [message], 1)) return false
      if (local()) own[found.target].splice(found.index, 1, message)
      return true
    },
    splice(target, start, deleteCount, inserted) {
      const name: MirrorQueueTarget = target === 'next-turn' ? 'next-turn' : 'next-step'
      const removed = [...list(name).slice(start, start + deleteCount)]
      if (!record(name, start, inserted, removed.length)) return []
      if (local()) own[name].splice(start, deleteCount, ...inserted)
      return removed
    },
    clear() {
      // next-step first, so a cancellation that empties both leaves the same
      // order in the log as the order this method clears them.
      for (const target of ['next-step', 'next-turn'] as const) {
        const count = list(target).length
        if (count === 0) continue
        if (!record(target, 0, [], count)) continue
        if (local()) own[target].length = 0
      }
    },
  }
  return inbox
}

/** One custom Agent façade backed by the remote agent's session. */
class RemoteMirrorAgent implements MirrorAgent {
  readonly id: SessionId
  readonly session: Session
  readonly options: MirrorAgent['options']
  readonly scope: Scope
  readonly ctx: Context
  readonly inbox: MirrorInbox
  #runtime: MirrorRuntime
  #mirror: RemoteMirrorService

  constructor(mirror: RemoteMirrorService, runtime: MirrorRuntime, ctx: Context, options: MirrorAgent['options']) {
    this.#mirror = mirror
    this.#runtime = runtime
    this.id = runtime.session.id
    this.session = runtime.session
    this.scope = createScope(ctx, this)
    this.ctx = this.scope.ctx
    this.options = options
    this.inbox = createMirrorInbox(runtime.session, () => mirror.queuedInput(runtime.session))
  }

  /**
   * The model this Agent reports to *its own* Host, which is deliberately none.
   *
   * A mirrored Session executes on the remote Host: the route that actually
   * runs is the remote's, recorded in the remote log and forwarded by
   * `#sendPrompt` through `RemoteMirrorService.selectionFor`. Reporting a
   * remote route here made the local Host believe it owned that route, and the
   * local prompt admission asks `ctx.llm` about whatever this returns. For a
   * `direct`-mode host that provider exists only on the remote, so resolution
   * threw `LlmError NO_ADAPTER`; prompt admission wraps an unrecognized throw as
   * `session/agent-busy`, which is why an ordinary text prompt worked while any
   * image prompt was rejected as "agent busy".
   *
   * `undefined` is the contract's honest answer — "this Agent expresses no local
   * route" — and every local consumer already guards for it (prompt admission
   * checks `current !== undefined` before resolving). Nothing is lost: the
   * selector reads `modelDirectories` (fed by the remote catalog), and the
   * forward path reads `selectionFor` directly, so neither consults this.
   */
  readonly model = {
    current: (): MirrorModelSelection | undefined => undefined,
    // Record choices in the mirror log so the existing bridge forwards them to the remote.
    select: (selection: MirrorModelSelection): void => {
      // An explicit choice supersedes an earlier rejection: the user may have
      // just installed that model on the remote, so retry the selection once
      // instead of silently ignoring their intent forever.
      this.#mirror.forgetRejectedSelection(this.#runtime, selection)
      const previous = this.#mirror.selectionFor(this.#runtime, false)
      if (previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return
      this.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
    },
  }

  get status(): 'idle' | 'running' {
    return this.#runtime.running ? 'running' : 'idle'
  }

  cancel(): void {
    this.inbox.clear()
    this.#mirror.cancel(this.#runtime)
  }

  whenIdle(): Promise<void> {
    if (!this.#runtime.running) return Promise.resolve()
    return new Promise(resolve => { this.#runtime.waiters.push(resolve) })
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return task(new AbortController().signal)
  }

  send(message: unknown, _target?: unknown, wakeup = false): void {
    if (wakeup || this.#runtime.running) this.followup(message)
    else this.#mirror.prompt(this.#runtime, message, 'queue')
  }

  followup(message: unknown): void {
    if (this.#runtime.running) {
      this.inbox.splice('next-turn', this.inbox.nextTurn.length, 0, [message])
      return
    }
    this.#mirror.prompt(this.#runtime, message, 'queue')
  }

  steer(message: unknown): void {
    this.#mirror.prompt(this.#runtime, message, 'steer')
  }

  inject(): void {
    // Remote context injection is not part of the mirror protocol yet.
  }
}

/**
 * The error an abandoned draft's materialization reports.
 *
 * Deliberately not a `LocalError`: nobody is waiting for that prompt any more,
 * and the lazy Agent suppresses the failure notice on this path, so the error is
 * only a control-flow signal for `#deliver`.
 * @returns the marker error.
 */
function blankAbandonedError(): Error {
  return new Error('the draft was archived before its first prompt could be sent')
}

/**
 * Whether a draft was abandoned while its first prompt was materializing.
 *
 * A function rather than an inline comparison so the type checker does not keep
 * the answer from the previous check: the flag is written by `archiveRemoteFor`
 * while this materialization is suspended at an `await`, which no control-flow
 * analysis can see.
 * @param pending - the draft being materialized.
 * @returns whether it has been abandoned.
 */
function isAbandonedBlank(pending: PendingBlankSession): boolean {
  return pending.abandoned === true
}

/** A blank local Agent that creates its remote Session on the first prompt. */
class LazyRemoteMirrorAgent implements MirrorAgent {
  readonly id: SessionId
  readonly session: Session
  readonly options: MirrorModelSelection
  readonly scope: Scope
  readonly ctx: Context
  readonly inbox: MirrorInbox
  #mirror: RemoteMirrorService
  #pending: PendingBlankSession
  #delegate: RemoteMirrorAgent | undefined
  #materializing: Promise<RemoteMirrorAgent> | undefined

  constructor(mirror: RemoteMirrorService, pending: PendingBlankSession, ctx: Context, options: MirrorModelSelection) {
    this.#mirror = mirror
    this.#pending = pending
    this.id = pending.session.id
    this.session = pending.session
    this.options = options
    this.scope = createScope(ctx, this)
    this.ctx = this.scope.ctx
    this.inbox = createMirrorInbox(pending.session, () => mirror.queuedInput(pending.session))
    this.#delegate = pending.delegate
  }

  /**
   * No local route, for the same reason {@link RemoteMirrorAgent.model} has
   * none: this Agent's Session runs on the remote Host, so the local admission
   * must not try to resolve its model. The recorded choice still forwards —
   * `#sendPrompt` reads it from the mirror record, not from here.
   */
  readonly model = {
    current: (): MirrorModelSelection | undefined => undefined,
    /** The preset is selected by the native blank-session surface, not here. */
    select: (selection: MirrorModelSelection): void => {
      const previous = this.#mirror.selectionForBlank(this.session)
      if (previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return
      this.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
    },
  }

  get status(): 'idle' | 'running' {
    return this.#delegate?.status ?? 'idle'
  }

  cancel(): void {
    if (this.#delegate !== undefined) {
      this.#delegate.cancel()
      return
    }
    this.inbox.clear()
  }

  whenIdle(): Promise<void> {
    return this.#delegate?.whenIdle() ?? Promise.resolve()
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#delegate !== undefined) return this.#delegate.runMaintenance(task)
    return task(new AbortController().signal)
  }

  send(message: unknown, target?: unknown, wakeup = false): void {
    void this.#deliver('send', message, target, wakeup).catch(error => {
      this.#reportBlank(error)
    })
  }

  followup(message: unknown): void {
    void this.#deliver('followup', message).catch(error => {
      this.#reportBlank(error)
    })
  }

  steer(message: unknown): void {
    void this.#deliver('steer', message).catch(error => {
      this.#reportBlank(error)
    })
  }

  /**
   * Report a failed materialization, unless the draft was abandoned on purpose.
   *
   * The user archived the Session, so the prompt behind this call went with it;
   * a failure toast would describe work nobody is waiting for.
   * @param error - the materialization failure.
   */
  #reportBlank(error: unknown): void {
    if (this.#pending.abandoned === true) return
    this.#mirror.reportBlankFailure(this, error)
  }

  inject(): void {}

  async #deliver(kind: 'send' | 'followup' | 'steer', message: unknown, target?: unknown, wakeup = false): Promise<void> {
    const delegate = await this.#ensure()
    if (kind === 'send') delegate.send(message, target, wakeup)
    else if (kind === 'followup') delegate.followup(message)
    else delegate.steer(message)
  }

  async #ensure(): Promise<RemoteMirrorAgent> {
    if (this.#delegate !== undefined) return this.#delegate
    if (this.#materializing !== undefined) return this.#materializing
    const operation = this.#mirror.materializeBlank(this.#pending)
    this.#materializing = operation
    try {
      const delegate = await operation
      this.#delegate = delegate
      this.#pending.delegate = delegate
      return delegate
    } finally {
      if (this.#materializing === operation) this.#materializing = undefined
    }
  }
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
  /** The child's Session id on that host, which `dispose` cancels. */
  readonly remoteSessionId: string
  /** The child's mirrored Session id here, which the caller opens. */
  readonly localSessionId: string
  /** Model-facing name the host assigned. */
  readonly name: string
}

/** Why one forwarded child's run ended, in DSH's own vocabulary. */
export type ForwardedSubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'

/** What DSH's activation result carries, as far as this side can reproduce it. */
export interface ForwardedSubagentResult {
  /** The child's final assistant content; empty when it said nothing. */
  readonly output: readonly unknown[]
  readonly stopReason: ForwardedSubagentStopReason
}

/**
 * The text half of one activation prompt, or a refusal.
 *
 * A mirrored child runs on the host, and a host prompt carries attachments
 * through an upload admission step this route does not have. Refusing here is
 * better than letting DSH drop the bytes: the caller still knows what it sent,
 * and the message says which kind of prompt is unsupported.
 */
function subagentPromptParts(
  prompt: readonly ForwardedSubagentPromptPart[],
): readonly StartSubagentRequest['prompt'][number][] {
  const parts: StartSubagentRequest['prompt'][number][] = []
  for (const part of prompt) {
    if (part.type !== 'text' || typeof part.text !== 'string') {
      throw new LocalError(
        'mirror/unsupported',
        'subagent start: a mirrored Session can forward a text prompt only; attachments have no admission path on the host',
        { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
      )
    }
    parts.push({ type: 'text', text: part.text })
  }
  return parts
}

/**
 * Translate a host's start refusal into something a caller can act on.
 *
 * A backend the host never composed is the failure users will actually meet, and
 * its own sentence ("compares no subagent backend named …") is the whole answer,
 * so it replaces the generic agent-error wrapper. An incapable host is the
 * reinstall case every other forwarded route already reports. Everything else —
 * a refused start, a directory this host does not have — keeps the host's code
 * and message, which the panel already knows how to show.
 */
function translatedSubagentStartFailure(
  error: unknown,
  hostId: string,
  localSessionId: string,
  provider: string,
): unknown {
  const code = (error as { details?: { remoteCode?: unknown } }).details?.remoteCode
  if (code === 'subagent/unknown-provider') {
    return new LocalError(
      'mirror/unsupported',
      `subagent start: ${hostId} composes no subagent backend named "${provider}", so no child was started; `
        + 'that host\'s profile mounts a different set of backends',
      { retryable: false, ui: { key: 'error.mirrorUnsupported' }, details: { localSessionId, hostId, provider } },
    )
  }
  if (code === 'subagent/unsupported') return outdatedAgent('subagent start', hostId, localSessionId)
  return asLocalError(error)
}

/**
 * Fold one mirrored child's log into the result DSH's activation reports.
 *
 * The last `turn/end` says whether the child finished and why; the last
 * `assistant/message` is what it said. Nothing is synthesized: a child that
 * produced no text reports an empty output rather than an apology it never wrote.
 *
 * @param events - the child's mirrored events, in order.
 * @returns the result, or undefined while no turn has ended yet.
 */
function forwardedResultFrom(events: readonly SessionEvent[]): ForwardedSubagentResult | undefined {
  let end: SessionEvent | undefined
  let said: unknown
  for (const event of events) {
    if (event.type === 'turn/end') end = event
    else if (event.type === 'assistant/message') said = eventMessageContent(event.data)
  }
  if (end === undefined) return undefined
  return {
    output: Array.isArray(said) ? said : [],
    stopReason: forwardedStopReason((end.data as { readonly reason?: unknown }).reason),
  }
}

/**
 * Translate a remote `turn/end` reason into DSH's stop vocabulary.
 *
 * An unknown kind is `error` rather than `completed`: reporting success for a
 * reason this side cannot read would tell a caller its child finished when the
 * host said something else entirely.
 */
function forwardedStopReason(reason: unknown): ForwardedSubagentStopReason {
  const kind = eventRecord(reason)?.kind
  if (kind === 'completed') return 'completed'
  if (kind === 'aborted' || kind === 'cancelled') return 'aborted'
  if (kind === 'max-tokens') return 'max-tokens'
  if (kind === 'refusal') return 'refusal'
  return 'error'
}

/** Mirror remote sessions into local Sessions and custom Agents. */
export class RemoteMirrorService {
  get #sessions(): Context['sessions'] {
    const value = this.#ctx.get('sessions')
    if (value === undefined) throw new Error('dsh-waypoint: sessions service is unavailable')
    return value
  }

  get #workspaceRegistry(): Context['workspaceRegistry'] {
    const value = this.#ctx.get('workspaceRegistry')
    if (value === undefined) throw new Error('dsh-waypoint: workspaceRegistry service is unavailable')
    return value
  }

  get #agents(): Context['agents'] {
    const value = this.#ctx.get('agents')
    if (value === undefined) throw new Error('dsh-waypoint: agents service is unavailable')
    return value
  }

  #ctx: Context
  #hosts: RemoteHostsService
  #config: ResolvedConfig
  #state: MirrorState = { version: MIRROR_VERSION, sessions: {}, workspaces: {}, testHidden: [] }
  #testVisibility: TestVisibility = { hiddenPaths: [], hiddenWorkspaceIds: [] }
  #runtimes = new Map<string, MirrorRuntime>()
  /**
   * Fetches one turn's change summary from the remote before the announcing
   * event is appended.
   *
   * The native change card reads `workspaceChanges.summary(sessionId, seq)`
   * synchronously, and for a mirrored Session that record lives on the remote.
   * Populating the cache BEFORE the append is what makes the read total: once a
   * client can see the event, its summary is already there.
   */
  #changesPrefetch: ((sessionId: string, target: RemoteChangeTarget) => Promise<void>) | undefined
  #pendingApprovals = new Map<string, RemoteApprovalRequest[]>()
  #approvingApprovals = new Set<string>()
  /**
   * The local Sessions a client reported showing, with the time of the report.
   *
   * Diagnostic only: it no longer decides whether a human-interaction request is
   * dispatched, because a card belongs to its Session whether or not that Session
   * is on screen (see `#dispatchQuestion`). It stays so the bridge can say which
   * Session a parked-looking request belonged to.
   */
  #visibleSessions = new Map<string, number>()
  #registrations = new Map<string, () => Promise<void>>()
  #approvalStreams = new Map<string, AbortController>()
  /**
   * Questions waiting for their mirror runtime to mount, keyed by host and remote
   * Session.
   *
   * The counterpart of {@link #pendingApprovals}: without a runtime there is no
   * local Session to publish a card against, so the request waits for the mount
   * (which flushes it) and for nothing else.
   */
  #pendingQuestions = new Map<string, RemoteQuestionRequest[]>()
  /** Question ids currently being dispatched, so a replayed id cannot double-dispatch. */
  #answeringQuestions = new Set<string>()
  /**
   * The local wait each in-flight question is holding, keyed by host and remote
   * question id.
   *
   * Kept so an expiry frame can abort exactly the card whose window closed. The
   * wait is otherwise unreachable: `#dispatchQuestion` blocks on it, and nothing
   * else knows which question a given card belongs to.
   *
   * The host is part of the key because a question id belongs to the *remote*
   * that minted it, not to this process. Keyed on the id alone, an expiry reported
   * by one host aborted another host's card for the same id, and that abort path
   * reports `cancelled` unless its own runtime carries a tombstone — so a question
   * still pending on the second host was answered with "the user did not answer".
   * The queue next door is already keyed by host and Session; this table has to be
   * at least as narrow.
   */
  #questionWaits = new Map<string, Map<string, QuestionWait>>()
  #questionStreams = new Map<string, AbortController>()
  #mirrorsInFlight = new Map<string, Promise<MirrorRecord | undefined>>()
  #pendingBlanks = new Map<string, PendingBlankSession>()
  /**
   * Session ids whose archive in flight is the plugin's own cleanup.
   *
   * Holds ids only for the duration of {@link #archive}. The host-side archive
   * interposer reads it synchronously to keep internal cleanup from reaching
   * the remote host, which no option on the registry call can express.
   */
  #localOnlyArchives = new Set<string>()
  /**
   * Session ids whose unarchive in flight is the plugin's own bookkeeping.
   *
   * The counterpart of {@link #localOnlyArchives}. Workspace restore runs an
   * unarchive for every mirror in the re-added workspace; that is local
   * reconciliation, not a user restoring one conversation, so it must not be
   * forwarded to the remote host either.
   */
  #localOnlyUnarchives = new Set<string>()
  /**
   * Retirement work in flight, keyed by host and anchor.
   *
   * A workspace can be removed and re-added faster than the removal's archive
   * loop finishes. Without this, the unarchive from the restore lands first and
   * the removal's archive overwrites it, so the re-added mirrors stay archived
   * and never remount. The restore awaits the matching entry instead.
   */
  #retirements = new Map<string, Promise<void>>()
  #openSessions: Array<{ localSessionId: string; sourceSessionId?: string; expiresAt: number }> = []
  #promotions = new Map<string, PromotionState>()
  /**
   * Notices waiting for a client poll.
   *
   * The archive path is fail-open: a local archive stands even when the remote
   * one fails, and nothing retries it. Without this the user would never learn
   * that the remote Session is still live, so the failure is queued for the next
   * `host/session/open/claim` heartbeat instead of only being logged.
   */
  #notices: QueuedNotice[] = []
  /**
   * When each mirrored Session last showed its "archived on the host" notice.
   *
   * Memory-only: the cooldown only has to survive while the user is looking at
   * the conversation, and recomputing after a restart is harmless.
   */
  #archivedNotices = new Map<string, number>()
  #blankInFlight = new Map<string, Promise<{ localSessionId: string }>>()
  /**
   * Tail of the reconciliation chain.
   *
   * Passes are serialized rather than refused. The periodic tick used to drop a
   * pass that collided with a running one, which was right for a timer and wrong
   * for a person: a manual sync pressed while the timer was busy would have
   * answered "done" without running anything.
   */
  #syncChain: Promise<unknown> = Promise.resolve()
  /** A pass is queued but has not started, so another tick would be redundant. */
  #syncQueued = false
  #saveQueue: Promise<void> = Promise.resolve()
  #timer: NodeJS.Timeout | undefined
  #workspaceOff: Array<() => void> = []
  #internalWorkspaceDeletes = new Set<string>()
  #pendingWorkspaceDeletion: string | undefined
  #selectionOff: (() => void) | undefined
  #disposed = false

  // Fields that used to sit between methods: a reader looking for the class's
  // state had to scroll past a whole method to find the next field.
  /** Misses already recorded, so a polling panel cannot repeat them. */
  readonly #routingMisses = new Set<string>()
  /**
   * Activation results still waiting for their child's turn to end.
   *
   * Kept beside the mirror's other per-Session bookkeeping because the child is a
   * local Session like any other: its `turn/end` is the only settlement signal
   * available on this side, and a dispose has to be able to settle a promise that
   * will never receive one.
   */
  readonly #forwardedResults = new Map<string, {
    settle: (result: ForwardedSubagentResult) => void
    off: () => void
  }>()
  /** Remote paths observed in a host's world, oldest first, keyed by spelling. */
  readonly #mintedPaths = new Map<string, string>()
  /** Session id to host, learned from each mirror Session's anchor. */
  readonly #sessionHosts = new Map<string, string>()
  /**
   * The failure each host's question stream last reported.
   *
   * Only the message that was logged lives here, so a repeating failure stays at
   * debug level until the stream delivers a frame or reports something else.
   */
  readonly #questionStreamWarnings = new Map<string, string>()

  constructor(ctx: Context, hosts: RemoteHostsService, config: ResolvedConfig) {
    this.#ctx = ctx
    this.#hosts = hosts
    this.#config = config
  }

  /** Load mappings and begin periodic discovery. */
  async start(): Promise<void> {
    const loaded = this.#load()
    this.#workspaceOff.push(this.#ctx.on('domain/changed', change => {
      if (change.domain !== 'workspace') return
      if (change.table === '' && change.operation === 'put') {
        const pending = (change.value as { pendingMutation?: { operation?: string; workspaceId?: string } }).pendingMutation
        this.#pendingWorkspaceDeletion = pending?.operation === 'delete' ? pending.workspaceId : undefined
        return
      }
      if (change.table !== 'workspaces' || change.operation !== 'deleted') return
      if (this.#internalWorkspaceDeletes.has(change.key)) return
      for (const record of Object.values(this.#state.workspaces)) {
        if (record.localWorkspaceId !== change.key) continue
        void this.#retireWorkspace(record).catch(error => {
          this.#ctx.logger.warn('dsh-waypoint: could not persist workspace removal: %s', String(error))
        })
      }
    }))
    // The registry can already be midway through a delete when this plugin
    // starts. Its durable pending marker distinguishes that transient cache
    // miss from a workspace removed while the plugin was stopped.
    const workspaceState = this.#ctx.get('storageDomain')?.get('workspace')?.global.get() as WorkspaceDomainState | undefined
    const pending = workspaceState?.pendingMutation
    this.#pendingWorkspaceDeletion = pending?.operation === 'delete' ? pending.workspaceId : undefined
    this.#workspaceOff.push(this.#ctx.on('dsh-waypoint/workspace-added', (hostId, workspace) =>
      this.#restoreWorkspace(hostId, workspace)))
    const offCreated = this.#ctx.on('agent/created' as never, (async ({ agent }: {
      agent: { id: SessionId; session: Session; ctx: Context }
    }) => {
      // A resume must wait for persisted ownership before native queued work can be released.
      await loaded
      const mirrored = Object.values(this.#state.sessions).some(record => record.localSessionId === agent.id)
      const pendingBlank = this.#pendingBlanks.has(agent.id)
      if ((mirrored || pendingBlank) && !(agent instanceof RemoteMirrorAgent) && !(agent instanceof LazyRemoteMirrorAgent)) {
        throw new Error('Remote mirror is reconnecting; wait for the remote host before reopening this session.')
      }
    }) as never, { global: true, prepend: true } as never)
    const offDisposed = this.#ctx.on('agent/disposed' as never, ((agent: { id: SessionId }) => {
      const abandoned = this.#promotions.get(String(agent.id))
      this.#promotions.delete(String(agent.id))
      if (abandoned !== undefined) void this.#archiveAbandonedPromotion(abandoned)
      if (this.#disposed || !this.#pendingBlanks.has(String(agent.id))) return
      const pending = this.#pendingBlanks.get(String(agent.id))
      const hasMirror = pending !== undefined
        && (this.#runtimes.has(pending.localSessionId) || this.#registrations.has(pending.localSessionId))
      // A disposed draft must not materialize either: the same marker the archive
      // path sets stops an in-flight `createSession` from forwarding a prompt the
      // user can no longer see.
      if (pending !== undefined) pending.abandoned = true
      this.#pendingBlanks.delete(String(agent.id))
      this.#registrations.delete(String(agent.id))
      if (pending?.remoteSessionId !== undefined && !hasMirror) {
        void this.#archiveRemoteSession(pending.hostId, pending.remoteSessionId)
      }
    }) as never, { global: true } as never)
    const offPreStep = this.#ctx.root.on('agent/pre-step' as never, (async (payload: {
      agent: { id: SessionId; session: Session }
      messages: unknown[]
      turn: number
      step: number
      signal: AbortSignal
    }, next: () => Promise<{ kind: string }>) => {
      const agent = payload.agent
      if (agent instanceof RemoteMirrorAgent || agent instanceof LazyRemoteMirrorAgent) return next()
      if (agent.session.header.parentSession !== undefined) return next()
      const retry = this.#promotions.has(String(agent.id))
      if (!retry && (payload.turn !== 1 || payload.step !== 1)) return next()
      const userMessages = payload.messages.filter(isUserPromptMessage)
      if (userMessages.length === 0) {
        if (retry) throw new Error('remote promotion retry has no user prompt')
        return next()
      }
      try {
        await loaded
        const target = this.#mirroredWorkspaceFor(agent.session)
        if (target === undefined) {
          if (retry) throw new Error('remote promotion target disappeared')
          return next()
        }
        await this.#promoteNativeDraft(agent, userMessages, target)
        return { kind: 'reject' }
      } catch (error) {
        this.#ctx.logger.warn('dsh-waypoint: could not promote native draft %s: %s', agent.id, String(error))
        throw error
      }
    }) as never)
    const offSelection = this.#ctx.on('session/event' as never, ((session: Session, event: SessionEvent) => {
      this.#onLocalSessionEvent(session, event)
    }) as never, { global: true } as never)
    this.#selectionOff = () => { offSelection(); offCreated(); offDisposed(); offPreStep() }
    await loaded
    if (this.#disposed) return
    await this.#archiveRemovedSessions()
    if (!this.#config.mirrorSessions) return
    // Catalog reconciliation is much less urgent than event delivery.
    this.#timer = setInterval(() => { void this.sync() }, Math.max(5_000, this.#config.mirrorPollMs * 4))
    await this.sync()
  }

  /** Stop mirrors and timers. */
  async dispose(): Promise<void> {
    this.#disposed = true
    if (this.#timer !== undefined) clearInterval(this.#timer)
    for (const off of this.#workspaceOff.splice(0)) off()
    this.#selectionOff?.()
    this.#selectionOff = undefined
    this.#openSessions = []
    this.#archivedNotices.clear()
    const unfinishedPromotions = [...this.#promotions.entries()]
    this.#promotions.clear()
    for (const [sessionId, promotion] of unfinishedPromotions) {
      await this.#archive(sessionId as SessionId)
      await this.#archiveAbandonedPromotion(promotion)
    }
    for (const runtime of this.#runtimes.values()) {
      runtime.stopped = true
      if (runtime.timer !== undefined) clearTimeout(runtime.timer)
      runtime.stream?.abort()
      runtime.assistant?.abort()
    }
    for (const dispose of this.#registrations.values()) await dispose()
    this.#registrations.clear()
    for (const controller of this.#approvalStreams.values()) controller.abort()
    this.#approvalStreams.clear()
    for (const controller of this.#questionStreams.values()) controller.abort()
    this.#questionStreams.clear()
    this.#runtimes.clear()
    const pendingBlanks = [...this.#pendingBlanks.values()]
    this.#pendingBlanks.clear()
    for (const pending of pendingBlanks) {
      await this.#archive(pending.localSessionId as SessionId)
      if (pending.remoteSessionId !== undefined
        && !this.#runtimes.has(pending.localSessionId)
        && !this.#registrations.has(pending.localSessionId)) {
        await this.#archiveRemoteSession(pending.hostId, pending.remoteSessionId)
      }
    }
    await this.#save()
  }

  /** Reconcile connected hosts with the local workspace/session catalog. */
  async sync(): Promise<void> {
    if (this.#disposed) return
    // A pass that is queued but not started makes another tick redundant. A pass
    // that is already running is *not* a reason to drop this one: the caller
    // may be `start()` waiting for the first reconciliation.
    if (this.#syncQueued) return
    this.#syncQueued = true
    await this.#enqueueSync(async () => {
      this.#syncQueued = false
      await this.#syncAllHosts()
    })
  }

  /**
   * Reconcile one host immediately, on request.
   *
   * Shares the chain with the periodic pass, so it never interleaves with one —
   * the workspace and Session creation below is check-then-act across several
   * awaits, and two passes racing would each build their own local row. Counts are
   * taken before and after *this* pass, which is what makes "added 0" trustworthy.
   * @param hostId - host to reconcile; it must be connected.
   * @returns what the local projection holds now, and what this pass changed.
   * @throws when the host is unknown, disconnected, or mirroring is switched off.
   */
  async syncHostNow(hostId: string): Promise<SyncHostResult> {
    if (this.#disposed) throw new LocalError('agent/unavailable', 'the mirror service is disposed')
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined) throw new LocalError('host/not-found', 'unknown host', { details: { hostId } })
    if (host.phase !== 'connected') {
      throw new LocalError('host/not-connected', 'the host is not connected', {
        retryable: false,
        ui: { key: 'error.hostNotConnected' },
      })
    }
    if (!this.#config.mirrorSessions) {
      throw new LocalError('request/invalid', 'mirroring is disabled in this profile', {
        retryable: false,
        ui: { key: 'error.mirrorDisabled' },
      })
    }
    const before = this.#mirrorCounts(hostId)
    const skipped: SyncPassStats = { removedWorkspaces: 0, archivedSessions: 0, hiddenWorkspaces: 0 }
    await this.#enqueueSync(async () => {
      // Read again inside the chain: the host may have dropped since the click.
      const current = this.#hosts.list().find(item => item.id === hostId)
      if (current === undefined || current.phase !== 'connected') {
        throw new LocalError('host/not-connected', 'the host is not connected', {
          retryable: false,
          ui: { key: 'error.hostNotConnected' },
        })
      }
      this.#testVisibility = await loadTestVisibility(this.#config.stateDir)
      await this.#syncHost(current, skipped)
    })
    const after = this.#mirrorCounts(hostId)
    return {
      workspaces: after.workspaces,
      addedWorkspaces: after.workspaces - before.workspaces,
      sessions: after.sessions,
      addedSessions: after.sessions - before.sessions,
      skipped: { ...skipped },
    }
  }

  /** Queue one reconciliation task behind whatever is already running. */
  #enqueueSync<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#syncChain.then(task, task)
    this.#syncChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** One pass over every connected host. */
  async #syncAllHosts(): Promise<void> {
    if (this.#disposed) return
    this.#testVisibility = await loadTestVisibility(this.#config.stateDir)
    for (const host of this.#hosts.list()) {
      if (host.phase !== 'connected') continue
      try {
        await this.#syncHost(host)
      } catch (error) {
        this.#ctx.logger.warn('dsh-waypoint: mirror sync for %s failed: %s', host.id, String(error))
      }
    }
    await this.#pruneDetachedSessions()
  }

  /**
   * How much of one host this machine currently shows.
   *
   * Only rows the sidebar can actually draw: an active workspace mirror whose
   * local row still exists, and a top-level Session mirror the local store still
   * holds. Counting records alone would let a stale entry make a pass look like it
   * added something it did not.
   */
  #mirrorCounts(hostId: string): { workspaces: number; sessions: number } {
    let workspaces = 0
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.hostId !== hostId || record.removed === true || record.localWorkspaceId === undefined) continue
      if (this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) === undefined) continue
      workspaces += 1
    }
    let sessions = 0
    for (const record of Object.values(this.#state.sessions)) {
      if (record.hostId !== hostId || record.parentSessionId !== undefined) continue
      if (this.#sessions.get(record.localSessionId as SessionId) === undefined) continue
      sessions += 1
    }
    return { workspaces, sessions }
  }

  /**
   * Drop mirror records whose local Session no longer exists.
   *
   * A record survives the local Session it points at: the workspace can be
   * re-registered, or the Session deleted or archived elsewhere, and the comment
   * on the unarchive path even assumes "the next sync will skip it". Skipping is
   * not enough — the stale record keeps answering `mirrorFor()` for an id nobody
   * holds, so the composer model menu resolves a host for a Session that is not
   * there and every other lookup stays inconsistent with the sidebar.
   *
   * Records whose archive is still live are kept: an archived Session is a real
   * Session, and the registry reports it.
   */
  async #pruneDetachedSessions(): Promise<void> {
    const refs = Object.keys(this.#state.sessions)
    if (refs.length === 0) return
    // The registry answers for any Session it still holds, archived included. A
    // miss means the local Session is gone for good, so the mirror record can
    // never be opened again and only misleads lookups — `mirrorFor` keeps
    // answering for an id nobody renders, and the composer model menu resolves a
    // host for a Session that is not there.
    //
    // Guard the lookup itself: an unavailable registry must not be read as "every
    // Session vanished", which would wipe the mirror history instead of tidying
    // it. A partial prune (some hit, some missed) is already safe, and an
    // all-miss pass is decided by the archive on disk rather than by the count.
    let sessions: Context['sessions']
    try {
      sessions = this.#sessions
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: skipping mirror-record pruning: %s', String(error))
      return
    }
    const survivors = Object.entries(this.#state.sessions)
      .filter(([, record]) => sessions.get(record.localSessionId as SessionId) !== undefined)
    const total = Object.keys(this.#state.sessions).length
    if (survivors.length === total) return
    if (survivors.length === 0) {
      // Everything missed at once. That is normal after the Sessions were deleted
      // outside DSH, but it is also what a not-yet-hydrated registry looks like,
      // so only proceed when the persisted archive confirms the ids are really
      // gone rather than merely absent from memory.
      const gone = await this.#allSessionsDeletedOnDisk(refs)
      if (!gone) {
        this.#ctx.logger.warn(
          'dsh-waypoint: no mirrored Session resolved in memory; keeping %d record(s) because the archive still has them',
          total,
        )
        return
      }
    }
    const removed = total - survivors.length
    this.#state.sessions = Object.fromEntries(survivors)
    this.#ctx.logger.warn(
      'dsh-waypoint: removed %d mirrored Session record(s) whose local Session is gone',
      removed,
    )
    await this.#save()
  }

  /**
   * Whether every one of these Session ids is absent from the persisted archive.
   *
   * Used only to justify pruning when memory reports no survivor: the archive is
   * the durable record of which Sessions ever existed, so a miss there means the
   * Session was genuinely deleted. A read that cannot be performed reports
   * `false`, which keeps the records.
   * @param refs - mirror record keys, whose records carry the local ids.
   * @returns true only when the archive was read and holds none of the ids.
   */
  async #allSessionsDeletedOnDisk(refs: readonly string[]): Promise<boolean> {
    // DSH keeps one directory per Session, so the archive is a reliable list of
    // Sessions that ever existed; a miss there means the Session was deleted.
    const sessionsDir = join(resolveDshHome(), 'sessions')
    let found: string[]
    try {
      const entries = await readdir(sessionsDir, { recursive: true, withFileTypes: true })
      found = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
    } catch {
      return false
    }
    if (found.length === 0) return false
    const present = new Set(found)
    return refs.every(ref => {
      const record = this.#state.sessions[ref]
      return record === undefined || !present.has(record.localSessionId)
    })
  }

  /**
   * Resolve one announced `workspace/changes` event to the remote recorder that
   * can answer for it.
   *
   * @param localSessionId - the mirrored Session the card is reading.
   * @param localSeq - the sequence of the announcing event, as the LOCAL log
   *   numbers it.
   * @returns the host and remote Session to ask, plus the turn; undefined for a
   *   local Session, an unknown seq, or an event this mirror never projected.
   */
  changesEvent(
    localSessionId: string,
    localSeq: number,
  ): { hostId: string; remoteSessionId: string; turn: number } | undefined {
    // A stopped runtime has finished following its remote; it has not forgotten
    // what it projected. `changesTurns` and the summary cache are still valid, so
    // a card for a completed turn stays readable instead of vanishing when the
    // remote Session closes. Everything that advances state checks `stopped`
    // separately.
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime === undefined) return undefined
    const turn = runtime.changesTurns.get(localSeq)
    if (turn === undefined) return undefined
    return {
      hostId: runtime.record.hostId,
      remoteSessionId: runtime.record.remoteSessionId,
      turn,
    }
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
  noteRoutingMiss(miss: MirrorRoutingMiss): void {
    const key = `${miss.operation}\u0000${miss.path}\u0000${miss.base}`
    if (this.#routingMisses.has(key)) return
    this.#routingMisses.add(key)
    const local = this.remoteFileContext(miss.base)
    const hostId = local?.hostId ?? miss.hostId
    if (hostId === undefined) return
    for (const runtime of this.#runtimes.values()) {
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
   * Install the change-summary prefetch hook.
   *
   * Kept as a setter rather than a constructor argument because the plugin owns
   * the cache and the agent clients, while the mirror owns the moment an event
   * is about to be appended.
   * @param hook - called with the local Session and the sequence the announcing
   *   event will occupy; resolves after the summary is cached or the attempt failed.
   */
  setChangesPrefetch(hook: (sessionId: string, target: RemoteChangeTarget) => Promise<void>): void {
    this.#changesPrefetch = hook
  }

  /**
   * Fetch the summary for one announcing event, before it is projected.
   *
   * Awaited by both arrival paths (`#replaySnapshot` and `#followStream`) so the
   * card's synchronous `summary()` read cannot run ahead of the cache. The hook
   * swallows its own failures and is bounded by a timeout, so the worst case is
   * a delayed projection, never a lost event.
   *
   * The coordinates are resolved here rather than inside the hook: the mirror
   * holds the remote Session and the turn, while the hook would have had to look
   * them up in `changesTurns` — which is written by the very append that has not
   * happened yet.
   * @param runtime - the mirror projecting the event.
   * @param event - the event about to be projected.
   */
  async #prefetchChanges(runtime: MirrorRuntime, event: RemoteSessionEvent): Promise<void> {
    if (event.type !== 'workspace/changes') return
    const turn = (event.data as { turn?: unknown } | undefined)?.turn
    if (typeof turn !== 'number') return
    const remoteSessionId = runtime.record.remoteSessionId
    if (remoteSessionId === undefined) return
    await this.#prefetchTurn(runtime.record.localSessionId, {
      hostId: runtime.record.hostId,
      remoteSessionId,
      turn,
    })
  }

  /**
   * Fetch one turn's summary into the cache, by coordinates.
   *
   * Split from `#prefetchChanges` because a seed has neither a runtime nor an
   * event yet: it knows the host, the remote Session and the turn, and it needs
   * the same cache warmed so a seeded mirror's card is not empty.
   */
  async #prefetchTurn(localSessionId: string, target: RemoteChangeTarget): Promise<void> {
    const hook = this.#changesPrefetch
    if (hook === undefined) return
    await hook(localSessionId, target)
  }

  /**
   * Pull the remote attachments one event refers to into the local store.
   *
   * Prefetch, like {@link #prefetchChanges} and for a stronger reason: the
   * transcript's image loader is *not* retried. `HistoricalImageCache` drops a
   * failed entry and leaves the picture blank for the life of the Session, so a
   * byte fetch started after the event is visible loses the race permanently.
   * Warming the store before the projection is what makes the image render.
   *
   * A file does not strictly need this — its card renders from the reference's
   * `name` and `bytes` — but fetching it here is what lets the user actually
   * open the attachment, and it reuses the same round trip.
   *
   * Never throws: an unreachable host or a pruned object degrades that one
   * attachment, and losing a whole event over it would be worse than a blank
   * image.
   * @param runtime - mirror that will project the event.
   * @param event - the event about to be projected.
   */
  async #prefetchAttachments(runtime: MirrorRuntime, event: RemoteSessionEvent): Promise<void> {
    if (!ATTACHMENT_BEARING_EVENTS.has(event.type)) return
    await this.#syncEventAttachments(runtime.record.hostId, event)
  }

  /** Seed-time counterpart of {@link #prefetchAttachments}, without a runtime. */
  async #seedAttachments(hostId: string, events: readonly RemoteSessionEvent[]): Promise<void> {
    for (const event of events) await this.#syncEventAttachments(hostId, event)
  }

  /**
   * Sync every attachment one event references.
   *
   * Shared by the live stream, the snapshot replay and the seed so the three
   * cannot drift: whichever path makes an event visible must reach the same
   * local store first. Which events are worth looking at is decided by
   * {@link ATTACHMENT_BEARING_EVENTS}, not by a list of types hard-coded here.
   *
   * Never throws — an unreachable host or a pruned object degrades that one
   * attachment, and losing a whole event over it would be worse than a blank
   * image.
   * @param hostId - host owning the referenced bytes.
   * @param event - candidate event.
   */
  async #syncEventAttachments(hostId: string, event: RemoteSessionEvent): Promise<void> {
    const content = attachmentEventContent(event.type, event.data)
    if (content === undefined) return
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue
      const type = (part as { type?: unknown }).type
      if (type !== 'image' && type !== 'file') continue
      const ref = (part as { attachment?: unknown }).attachment
      if (typeof ref !== 'object' || ref === null) continue
      const attachmentId = (ref as { attachmentId?: unknown }).attachmentId
      if (typeof attachmentId !== 'string') continue
      try {
        // The log's reference travels whole. Rebuilding it from a field list is
        // what made every mirrored image unreadable: the host's store compares
        // `mediaType`, `bytes` and `width`/`height` against the object it read,
        // so the projection's missing fields read there as a corrupt object.
        await syncRemoteAttachment(this.#ctx, this.#hosts, hostId, type, {
          ...ref as Record<string, unknown>,
          attachmentId,
        })
      } catch (error) {
        this.#ctx.logger.warn(
          'dsh-waypoint: could not sync attachment %s from %s: %s',
          attachmentId,
          hostId,
          String(error),
        )
      }
    }
  }

  /** Resolve a local workspace anchor to its remote filesystem context. */
  remoteFileContext(workspaceRoot: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    const root = canonicalPath(workspaceRoot)
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.remoteRoot === undefined || this.#workspaceRemoved(record)) continue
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
  remoteContextForRemotePath(
    path: string,
    hostId: string,
  ): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    return this.#contextForPathOnHost(path, hostId, false)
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
  remoteContextForSessionPath(
    sessionId: string,
    path: string,
  ): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    const hostId = this.hostForRemotePathOnBehalfOf(path, sessionId)
    if (hostId === undefined) return undefined
    // A real workspace answers first — that is the checkout the user sees. Only
    // when this host names none does its catch-all record answer, which is sound
    // because the Session is known to be on this host and the path is in its world.
    return this.#contextForPathOnHost(path, hostId, false)
      ?? this.#contextForPathOnHost(path, hostId, true)
  }

  /**
   * The longest workspace root on one host that covers a remote path.
   *
   * @param path - an absolute POSIX path in that host's execution world.
   * @param hostId - the host whose records may answer.
   * @param includeUngrouped - whether catch-all records may answer too.
   * @returns the covering workspace, when one exists.
   */
  #contextForPathOnHost(
    path: string,
    hostId: string,
    includeUngrouped: boolean,
  ): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    if (!path.startsWith('/')) return undefined
    let best: { hostId: string; remoteRoot: string; anchor: string } | undefined
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.hostId !== hostId || this.#workspaceRemoved(record)) continue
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
    return this.#realClaimants(path)
  }

  /**
   * The claiming hosts for a remote path, before any Session is consulted.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns the distinct claiming hosts, in no particular order.
   */
  #realClaimants(path: string): string[] {
    if (!path.startsWith('/')) return []
    const real = Object.values(this.#state.workspaces)
      .filter(record => !this.#workspaceRemoved(record) && this.#isRealWorkspace(record))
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
    return Object.values(this.#state.workspaces).some(record => {
      if (record.remoteRoot === undefined || this.#workspaceRemoved(record)) return false
      const root = record.remoteRoot.endsWith('/') ? record.remoteRoot : `${record.remoteRoot}/`
      return path === record.remoteRoot || path.startsWith(root)
    })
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
    if (!path.startsWith('/')) return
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
  mintedContextForPath(path: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    const hostId = this.#mintedPaths.get(path)
    if (hostId === undefined) return undefined
    return this.#contextForPathOnHost(path, hostId, true)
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
  #noteReplayedDirectory(hostId: string, event: RemoteSessionEvent): void {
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
    this.#lastResolved = { sessionId, at: Date.now() }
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
  lastResolvedSession(now = Date.now()): string | undefined {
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
    const record = this.#mirrorRecordForSession(sessionId)
    return record?.hostId ?? this.#sessionHosts.get(sessionId)
  }

  /**
   * The host to attribute a remote path to, for work done on a Session's behalf.
   *
   * Three layers, in the order `docs/mirror-host-resolution.md` fixes:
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
    const claimants = this.#realClaimants(path)
    if (claimants.length === 1) return claimants[0]
    const own = sessionId === undefined ? undefined : this.hostIdForSession(sessionId)
    if (claimants.length > 1) {
      return own !== undefined && claimants.includes(own) ? own : undefined
    }
    if (own !== undefined && this.#contextForPathOnHost(path, own, true) !== undefined) return own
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
  #mirrorRecordForSession(sessionId: string): MirrorRecord | undefined {
    for (const record of Object.values(this.#state.sessions)) {
      if (record.localSessionId === sessionId) return record
    }
    return undefined
  }

  /**
   * The Session whose sandbox policy was resolved most recently, and when.
   *
   * A pair rather than a bare id because the value is only meaningful while it is
   * fresh — see {@link lastResolvedSession}.
   */
  #lastResolved: { readonly sessionId: string; readonly at: number } | undefined

  /**
   * The Session the client last reported visible, so a switch can be told apart
   * from the twice-a-second repeat of the same report.
   */
  #lastVisibleReported: string | undefined

  /**
   * Record the local Session a client currently shows.
   *
   * The heartbeat that carries this is also the trigger for work that is waiting
   * on something: it flushes requests queued before their mirror mounted, retries
   * a mount that failed while its host was unreachable, and reports a host-side
   * archive once. It never decides whether a human can be asked — a pending
   * question or approval is published against its own Session.
   */
  reportVisibleSession(sessionId: string | undefined): void {
    const now = Date.now()
    for (const [id, at] of this.#visibleSessions) {
      if (now - at > VISIBLE_SESSION_TTL_MS) this.#visibleSessions.delete(id)
    }
    if (sessionId === undefined) {
      // Closing a Session clears the switch marker, so reopening it counts as a
      // switch again: that is the retry path for a mirror whose mount failed
      // while its host was unreachable.
      this.#lastVisibleReported = undefined
      return
    }
    this.#visibleSessions.set(sessionId, now)
    const runtime = [...this.#runtimes.values()].find(item => item.record.localSessionId === sessionId)
    if (runtime !== undefined) {
      this.#flushPendingApprovals(runtime.record)
      this.#flushPendingQuestions(runtime.record)
    }
    this.#remountOnVisible(sessionId)
    this.#warnIfRemoteArchived(sessionId)
  }

  /**
   * Tell the client once per window that the host archived this Session.
   *
   * The local row stays on purpose — its history is still the user's, and removing
   * it because the remote archived the Session would discard a projection the
   * remote never asked to be deleted. What must not stand is the silence: the
   * host's `ArchivedSessionGate` refuses every model step, so without this the
   * first sign of trouble is a prompt that appears to do nothing.
   * @param localSessionId - Session the client just opened.
   */
  #warnIfRemoteArchived(localSessionId: string): void {
    const record = this.#mirrorRecordForSession(localSessionId)
    if (record === undefined || record.remoteArchived !== true) return
    const now = Date.now()
    const last = this.#archivedNotices.get(localSessionId)
    if (last !== undefined && now - last < ARCHIVED_NOTICE_COOLDOWN_MS) return
    this.#archivedNotices.set(localSessionId, now)
    this.#queueNotice({
      kind: 'remoteArchived',
      localSessionId,
      ui: { key: 'toast.remoteSessionArchived' },
    })
  }

  /**
   * Record which mirrored Sessions the host reports as archived.
   *
   * Persisted so a restart keeps the warning, and refreshed on every pass that can
   * read the set: an unarchive on the host clears the flag on the next one. Only
   * the flag is written, never a local archive — the remote's decision is shown
   * here, not re-enacted, because the two sides can differ and the user's own
   * archive is theirs to undo.
   * @param hostId - host whose archive set this is.
   * @param archived - remote Session ids the host currently archives.
   */
  async #applyRemoteArchiveSet(hostId: string, archived: ReadonlySet<string>): Promise<void> {
    let changed = false
    for (const record of Object.values(this.#state.sessions)) {
      if (record.hostId !== hostId) continue
      const next = archived.has(record.remoteSessionId)
      if ((record.remoteArchived === true) === next) continue
      if (next) record.remoteArchived = true
      else delete record.remoteArchived
      changed = true
    }
    if (changed) await this.#save()
  }

  /**
   * Mount a mirror the client just switched to, if it has no façade.
   *
   * The open heartbeat is the one repair path outside `#syncHost`, and it exists
   * because a sync pass is all-or-nothing per host: a Session that makes
   * reconciliation throw (see `#mirrorOne`) would otherwise leave every later
   * mirror in that catalog unmounted for as long as it stays broken. A mounted
   * mirror is also the only way DSH's Web surface can resolve an Agent for it —
   * the local Session has no persisted log for `agents.resume()` to open.
   *
   * Only a switch triggers this. The client reports the same visible Session on
   * every heartbeat, and an attempt reads the host catalog, so repeating it would
   * poll the remote twice a second for nothing.
   * @param sessionId - the local Session the client reported.
   */
  #remountOnVisible(sessionId: string): void {
    if (this.#lastVisibleReported === sessionId) return
    this.#lastVisibleReported = sessionId
    if (this.#runtimes.has(sessionId) || this.#mirrorRecordForSession(sessionId) === undefined) return
    void this.remountMirror(sessionId).catch(() => {
      // remountMirror logs and never rejects; this keeps a heartbeat from ever
      // becoming an unhandled rejection if that contract changes.
    })
  }

  /** Whether a connected client reported this Session visible within the freshness window. */
  isSessionVisible(sessionId: string): boolean {
    const at = this.#visibleSessions.get(sessionId)
    return at !== undefined && Date.now() - at <= VISIBLE_SESSION_TTL_MS
  }

  /** Consume one mirror Session that should be revealed after promotion. */
  takeOpenSession(): { localSessionId?: string; sourceSessionId?: string } {
    const now = Date.now()
    while (this.#openSessions.length > 0 && (this.#openSessions[0]?.expiresAt ?? 0) <= now) this.#openSessions.shift()
    const claim = this.#openSessions.shift()
    return claim === undefined
      ? {}
      : { localSessionId: claim.localSessionId, ...claim.sourceSessionId === undefined ? {} : { sourceSessionId: claim.sourceSessionId } }
  }

  /** Consume only the mirror id, retained for small unit tests. */
  takeOpenSessionId(): string | undefined {
    return this.takeOpenSession().localSessionId
  }

  #queueOpenSession(localSessionId: string, sourceSessionId: string): void {
    const now = Date.now()
    this.#openSessions = this.#openSessions.filter(claim => claim.expiresAt > now)
    this.#openSessions.push({ localSessionId, sourceSessionId, expiresAt: now + 60_000 })
    if (this.#openSessions.length > 8) this.#openSessions.splice(0, this.#openSessions.length - 8)
  }

  /** Local workspace ids that represent remote workspaces. */
  localWorkspaceIds(): string[] {
    return this.mirroredWorkspaces().map(workspace => workspace.id)
  }

  /** Active mirrored workspaces with the titles shown in the local sidebar. */
  mirroredWorkspaces(): Array<{ id: string; hostId: string; title: string }> {
    return Object.values(this.#state.workspaces)
      .filter(workspace => workspace.localWorkspaceId !== undefined && !this.#workspaceRemoved(workspace))
      .map(workspace => ({ id: workspace.localWorkspaceId!, hostId: workspace.hostId, title: workspace.title }))
  }

  /** Whether the test-only manifest excludes this remote workspace from UI listings. */
  isTestHidden(remoteWorkspaceId: string, remotePath: string): boolean {
    return isTestHidden(remotePath, remoteWorkspaceId, this.#testVisibility)
  }

  /** Find the local mirror workspace for one remote workspace. */
  localWorkspaceId(hostId: string, remoteWorkspaceId: string): string | undefined {
    const record = this.#state.workspaces[key(hostId, remoteWorkspaceId)]
    return record === undefined || this.#workspaceRemoved(record) ? undefined : record.localWorkspaceId
  }

  /**
   * How one remote workspace stands against the local mirror.
   *
   * Three states, because they call for three different actions: an `active` row is
   * already in the sidebar, a `removed` row never comes back on its own (the user
   * deleted its mirror, and only an explicit add clears that), and an `unmirrored`
   * row is simply waiting for the next pass. Matching by path as well as id mirrors
   * {@link isWorkspaceRemoved}: a registration re-created on the host at the same
   * path is still "removed" here until the user adds it back.
   * @param hostId - host owning the workspace.
   * @param remoteWorkspaceId - remote workspace id.
   * @param remotePath - remote directory path, used for the path fallback.
   * @returns the state the Settings page renders.
   */
  mirrorState(hostId: string, remoteWorkspaceId: string, remotePath: string): MirrorWorkspaceState {
    const record = this.#state.workspaces[key(hostId, remoteWorkspaceId)]
    if (record === undefined) {
      return this.isWorkspaceRemoved(hostId, remoteWorkspaceId, remotePath) ? 'removed' : 'unmirrored'
    }
    if (this.#workspaceRemoved(record)) return 'removed'
    return record.localWorkspaceId === undefined ? 'unmirrored' : 'active'
  }

  /**
   * Retire the local mirror of a workspace the host no longer registers.
   *
   * The host's own delete keeps the directory and every session log and moves its
   * sessions to Ungrouped there — which this side does not mirror, so there is no
   * row for them here. What is left is the mirror, and it is dropped rather than
   * kept: the mirror records go (so a later restore seeds fresh projections from
   * the remote log instead of resurrecting these), the local rows are archived —
   * DSH exposes no way to delete a Session outright, and archiving is what removes
   * one from the sidebar — and the workspace record is marked removed so a later
   * catalog cannot resurrect a registration the user did not re-add.
   *
   * Runs after the remote delete has already succeeded, so every step is
   * best-effort: a local failure is logged and left to the next pass, because
   * reporting it would blame the UI for a deletion the host performed.
   * @param hostId - host that owned the registration.
   * @param remoteWorkspaceId - the workspace id that was just deleted.
   */
  async remoteWorkspaceGone(hostId: string, remoteWorkspaceId: string): Promise<void> {
    const record = this.#state.workspaces[key(hostId, remoteWorkspaceId)]
    if (record === undefined) return
    record.removed = true
    try {
      await this.#detachAnchor(record)
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: could not detach workspace %s: %s', remoteWorkspaceId, String(error))
    }
    for (const [ref, session] of Object.entries(this.#state.sessions)) {
      if (session.hostId !== hostId || session.anchor !== record.anchor) continue
      // `#archive` rather than a literal delete: the local Session store has no
      // delete verb, and an archived row is what keeps it out of the sidebar until
      // the plugin's own re-seed replaces it.
      try {
        await this.#archive(session.localSessionId as SessionId)
      } catch (error) {
        this.#ctx.logger.warn('dsh-waypoint: could not archive mirror %s: %s', session.localSessionId, String(error))
      }
      delete this.#state.sessions[ref]
      this.#archivedNotices.delete(session.localSessionId)
    }
    try {
      await this.#deleteLocalWorkspace(record)
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: could not remove local workspace row %s: %s', remoteWorkspaceId, String(error))
    }
    try {
      await this.#save()
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: could not persist workspace removal %s: %s', remoteWorkspaceId, String(error))
    }
  }

  /**
   * Apply a title the host accepted for one workspace rename.
   *
   * The mirror row is named `<host label> · <remote title>`, so the accepted title
   * has to reach both the durable record and the local workspace entity — otherwise
   * the Settings list and the sidebar would disagree until the next catalog read,
   * and that read only rewrites the title when it knows the previous remote one.
   * @param hostId - host owning the workspace.
   * @param remoteWorkspaceId - renamed workspace.
   * @param remoteTitle - title the host accepted.
   */
  async applyRemoteTitle(hostId: string, remoteWorkspaceId: string, remoteTitle: string): Promise<void> {
    const record = this.#state.workspaces[key(hostId, remoteWorkspaceId)]
    if (record === undefined) return
    await this.#retitleWorkspace(record, hostId, remoteTitle)
  }

  /**
   * Move one mirror record to the title that now matches its host.
   *
   * `remoteTitle` is the drift alarm: it is absent on records written before this
   * field existed, so those are left alone, and a user's local rename never
   * rewrites it — only a title that actually changed on the host does.
   * @param record - mirror record to retitle.
   * @param hostId - host owning the workspace.
   * @param remoteTitle - title the host now reports.
   */
  async #retitleWorkspace(record: WorkspaceRecord, hostId: string, remoteTitle: string): Promise<void> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    const title = `${host?.label ?? record.hostId} · ${remoteTitle}`
    if (record.remoteTitle === remoteTitle && record.title === title) return
    record.remoteTitle = remoteTitle
    record.title = title
    if (record.localWorkspaceId !== undefined) {
      const workspace = this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId)
      if (workspace !== undefined) {
        try {
          await (workspace as Workspace).setTitle(title)
        } catch (error) {
          // The registry may be writing concurrently; the record is rewritten on
          // the next pass, and a stale sidebar label is not worth failing a rename
          // the host already accepted.
          this.#ctx.logger.warn('dsh-waypoint: could not retitle local workspace %s: %s', record.localWorkspaceId, String(error))
        }
      }
    }
    try {
      await this.#save()
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: could not persist workspace title: %s', String(error))
    }
  }

  /** A removed local workspace can only be resumed through an explicit add. */
  isWorkspaceRemoved(hostId: string, remoteWorkspaceId?: string, remoteRoot?: string): boolean {
    return Object.values(this.#state.workspaces).some(record => record.hostId === hostId
      && (remoteWorkspaceId !== undefined && record.remoteWorkspaceId === remoteWorkspaceId
        || remoteRoot !== undefined && record.remoteRoot === remoteRoot)
      && this.#workspaceRemoved(record))
  }

  /**
   * Whether a remote session belongs to a workspace that was removed locally.
   * Sessions may run in a subdirectory of their workspace, so cwd is matched by
   * path prefix rather than only by exact workspace root.
   */
  isSessionWorkspaceRemoved(hostId: string, remoteWorkspaceId?: string | null, cwd?: string | null): boolean {
    if (remoteWorkspaceId !== undefined && remoteWorkspaceId !== null
      && this.isWorkspaceRemoved(hostId, remoteWorkspaceId)) return true
    if (cwd === undefined || cwd === null) return false
    return Object.values(this.#state.workspaces).some(record => {
      if (record.hostId !== hostId || record.remoteRoot === undefined || !this.#workspaceRemoved(record)) return false
      const root = record.remoteRoot.endsWith('/') ? record.remoteRoot : `${record.remoteRoot}/`
      return cwd === record.remoteRoot || cwd.startsWith(root)
    })
  }

  #anchorRemoved(hostId: string, anchor: string): boolean {
    return Object.values(this.#state.workspaces).some(record =>
      record.hostId === hostId && record.anchor === anchor && this.#workspaceRemoved(record))
  }

  #workspaceRemoved(record: WorkspaceRecord): boolean {
    if (record.removed) return true
    // A deletion can happen while the plugin is offline. Never recreate that row
    // merely because the next remote catalog still contains its workspace.
    if (record.localWorkspaceId !== undefined
      && record.localWorkspaceId !== this.#pendingWorkspaceDeletion
      && this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) === undefined) {
      void this.#retireWorkspace(record).catch(error => {
        this.#ctx.logger.warn('dsh-waypoint: could not persist workspace removal: %s', String(error))
      })
      return true
    }
    return false
  }

  async #retireWorkspace(record: WorkspaceRecord): Promise<void> {
    record.removed = true
    // A restore may race this retirement: re-adding the workspace makes the
    // archive loop below land after the unarchive, leaving a re-added mirror
    // archived and therefore never remounted. Publishing the in-flight
    // retirement lets `#restoreWorkspace` wait for it instead of guessing.
    const retirement = this.#runRetirement(record)
    this.#retirements.set(`${record.hostId}\u0000${record.anchor}`, retirement)
    try {
      await retirement
    } finally {
      this.#retirements.delete(`${record.hostId}\u0000${record.anchor}`)
    }
  }

  async #runRetirement(record: WorkspaceRecord): Promise<void> {
    await this.#detachAnchor(record)
    // Keep the local history but hide its rows from the sidebar. The workspace
    // row is already gone, so leaving these sessions active makes the browser
    // group them under the synthetic "ungrouped" bucket. Archive only after
    // the mirror agents are detached: stopActivity must not reach the remote.
    for (const session of Object.values(this.#state.sessions)) {
      if (session.hostId !== record.hostId || session.anchor !== record.anchor) continue
      await this.#archive(session.localSessionId as SessionId)
    }
  }

  /**
   * Stop and detach every mirror this plugin owns for one workspace anchor.
   *
   * The two removal paths share this half and differ only in what happens to the
   * local rows afterwards: a workspace the *user* deleted here keeps its history
   * (archived, so re-adding restores it), while one the *host* deleted drops its
   * mirror bindings and re-seeds on restore.
   *
   * Stopping is local on purpose: archiving with `stopActivity` would invoke the
   * mirror Agent's cancel and stop the remote loop, which is not this side's
   * decision to make.
   * @param record - workspace record whose anchor is being retired.
   */
  async #detachAnchor(record: WorkspaceRecord): Promise<void> {
    const persistence = this.#save()
    const disposals: Array<Promise<unknown>> = []
    for (const [id, runtime] of this.#runtimes) {
      if (runtime.record.hostId !== record.hostId || runtime.record.anchor !== record.anchor) continue
      runtime.stopped = true
      if (runtime.timer !== undefined) clearTimeout(runtime.timer)
      runtime.stream?.abort()
      runtime.assistant?.abort()
      this.#setRunning(runtime, false)
      this.#runtimes.delete(id)
      const dispose = this.#registrations.get(id)
      this.#registrations.delete(id)
      if (dispose !== undefined) disposals.push(Promise.resolve().then(dispose))
    }
    let pendingChanged = false
    for (const [id, pending] of this.#pendingBlanks) {
      if (pending.hostId !== record.hostId || pending.anchor !== record.anchor) continue
      const dispose = this.#registrations.get(id)
      this.#registrations.delete(id)
      this.#pendingBlanks.delete(id)
      pendingChanged = true
      if (dispose !== undefined) disposals.push(Promise.resolve().then(dispose))
    }
    await Promise.all([persistence, ...disposals])
    if (pendingChanged) await this.#save()
  }

  async #restoreWorkspace(hostId: string, remote: RemoteWorkspace): Promise<void> {
    const ref = key(hostId, remote.workspaceId)
    const match = this.#state.workspaces[ref] ?? Object.values(this.#state.workspaces).find(record =>
      record.hostId === hostId && record.remoteRoot === remote.path
      && (record.remoteWorkspaceId === null || this.#workspaceRemoved(record)))
    if (match === undefined || !this.#workspaceRemoved(match)) return
    // Let the removal finish archiving first. Its archive loop would otherwise
    // land after the unarchive below and leave the restored mirrors archived.
    await this.#retirements.get(`${hostId}\u0000${match.anchor}`)
    // Explicit add may register a cwd or replace a remote workspace id. Keep its
    // anchor and local Session ids, rather than duplicating history.
    const oldRef = Object.entries(this.#state.workspaces).find(([, record]) => record === match)?.[0]
    if (oldRef !== undefined && oldRef !== ref) delete this.#state.workspaces[oldRef]
    // A restore re-reads the remote title: the workspace may have been renamed
    // while its mirror was gone, and the row about to be created is named from it.
    const label = this.#hosts.list().find(item => item.id === hostId)?.label ?? match.hostId
    this.#state.workspaces[ref] = {
      ...match, remoteWorkspaceId: remote.workspaceId, remoteRoot: remote.path,
      localWorkspaceId: undefined, removed: false,
      remoteTitle: remote.title, title: `${label} · ${remote.title}`,
    }
    for (const [sessionRef, session] of Object.entries(this.#state.sessions)) {
      if (session.hostId === hostId && session.anchor === match.anchor) {
        this.#state.sessions[sessionRef] = { ...session, remoteWorkspaceId: remote.workspaceId }
        // Local-only, like the archive side: re-adding a workspace must not
        // reach into the remote host. A mirror archived by an earlier delete is
        // restored locally, and the sync below decides what to remount.
        this.#localOnlyUnarchives.add(session.localSessionId)
        try {
          await this.#workspaceRegistry.unarchiveSession(session.localSessionId as SessionId)
        } catch {
          // The local Session may no longer exist; the next sync will skip it.
        } finally {
          this.#localOnlyUnarchives.delete(session.localSessionId)
        }
      }
    }
    await this.#save()
    const host = this.#hosts.list().find(item => item.id === hostId && item.phase === 'connected')
    if (host !== undefined) await this.#ensureWorkspace(host, remote)
    await this.sync()
  }

  async #deleteLocalWorkspace(record: WorkspaceRecord): Promise<void> {
    const id = record.localWorkspaceId
    if (id === undefined) return
    this.#internalWorkspaceDeletes.add(id)
    try {
      await this.#workspaceRegistry.delete(id as WorkspaceId)
      record.localWorkspaceId = undefined
    } finally {
      this.#internalWorkspaceDeletes.delete(id)
    }
  }

  /** Find the local mirror for one remote session. */
  localSessionId(hostId: string, remoteSessionId: string): string | undefined {
    return this.#state.sessions[key(hostId, remoteSessionId)]?.localSessionId
  }

  /** Create a mirror on demand and return its local session id. */
  async ensureRemoteSession(hostId: string, remoteSessionId: string): Promise<string | undefined> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined || host.phase !== 'connected') return undefined
    const mapped = this.#state.sessions[key(hostId, remoteSessionId)]
    if (mapped !== undefined && this.#anchorRemoved(hostId, mapped.anchor)) return undefined
    const existing = this.localSessionId(hostId, remoteSessionId)
    if (existing !== undefined && this.#sessions.get(existing as SessionId) !== undefined) return existing
    return await this.#ensureMirrorFor(host, remoteSessionId)
  }

  /**
   * Mirror one remote Session resolved through the host's own catalog.
   *
   * Split out of {@link ensureRemoteSession} because that method's "the local
   * Session still exists" shortcut cannot serve a remount: a mirror whose façade
   * was detached is still in the store, so the shortcut would answer with an id
   * that no Agent answers for. This half only asks the catalog and mounts.
   * @param host - connected host the Session belongs to.
   * @param remoteSessionId - remote Session to mirror.
   * @returns the local Session id, or undefined when it cannot be mirrored.
   */
  async #ensureMirrorFor(host: HostView, remoteSessionId: string): Promise<string | undefined> {
    const hostId = host.id
    const workspaces = await this.#hosts.workspaces(hostId)
    for (const workspace of workspaces) {
      if (isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) continue
      const sessions = await this.#hosts.sessions(hostId, workspace.workspaceId, true)
      const summary = sessions.sessions.find(item => item.sessionId === remoteSessionId)
      if (summary === undefined) continue
      const localWorkspace = await this.#ensureWorkspace(host, workspace)
      if (localWorkspace === undefined) return undefined
      const record = await this.#ensureMirror(host, summary, {
        workspace: localWorkspace,
        anchor: this.#anchorFor(localWorkspace),
      })
      return record?.localSessionId
    }
    const all = await this.#hosts.sessions(hostId, undefined, true)
    const summary = all.sessions.find(item => item.sessionId === remoteSessionId)
    if (summary === undefined) return undefined
    if (this.isSessionWorkspaceRemoved(hostId, summary.workspaceId, summary.cwd)) return undefined
    if (summary.cwd !== null && isTestHidden(summary.cwd, '', this.#testVisibility)) return undefined
    if (summary.origin === 'subagent' && summary.parentSession !== undefined) {
      // Children are only reachable through their mirrored parent's catalog.
      const parent = this.#state.sessions[key(hostId, summary.parentSession)]
      if (parent === undefined) return undefined
      return (await this.#ensureMirror(host, summary, { anchor: parent.anchor }, parent.localSessionId))?.localSessionId
    }
    // A Session the host leaves outside every workspace is not mirrored: there is
    // no local row to put it in, and no path in the app creates one — `host/
    // session/create` with a bare cwd has no UI caller (the model-facing tool
    // creates on the host and never mirrors), and starting a session always names
    // a workspace. There is deliberately no compatibility path for records that
    // older builds left behind: a Session without a workspace has no home here,
    // and the rule has one shape.
    return undefined
  }

  /**
   * Re-attach the local Agent of a mirror whose façade was detached.
   *
   * Archiving a mirror detaches that façade (`#stopRuntime`, from
   * {@link archiveRemoteFor}), and a mirrored Session has no persisted log to
   * fall back on: `sessions.create` never writes one, so DSH's own
   * `agents.resume()` fails with `SessionPersistenceNotFoundError` and the Web
   * surface shows `resume failed for session "…" (gateway/internal)`. Restoring
   * the archive flag therefore has to restore the Agent too, or the row comes
   * back visible and permanently dead.
   *
   * Never throws on purpose: every caller is a user-visible step (the unarchive
   * action, the open heartbeat) that must not fail because a host is briefly
   * unreachable. The next visibility report or sync pass retries.
   * @param localSessionId - the local mirror Session to mount.
   * @returns true when a live runtime answers for that Session afterwards.
   */
  async remountMirror(localSessionId: string): Promise<boolean> {
    if (this.#disposed) return false
    const record = this.#mirrorRecordForSession(localSessionId)
    // A draft has no remote Session to snapshot, and an archived row must stay
    // dark: mounting it would hand the client an Agent whose every step the
    // ArchivedSessionGate rejects, which is the state this method exists to end.
    if (record === undefined || record.remoteSessionId === '') return false
    if (this.#runtimes.has(localSessionId)) return true
    if (this.#archivedLocalIds().has(localSessionId)) return false
    const host = this.#hosts.list().find(item => item.id === record.hostId)
    if (host === undefined || host.phase !== 'connected') return false
    try {
      await this.#ensureMirrorFor(host, record.remoteSessionId)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not remount mirrored Session %s for local %s: %s',
        record.remoteSessionId,
        localSessionId,
        String(error),
      )
      return false
    }
    return this.#runtimes.has(localSessionId)
  }

  /**
   * Whether the remote catalog proves this selection is not routable.
   *
   * Returns false when the catalog cannot be read, so an unreachable or older
   * host keeps the previous behaviour instead of silently dropping every
   * selection.
   */
  async #selectionUnavailable(runtime: MirrorRuntime, selection: MirrorModelSelection): Promise<boolean> {
    const hosts = this.#hosts as unknown as {
      modelCatalog?: (hostId: string) => Promise<{
        groups: readonly { id: string; models: readonly { id: string }[] }[]
      }>
    }
    if (hosts.modelCatalog === undefined) return false
    try {
      const catalog = await hosts.modelCatalog(runtime.record.hostId)
      // An empty catalog means "not reported", not "nothing is routable".
      if (catalog.groups.length === 0) return false
      const group = catalog.groups.find(entry => entry.id === selection.provider)
      if (group === undefined) return true
      return !group.models.some(model => model.id === selection.model)
    } catch {
      return false
    }
  }

  #detached(runtime: MirrorRuntime): boolean {    return this.#disposed || this.#runtimes.get(runtime.record.localSessionId) !== runtime
      || this.#anchorRemoved(runtime.record.hostId, runtime.record.anchor)
  }

  /**
   * The pending input one local Session holds, as its own log describes it.
   *
   * Read through `sessionProjections` — the `inbox` projection the queue dock
   * renders — rather than from this process's arrays. The projection is folded
   * from the persisted `agent/inbox/spliced` events, so it is the only answer
   * that is still right after a restart, a host reconnect or a workspace
   * re-sync; an array would start empty and leave the row on screen with nothing
   * behind it.
   *
   * `undefined` means this composition has no projection service (the test
   * doubles), and the inbox falls back to its own arrays.
   *
   * @param session - local Session whose queue is wanted.
   * @returns the two queues, or undefined when no projection answers for it.
   */
  queuedInput(session: Session): MirrorQueues | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    // The projection's state is the two lists themselves in the pinned release.
    // A later release that nests them beside other bookkeeping must change this
    // line; the release-adaptation checklist is where that belongs, not a second
    // shape guessed at here.
    const state = projections?.stateOf?.(session, 'inbox') as
      | { 'next-turn'?: unknown; 'next-step'?: unknown }
      | undefined
    const nextTurn = state?.['next-turn']
    const nextStep = state?.['next-step']
    // A host that answers with a different shape is not a queue this inbox can
    // act on; the inbox keeps its own arrays rather than editing the wrong list.
    if (!Array.isArray(nextTurn) || !Array.isArray(nextStep)) return undefined
    return { 'next-turn': nextTurn, 'next-step': nextStep }
  }

  /**
   * Resolve the runtime that owns one local Session, for the queue seam.
   *
   * The gateway's `sessionController.updateQueue` addresses a Session by id, and
   * a mirrored Session's pending items live in that runtime's own inbox rather
   * than in anything the Host service can see. `undefined` means "not a mirror":
   * the caller must then run the stock method, which is the only implementation
   * that knows a local Session's queue.
   *
   * A **stopped** runtime is still returned. Stopping ends the remote stream, not
   * the local queue: an item left there can still be edited or removed, and a
   * later prompt revives the runtime (`#sendPrompt` clears `stopped`), so its
   * inbox remains the one owner of that item.
   *
   * @param localSessionId the local Session the call names.
   * @returns the runtime, or undefined when the Session is not mirrored (or no
   *   longer mounted).
   */
  runtimeForLocalSession(localSessionId: string): MirrorRuntime | undefined {
    return this.#runtimes.get(localSessionId)
  }

  /**
   * Apply one queue mutation to a mirrored Session's inbox.
   *
   * This is the mirror's counterpart of `sessionController.updateQueue`'s native
   * body: same refusals, same order, same in-place edit. Nothing crosses the
   * tunnel — an item that has not been flushed is not remote state yet, which is
   * the whole reason the mutation is answered here (§4 of the queue spec rejects
   * forwarding it, because the remote has no such item to find).
   *
   * The body is **synchronous**: it records the change as one `agent/inbox/spliced`
   * event and answers before the next turn starts. That is load-bearing, not
   * incidental. `#appendEvent`'s `turn/end` flush reads `hasPending` /
   * `nextTurn[0]` / `remove` with no `await` between them, and both run on the
   * same turn queue, so a mutation either lands before the flush reads it (and
   * the flush sends the new content, or nothing) or after it (and answers
   * `session/queue-item-not-found`). There is no interleaving in which a deleted
   * message is still sent. A splice the log refuses is refused to the client
   * instead of answered as applied: the projection is the queue, so an
   * unrecorded change has not happened.
   *
   * @param runtime mirror owning the queued item.
   * @param request the Session, item and requested mutation.
   * @returns the acceptance receipt the Remote returns on success.
   * @throws a `RemoteError`-shaped failure for every case `§7` names: a non-text
   *   or empty edit, an item that is no longer pending, and a steer the running
   *   turn cannot accept.
   */
  applyMirrorQueueMutation(
    runtime: MirrorRuntime,
    request: MirrorQueueMutationRequest,
  ): MirrorQueueMutationValue {
    const { action } = request
    // The contract defines three kinds. A caller that sends another one is
    // refused here rather than falling through to the removal branch below,
    // where a future variant would silently delete the user's queued message.
    const kind = (action as { readonly kind?: unknown }).kind
    if (kind !== 'edit' && kind !== 'remove' && kind !== 'steer') {
      throw queueMutationError('gateway/bad-request', `queue action ${String(kind)} is not supported`, {})
    }
    // Both native refusals run before the inbox is touched, so a refused edit
    // leaves the queue exactly as the user found it.
    if (action.kind === 'edit') {
      if (action.content.some(block => block.type !== 'text')) {
        throw queueMutationError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      // The native rule is "some part supplies non-whitespace text"; with the
      // text-only check above, that reduces to this.
      if (!action.content.some(block => (block.text ?? '').trim() !== '')) {
        throw queueMutationError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    const inbox = runtime.agent.inbox
    const located = locateQueuedItem(inbox, request.itemId)
    if (located === undefined) {
      throw queueMutationError('session/queue-item-not-found', 'queued item is no longer pending', {
        itemId: request.itemId,
      })
    }
    if (action.kind === 'steer') {
      // The native guard: only a next-turn item, and only while the Agent is
      // running. A mirror's `status` follows the remote turn, so the same guard
      // means the same thing here.
      if (located.target !== 'next-turn' || !runtime.running) {
        throw queueMutationError('session/steer-unavailable', 'current turn no longer accepts steering', {
          itemId: request.itemId,
        })
      }
      if (!inbox.remove(request.itemId)) throw queueRecordError(request.itemId)
      // The façade's own steer path, so there is one delivery route rather than
      // two: `RemoteMirrorAgent.steer` reaches `#sendPrompt(…, 'steer')` here too.
      this.prompt(runtime, located.message, 'steer')
      return { accepted: true }
    }
    if (action.kind === 'edit') {
      const edited = inbox.replace(request.itemId, {
        ...typeof located.message === 'object' && located.message !== null ? located.message : {},
        content: [...action.content],
      })
      if (!edited) throw queueRecordError(request.itemId)
      return { accepted: true }
    }
    // The kind guard at the top leaves exactly `remove` here.
    if (!inbox.remove(request.itemId)) throw queueRecordError(request.itemId)
    // The native command retires the receipts this occurrence bound, and only
    // here: a removed message never becomes `user/message`, so the observer that
    // would otherwise retire them never runs, and every image or file the
    // deleted prompt carried stays staged forever. `steer` deliberately keeps
    // its receipts — that message is about to be sent.
    this.#retireStagedUploads(runtime, located.message)
    return { accepted: true }
  }

  /**
   * Retire the staged uploads one removed queue occurrence bound.
   *
   * The receipts are keyed by the prompt identity a local message carries in
   * `source.rpcId`, which is what `fileUploads.bindPrompt` bound when the
   * composer submitted. Nothing else references them once the queue item is
   * gone, so this is the only moment they can be released.
   *
   * Best effort by design: a missing `fileUploads` service (a composition that
   * mounts none) or a throwing retire must not turn a successful queue removal
   * into a failed one.
   *
   * @param runtime - mirror owning the queue item.
   * @param message - the message that was removed.
   */
  #retireStagedUploads(runtime: MirrorRuntime, message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const source = (message as { source?: unknown }).source
    if (typeof source !== 'object' || source === null) return
    const { kind, rpcId } = source as { kind?: unknown; rpcId?: unknown }
    if (kind !== 'user' || typeof rpcId !== 'string' || rpcId === '') return
    const uploads = this.#ctx.get('fileUploads') as
      | { retirePrompt(agent: unknown, requestId: string): void }
      | undefined
    if (uploads === undefined) return
    try {
      uploads.retirePrompt(runtime.agent, rpcId)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not retire the staged uploads of a removed queue item (%s): %s',
        rpcId,
        String(error),
      )
    }
  }

  /** Route one prompt from the local Agent façade to the remote session. */
  prompt(runtime: MirrorRuntime, message: unknown, mode: PromptDeliveryMode): void {
    if (this.#detached(runtime)) return
    if (promptParts(message).length === 0) {
      // DSH's own "continue the turn that just ended": an empty-content prompt is
      // a continuation, not a prompt with nothing in it. Dropping it here is what
      // made a retry on a mirrored Session do nothing at all.
      void this.#sendContinuation(runtime).catch(error => {
        this.#reportPromptError(runtime, error)
      })
      return
    }
    void this.#sendPrompt(runtime, message, mode).catch(error => {
      this.#reportPromptError(runtime, error)
    })
  }

  /**
   * Ask the host to continue the turn that ended without a usable answer.
   *
   * Nothing is committed locally before the host answers: a continuation adds no
   * user bubble (nothing was typed), and the host's own turn events arrive through
   * the replay like any other step. A refusal — `session/agent-busy` when a turn is
   * running or input is already queued — travels to the notice surface, because a
   * retry that cannot happen has to say why.
   */
  async #sendContinuation(runtime: MirrorRuntime): Promise<void> {
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    if (runtime.record.remoteArchived === true) {
      throw new LocalError('mirror/unsupported', 'the remote Session is archived on its host', {
        retryable: false,
        ui: { key: 'error.remoteSessionArchived' },
      })
    }
    await this.#hosts.promptContinuation(runtime.record.hostId, runtime.record.remoteSessionId)
  }

  /** Awaitable prompt used by promotion, which must not archive before acceptance. */
  async #sendPrompt(runtime: MirrorRuntime, message: unknown, mode: PromptDeliveryMode): Promise<void> {
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    // Refused here rather than left to the host. The host's `ArchivedSessionGate`
    // rejects the step anyway, but only after this side has queued the message and
    // shown an optimistic bubble, and the rejection would read as a generic failure
    // of the prompt the user just wrote. The local record says why, so say it
    // before anything is committed to the transcript.
    if (runtime.record.remoteArchived === true) {
      throw new LocalError('mirror/unsupported', 'the remote Session is archived on its host', {
        retryable: false,
        ui: { key: 'error.remoteSessionArchived' },
      })
    }
    if (promptParts(message).length === 0) throw new Error('prompt has no content')
    const pending: PendingUser = { message, text: promptText(message), signature: '', shape: '', localSeq: -1 }
    runtime.pendingUsers.push(pending)
    if (!runtime.running) {
      runtime.awaitingTurn = runtime.latestTurn + 1
      runtime.awaitingStarted = false
    } else {
      runtime.awaitingStarted = true
    }
    this.#setRunning(runtime, true)
    if (runtime.stopped || runtime.timer === undefined) {
      runtime.stopped = false
      runtime.lastError = null
      this.#schedule(runtime)
    }
    const selection = this.selectionFor(runtime)
    // The selection returned here already excludes models this mirror learned
    // the remote cannot serve, so it is the value to forward as-is.
    if (selection !== undefined) Object.assign(runtime.agent.options, selection)
    try {
      const { text, content } = await this.#promptContent(message, runtime)
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      // Pair the optimistic entry with the text that will come back. Local file
      // references are rewritten on the way out (see `#resolveTextReferences`),
      // and the remote echoes the rewritten text, so recording the original here
      // would leave this entry unmatched — the replayed `user/message` would then
      // be appended as history instead of reusing the bubble the user is looking
      // at. Assignment before the send is what keeps that pairing intact.
      //
      // The signature extends the same discipline to the parts that carry no
      // text: it is computed from what is actually forwarded, so an
      // attachment-only prompt is still identifiable when it comes back.
      pending.text = text
      pending.signature = attachmentSignature(content)
      pending.shape = attachmentShape(content)
      let candidate = selection
      // Skip a selection the remote catalog does not offer, so the common case
      // costs no failed round trip at all. The rejection fallback below stays as
      // the backstop for a catalog that is stale or unavailable.
      if (candidate !== undefined && await this.#selectionUnavailable(runtime, candidate)) {
        rejectSelection(runtime, candidate)
        this.#ctx.logger.warn(
          'dsh-waypoint: remote %s does not offer %s/%s; sending with the remote default model',
          runtime.record.remoteSessionId,
          candidate.provider,
          candidate.model,
        )
        candidate = undefined
      }
      const forwarded = candidate
      try {
        await this.#hosts.promptSession(
          runtime.record.hostId,
          runtime.record.remoteSessionId,
          text,
          mode,
          forwarded,
          content,
        )
      } catch (error) {
        if (forwarded === undefined || !isSelectionRejection(error)) throw error
        // The remote cannot serve this selection, so remember it and resend the
        // same prompt without one. The remote then keeps whatever model it was
        // already using, which is the only model it can actually run.
        rejectSelection(runtime, forwarded)
        this.#ctx.logger.warn(
          'dsh-waypoint: remote %s does not offer %s/%s; resending without a model selection',
          runtime.record.remoteSessionId,
          forwarded.provider,
          forwarded.model,
        )
        // Drop the unusable selection from the agent options too, so a later
        // prompt cannot rediscover it through the options fallback.
        const options = runtime.agent.options as { provider?: string; model?: string; reasoningEffort?: string }
        delete options.provider
        delete options.model
        delete options.reasoningEffort
        await this.#hosts.promptSession(
          runtime.record.hostId,
          runtime.record.remoteSessionId,
          text,
          mode,
          undefined,
          content,
        )
      }
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      // Three outcomes, not one. The echo may have consumed this entry while the
      // send was awaiting its RPC; that is a success whose node is already in the
      // log, so nothing is appended here. A cancel sets its own marker before it
      // clears the queue, which is what tells a stopped prompt from a forwarded
      // one — membership alone cannot, because the echo removes the entry too.
      if (pending.echoed === true) return
      if (pending.cancelled === true || !runtime.pendingUsers.includes(pending)) {
        throw new Error('prompt was cancelled')
      }
      const before = (runtime.session as unknown as { seq: number }).seq
      try {
        runtime.session.append('user/message', messageData(message) as never, { surfaceOp: 'append' } as never)
        pending.localSeq = (runtime.session as unknown as { seq: number }).seq > before
          ? (runtime.session as unknown as { seq: number }).seq - 1
          : -1
      } catch (error) {
        this.#ctx.logger.warn('dsh-waypoint: could not append accepted user message: %s', String(error))
      }
    } catch (error) {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      const index = runtime.pendingUsers.indexOf(pending)
      if (index >= 0) runtime.pendingUsers.splice(index, 1)
      this.#setRunning(runtime, false)
      throw error
    }
  }

  /**
   * Tell the user that one prompt could not be forwarded.
   *
   * Two channels, because they serve different readers. `agent/error` is the
   * machine-readable notification other Host services consume; it lands on the
   * client Session's `lastAgentError`, which **no component renders** — so on its
   * own it is invisible. The queued notice is what the page can actually show:
   * it rides the existing claim heartbeat to a toast, carrying the localized
   * reference and its parameters.
   *
   * The `ui` reference is taken from the error when it has one, so a specific
   * cause (a missing path, a directory) reaches the user verbatim. Anything else
   * — a dropped tunnel, a refused request — falls back to one generic sentence
   * rather than a raw host message, which `messages.ts` forbids rendering.
   *
   * @param runtime - mirror whose prompt failed.
   * @param error - failure as caught.
   */
  #reportPromptError(runtime: MirrorRuntime, error: unknown): void {
    runtime.lastError = error instanceof Error ? error.message : String(error)
    this.#ctx.logger.warn('dsh-waypoint: remote prompt failed: %s', runtime.lastError)
    this.#queueNotice({
      kind: 'mirrorPromptFailed',
      localSessionId: runtime.record.localSessionId,
      ui: error instanceof LocalError && error.ui !== undefined
        ? error.ui
        : { key: 'error.mirrorPromptFailed' },
    })
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/error', {
        agent: runtime.agent,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    } catch (emitError) {
      this.#ctx.logger.warn('dsh-waypoint: prompt error notification failed: %s', String(emitError))
    }
  }

  /**
   * Read every forwardable part of one prompt, as protocol content.
   *
   * Attachments are read from the *local* attachment store, where prompt
   * admission put them, and carried inline to the remote: a staged receipt is
   * per-Host authority and cannot cross the tunnel (see `PromptFilePart`).
   *
   * A text part also carries local file references, and those are resolved here
   * too — see {@link #resolveTextReferences}. The Desktop application turns
   * every non-image file the user picks into an `@<path>` reference instead of
   * an upload (its preload exposes a host-path bridge that the composer prefers
   * over uploading), so on a mirrored Session those paths would otherwise reach
   * the remote as text naming a file that exists only on this machine.
   *
   * Refusals rather than a silent drop:
   *
   * - A `file` part on a host without `session.file-attachment` fails here. An
   *   older agent would `route/not-found` or drop it, and either way the local
   *   transcript would already show the accepted message.
   * - A file whose base64 payload cannot fit the prompt body fails with the
   *   limit named, instead of a generic `request/too-large` from the agent's
   *   framing layer. The 9 MiB figure is the 12 MiB body cap minus base64's
   *   4/3 expansion; keeping both numbers in one place makes the reason clear.
   * - A local path that cannot be forwarded fails with the path named, rather
   *   than being sent as text the remote cannot open.
   *
   * @param message - local user message.
   * @param runtime - mirror that will forward the prompt.
   * @returns flattened text plus ordered content.
   */
  async #promptContent(
    message: unknown,
    runtime: MirrorRuntime,
  ): Promise<{ text: string; content: PromptContentPart[] }> {
    const content: PromptContentPart[] = []
    /** Object ids already forwarded, so one file is never carried twice. */
    const forwarded = new Set<string>()
    const attachments = this.#ctx.get('attachments') as unknown as {
      readImage(ref: unknown): Promise<{
        data: Uint8Array
        mediaType?: unknown
        ref?: { mediaType?: unknown; name?: unknown }
      }>
      readFileStream(ref: unknown, signal?: AbortSignal): AsyncIterable<Uint8Array>
    } | undefined
    for (const part of promptParts(message)) {
      if (part.type === 'text') {
        const resolved = await this.#resolveTextReferences(part.text, runtime, forwarded)
        if (resolved.text !== '') content.push({ type: 'text', text: resolved.text })
        content.push(...resolved.files)
        continue
      }
      if (attachments === undefined) throw new Error('本地附件服务不可用')
      if (part.type === 'image') {
        const stored = await attachments.readImage(part.attachment)
        const mediaType = typeof stored.mediaType === 'string'
          ? stored.mediaType
          : typeof stored.ref?.mediaType === 'string' ? stored.ref.mediaType : undefined
        if (mediaType === undefined) throw new Error('图片缺少 mediaType')
        const name = part.name ?? (typeof stored.ref?.name === 'string' ? stored.ref.name : undefined)
        content.push({
          type: 'image',
          data: Buffer.from(stored.data).toString('base64'),
          mediaType,
          ...name === undefined ? {} : { name },
        })
        continue
      }
      // A file part needs the remote to admit bytes into its own store. Refuse
      // before sending so the user sees a cause, not a message that arrived
      // half-empty.
      if (!this.#hosts.supportsAgent(runtime.record.hostId, 'session.file-attachment')) {
        throw new LocalError('agent/unavailable', 'the remote agent cannot forward file attachments', {
          retryable: false,
          ui: { key: 'error.mirrorAttachmentUnsupported' },
        })
      }
      const data = await readAllBytes(
        attachments.readFileStream(part.attachment),
        MAX_FORWARDED_FILE_BYTES,
        () => new LocalError(
          'request/invalid',
          `attachment exceeds the ${String(MAX_FORWARDED_FILE_MB)} MB forward limit`,
          {
            retryable: false,
            ui: { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_MB } },
          },
        ),
      )
      // An attached file is keyed by its own identity, so the same file arriving
      // again as an `@` reference is not carried twice.
      const identity = attachmentIdentity(part.attachment)
      if (identity !== undefined && forwarded.has(identity)) continue
      if (identity !== undefined) forwarded.add(identity)
      content.push({
        type: 'file',
        data: data.toString('base64'),
        ...part.name === undefined ? {} : { name: part.name },
      })
    }
    const text = content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map(part => part.text)
      .join('\n')
      .trim()
    if (content.length === 0) throw new Error('消息内容为空')
    return { text, content }
  }

  /**
   * Turn `@<local absolute path>` references in one text part into files.
   *
   * The Desktop application resolves a picked non-image file to a path rather
   * than an upload whenever its preload bridge is present, so a mirrored Session
   * receives text where the remote would need bytes. This resolves such a
   * reference against the *local* filesystem and forwards the bytes, replacing
   * the reference with a short note so the remote never sees a path it cannot
   * open.
   *
   * Only an `@`-prefixed absolute path is considered. That restriction is what
   * keeps ordinary prose containing slashes — or a Windows drive letter
   * mentioned in passing — from being read as a file request. The path is then
   * confirmed with `stat`, so the decision to forward rests on the filesystem
   * rather than on how the text looks.
   *
   * TWO `@` SPELLINGS LOOK IDENTICAL IN THE COMPOSER. A path chosen from the
   * remote `@` menu is the *remote* absolute path, which the remote provider
   * spells POSIX, and it must travel as text for the remote to resolve. A path
   * typed or picked locally is an absolute path this machine can hold, and it
   * must become bytes because the remote cannot open it.
   *
   * On a Windows client the two cannot be told apart by shape, and on a POSIX
   * client they are literally the same string — `/data/home/u/proj/README.md`.
   * The discriminator is therefore ownership, not spelling: a path inside the
   * Session's own mirrored workspace came from the remote menu and is left as
   * text ({@link #isRemoteMenuPath}). Everything outside it keeps the local
   * treatment, still gated by {@link isLocalAbsolutePath} so a Windows client
   * never mistakes a POSIX path for one of its own.
   *
   * @param text - one text content part.
   * @param runtime - mirror forwarding the prompt.
   * @param forwarded - object ids already carried, mutated as files are added.
   * @returns the rewritten text plus the file parts it produced.
   */
  async #resolveTextReferences(
    text: string,
    runtime: MirrorRuntime,
    forwarded: Set<string>,
  ): Promise<{ text: string; files: PromptFilePart[] }> {
    const files: PromptFilePart[] = []
    if (!text.includes('@')) return { text, files }
    if (!this.#hosts.supportsAgent(runtime.record.hostId, 'session.file-attachment')) {
      // Without the capability the bytes cannot cross, so a reference would be
      // sent as text the remote cannot read. Say so instead, naming the path.
      // A mention the remote menu produced is not this machine's file at all,
      // so it must not reach this refusal either.
      const reference = localPathReferences(text)
        .find(item => !this.#isRemoteMenuPath(item.path, runtime))
      if (reference === undefined) return { text, files }
      throw new LocalError('agent/unavailable', 'the remote agent cannot forward file attachments', {
        retryable: false,
        ui: { key: 'error.mirrorAttachmentUnsupported' },
      })
    }
    let rewritten = text
    for (const reference of localPathReferences(text)) {
      // A path the remote `@` menu offered is already spelled for the machine
      // that owns it. Forwarding it as text is the whole point: the remote
      // resolves it, and this side never has to be able to open it.
      if (this.#isRemoteMenuPath(reference.path, runtime)) continue
      const resolved = await this.#readLocalFile(reference.path)
      if (resolved === undefined) {
        // The text mentioned an `@absolute-path` that is not a readable local
        // file. That is the one case worth failing loudly: sending it unchanged
        // gives the remote a path from another machine.
        throw new LocalError('request/invalid', `local path is not readable: ${reference.path}`, {
          retryable: false,
          ui: { key: 'error.mirrorLocalPathUnavailable', params: { path: reference.path } },
        })
      }
      if (resolved.kind === 'directory') {
        throw new LocalError('request/invalid', `local path is a directory: ${reference.path}`, {
          retryable: false,
          ui: { key: 'error.mirrorLocalPathIsDirectory', params: { path: reference.path } },
        })
      }
      const identity = `sha256:${createHash('sha256').update(resolved.data).digest('hex')}`
      if (!forwarded.has(identity)) {
        forwarded.add(identity)
        files.push({
          type: 'file',
          data: resolved.data.toString('base64'),
          name: resolved.name,
        })
      }
      // The bytes now travel with the prompt, so the path itself would only
      // name a location this machine has. Keep the reading context, drop the
      // path.
      rewritten = rewritten.split(reference.token).join(`[${resolved.name}]`)
    }
    return { text: rewritten.trim(), files }
  }

  /**
   * Whether an `@` path names a file on the Session's own host.
   *
   * The composer prints one `@` grammar for two machines, and on a POSIX client
   * the two spellings are *identical*: `/data/home/u/proj/README.md` is a
   * plausible local path and a real remote one. Shape alone therefore cannot
   * decide it — which is why the earlier rule (rewrite everything this
   * filesystem could hold) made a remote mention unforwardable on Linux and
   * macOS, the very clients the feature exists for.
   *
   * Ownership decides instead: a path inside the Session's own mirrored
   * workspace is one the remote `@` menu offered, because that menu is the only
   * thing that produces such a path. It travels as text and the remote resolves
   * it. Anything else keeps the local treatment, which is what a file picked
   * from the fallback local list needs.
   *
   * The residual ambiguity — a local file that happens to sit at the same
   * absolute path as the remote workspace — resolves toward the remote, because
   * the Session's own workspace is the stronger claim and the alternative is
   * uploading this machine's bytes under a remote name.
   *
   * A Session in an *ungrouped* record is the exception the lookup above cannot
   * answer: that record deliberately names no checkout, so
   * `remoteContextForRemotePath` declines to attribute anything to it. The menu
   * still searched *that Session's* directory, though, and the mirror knows it
   * from the anchor, so the Session's own root is consulted directly. Without
   * this, a POSIX client refuses a mention its own menu just produced.
   *
   * @param path - the reference's absolute path, quotes already removed.
   * @param runtime - mirror forwarding the prompt.
   * @returns whether the path belongs to the Session's remote workspace.
   */
  #isRemoteMenuPath(path: string, runtime: MirrorRuntime): boolean {
    if (this.remoteContextForRemotePath(path, runtime.record.hostId) !== undefined) return true
    const own = this.remoteFileContext(runtime.record.anchor)
    if (own === undefined) return false
    const root = own.remoteRoot.endsWith('/') ? own.remoteRoot.slice(0, -1) : own.remoteRoot
    if (root === '') return false
    return path === root || path.startsWith(`${root}/`)
  }

  /**
   * Read one local file selected by an `@` reference.
   *
   * `stat` decides, not the text: an `@`-prefixed absolute path is a *candidate*
   * and only the filesystem can say whether it names a readable file. A miss, a
   * directory, or an oversized file each answer distinctly so the caller can
   * report the right cause.
   *
   * @param path - absolute path as written in the prompt.
   * @returns the bytes plus a display name, a directory marker, or undefined.
   */
  async #readLocalFile(
    path: string,
  ): Promise<{ kind: 'file'; data: Buffer; name: string } | { kind: 'directory' } | undefined> {
    let info: Stats
    try {
      info = await stat(path)
    } catch {
      return undefined
    }
    if (!info.isFile()) return info.isDirectory() ? { kind: 'directory' } : undefined
    if (info.size > MAX_FORWARDED_FILE_BYTES) {
      throw new LocalError(
        'request/invalid',
        `local file exceeds the ${String(MAX_FORWARDED_FILE_MB)} MB forward limit: ${path}`,
        {
          retryable: false,
          ui: { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_MB } },
        },
      )
    }
    const data = await readFile(path)
    return { kind: 'file', data, name: basename(path) }
  }

  /** Route cancellation to the remote session only after the remote accepts it. */
  cancel(runtime: MirrorRuntime): void {
    if (this.#detached(runtime)) return
    void this.#hosts.cancelSession(runtime.record.hostId, runtime.record.remoteSessionId).then(() => {
      runtime.awaitingTurn = null
      runtime.awaitingStarted = false
      // Drop the optimistic entries the cancel just invalidated. They are the
      // prompts the remote may or may not have accepted; keeping them would let
      // one of them pair with the next message another client sends.
      // Marked before the array is cleared: the sender needs to know its own
      // entry was cancelled rather than consumed by a remote echo.
      for (const pending of runtime.pendingUsers) pending.cancelled = true
      runtime.pendingUsers.length = 0
      // Stop locally first: the user pressed Stop, so the UI must show a turn
      // that ended. If the remote had already accepted the prompt, its
      // `user/message` arrives later and is appended as ordinary history —
      // visible, rather than swallowed by a stale pending entry.
      this.#closeTurnForCancel(runtime)
      this.#setRunning(runtime, false)
    }).catch(error => {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn('dsh-waypoint: remote cancel failed: %s', runtime.lastError)
      // Keep the local Agent running so the UI can offer Stop again.
      this.#setRunning(runtime, true)
    })
  }

  /**
   * Close the turn a cancel interrupted, so the local projection shows an end.
   *
   * A prompt can be accepted before the remote appends `turn/start`, in which
   * case there is no open turn to close here; the prompt is left to arrive as
   * ordinary history (see `cancel`).
   */
  #closeTurnForCancel(runtime: MirrorRuntime): void {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const boundary = projections?.stateOf?.(runtime.session, 'turnBoundary') as
      | { openTurnStartSeq?: unknown }
      | undefined
    const event = abandonedTurnEnd(boundary, runtime.latestTurn)
    if (event === undefined) return
    try {
      runtime.session.append('turn/end', event as never)
      // Remember it: the remote's own `turn/end` for this turn must not be
      // replayed on top of the one just written.
      runtime.closedTurns.add(event.turn)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not close the cancelled turn of %s: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * Create a blank local Session for a mirrored workspace. The native
   * new-task surface owns its Agent preset selector; the remote Session is
   * created only when the first prompt arrives.
   */
  async startBlankSession(
    hostId: string,
    request: { localWorkspaceId?: string; workspaceId?: string; agentPreset?: string },
  ): Promise<{ localSessionId: string }> {
    const host = this.#hosts.list().find(item => item.id === hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const record = Object.values(this.#state.workspaces).find(workspace => {
      if (workspace.hostId !== hostId || this.#workspaceRemoved(workspace)) return false
      if (request.localWorkspaceId !== undefined) return workspace.localWorkspaceId === request.localWorkspaceId
      return request.workspaceId !== undefined && workspace.remoteWorkspaceId === request.workspaceId
    })
    if (record === undefined || record.localWorkspaceId === undefined || record.remoteWorkspaceId === null) {
      throw new Error('mirrored workspace is not available')
    }
    const requestedPreset = request.agentPreset
    for (const pending of this.#pendingBlanks.values()) {
      if (pending.hostId !== hostId || pending.localWorkspaceId !== record.localWorkspaceId) continue
      if (pending.materializing !== undefined || pending.delegate !== undefined || pending.remoteSessionId !== undefined) continue
      if (requestedPreset !== undefined && this.#agentPresetFor(pending.session) !== requestedPreset) continue
      return { localSessionId: pending.localSessionId }
    }
    return singleFlight(
      this.#blankInFlight,
      `${hostId}:${record.localWorkspaceId}`,
      () => this.#createBlankSession(host, record, requestedPreset),
    )
  }

  async #createBlankSession(
    host: HostView,
    record: WorkspaceRecord,
    requestedPreset: string | undefined,
  ): Promise<{ localSessionId: string }> {
    const localWorkspaceId = record.localWorkspaceId
    const remoteWorkspaceId = record.remoteWorkspaceId
    if (localWorkspaceId === undefined || remoteWorkspaceId === null) throw new Error('mirrored workspace is not available')
    const workspace = this.#workspaceRegistry.get(localWorkspaceId as WorkspaceId)
    if (workspace === undefined) throw new Error('mirrored workspace is not attached')
    await mkdir(record.anchor, { recursive: true })
    const localId = `session-${randomUUID()}`
    const preset = requestedPreset ?? this.#defaultAgentPreset()
    const session = this.#sessions.create(localId as SessionId, {
      meta: {
        cwd: record.anchor,
        ...preset === undefined ? {} : { agentPreset: preset },
      },
    })
    await this.#attach(workspace, session.id)
    try {
      await this.#sessions.flush(session)
    } catch (error) {
      this.#ctx.logger.debug('dsh-waypoint: blank session flush failed: %s', String(error))
    }
    const options = this.#defaultSelection() ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
    const pending = {
      hostId: host.id,
      localSessionId: localId,
      localWorkspaceId,
      remoteWorkspaceId,
      remoteRoot: record.remoteRoot ?? record.anchor,
      anchor: record.anchor,
      workspace,
      session,
    } as PendingBlankSession
    const agent = new LazyRemoteMirrorAgent(this, pending, this.#ctx, options)
    pending.agent = agent
    try {
      const detach = this.#agents.enter(agent as never)
      this.#registrations.set(localId, async () => { detach() })
      this.#pendingBlanks.set(localId, pending)
      await this.#save()
      return { localSessionId: localId }
    } catch (error) {
      const dispose = this.#registrations.get(localId)
      this.#registrations.delete(localId)
      this.#pendingBlanks.delete(localId)
      if (dispose !== undefined) {
        try {
          await dispose()
        } catch (disposeError) {
          this.#ctx.logger.debug('dsh-waypoint: blank rollback detach failed: %s', String(disposeError))
        }
      }
      await this.#archive(session.id)
      throw error
    }
  }

  /** Resolve the mirrored workspace containing a native draft Session. */
  #mirroredWorkspaceFor(session: Session): WorkspaceRecord | undefined {
    const cwd = session.header.cwd
    if (typeof cwd !== 'string') return undefined
    let root: string
    try {
      root = canonicalPath(cwd)
    } catch {
      return undefined
    }
    return Object.values(this.#state.workspaces).find(record => {
      if (record.remoteWorkspaceId === null || record.localWorkspaceId === undefined || this.#workspaceRemoved(record)) return false
      let anchor: string
      try {
        anchor = canonicalPath(record.anchor)
      } catch {
        return false
      }
      return root === anchor || root.startsWith(`${anchor}/`) || root.startsWith(`${anchor}\\`)
    })
  }

  /** Promote the first prompt of a native local draft into a fresh remote mirror. */
  async #promoteNativeDraft(
    agent: { id: SessionId; session: Session },
    messages: readonly unknown[],
    target: WorkspaceRecord,
  ): Promise<void> {
    if (target.remoteWorkspaceId === null || target.localWorkspaceId === undefined) throw new Error('mirrored workspace is unavailable')
    const promotionKey = String(agent.id)
    let promotion = this.#promotions.get(promotionKey)
    if (promotion === undefined) {
      promotion = { hostId: target.hostId, remoteWorkspaceId: target.remoteWorkspaceId, sentMessageIds: new Set() }
      this.#promotions.set(promotionKey, promotion)
    } else if (promotion.hostId !== target.hostId || promotion.remoteWorkspaceId !== target.remoteWorkspaceId) {
      throw new Error('remote promotion target changed')
    }
    const host = this.#hosts.list().find(item => item.id === target.hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const workspace = this.#workspaceRegistry.get(target.localWorkspaceId as WorkspaceId)
    if (workspace === undefined) throw new Error('mirrored workspace is not attached')
    if (promotion.remoteSessionId === undefined) {
      const preset = this.#agentPresetFor(agent.session)
      const created = await this.#hosts.createSession(target.hostId, {
        workspaceId: target.remoteWorkspaceId,
        ...preset === undefined ? {} : { agentPreset: preset },
      })
      if (preset !== undefined && created.agentPreset !== preset) {
        throw new Error(`remote agent selected preset ${created.agentPreset ?? 'unknown'}, expected ${preset}`)
      }
      promotion.remoteSessionId = created.sessionId
    }
    const remoteSessionId = promotion.remoteSessionId
    const summary: RemoteSessionSummary = {
      sessionId: remoteSessionId,
      workspaceId: target.remoteWorkspaceId,
      cwd: target.remoteRoot ?? target.anchor,
      createdAt: new Date().toISOString(),
      live: true,
      eventCount: 0,
    }
    // The remote protocol has no delete-session route. If mirror creation
    // fails after createSession, the empty remote Session remains and the next
    // sync may adopt it; the native draft is intentionally left intact.
    const record = await this.#ensureMirror(host, summary, { workspace, anchor: target.anchor })
    if (record === undefined) throw new Error('could not create the remote mirror')
    promotion.mirrorLocalId = record.localSessionId
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined) throw new Error('remote mirror Agent is unavailable')
    const selection = this.selectionForBlank(agent.session)
    if (selection !== undefined) {
      runtime.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
      Object.assign(runtime.agent.options, selection)
    }
    for (const message of messages) {
      const id = messageIdentityOf(message)
      if (id !== undefined && promotion.sentMessageIds.has(id)) continue
      await this.#sendPrompt(runtime, message, 'queue')
      if (id !== undefined) promotion.sentMessageIds.add(id)
    }
    this.#promotions.delete(promotionKey)
    this.#queueOpenSession(record.localSessionId, promotionKey)
    setTimeout(() => { void this.#archive(agent.id) }, 0)
  }

  /** Materialize the remote Session behind one blank local Session. */
  async materializeBlank(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    if (pending.delegate !== undefined) return pending.delegate
    if (pending.materializing !== undefined) return pending.materializing
    const operation = this.#materializeBlankOnce(pending)
    pending.materializing = operation
    try {
      return await operation
    } finally {
      if (pending.materializing === operation) pending.materializing = undefined
    }
  }

  /** Archive a remote Session that only an abandoned draft ever created. */
  async #archiveAbandonedBlank(pending: PendingBlankSession): Promise<void> {
    const remoteSessionId = pending.remoteSessionId
    if (remoteSessionId === undefined || remoteSessionId === '') return
    // A mounted mirror is torn down first by the caller, so reaching here with a
    // live runtime would mean archiving a Session the projection still reads.
    if (this.#runtimes.has(pending.localSessionId) || this.#registrations.has(pending.localSessionId)) return
    await this.#archiveRemoteSession(pending.hostId, remoteSessionId)
  }

  async #materializeBlankOnce(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    // The draft can be archived (or disposed) during any await below, and the
    // entry that carried it is gone from `#pendingBlanks` once that happens. The
    // marker travels on this object, so each step re-checks it rather than
    // trusting the map.
    if (isAbandonedBlank(pending)) throw blankAbandonedError()
    const host = this.#hosts.list().find(item => item.id === pending.hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const requestedPreset = this.#agentPresetFor(pending.session)
    if (pending.remoteSessionId === undefined) {
      const created = await this.#hosts.createSession(pending.hostId, {
        workspaceId: pending.remoteWorkspaceId,
        ...requestedPreset === undefined ? {} : { agentPreset: requestedPreset },
      })
      if (requestedPreset !== undefined && created.agentPreset !== requestedPreset) {
        throw new Error(`remote agent selected preset ${created.agentPreset ?? 'unknown'}, expected ${requestedPreset}`)
      }
      pending.remoteSessionId = created.sessionId
    }
    if (isAbandonedBlank(pending)) {
      // The Session exists now but its first prompt will never be sent: the
      // protocol has no route to delete it, so it is archived instead of left
      // live and invisible.
      await this.#archiveAbandonedBlank(pending)
      throw blankAbandonedError()
    }
    const remoteSessionId = pending.remoteSessionId
    const ref = key(pending.hostId, remoteSessionId)
    if (this.#state.sessions[ref] === undefined) {
      this.#state.sessions[ref] = {
        hostId: pending.hostId,
        remoteSessionId,
        localSessionId: pending.localSessionId,
        remoteWorkspaceId: pending.remoteWorkspaceId,
        anchor: pending.anchor,
        lastSeq: 0,
        localSeqAtLastSeq: 0,
        updatedAt: new Date().toISOString(),
      }
    }
    const summary: RemoteSessionSummary = {
      sessionId: remoteSessionId,
      workspaceId: pending.remoteWorkspaceId,
      cwd: pending.remoteRoot,
      createdAt: new Date().toISOString(),
      live: true,
      eventCount: 0,
    }
    let record
    try {
      record = await this.#ensureMirror(host, summary, {
        workspace: pending.workspace,
        anchor: pending.anchor,
      }, undefined, pending.agent.inbox)
      if (record === undefined) throw new Error('could not create the remote mirror')
    } catch (error) {
      if (!this.#runtimes.has(pending.localSessionId) && !this.#registrations.has(pending.localSessionId)) {
        try {
          const detach = this.#agents.enter(pending.agent as never)
          this.#registrations.set(pending.localSessionId, async () => { detach() })
        } catch (restoreError) {
          this.#ctx.logger.warn('dsh-waypoint: could not restore lazy Agent %s: %s', pending.localSessionId, String(restoreError))
        }
      }
      throw error
    }
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined) throw new Error('remote mirror Agent is unavailable')
    if (isAbandonedBlank(pending)) {
      // The archive landed while the mirror was mounting. Tear the runtime down
      // instead of handing the caller an Agent that would forward into a Session
      // the sidebar cannot show.
      this.#stopRuntime(pending.localSessionId)
      await this.#archiveAbandonedBlank(pending)
      throw blankAbandonedError()
    }
    this.#pendingBlanks.delete(pending.localSessionId)
    // The draft's queue was moved onto this runtime by `#mountRuntime`, before
    // `#runtimes.set` exposed it — see the comment there for why the order matters.
    // The draft may have been renamed before the remote Session existed, which
    // the interposer correctly wrote locally. The remote Session exists now and
    // the first prompt is about to be forwarded, so this is the one moment the
    // name the user typed can still be handed to the Session that will own it.
    await this.#applyDraftTitle(pending.hostId, remoteSessionId, pending.session)
    return runtime.agent as RemoteMirrorAgent
  }

  /**
   * Hand a renamed draft's title to the remote Session it just materialized.
   *
   * A blank mirror keeps a local rename, because there is no remote Session to
   * rename yet; without this the name disappears the moment the conversation
   * starts, which is the same loss this feature exists to end, one step later.
   *
   * Best effort on purpose. The title is a label, and the prompt that triggered
   * materialization is the user's actual message: failing the whole turn because
   * a rename was refused would trade a lost name for a lost message. Nothing
   * retries it, so a failure is logged with the Session it belongs to.
   *
   * @param hostId - host the Session was created on.
   * @param remoteSessionId - the Session that now exists remotely.
   * @param session - the local draft whose log holds the title.
   */
  async #applyDraftTitle(hostId: string, remoteSessionId: string, session: Session): Promise<void> {
    const title = latestTitle(session)
    if (title === undefined) return
    if (!this.canRenameRemote(hostId)) {
      this.#ctx.logger.debug(
        'dsh-waypoint: host %s cannot rename a remote Session; the draft title %j stays local',
        hostId,
        title,
      )
      return
    }
    try {
      await this.#hosts.renameSession(hostId, remoteSessionId, title)
    } catch (error) {
      // The rename is how a draft's title gets *pinned*: the remote records it
      // with a `user` source, which is what stops its automatic titler from
      // naming the Session after the first message. Losing that is not
      // cosmetic — the sidebar title the user typed will be replaced by the
      // remote's own, on the remote's schedule — and the failure used to exist
      // only in a log nobody reads.
      this.#ctx.logger.warn(
        'dsh-waypoint: could not apply the draft title to remote Session %s: %s',
        remoteSessionId,
        String(error),
      )
      this.#queueNotice({
        kind: 'mirrorRenameFailed',
        localSessionId: String(session.id),
        ui: error instanceof LocalError && error.ui !== undefined
          ? error.ui
          : { key: 'error.mirrorDraftTitleFailed' },
      })
    }
  }

  /** Read the blank Session's selected Agent preset, falling back to its header. */
  #agentPresetFor(session: Session): string | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const selected = projections?.stateOf?.(session, 'agentPreset')
    if (typeof selected === 'string' && selected !== '') return selected
    const header = session.header as { agentPreset?: unknown }
    return typeof header.agentPreset === 'string' && header.agentPreset !== '' ? header.agentPreset : undefined
  }

  #defaultAgentPreset(): string | undefined {
    const presets = this.#ctx.get('agentPresets') as { defaultId?: string } | undefined
    return presets?.defaultId
  }

  /** Log a lazy materialization failure without turning the blank Session into a local run. */
  reportBlankFailure(agent: LazyRemoteMirrorAgent, error: unknown): void {
    this.#ctx.logger.warn('dsh-waypoint: could not start remote Session for %s: %s', agent.id, String(error))
    // Same two channels as `#reportPromptError`: the notice is the one the page
    // can render, and a failure to start the Session must not be silent either.
    this.#queueNotice({
      kind: 'mirrorPromptFailed',
      localSessionId: String(agent.id),
      ui: error instanceof LocalError && error.ui !== undefined
        ? error.ui
        : { key: 'error.mirrorPromptFailed' },
    })
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/error', {
        agent,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    } catch (emitError) {
      this.#ctx.logger.warn('dsh-waypoint: blank Session error notification failed: %s', String(emitError))
    }
  }

  /** Initial model selection used by a blank Agent before the mirror exists. */
  selectionForBlank(session: Session): MirrorModelSelection | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const state = projections?.stateOf?.(session, 'modelSelection') as
      | { pending?: unknown; lastUsed?: unknown }
      | undefined
    const read = (candidate: unknown): MirrorModelSelection | undefined => {
      if (typeof candidate !== 'object' || candidate === null) return undefined
      const record = candidate as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
      return {
        provider: record.provider,
        model: record.model,
        ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
      }
    }
    return read(state?.pending) ?? read(state?.lastUsed) ?? latestSelection(session) ?? this.#defaultSelection()
  }

  /**
   * Drop a rejection record so the picker offers the selection again.
   *
   * The record only reflects the remote catalog at the time of the failure, and
   * it exists to keep the picker honest rather than to gate sending. When the
   * user picks the model again they assert it should work now (for example
   * after installing it on the host), so the stale entry must go.
   */
  forgetRejectedSelection(runtime: MirrorRuntime, selection: MirrorModelSelection): void {
    runtime.rejectedSelections.delete(selectionKey(selection))
  }

  /**
   * Resolve the mirror record for a local Session id.
   *
   * The Settings page needs this to tell a mirrored Session (which has a remote
   * host behind it) from an ordinary local one before offering remote models.
   */
  mirrorFor(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined {
    const record = Object.values(this.#state.sessions)
      .find(entry => entry.localSessionId === localSessionId)
    if (record !== undefined) {
      return { hostId: record.hostId, remoteSessionId: record.remoteSessionId }
    }
    // A brand-new mirrored conversation exists only as a pending blank until the
    // first prompt materializes the remote Session. Its host is already known, so
    // the composer can offer that host's models before anything has been sent —
    // which is exactly when a model is picked.
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) return undefined
    return { hostId: pending.hostId, remoteSessionId: pending.remoteSessionId ?? '' }
  }

  /**
   * Resolve the remote composition a mirrored Session's catalogs answer from.
   *
   * A materialized mirror names its remote Session, and the remote derives the
   * rest from its own observation — its working directory, its preset, and the
   * scoped layers that preset mounted. That is the whole point of forwarding:
   * the local side cannot reproduce those layers, so it must not try to guess
   * them either.
   *
   * A blank mirror names no Session, because none exists until the first prompt.
   * It answers with the preset the draft will be created with plus the remote
   * root, which lets the remote resolve that preset's standing composition
   * *without* creating anything: reading a `/` menu must not make a Session on
   * the other machine.
   *
   * @param localSessionId - candidate local Session id.
   * @returns the host plus one addressing mode, or undefined when this is not a mirror.
   */
  catalogAddressFor(localSessionId: string): {
    readonly hostId: string
    readonly remoteSessionId?: string
    readonly agentPreset?: string
    readonly cwd?: string
  } | undefined {
    const record = Object.values(this.#state.sessions)
      .find(entry => entry.localSessionId === localSessionId)
    if (record !== undefined) {
      // `remoteSessionId` is assigned at creation and never cleared, so a live
      // mirror always has one; the guard keeps a half-built record from asking
      // the remote for a Session it cannot name.
      if (record.remoteSessionId === undefined || record.remoteSessionId === '') return undefined
      return { hostId: record.hostId, remoteSessionId: record.remoteSessionId }
    }
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) return undefined
    // A blank that already materialized has a remote Session and is really the
    // live case; answering the draft form instead would read the default preset
    // rather than the one actually running.
    if (pending.remoteSessionId !== undefined && pending.remoteSessionId !== '') {
      return { hostId: pending.hostId, remoteSessionId: pending.remoteSessionId }
    }
    const preset = this.#agentPresetFor(pending.session) ?? this.#defaultAgentPreset()
    return {
      hostId: pending.hostId,
      ...preset === undefined ? {} : { agentPreset: preset },
      cwd: pending.remoteRoot,
    }
  }

  /**
   * Return the remote Session id behind a mirror, creating it when the mirror is
   * still a draft.
   *
   * A forwarded command needs this where a catalog read does not: the command
   * registry appends its `command/run`/`command/done` lifecycle to the Session,
   * so there must be a Session to append to. Materializing here is the same act
   * as sending the draft's first message, which is exactly what the user did by
   * invoking a command.
   *
   * @param localSessionId - mirrored Session, draft or materialized.
   * @returns the remote Session id.
   * @throws when the Session is not a mirror or the host is not connected.
   */
  async remoteSessionForCommand(localSessionId: string): Promise<string> {
    const live = this.catalogAddressFor(localSessionId)
    if (live === undefined) throw new Error('this Session is not a remote mirror')
    if (live.remoteSessionId !== undefined) return live.remoteSessionId
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) throw new Error('this Session is not a remote mirror')
    await this.materializeBlank(pending)
    const created = this.catalogAddressFor(localSessionId)?.remoteSessionId
    if (created === undefined) throw new Error('the remote Session could not be created')
    return created
  }

  /**
   * Record a model selection on the mirror's own log.
   *
   * The record-only half of {@link installSelection}: it writes the mirror's
   * `model/selection` event, which the existing bridge forwards when nobody else
   * already has, and which a prompt sent in the same tick reads. A user pick
   * belongs in `installSelection` instead — this method does not decide whether
   * the remote needs to be told.
   */
  setSelection(localSessionId: string, selection: MirrorModelSelection): void {
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime === undefined) {
      // A brand-new mirrored conversation has no runtime yet: the remote Session
      // only comes into existence once the first prompt materializes it. Record
      // the choice on the blank Session instead, in the same event the lazy agent
      // reads, so it survives that materialization and the remote runs the model
      // the user picked while looking at its catalog.
      const pending = this.#pendingBlanks.get(localSessionId)
      if (pending === undefined) throw new Error('this Session is not a remote mirror')
      pending.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
      return
    }
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    this.forgetRejectedSelection(runtime, selection)
    runtime.session.append('model/selection', {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
    })
  }

  /** Read the recorded mirror choice, optionally falling back to its initial options. */
  /**
   * The selection this mirror would forward for one local Session.
   *
   * The same question `#sendPrompt` answers, exposed for tests and diagnostics.
   * It is deliberately separate from the Agent façade: a mirror's Agent reports
   * no local route at all (see `RemoteMirrorAgent.model`), so the Agent can no
   * longer be used to observe what a mirror chose.
   * @param localSessionId - local mirror Session.
   * @returns the selection to forward, or undefined when none applies.
   */
  forwardedSelection(localSessionId: string): { provider: string; model: string; reasoningEffort?: string } | undefined {
    const runtime = this.#runtimes.get(localSessionId)
    return runtime === undefined ? undefined : this.selectionFor(runtime)
  }

  selectionFor(runtime: MirrorRuntime, fallbackToOptions = true): { provider: string; model: string; reasoningEffort?: string } | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const state = projections?.stateOf?.(runtime.session, 'modelSelection') as
      | { pending?: unknown; lastUsed?: unknown }
      | undefined
    const read = (candidate: unknown): { provider: string; model: string; reasoningEffort?: string } | undefined => {
      if (typeof candidate !== 'object' || candidate === null) return undefined
      const record = candidate as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
      return {
        provider: record.provider,
        model: record.model,
        ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
      }
    }
    const resolve = (): { provider: string; model: string; reasoningEffort?: string } | undefined =>
      read(state?.pending)
      ?? read(state?.lastUsed)
      ?? latestSelection(runtime.session)
      ?? (fallbackToOptions ? read(runtime.agent.options) : undefined)
    const selection = resolve()
    // A selection the remote already refused is a local preference it cannot
    // serve; treat it as no selection so prompts fall back to the model the
    // remote actually runs instead of repeating the rejected request.
    if (selection !== undefined && selectionRejected(runtime, selection)) {
      return undefined
    }
    return selection
  }

  /**
   * Reconcile one host's catalog into local mirrors.
   *
   * A Session is mirrored **only** when the host attributes it to a registered
   * workspace (`summary.workspaceId`). Nothing is inferred from `cwd`: a Session
   * that runs in a subdirectory of a workspace still belongs to that workspace on
   * the host, and a Session the host keeps outside every workspace belongs
   * *nowhere* here — the Settings page counts sessions per workspace, and this
   * sidebar has no row to put an unattributed one in. Both rules come from the
   * same place: the host's own attribution is the fact; guessing a home for a
   * Session would be this side inventing one.
   * @param host - connected host to reconcile.
   * @param stats - optional collector for a manual pass's "what was skipped".
   */
  async #syncHost(host: HostView, stats?: SyncPassStats): Promise<void> {
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.hostId === host.id) this.#workspaceRemoved(record)
    }
    this.#ensureApprovalStream(host)
    this.#ensureQuestionStream(host)
    await this.#reconcileTestHidden(host)
    // Read once per pass: the getter returns the durable array, so consulting
    // it per Session would be O(sessions x archived).
    const archived = this.#archivedLocalIds()
    const workspaces = await this.#hosts.workspaces(host.id)
    const byId = new Map<string, { workspace: Workspace; anchor: string }>()
    for (const workspace of workspaces) {
      if (isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) {
        if (stats !== undefined) stats.hiddenWorkspaces += 1
        continue
      }
      let local: Workspace | undefined
      try {
        local = await this.#ensureWorkspace(host, workspace)
      } catch (error) {
        // One broken workspace must not end the pass. This loop creating or
        // attaching rows can fail on a single entry (a directory that vanished,
        // a registry write that raced a delete), and letting it escape used to
        // stop every later workspace *and* every Session of this host from
        // reconciling — the same trap `#mirrorOne` already guards for Sessions.
        this.#ctx.logger.warn(
          'dsh-waypoint: could not mirror workspace %s on %s: %s',
          workspace.workspaceId,
          host.id,
          String(error),
        )
        continue
      }
      if (local === undefined) {
        // Removed locally: the row must stay gone, and saying so is what turns a
        // silent "0 added" into an actionable state in the Settings list.
        if (stats !== undefined && this.isWorkspaceRemoved(host.id, workspace.workspaceId, workspace.path)) {
          stats.removedWorkspaces += 1
        }
        continue
      }
      byId.set(workspace.workspaceId, { workspace: local, anchor: this.#anchorFor(local) })
    }
    const all = await this.#hosts.sessions(host.id, undefined, true)
    // An archive set is only present when the agent advertises
    // `session.archive-list`; an older agent must leave the previous flags alone
    // rather than have every mirror read as "not archived".
    if (all.archivedSessionIds !== undefined) {
      await this.#applyRemoteArchiveSet(host.id, new Set(all.archivedSessionIds))
    }
    const subagents = new Set<string>()
    const children: RemoteSessionSummary[] = []
    const failed: string[] = []
    for (const summary of all.sessions) {
      if (this.isSessionWorkspaceRemoved(host.id, summary.workspaceId, summary.cwd)) continue
      if (this.#archivedMirror(host.id, summary.sessionId, archived)) {
        if (stats !== undefined) stats.archivedSessions += 1
        continue
      }
      if (summary.origin === 'subagent') {
        subagents.add(summary.sessionId)
        children.push(summary)
        continue
      }
      const target = summary.workspaceId === null ? undefined : byId.get(summary.workspaceId)
      // Unattributed, or attributed to a workspace this pass could not mirror:
      // there is no row to place it in, and inventing one is what this pass no
      // longer does.
      if (target === undefined) continue
      await this.#mirrorOne(host, summary, target, failed)
    }
    // A mirrored parent transcript carries the remote `subagent/catalog` events,
    // whose child ids name remote Sessions. Mirror each one as a local subagent
    // Session under the mirrored parent that the catalog names, so the client
    // can open that conversation here. Nested children resolve in later passes
    // once their own parent mirror exists.
    let pending = children
    for (let pass = 0; pass < 8 && pending.length > 0; pass += 1) {
      const deferred: RemoteSessionSummary[] = []
      for (const summary of pending) {
        const parent = summary.parentSession === undefined
          ? undefined
          : this.#state.sessions[key(host.id, summary.parentSession)]
        if (parent === undefined) {
          deferred.push(summary)
          continue
        }
        await this.#mirrorOne(host, summary, { anchor: parent.anchor }, failed, parent.localSessionId)
      }
      if (deferred.length === pending.length) break
      pending = deferred
    }
    await this.#pruneMirroredSubagents(host.id, subagents, archived)
    if (failed.length > 0) {
      // One line per pass rather than one per retry: the same Session fails again
      // every pass until its remote is fixed, and the first few ids are enough to
      // find it.
      this.#ctx.logger.warn(
        'dsh-waypoint: %d remote Session(s) could not be mirrored on %s: %s',
        failed.length,
        host.id,
        failed.slice(0, 5).join(', '),
      )
    }
  }

  /**
   * Mirror one remote Session, keeping its failure to itself.
   *
   * `#ensureMirror` reads that Session's remote snapshot and mounts a façade, so
   * anything wrong with the *one* Session — an archived remote, an agent error, a
   * poison event — rejects it. Letting that escape used to reject the whole pass,
   * and since `sync()` only catches per host, every Session listed after it in
   * the same catalog silently stopped reconciling: the mirrors the user was about
   * to open never got their Agent back. Containing the rejection keeps the rest
   * of the catalog moving and names what was skipped.
   * @param host - host whose catalog listed the Session.
   * @param summary - the remote Session to mirror.
   * @param target - workspace and anchor the mirror belongs to.
   * @param failed - collector for the pass-level summary line.
   * @param parentLocalId - local parent when this is a subagent mirror.
   */
  async #mirrorOne(
    host: HostView,
    summary: RemoteSessionSummary,
    target: MirrorTarget,
    failed: string[],
    parentLocalId?: string,
  ): Promise<void> {
    try {
      await this.#ensureMirror(host, summary, target, parentLocalId)
    } catch (error) {
      failed.push(summary.sessionId)
      this.#ctx.logger.warn(
        'dsh-waypoint: could not mirror %s on %s: %s',
        summary.sessionId,
        host.id,
        String(error),
      )
    }
  }

  /**
   * Whether the remote Session behind this mirror is archived locally.
   *
   * An archived mirror is a Session the user deliberately moved out of the
   * sidebar, not one that disappeared. Re-mirroring it on the next sync is what
   * made an archived mirror come back after a restart: the remote catalog still
   * lists the Session, so reconciliation rebuilt the projection every launch.
   *
   * The projection is therefore left alone while it is archived. Nothing is
   * deleted: the record and the in-memory projection stay, so unarchiving still
   * restores the conversation, and no historical record needs migrating. What it
   * does NOT keep is the façade Agent — archiving detached it — so restoring has
   * to remount it (see {@link remountMirror}): a mirrored Session has no
   * persisted log for DSH's own resume to rebuild it from.
   * @param hostId - host owning the remote Session.
   * @param remoteSessionId - remote Session the catalog reported.
   * @param archived - the archive set read once for this sync pass.
   * @returns true when this Session must be skipped for now.
   */
  #archivedMirror(hostId: string, remoteSessionId: string, archived: ReadonlySet<string>): boolean {
    if (archived.size === 0) return false
    const record = this.#state.sessions[key(hostId, remoteSessionId)]
    return record !== undefined && archived.has(record.localSessionId)
  }

  /**
   * The registry's durable archive set, as local Session ids.
   *
   * Guarded rather than assumed: a registry whose startup has not published the
   * archive set yet — or a test double that omits it — must not turn an archive
   * check into a crash, and must never be read as "nothing is archived".
   * @returns the archived local Session ids for this instant.
   */
  #archivedLocalIds(): Set<string> {
    let ids: readonly SessionId[] = []
    try {
      ids = this.#workspaceRegistry.archivedSessionIds ?? []
    } catch (error) {
      this.#ctx.logger.debug('dsh-waypoint: archive set unavailable: %s', String(error))
    }
    return new Set(ids.map(String))
  }

  /** Remove local mirrors of remote subagent Sessions the remote no longer reports. */
  async #pruneMirroredSubagents(
    hostId: string,
    subagents: ReadonlySet<string>,
    archived: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    let changed = false
    for (const [ref, record] of Object.entries(this.#state.sessions)) {
      if (record.hostId !== hostId) continue
      if (record.parentSessionId === undefined || this.#anchorRemoved(hostId, record.anchor)) continue
      if (subagents.has(record.remoteSessionId)) continue
      // An archived mirror keeps its record: dropping it would make the
      // conversation unrecoverable, and the child is absent from `subagents`
      // only because it was skipped as archived, not because it is gone.
      if (archived.has(record.localSessionId)) continue
      const runtime = this.#runtimes.get(record.localSessionId)
      if (runtime !== undefined) {
        runtime.stopped = true
        if (runtime.timer !== undefined) clearTimeout(runtime.timer)
        runtime.stream?.abort()
        runtime.assistant?.abort()
        this.#runtimes.delete(record.localSessionId)
      }
      const registration = this.#registrations.get(record.localSessionId)
      if (registration !== undefined) {
        await registration()
        this.#registrations.delete(record.localSessionId)
      }
      await this.#archive(record.localSessionId as SessionId)
      delete this.#state.sessions[ref]
      changed = true
    }
    if (!changed) return
    for (const [ref, workspace] of Object.entries(this.#state.workspaces)) {
      if (workspace.hostId !== hostId || workspace.remoteWorkspaceId !== null) continue
      const used = Object.values(this.#state.sessions).some(
        session => session.hostId === hostId && session.anchor === workspace.anchor,
      )
      if (used || workspace.removed) continue
      try {
        await this.#deleteLocalWorkspace(workspace)
      } catch {
        // The local row may already be gone; dropping the mirror record is enough.
      }
      delete this.#state.workspaces[ref]
    }
    await this.#save()
  }

  /**
   * Apply the test-only manifest to already-mirrored workspaces. Hidden entries  /**
   * Apply the test-only manifest to already-mirrored workspaces. Hidden entries
   * archive local Sessions and remove the local workspace row; removing an
   * entry unarchives the Sessions and lets the normal sync rebuild the row.
   */
  async #reconcileTestHidden(host: HostView): Promise<void> {
    let changed = false
    const entries = Object.entries(this.#state.workspaces)
      .filter(([, record]) => record.hostId === host.id)
    for (const [ref, record] of entries) {
      const hidden = record.remoteRoot !== undefined
        && isTestHidden(record.remoteRoot, record.remoteWorkspaceId ?? '', this.#testVisibility)
      const tracked = this.#state.testHidden.includes(ref)
      if (hidden) {
        if (record.remoteRoot === undefined || tracked) continue
        for (const session of Object.values(this.#state.sessions)) {
          if (session.hostId !== host.id) continue
          if (session.anchor !== record.anchor) continue
          await this.#archive(session.localSessionId as SessionId)
        }
        try {
          await this.#deleteLocalWorkspace(record)
        } catch (error) {
          this.#ctx.logger.warn('dsh-waypoint: could not hide test workspace %s: %s', ref, String(error))
        }
        this.#state.testHidden.push(ref)
        changed = true
      } else if (tracked) {
        for (const session of Object.values(this.#state.sessions)) {
          if (session.hostId !== host.id) continue
          if (session.anchor !== record.anchor) continue
          try {
            await this.#workspaceRegistry.unarchiveSession(session.localSessionId as SessionId)
          } catch {
            // Removed local Sessions are simply rebuilt by the next sync.
          }
        }
        this.#state.testHidden = this.#state.testHidden.filter(item => item !== ref)
        changed = true
      }
    }
    if (changed) await this.#save()
  }

  async #ensureWorkspace(host: HostView, remote: RemoteWorkspace): Promise<Workspace | undefined> {
    if (this.isWorkspaceRemoved(host.id, remote.workspaceId, remote.path)) return undefined
    const ref = key(host.id, remote.workspaceId)
    const existing = this.#state.workspaces[ref]
    if (existing !== undefined) {
      if (this.#workspaceRemoved(existing)) return undefined
      if (existing.remoteRoot === undefined) {
        existing.remoteRoot = remote.path
        await this.#save()
      }
      // Only a title that changed on the host rewrites the local row. Records
      // written before `remoteTitle` existed have none, so a user's local rename
      // of such a row survives until they rename it here (which records the
      // remote title and re-arms this check).
      if (existing.remoteTitle !== undefined && existing.remoteTitle !== remote.title) {
        await this.#retitleWorkspace(existing, host.id, remote.title)
      }
      if (existing.localWorkspaceId !== undefined) {
        return this.#workspaceRegistry.get(existing.localWorkspaceId as WorkspaceId)
      }
      await mkdir(existing.anchor, { recursive: true })
      const workspace = await this.#workspaceRegistry.create(existing.anchor, existing.title)
      if (existing.removed) return undefined
      existing.localWorkspaceId = String(workspace.id)
      if (this.#workspaceRemoved(existing)) return undefined
      await this.#save()
      return workspace
    }
    const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), safe(remote.workspaceId))
    await mkdir(anchor, { recursive: true })
    const title = `${host.label} · ${remote.title}`
    const workspace = await this.#workspaceRegistry.create(anchor, title)
    this.#state.workspaces[ref] = {
      hostId: host.id,
      remoteWorkspaceId: remote.workspaceId,
      localWorkspaceId: String(workspace.id),
      anchor,
      remoteRoot: remote.path,
      title,
      remoteTitle: remote.title,
      updatedAt: new Date().toISOString(),
    }
    if (this.#workspaceRemoved(this.#state.workspaces[ref]!)) return undefined
    await this.#save()
    return workspace
  }

  /** Best-effort archive of a remote Session created before its local mirror existed. */
  async #archiveAbandonedPromotion(promotion: PromotionState): Promise<void> {
    if (promotion.remoteSessionId === undefined || promotion.mirrorLocalId !== undefined) return
    await this.#archiveRemoteSession(promotion.hostId, promotion.remoteSessionId)
  }

  /** Archive one remote Session left behind by a failed materialization. */
  async #archiveRemoteSession(hostId: string, remoteSessionId: string): Promise<void> {
    try {
      await this.#hosts.archiveSession(hostId, remoteSessionId)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not archive abandoned remote Session %s: %s',
        remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * Whether this host can complete a whole archive round trip.
   *
   * Both halves are required. Archiving the remote is only safe when the remote
   * can be unarchived again: DSH's `ArchivedSessionGate` rejects every model
   * step of an archived Session, so a remote archived by a plugin that cannot
   * unarchive it would leave the local mirror restored-but-dead. When the agent
   * predates either capability the plugin keeps the pre-fix behaviour and
   * archives locally only.
   * @param hostId - host owning the remote Session.
   * @returns true when archive and unarchive can both be forwarded.
   */
  canArchiveRemote(hostId: string): boolean {
    return this.#hosts.supportsAgent(hostId, 'session.archive')
      && this.#hosts.supportsAgent(hostId, 'session.unarchive')
  }

  /**
   * Fork one mirrored Session on the host that owns it, then mirror the child.
   *
   * A fork is not a copy of a log: DSH cuts the child out of the source event
   * prefix **in the process that owns the log**, composes the source Session's
   * preset there, and attaches the child to the source's workspace. Cutting this
   * side's replay instead — what the stock controller does — would answer a local
   * id for a Session with no remote counterpart, no remote preset, and this
   * machine's anchor as its working directory: it would look like a successful
   * fork and could never run. So the cut travels, and the id it returns is bound
   * to a fresh mirror before the caller sees anything.
   *
   * Three answers, the same shape {@link forwardGoal} uses:
   * - `undefined` — this is not a mirrored Session (or it is still a draft, whose
   *   log really is this machine's and holds no completed turn to cut after), so
   *   the caller's own implementation is the right one.
   * - a result — the host forked, and the value is the **local** child Session id,
   *   addressable immediately because its mirror exists before this returns.
   * - a throw — disconnected host, an agent that predates the route, a host that
   *   refuses the cut, or a child that could not be mirrored. Nothing is written
   *   locally in any of those cases, and an older agent is not a delegation case:
   *   the local fork it would fall back to is exactly the empty child the design
   *   forbids.
   *
   * `atSeq` needs translating, and that is the subtle half. The client names a
   * boundary in its **projection's** numbering (the chat's "branch from here"
   * reads a local `turn/end`), while the host cuts its own log: mirror seeds drop
   * events (remote `request/header`s, mirror noise) and inject local ones (the
   * question anchor), so the two numberings diverge. The runtime's
   * `remoteToLocalSeq` table is the authority; {@link #remoteBoundaryFor} applies
   * its exact-or-last-visible rule and refuses a point it cannot express, rather
   * than forwarding a number from a different numbering space.
   *
   * @param localSessionId - the mirrored Session the fork was requested on.
   * @param request - optional local boundary and migration permission.
   * @returns the local child Session id, or undefined when this is not a mirror.
   */
  async forwardFork(
    localSessionId: string,
    request: { readonly atSeq?: number; readonly allowMigration?: boolean },
  ): Promise<{ readonly sessionId: string } | undefined> {
    const target = this.mirrorFor(localSessionId)
    // A draft has no remote Session, and its log is this machine's own, so a fork
    // of it is a local branch by definition — and one DSH will refuse for want of
    // a completed turn. Delegating keeps that answer DSH's own.
    if (target === undefined || target.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.fork')) {
      throw outdatedAgent('fork', hostId, localSessionId)
    }
    const runtime = await this.#forkableRuntime(localSessionId)
    const boundary = this.#remoteBoundaryFor(runtime, request.atSeq)
    if (boundary.kind === 'refused') {
      // The cut the caller asked for cannot be expressed in the host's numbering,
      // and forwarding a number from another numbering space would either land on
      // an unrelated event or fail with a misleading "event N does not exist".
      // Nothing is cut, and the failure says which side of the mapping failed.
      throw new LocalError(
        'mirror/unsupported',
        `session/fork: ${boundary.reason}`,
        {
          retryable: false,
          ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId, hostId },
        },
      )
    }
    const atSeq = boundary.kind === 'seq' ? boundary.seq : undefined
    let child: { readonly sessionId: string }
    try {
      child = await this.#hosts.forkSession(hostId, target.remoteSessionId, {
        ...atSeq === undefined ? {} : { atSeq },
        ...request.allowMigration === undefined ? {} : { allowMigration: request.allowMigration },
      })
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: fork of remote session %s failed on %s: %s',
        target.remoteSessionId,
        hostId,
        String(error),
      )
      // The browser branches on DSH's own fork codes: `migration-required` raises
      // the "open the source Session, then fork" toast with an action, and
      // `fork-unavailable` reports the missing completed turn. The Host Gateway
      // keeps a code only for an error carrying the RemoteError marker, so the
      // refusal is rebuilt in that shape here — a bare rethrow would arrive as
      // `gateway/internal` and turn the actionable case into a silent dead end.
      throw forkRefusalFor(error, target.remoteSessionId) ?? error
    }
    const localChild = await this.ensureRemoteSession(hostId, child.sessionId)
    if (localChild === undefined) {
      // The cut happened, so the child is real and sitting in the host's
      // workspace; only this side's mirror could not be built. Answering the
      // remote id would hand the client an unaddressable Session, so the failure
      // is named and the remote keeps the branch.
      throw new LocalError(
        'mirror/unsupported',
        `session/fork: the host forked session ${target.remoteSessionId} as ${child.sessionId}, but its `
          + `branch could not be mirrored here (host ${hostId}); it is still available in the remote DSH `
          + 'web UI',
        {
          retryable: false,
          ui: { key: 'error.mirrorForkFailed' },
          details: { localSessionId, hostId, remoteSessionId: child.sessionId },
        },
      )
    }
    this.#ctx.logger.info(
      'dsh-waypoint: forked remote session %s as %s, mirrored locally as %s',
      target.remoteSessionId,
      child.sessionId,
      localChild,
    )
    return { sessionId: localChild }
  }

  /**
   * Start one subagent under a mirrored Session on the host that owns it.
   *
   * A subagent is bound to the live parent Agent and runs in the parent's
   * execution world, so a child started here would inherit this machine's empty
   * anchor, none of the parent's tools, and an id no host knows. The host starts
   * it instead, and this side mirrors the child under the mirrored parent — the
   * same placement a remote subagent gets when the remote agent creates one while
   * running a tool.
   *
   * Nothing is written locally before the host answers, and the local mirror is
   * built from the host's own answer, so a refusal leaves both logs unchanged.
   *
   * @param localSessionId - the mirrored Session that becomes the child's parent.
   * @param spec - DSH's activation spec, minus the live Agent and the signal.
   * @returns the child's identity on both sides, or undefined when this Session is
   *   not a mirror (the caller then delegates to DSH's own local start).
   * @throws LocalError for a draft parent, an agent that predates the route, a
   *   backend the host never composed, or a child that could not be mirrored.
   */
  async forwardSubagentStart(
    localSessionId: string,
    spec: ForwardedSubagentSpec,
  ): Promise<ForwardedSubagentStart | undefined> {
    const target = this.mirrorFor(localSessionId)
    // Not a mirror: an ordinary local Session starts its child locally, exactly as
    // it always did, and DSH's own parent binding is already correct there.
    if (target === undefined) return undefined
    if (target.remoteSessionId === '') {
      // A draft's log is this machine's, but a child started under it would still
      // inherit the anchor as its directory — a subagent that looks started and
      // cannot reach the project. Refusing says what to do instead.
      throw new LocalError(
        'mirror/unsupported',
        'subagent start: this Session has no remote Session yet; send its first message before starting a subagent',
        { retryable: false, ui: { key: 'error.mirrorUnsupported' }, details: { localSessionId } },
      )
    }
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'subagent.start')) {
      throw outdatedAgent('subagent start', hostId, localSessionId)
    }
    const directory = spec.cwd === undefined
      ? undefined
      : this.#remoteSubagentDirectory(localSessionId, hostId, spec.cwd)
    const request: StartSubagentRequest = {
      provider: spec.provider,
      label: spec.label,
      prompt: subagentPromptParts(spec.prompt),
      delivery: spec.delivery,
      ...spec.name === undefined ? {} : { name: spec.name },
      ...directory === undefined ? {} : { cwd: directory },
      ...spec.agentPreset === undefined ? {} : { agentPreset: spec.agentPreset },
      ...spec.maxDepth === undefined ? {} : { maxDepth: spec.maxDepth },
      ...spec.outputSchema === undefined ? {} : { outputSchema: spec.outputSchema as Record<string, unknown> },
    }
    let child: { readonly childId: string; readonly name: string }
    try {
      child = await this.#hosts.startRemoteSubagent(hostId, target.remoteSessionId, request)
    } catch (error) {
      throw translatedSubagentStartFailure(error, hostId, localSessionId, spec.provider)
    }
    const localChild = await this.ensureRemoteSession(hostId, child.childId)
    if (localChild === undefined) {
      // The child is real and running on the host; only this side's mirror is
      // missing. The caller is told its start failed, so nothing will ever read
      // that child — stop it rather than leaving an invisible one behind.
      void this.#hosts.cancelSession(hostId, child.childId).catch((error: unknown) => {
        this.#ctx.logger.warn(
          'dsh-waypoint: could not cancel the orphaned remote subagent %s on %s: %s',
          child.childId,
          hostId,
          String(error),
        )
      })
      throw new LocalError(
        'mirror/unsupported',
        `subagent start: the host started ${child.childId} under ${target.remoteSessionId}, but its child could not be `
          + `mirrored here (host ${hostId}); it is still available in the remote DSH web UI`,
        {
          retryable: false,
          ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId, hostId, remoteSessionId: child.childId },
        },
      )
    }
    this.#ctx.logger.info(
      'dsh-waypoint: started remote subagent %s for %s, mirrored locally as %s',
      child.childId,
      target.remoteSessionId,
      localChild,
    )
    return { hostId, remoteSessionId: child.childId, localSessionId: localChild, name: child.name }
  }

  /**
   * Install one model selection on the Session that owns it.
   *
   * The one operation behind both entry points — the Host's own
   * `sessionController.selectModel` (interposed by `remote/namespaces.ts`) and the
   * plugin's `host/session/model` route the model directory commits through. Its
   * state split is the part that cannot be shared with either caller:
   *
   * - a **draft** has no remote Session yet, so the choice is recorded on the blank
   *   Session the first prompt materializes (the remote then runs that model);
   * - a **materialized** mirror records the selection locally *and* forwards it, so a
   *   prompt sent in the same tick already carries it while the remote's own log
   *   gains the choice — the local append is what keeps those two from disagreeing
   *   during the round trip, and `handlingSelection` keeps the local-event listener
   *   from forwarding the same choice a second time.
   *
   * @param localSessionId - the mirrored Session whose model changes.
   * @param selection - exact provider, model and optional reasoning effort.
   * @returns false when this Session is not a mirror (the caller then delegates).
   */
  async installSelection(localSessionId: string, selection: MirrorModelSelection): Promise<boolean> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return false
    if (target.remoteSessionId === '') {
      this.setSelection(localSessionId, selection)
      return true
    }
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime === undefined) {
      // A materialized mirror with no mounted runtime cannot update a live façade;
      // the fresh record is what the next prompt reads, and the remote receives it
      // with that prompt.
      this.setSelection(localSessionId, selection)
      return true
    }
    runtime.handlingSelection = true
    try {
      this.setSelection(localSessionId, selection)
    } finally {
      runtime.handlingSelection = false
    }
    await this.#hosts.selectModel(hostId, target.remoteSessionId, {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    })
    return true
  }

  /**
   * Record one approval policy on the host that runs a mirrored Session.
   *
   * The stock method appends `approval/policy` here and then injects the notice
   * that explains the change — an injection the façade implements as a no-op. The
   * result is a policy this machine shows, a host that never adopted it, and a user
   * who was told nothing. Forwarding keeps the record where the agent loop reads
   * it, and the replayed event carries both the policy and its notice back.
   *
   * @param localSessionId - Session whose policy changes.
   * @param policy - `ask` or `never`.
   * @returns false when this Session is not a mirror (the caller then delegates).
   */
  async forwardApprovalPolicy(
    localSessionId: string,
    policy: 'ask' | 'never',
  ): Promise<boolean> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') return false
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.approval')) {
      throw outdatedAgent('approval policy', hostId, localSessionId)
    }
    await this.#hosts.setApprovalPolicy(hostId, target.remoteSessionId, policy)
    return true
  }

  /**
   * Translate the directory a caller asked a child to start in.
   *
   * DSH resolves a relative request against the parent, so an absent `cwd` needs
   * no translation. What arrives here is either a path in the anchor's namespace
   * (a caller that read the Session's header) or one already in the remote world
   * (a child of a `/cd`ed parent); only the first has to be rewritten, and a path
   * outside this host's mirrored workspaces cannot name a directory there.
   */
  #remoteSubagentDirectory(localSessionId: string, hostId: string, cwd: string): string {
    // A remote absolute path is already in the namespace the host resolves in.
    if (cwd.startsWith('/')) return cwd
    const workspace = this.remoteFileContext(cwd)
    if (workspace === undefined || workspace.hostId !== hostId) {
      throw new LocalError(
        'mirror/unsupported',
        `subagent start: "${cwd}" is not a directory on ${hostId}, so the child cannot start there`,
        { retryable: false, ui: { key: 'error.mirrorUnsupported' }, details: { localSessionId, hostId } },
      )
    }
    return belowAnchor(workspace.anchor, workspace.remoteRoot, cwd)
  }

  /**
   * Wait for one forwarded child's turn to end and report what it produced.
   *
   * The settlement signal is the child's mirrored log: `turn/end` is appended
   * there whether the mirror streamed it or polled for it, so this needs no
   * second route to the host. A child whose turn already ended before anyone
   * asked answers immediately — a fast child otherwise leaves the caller waiting
   * for an event it has already missed.
   *
   * @param start - the child this side started.
   * @returns the child's final answer and stop reason.
   */
  awaitForwardedSubagent(start: ForwardedSubagentStart): Promise<ForwardedSubagentResult> {
    const localId = start.localSessionId
    const local = this.#sessions.get(localId as SessionId)
    if (local === undefined) {
      // The mirror was dropped between the start and this call; there is nothing
      // left that could ever record a turn end, so the caller is told, not hung.
      return Promise.resolve({ output: [], stopReason: 'error' })
    }
    const settled = forwardedResultFrom(local.snapshotEvents())
    if (settled !== undefined) return Promise.resolve(settled)
    return new Promise<ForwardedSubagentResult>(resolve => {
      const settle = (result: ForwardedSubagentResult): void => {
        const entry = this.#forwardedResults.get(localId)
        if (entry === undefined) return
        this.#forwardedResults.delete(localId)
        entry.off()
        resolve(result)
      }
      const off = this.#ctx.on('session/event' as never, ((session: { readonly id: string }, event: SessionEvent) => {
        if (String(session.id) !== localId) return
        if (event.type !== 'turn/end') return
        settle(forwardedResultFrom(local.snapshotEvents()) ?? { output: [], stopReason: 'aborted' })
      }) as never)
      this.#forwardedResults.set(localId, { settle, off })
    })
  }

  /**
   * Stop one child this side started, and settle its activation result.
   *
   * Two steps that must not be separated: the host owns the child's process, and
   * the promise a caller awaits is settled here. A cancel the host refuses — and
   * it refuses one for a child that already finished, because there is no active
   * turn left — is not a teardown failure: the child is stopped either way, and
   * `dispose` has no recovery step to offer. An unhandled rejection here would
   * become a plugin error card over a workflow that already succeeded.
   *
   * @param start - the child this side started.
   */
  async stopForwardedSubagent(start: ForwardedSubagentStart): Promise<void> {
    try {
      await this.#hosts.cancelSession(start.hostId, start.remoteSessionId)
    } catch (error) {
      this.#ctx.logger.debug(
        'dsh-waypoint: could not cancel the remote subagent %s on %s: %s',
        start.remoteSessionId,
        start.hostId,
        String(error),
      )
    } finally {
      this.#forwardedResults.get(start.localSessionId)?.settle({ output: [], stopReason: 'aborted' })
    }
  }

  /**
   * The mounted runtime of a mirror a fork names, remounting it once if needed.
   *
   * A fork reads the runtime's seq table, and a mirror whose façade was detached
   * (archived then restored, or a Session the client just switched to) has none.
   * Mounting is the same repair the open heartbeat performs, so it cannot fail
   * for a reason the caller would want to handle differently. A runtime that is
   * still stopped after the attempt is reported as absent: its seq table is the
   * one it had when it stopped, and a boundary translated through it could name
   * an event this projection no longer shows.
   * @param localSessionId - mirrored Session the fork was requested on.
   * @returns the runtime, or undefined when it could not be mounted.
   */
  async #forkableRuntime(localSessionId: string): Promise<MirrorRuntime | undefined> {
    const mounted = this.#runtimes.get(localSessionId)
    if (mounted !== undefined && !mounted.stopped) return mounted
    await this.remountMirror(localSessionId)
    const remounted = this.#runtimes.get(localSessionId)
    return remounted !== undefined && !remounted.stopped ? remounted : undefined
  }

  /**
   * Translate a projection seq into the source event seq a remote fork names.
   *
   * The two logs are different numbering spaces, so this is a translation and
   * never a guess. `remoteToLocalSeq` is the authority: the mirror records where
   * every remote event landed, and it is not injective — several remote events can
   * map to one local seq (noise that was filtered, or an event that projected
   * nothing) — while a few local events have no remote counterpart at all (the
   * question anchor, optimistic queue messages, and the synthetic `turn/end`
   * `mirror/recovery.ts` writes for a turn the host abandoned).
   *
   * The rule, in order:
   *
   * 1. **Exact** — the requested local seq is where remote events landed: answer
   *    the largest of them, so a point standing for several events includes all.
   * 2. **Last visible** — the point is local-only (the abandoned-turn case the
   *    chat's "branch from here" can actually produce): answer the greatest remote
   *    seq whose position is *below* the request. That is "the last remote event
   *    this projection had shown", and the host supports it: a cut inside an open
   *    turn is closed with synthetic `forked` closers (`buildForkSeed`), which is
   *    part of its contract rather than a degradation.
   * 3. **Refuse** — nothing is mapped at or below the request, or the mirror is not
   *    mounted so the table cannot be read. Forwarding a number from another
   *    numbering space could land on an unrelated event, or fail with a misleading
   *    "event N does not exist"; both are the silent-wrong-cut class this plugin
   *    refuses elsewhere.
   *
   * @param runtime - mounted runtime whose table to read, when there is one.
   * @param localSeq - boundary in the local projection's numbering, if any.
   * @returns the boundary to forward, "none" when the caller named none, or the
   *   reason no boundary can be expressed.
   */
  #remoteBoundaryFor(runtime: MirrorRuntime | undefined, localSeq: number | undefined): ForkBoundary {
    if (localSeq === undefined) return { kind: 'none' }
    if (runtime === undefined) {
      return {
        kind: 'refused',
        reason: 'this mirror is not mounted, so the requested fork point cannot be translated into the '
          + 'host\'s numbering; open the Session and try again',
      }
    }
    let exact: number | undefined
    let below: { remoteSeq: number; localSeq: number } | undefined
    const window = runtime.replayWindow
    for (const [remoteSeq, mappedLocal] of runtime.remoteToLocalSeq) {
      // A restored table covers the tail of the remote log only. Outside that
      // range the absence of an entry means "not known", not "not there", so a
      // cut below it has to be refused rather than approximated.
      if (window !== undefined && (remoteSeq < window.first || remoteSeq > window.last)) continue
      if (mappedLocal === localSeq) {
        if (exact === undefined || remoteSeq > exact) exact = remoteSeq
        continue
      }
      if (mappedLocal > localSeq) continue
      if (below === undefined || remoteSeq > below.remoteSeq) below = { remoteSeq, localSeq: mappedLocal }
    }
    if (exact !== undefined) return { kind: 'seq', seq: exact }
    if (below !== undefined) {
      this.#ctx.logger.debug(
        'dsh-waypoint: fork boundary local %d is local-only; cutting at remote %d (local %d)',
        localSeq,
        below.remoteSeq,
        below.localSeq,
      )
      return { kind: 'seq', seq: below.remoteSeq }
    }
    return {
      kind: 'refused',
      reason: window === undefined
        ? `local event ${String(localSeq)} has no remote event at or before it, so the host cannot `
          + 'express this cut'
        : `local event ${String(localSeq)} falls outside the remote range this mount could verify `
          + `(remote ${String(window.first)}–${String(window.last)}), so the host cannot express it; `
          + 'open the Session and try again',
    }
  }

  /**
   * Performs one goal operation on the host that owns the Session.
   *
   * A goal is durable Session state whose writer is the process running the
   * conversation. Appending `goal/change` here would publish a banner the remote
   * never sees and, worse, could arm this side's continuation driver for a goal
   * that does not exist on the machine doing the work. Forwarding makes the
   * remote the writer, and the replayed event is what updates the local
   * projection — so `goals.get` keeps working unchanged.
   *
   * Three answers, deliberately distinct:
   * - `undefined` — this is not a mirrored Session, so there is nothing remote to
   *   reach and the caller's own implementation is the correct one.
   * - a result — the remote committed the change; the value is the remote's own
   *   view.
   * - a throw — the host is not connected, its agent predates the route, or the
   *   remote refused. Nothing was written locally, and the operation reports
   *   failure. An older agent is *not* a delegation case: the local write it used
   *   to fall back to is the banner-that-never-left the design exists to remove,
   *   so it gets the same answer a disconnected host does.
   * @param localSessionId - the mirrored Session the operation was addressed to.
   * @param request - operation and its fields.
   * @returns the remote's answer, or undefined for a Session that is not mirrored.
   */
  async forwardGoal(localSessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult | undefined> {
    const mirror = this.mirrorFor(localSessionId)
    if (mirror === undefined) return undefined
    const hostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.goals')) {
      // An older agent is not an invitation to write the goal here: the local
      // banner would be exactly the divergence this method exists to end. The
      // operation did not happen, and that is what it reports.
      throw outdatedAgent('goal operation', hostId, localSessionId)
    }
    // A draft has no remote Session until something is sent. Creating it here is
    // the same act as the draft's first prompt — the user's `/goal` is equally a
    // statement that the conversation should exist — and without it there is no
    // process to own the goal.
    const remoteSessionId = mirror.remoteSessionId === ''
      ? await this.remoteSessionForCommand(localSessionId)
      : mirror.remoteSessionId
    try {
      return await this.#hosts.goalOperation(hostId, remoteSessionId, request)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: goal operation %s failed on %s for %s: %s',
        request.op,
        hostId,
        remoteSessionId,
        String(error),
      )
      throw error
    }
  }

  /**
   * Saves one Team mode selection on the host that owns the Session.
   *
   * Same reasoning as {@link forwardGoal}, for the `team/mode` event: a local
   * append toggles this side's UI while the remote's own Team machinery keeps its
   * previous state, which is the worst possible pair.
   * @param localSessionId - the mirrored Session the toggle was used on.
   * @param enabled - requested mode.
   * @returns the applied mode, or undefined for a Session that is not mirrored.
   */
  async forwardTeamMode(localSessionId: string, enabled: boolean): Promise<boolean | undefined> {
    const mirror = this.mirrorFor(localSessionId)
    if (mirror === undefined) return undefined
    const hostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.team')) {
      // Same rule as goals: toggling the banner locally would leave the remote's
      // own Team machinery on its previous setting, which is the worst pair.
      throw outdatedAgent('Team mode', hostId, localSessionId)
    }
    const remoteSessionId = mirror.remoteSessionId === ''
      ? await this.remoteSessionForCommand(localSessionId)
      : mirror.remoteSessionId
    const applied = await this.#hosts.setTeamMode(hostId, remoteSessionId, enabled)
    return applied.enabled
  }

  /**
   * Streams the remote host's job roster for one mirrored Session.
   *
   * The roster is the one read where a local answer is worse than a refusal: an
   * empty list cannot be told apart from "nothing is running", and the person
   * watching a long build is exactly the one who looks.
   * @param localSessionId - the mirrored Session whose jobs to list.
   * @param signal - consumer cancellation, forwarded to the remote stream.
   * @returns the remote frames, or undefined for a Session that is not mirrored.
   */
  forwardJobs(localSessionId: string, signal: AbortSignal): AsyncIterable<RemoteJobListFrame> | undefined {
    const mirror = this.mirrorFor(localSessionId)
    // A draft has no remote Session, and therefore no remote job that could
    // belong to it. Delegating is the honest answer, not a forwarded empty read.
    if (mirror === undefined || mirror.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.jobs')) {
      // A local roster would be empty, and an empty roster asserts "nothing is
      // running on this machine" — a false statement about the remote that the
      // person watching a long build is most likely to act on. The failure is
      // delivered through the stream because that is how this method reports:
      // returning it as a rejected *iteration* keeps the wire shape unchanged.
      return this.#failingStream(outdatedAgent('job roster', hostId, localSessionId))
    }
    const remoteSessionId = mirror.remoteSessionId
    return this.#followRemoteJobs(hostId, remoteSessionId, signal)
  }

  /**
   * Streams one remote job's retained output and settlement.
   *
   * `jobId` names a job in the remote registry — this process has no such job, so
   * the only thing it can do with the id is forward it.
   * @param localSessionId - the mirrored Session the job belongs to.
   * @param jobId - remote registry id, as the forwarded roster reported it.
   * @param from - absolute byte offset to resume from.
   * @param signal - consumer cancellation.
   * @returns the remote frames, or undefined for a Session that is not mirrored.
   */
  forwardJobOutput(
    localSessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncIterable<RemoteJobFollowFrame> | undefined {
    const mirror = this.mirrorFor(localSessionId)
    if (mirror === undefined || mirror.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.jobs')) {
      return this.#failingStream(outdatedAgent('job output', hostId, localSessionId))
    }
    const remoteSessionId = mirror.remoteSessionId
    return this.#followRemoteJobOutput(hostId, remoteSessionId, jobId, from, signal)
  }

  /**
   * A stream whose only outcome is a failure.
   *
   * The two job reads are Remote *stream* methods, so they cannot report by
   * throwing: the caller receives an iterable and learns what happened when it
   * starts consuming. Throwing on the first `next()` is therefore the same
   * failure a broken SSE stream produces, and it keeps the wire shape intact.
   * @param error - the failure to raise when the consumer asks for a frame.
   */
  async *#failingStream<T>(error: Error): AsyncGenerator<T> {
    throw error
  }

  /** One host's roster stream, as the async iterable a Remote stream method returns. */
  async *#followRemoteJobs(
    hostId: string,
    remoteSessionId: string,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteJobListFrame> {
    yield* this.#hosts.followJobs(hostId, remoteSessionId, signal)
  }

  /** One host's job-output stream. */
  async *#followRemoteJobOutput(
    hostId: string,
    remoteSessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncGenerator<RemoteJobFollowFrame> {
    yield* this.#hosts.followJobOutput(hostId, remoteSessionId, jobId, from, signal)
  }

  /**
   * Require that a mirrored Session's host is connected before forwarding.
   *
   * A disconnected host must fail the operation rather than fall back to a local
   * write: the design forbids a silent divergence, and "the host is not connected"
   * is a fact the user can act on.
   * @param localSessionId - the mirrored Session, for the message.
   * @param hostId - owning host.
   * @returns the host id, unchanged.
   * @throws LocalError when that host is not connected.
   */
  #requireConnectedHost(localSessionId: string, hostId: string): string {
    const phase = this.#hosts.list().find(host => host.id === hostId)?.phase
    if (phase === 'connected') return hostId
    throw new LocalError(
      'host/not-connected',
      `the remote host owning this mirrored Session is not connected (${phase ?? 'unknown'}), `
        + `so the operation was not forwarded; nothing was written locally either`,
      {
        retryable: true,
        ui: { key: 'error.hostNotConnected' },
        details: { localSessionId, hostId },
      },
    )
  }

  /**
   * Archive the remote Session behind one local mirror, and stop its mirror.
   *
   * Called by the host-side archive interposer after the local archive has
   * already been written, so the sidebar is consistent even if the remote call
   * fails. A failure is reported, never thrown: the local archive stands, and
   * the sync pass keeps an archived mirror from being recreated.
   * @param localSessionId - the local mirror Session a user archived.
   * @returns the remote Session id that was archived, when one was.
   */
  async archiveRemoteFor(localSessionId: string): Promise<string | undefined> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return undefined
    // Mark the draft before either branch runs. A first prompt may be
    // materializing right now — `createSession` in flight, or the mirror
    // mounting — and that work must stop instead of forwarding into a Session the
    // user has already archived. The marker lives on the pending object the
    // materialization holds, so it is still readable after the map entry drops;
    // reading `remoteSessionId` alone cannot tell this window apart from an
    // ordinary materialized mirror.
    const drafting = this.#pendingBlanks.get(localSessionId)
    if (drafting !== undefined) drafting.abandoned = true
    if (target.remoteSessionId === '') {
      // A blank mirror has no remote Session yet. Drop the pending entry so the
      // first prompt cannot materialize one after the user archived it.
      this.#abandonBlank(localSessionId)
      return undefined
    }
    this.#stopRuntime(localSessionId)
    try {
      await this.#hosts.archiveSession(target.hostId, target.remoteSessionId)
      return target.remoteSessionId
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not archive remote Session %s for local %s: %s',
        target.remoteSessionId,
        localSessionId,
        String(error),
      )
      // The local archive stands, so the row is hidden and cannot be remounted,
      // but the remote Session is still live and any running turn was not
      // stopped. Nothing else will retry this, so the user is told instead of
      // being left to discover it in the remote UI.
      this.#queueNotice({ 
        kind: 'remoteArchiveFailed',
        localSessionId,
        hostId: target.hostId,
        remoteSessionId: target.remoteSessionId,
      })
      return undefined
    }
  }

  /**
   * Hand one pending notice to the next client poll.
   *
   * Notices ride the existing `host/session/open/claim` heartbeat rather than a
   * new endpoint: the client already polls it twice a second while the page is
   * visible, so a failure reaches a toast without adding protocol surface. Each
   * entry is delivered once; a notice nobody collects ages out rather than
   * greeting the user with ancient failures after a reconnect.
   * @param notice - what happened, for the client to localize.
   */
  #queueNotice(notice: MirrorNotice): void {
    const now = Date.now()
    this.#notices = this.#notices.filter(entry => entry.expiresAt > now)
    this.#notices.push({ ...notice, expiresAt: now + NOTICE_TTL_MS })
    // A burst of failures must not become a wall of toasts.
    if (this.#notices.length > MAX_PENDING_NOTICES) {
      this.#notices.splice(0, this.#notices.length - MAX_PENDING_NOTICES)
    }
  }

  /**
   * Consume every notice the client has not seen yet.
   *
   * Called by the claim endpoint so delivery needs no extra request. The caller
   * renders each entry with its own locale; this side never sends prose.
   * @returns notices to show, oldest first.
   */
  takeNotices(): MirrorNotice[] {
    const now = Date.now()
    const ready = this.#notices.filter(entry => entry.expiresAt > now)
    this.#notices = []
    return ready
  }

  /**
   * Unarchive the remote Session behind one local mirror.
   *
   * Runs before the local unarchive so a failure leaves both sides archived: a
   * local Session whose remote is still archived would be restored into a state
   * where every prompt is silently rejected. The remote call is idempotent, so
   * no record of "who archived it" is needed here or in `mirrors.json`.
   * @param localSessionId - the local mirror Session a user is restoring.
   * @throws when the remote could not be unarchived; the local archive is kept.
   */
  async unarchiveRemoteFor(localSessionId: string): Promise<void> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') return
    try {
      await this.#hosts.unarchiveSession(target.hostId, target.remoteSessionId)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn(
        'dsh-waypoint: could not unarchive remote Session %s for local %s: %s',
        target.remoteSessionId,
        localSessionId,
        detail,
      )
      throw error
    }
  }

  /**
   * Whether this host can write a title on behalf of a mirrored Session.
   *
   * Unlike the archive pair there is no companion capability to require: an
   * agent without `session.rename` keeps renaming the local projection, which is
   * the pre-fix behaviour and a smaller harm than refusing the action.
   * @param hostId - host owning the remote Session.
   * @returns true when the agent serves the rename route.
   */
  canRenameRemote(hostId: string): boolean {
    return this.#hosts.supportsAgent(hostId, 'session.rename')
  }

  /**
   * Rename the remote Session behind one local mirror.
   *
   * Called by the host-side rename interposer *before* anything is written
   * locally, so a refusal leaves the old title in both logs. The remote's own
   * `session/title` event is what updates the projection afterwards; nothing
   * here appends a local copy, because a second writer would be overwritten by
   * the next replayed event and the rename would silently revert.
   *
   * @param localSessionId - the mirrored Session a user renamed.
   * @param title - the title to store, as the caller framed it.
   * @returns the title the remote accepted, plus this log's current head as the
   * optimistic `seq` a caller reports before the replayed event lands.
   * @throws when the Session is not a mirror or the host refuses the rename.
   */
  async renameRemoteFor(localSessionId: string, title: string): Promise<{ title: string; seq: number }> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') {
      throw new Error('this Session is not a remote mirror')
    }
    const accepted = await this.#hosts.renameSession(target.hostId, target.remoteSessionId, title)
    return { title: accepted.title, seq: this.#localHeadSeq(localSessionId) }
  }

  /**
   * The local log's current head for one Session.
   *
   * A rename reports it because the event it describes has not been appended
   * yet: the client uses it only to place an optimistic label, and the replayed
   * event supersedes it. A Session with no runtime yet falls back to the store,
   * so the answer stays the length of the log rather than a made-up zero.
   */
  #localHeadSeq(localSessionId: string): number {
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime !== undefined) return runtime.session.seq
    return this.#sessions.get(localSessionId as SessionId)?.seq ?? 0
  }

  /** Detach a blank mirror so it can never materialize a remote Session. */
  #abandonBlank(localSessionId: string): void {
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) return
    this.#pendingBlanks.delete(localSessionId)
    const registration = this.#registrations.get(localSessionId)
    this.#registrations.delete(localSessionId)
    if (registration !== undefined) {
      void registration().catch(error => {
        this.#ctx.logger.debug('dsh-waypoint: blank detach failed: %s', String(error))
      })
    }
  }

  /** Detach a mirror runtime without touching the native archive state. */
  #stopRuntime(localSessionId: string): void {
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime !== undefined) {
      runtime.stopped = true
      if (runtime.timer !== undefined) clearTimeout(runtime.timer)
      runtime.stream?.abort()
      runtime.assistant?.abort()
      this.#setRunning(runtime, false)
      this.#runtimes.delete(localSessionId)
    }
    const registration = this.#registrations.get(localSessionId)
    if (registration === undefined) return
    this.#registrations.delete(localSessionId)
    void registration().catch(error => {
      this.#ctx.logger.debug('dsh-waypoint: mirror detach failed: %s', String(error))
    })
  }

  #ensureApprovalStream(host: HostView): void {
    if (this.#approvalStreams.has(host.id)) return
    const controller = new AbortController()
    this.#approvalStreams.set(host.id, controller)
    void (async () => {
      try {
        for await (const frame of this.#hosts.followApprovals(host.id, controller.signal)) {
          if (frame.type === 'request') void this.#handleApproval(host.id, frame.request)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.#ctx.logger.warn('dsh-waypoint: approval stream %s failed: %s', host.id, String(error))
        }
      } finally {
        this.#approvalStreams.delete(host.id)
      }
    })()
  }

  async #handleApproval(hostId: string, request: RemoteApprovalRequest): Promise<void> {
    // A reconnecting approval stream replays pending requests. The same remote
    // approval must become one local pending event, not one per replay/client.
    const approvalKey = `${hostId}\u0000${request.sessionId}\u0000${request.id}`
    if (this.#approvingApprovals.has(approvalKey)) return
    this.#approvingApprovals.add(approvalKey)
    try {
      await this.#dispatchApproval(hostId, request)
    } finally {
      this.#approvingApprovals.delete(approvalKey)
    }
  }

  async #dispatchApproval(hostId: string, request: RemoteApprovalRequest): Promise<void> {
    const runtime = [...this.#runtimes.values()].find(
      item => item.record.hostId === hostId && item.record.remoteSessionId === request.sessionId,
    )
    if (runtime === undefined) {
      const mirror = this.#state.sessions[key(hostId, request.sessionId)]
      // Detaching the local mirror must not reject later remote tool calls.
      // Leave this decision to another client or the remote approval policy.
      if (mirror !== undefined && Object.values(this.#state.workspaces).some(workspace =>
        workspace.hostId === hostId && workspace.anchor === mirror.anchor && workspace.removed)) return
      // The mirror Session may not be mounted yet (the approval stream starts
      // before the first session sync). Hold the request and dispatch it when
      // the local runtime exists instead of denying it here.
      this.#enqueueApproval(hostId, request)
      return
    }
    // The Session's visibility is not a gate, for the reason `#dispatchQuestion`
    // spells out: a pending approval belongs to its Session, so it is published
    // against that Session and the Session list reports it as `等待审批`. Holding
    // it back until the user happened to open the Session left the remote tool
    // call blocked with no sign anywhere. Never answer it on the user's behalf.
    if (!this.isSessionVisible(runtime.record.localSessionId)) {
      this.#ctx.logger.debug(
        'dsh-waypoint: approval %s belongs to %s, which is not on screen; publishing it anyway so the Session list reports it',
        request.id,
        runtime.record.localSessionId,
      )
    }
    const local = new AbortController()
    let outcome: ApprovalOutcome = 'unavailable'
    try {
      const waterfall = this.#ctx.waterfall as unknown as (
        thisArg: unknown,
        name: string,
        request: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>
      outcome = await waterfall(
        scopeTarget(runtime.agent as never, runtime.agent as never),
        'approval/request',
        {
          agent: runtime.agent as never,
          toolName: request.toolName,
          ...request.callId === undefined ? {} : { callId: request.callId as never },
          ...request.reason === undefined ? {} : { reason: request.reason },
          ...request.displayReason === undefined ? {} : { displayReason: request.displayReason },
          signal: local.signal,
        },
        async () => 'unavailable',
      ) as ApprovalOutcome
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: local approval bridge failed: %s', String(error))
      outcome = 'unavailable'
    }
    if (runtime.stopped) return
    await this.#hosts.answerApproval(hostId, request.id, outcome).catch(error => {
      this.#ctx.logger.warn('dsh-waypoint: approval answer failed: %s', String(error))
    })
  }

  #ensureQuestionStream(host: HostView): void {
    if (this.#questionStreams.has(host.id)) return
    // An agent that cannot answer has nothing to say; the remote browser keeps
    // the question and this host behaves exactly as it did before the bridge.
    // A hosts service that cannot answer the capability question at all (a test
    // double, or a host whose info has not arrived) is treated the same way:
    // the bridge is an addition, never a reason to fail a sync pass.
    let supported = false
    try {
      supported = this.#hosts.supportsAgent(host.id, 'question.follow')
    } catch {
      supported = false
    }
    if (!supported) return
    const controller = new AbortController()
    this.#questionStreams.set(host.id, controller)
    void (async () => {
      try {
        for await (const frame of this.#hosts.followQuestions(host.id, controller.signal)) {
          // Any frame proves the stream opened, so a failure that was being reported
          // is over and a later one of the same shape is news again.
          this.#questionStreamWarnings.delete(host.id)
          if (frame.type === 'request') void this.#handleQuestion(host.id, frame.request)
          // A closed window arrives while the local card is still showing. Abort
          // that card's wait so it disappears with its own explanation instead of
          // accepting an answer the remote can no longer receive.
          else if (frame.type === 'expired') this.#expireQuestion(host.id, frame.id, frame.reason)
          // The replay is over. Every card absent from that list, and not closed by
          // a tombstone above, belongs to a question this host no longer holds.
          else if (frame.type === 'snapshot') this.#reconcileQuestions(host.id, frame.pending)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          // A stream that keeps failing re-opens on every sync pass, so the same
          // failure would otherwise be logged at that cadence. One line per
          // distinct message per host is enough to make it visible; a stream that
          // opens again clears it (any frame below does), so a new failure type
          // reports itself.
          const message = String(error)
          if (this.#questionStreamWarnings.get(host.id) === message) {
            this.#ctx.logger.debug('dsh-waypoint: question stream %s still failing: %s', host.id, message)
          } else {
            this.#questionStreamWarnings.set(host.id, message)
            this.#ctx.logger.warn('dsh-waypoint: question stream %s failed: %s', host.id, message)
          }
        }
      } finally {
        this.#questionStreams.delete(host.id)
      }
    })()
  }

  /**
   * Dispatch one remote question at most once.
   *
   * A reconnecting stream replays every unanswered question, so the same id
   * arrives again while its card may still be on screen. Dispatching it twice
   * would stack a second card over the first and send two competing outcomes.
   */
  async #handleQuestion(hostId: string, request: RemoteQuestionRequest): Promise<void> {
    const questionKey = `${hostId}\u0000${request.sessionId}\u0000${request.id}`
    if (this.#answeringQuestions.has(questionKey)) return
    this.#answeringQuestions.add(questionKey)
    try {
      await this.#dispatchQuestion(hostId, request)
    } finally {
      this.#answeringQuestions.delete(questionKey)
    }
  }

  /**
   * Record one question's local wait, so an expiry or a `snapshot` can reach it.
   *
   * A question id is unique within one agent process (`docs/protocol.md`), which is
   * what makes one wait per id per host total. If that invariant is ever broken, a
   * second card silently takes the first one's place and neither frame can say
   * which Session an expiry meant — so the collision is named rather than left
   * invisible. Re-dispatching the *same* card (a reconnect replay) is not a
   * collision and stays silent.
   */
  #openQuestionWait(hostId: string, questionId: string, wait: QuestionWait): void {
    const waits = this.#questionWaits.get(hostId)
    if (waits === undefined) {
      this.#questionWaits.set(hostId, new Map([[questionId, wait]]))
      return
    }
    const held = waits.get(questionId)
    if (held !== undefined && held.runtime !== wait.runtime) {
      this.#ctx.logger.warn(
        'dsh-waypoint: two Sessions on %s both hold question %s (%s, %s); a frame naming that id cannot tell them apart',
        hostId,
        questionId,
        held.runtime.record.remoteSessionId,
        wait.runtime.record.remoteSessionId,
      )
    }
    waits.set(questionId, wait)
  }

  /**
   * Remove one question's wait and hand it back.
   *
   * Both callers need the entry rather than only the removal: the expiry and the
   * `snapshot` each abort it themselves, with their own reason, so the card's
   * composer clears with the explanation that actually applies.
   */
  #takeQuestionWait(hostId: string, questionId: string): QuestionWait | undefined {
    const waits = this.#questionWaits.get(hostId)
    const wait = waits?.get(questionId)
    if (waits === undefined || wait === undefined) return undefined
    waits.delete(questionId)
    if (waits.size === 0) this.#questionWaits.delete(hostId)
    return wait
  }

  /**
   * The question ids one host currently has a card open for.
   *
   * The `snapshot` frame needs the whole set rather than one lookup: it is the
   * difference between "this card is still the remote's" and "this card is a
   * leftover from a stream that ended".
   */
  #questionWaitIds(hostId: string): ReadonlySet<string> {
    const waits = this.#questionWaits.get(hostId)
    return waits === undefined ? new Set<string>() : new Set(waits.keys())
  }

  /**
   * Record that the remote no longer holds this question.
   *
   * The abort path in `#dispatchQuestion` reports `cancelled` unless its runtime
   * carries this marker, and `cancelled` claims the user declined a question the
   * remote may still be waiting on. Two sources set it: an `expired` frame (the
   * window closed) and a `snapshot` that omits an open card (the remote forgot it,
   * which is what a restart does to its pending table).
   *
   * Only the card's own runtime is marked. The dispatch that will read the marker
   * is the one that opened the card, so marking its siblings would leave entries
   * no code ever removes.
   * @param runtime - the runtime whose card is being closed.
   * @param questionId - the question the remote dropped.
   */
  #markQuestionGone(runtime: MirrorRuntime, questionId: string): void {
    runtime.expiredQuestions.add(questionId)
  }

  /**
   * Drop one host's queued copy of a question the remote no longer holds.
   *
   * A queued question has no card yet, so nothing aborts; leaving it would make a
   * later flush dispatch a card whose answer the remote rejects as `not pending`.
   * The match is `(host, Session)` because a queue entry is keyed that way, and an
   * id alone would let one host's expiry clear another's queue.
   */
  #dropQueuedQuestion(hostId: string, questionId: string): void {
    for (const [pendingKey, queued] of this.#pendingQuestions) {
      const remaining = queued.filter(request => !(
        request.id === questionId && pendingKey === key(hostId, request.sessionId)
      ))
      if (remaining.length === queued.length) continue
      if (remaining.length === 0) this.#pendingQuestions.delete(pendingKey)
      else this.#pendingQuestions.set(pendingKey, remaining)
    }
  }

  /**
   * Bridge one remote question to the local question UI.
   *
   * The local waterfall is rebuilt rather than forwarded: `dsh-api-remotes`
   * forwards `user-questions/request` to the browser for us, but only for a
   * request carrying its scoped Agent, which only this side can supply.
   *
   * Three outcomes reach the remote, and the difference matters:
   *
   * - `answer` — the batch the local card produced.
   * - `delegated` — no mirror can take it (removed workspace, unmounted
   *   Session, no attached Client that could answer, no local answerer at all).
   *   The remote then falls through to its own browser UI instead of parking the
   *   turn for a question this side will never show.
   * - `cancelled` — the card was closed, or the local wait aborted.
   *
   * The mirrored Session's visibility is deliberately **not** a gate. DSH
   * publishes a question card against the Session it belongs to, so a card for a
   * Session the Client is not currently showing is not wasted: it is the
   * Session list's "waiting answer" status, and it is still there when the user
   * opens that Session. Holding the request back until the Session happened to
   * be on screen hid the question from everywhere instead — the claim above has
   * already taken it away from the remote UI, so nothing rendered it and nothing
   * told the user it was waiting. A visibility heartbeat that stopped, or a user
   * reading the remote UI rather than the mirror, then parked the remote turn
   * indefinitely, which is the failure this whole bridge exists to prevent. The
   * queue is now only for the one case that resolves itself: a mirror whose
   * runtime has not mounted yet.
   */
  async #dispatchQuestion(hostId: string, request: RemoteQuestionRequest): Promise<void> {
    const runtime = [...this.#runtimes.values()].find(
      item => item.record.hostId === hostId && item.record.remoteSessionId === request.sessionId,
    )
    if (runtime === undefined) {
      const mirror = this.#state.sessions[key(hostId, request.sessionId)]
      // A removed workspace will never show this Session again, so hand the
      // question to the remote UI rather than queueing it forever.
      const removed = mirror !== undefined && Object.values(this.#state.workspaces).some(workspace =>
        workspace.hostId === hostId && workspace.anchor === mirror.anchor && workspace.removed)
      if (removed) {
        await this.#answerRemoteQuestion(hostId, request.id, { kind: 'delegated' })
        return
      }
      // The mirror has not mounted yet, so there is no card to publish against;
      // the mount flushes this queue. Anything longer-lived is a Session this
      // mirror will never show, and `#reconcileQuestions` drops it on the next
      // stream replay rather than leaving a card nobody can answer.
      this.#enqueueQuestion(hostId, request)
      return
    }
    // A forwarded waterfall is answered by an attached owner Client and by
    // nothing else. With none attached, the local wait never settles — no card
    // appears anywhere and the remote turn is parked for as long as it lives,
    // which is exactly the state `delegated` exists to break.
    if (!this.#answeringClientAttached()) {
      this.#ctx.logger.warn(
        'dsh-waypoint: no Client is attached to answer question %s from %s; handing it back to the remote UI',
        request.id,
        hostId,
      )
      await this.#answerRemoteQuestion(hostId, request.id, { kind: 'delegated' })
      return
    }
    if (!this.isSessionVisible(runtime.record.localSessionId)) {
      this.#ctx.logger.debug(
        'dsh-waypoint: question %s belongs to %s, which is not on screen; publishing its card anyway so the Session list reports it',
        request.id,
        runtime.record.localSessionId,
      )
    }
    const local = new AbortController()
    this.#openQuestionWait(hostId, request.id, { controller: local, runtime })
    let outcome: RemoteQuestionOutcome = { kind: 'delegated' }
    try {
      const waterfall = this.#ctx.waterfall as unknown as (
        thisArg: unknown,
        name: string,
        request: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>
      const answer = await waterfall(
        scopeTarget(runtime.agent as never, runtime.agent as never),
        'user-questions/request',
        {
          questions: request.questions as never,
          agent: runtime.agent as never,
          signal: local.signal,
          // `wait` carries the call id only. A `timed: true` here would have the
          // local card attach to a foreground wait stream on *this* Host's
          // userQuestions service, which never heard of a remote call, so the
          // countdown stays on the remote and the card renders as blocking.
          ...request.callId === undefined ? {} : { wait: { callId: request.callId as never } },
        },
        async () => {
          throw noLocalAnswerer()
        },
      ) as { answers?: RemoteQuestionAnswerItem[] }
      const answers = Array.isArray(answer?.answers) ? answer.answers : []
      outcome = answers.length === 0
        ? { kind: 'cancelled' }
        : { kind: 'answer', answers }
    } catch (error) {
      // A closed card and a cancelled turn both surface here, and so does a
      // local rejection. Two of those are facts about a human, one is a fact
      // about this side:
      //
      // - `NO_PROVIDER` — the answerer chain ran out. No local card ever opened,
      //   so nobody declined anything; reporting `cancelled` would tell the model
      //   a human decided against a question they never saw, and would leave the
      //   remote UI that could have shown it permanently bypassed.
      // - anything else — a card that was closed, an aborted wait, a rejected
      //   batch. `cancelled` is what lets the remote tool call finish instead of
      //   waiting for an answer that is no longer coming.
      this.#ctx.logger.debug('dsh-waypoint: local question bridge ended: %s', String(error))
      outcome = isNoLocalAnswerer(error) ? { kind: 'delegated' } : { kind: 'cancelled' }
    } finally {
      this.#takeQuestionWait(hostId, request.id)
    }
    if (runtime.stopped) return
    if (runtime.expiredQuestions.delete(request.id)) {
      // The remote already reported this question closed and has dropped its
      // record, so answering would only earn a `not pending` rejection. The card
      // was aborted for the same reason; there is nothing left to tell anyone.
      return
    }
    await this.#answerRemoteQuestion(hostId, request.id, outcome)
  }

  /**
   * Close the local card whose remote window expired.
   *
   * The abort is what the card actually sees: its wait rejects, the composer
   * clears the draft, and the user is left with the explanation rather than an
   * input that would be rejected on submit.
   * @param hostId - host that reported the expiry.
   * @param questionId - remote question id, as sent on the stream.
   * @param reason - operator-facing sentence for why it closed.
   */
  #expireQuestion(hostId: string, questionId: string, reason: string): void {
    // A question that is still queued never got a card: the mirror was not mounted,
    // or no client was watching. Drop it so a later flush does not dispatch one the
    // remote can no longer receive an answer for.
    this.#dropQueuedQuestion(hostId, questionId)
    const wait = this.#takeQuestionWait(hostId, questionId)
    if (wait === undefined) return
    // Mark it so the abort path does not report `cancelled`: the remote knows
    // already, and a second report would be rejected as `not pending`.
    this.#markQuestionGone(wait.runtime, questionId)
    this.#ctx.logger.info('dsh-waypoint: question %s closed on the remote: %s', questionId, reason)
    wait.controller.abort(new Error(reason))
  }

  /**
   * Close the local cards this host no longer holds.
   *
   * An expiry tombstone covers a window that shut while this bridge was away, but
   * the tombstone map is bounded and lives in memory: an agent restart clears it,
   * and a disconnect longer than its TTL outlives it. In both cases the next stream
   * replays neither a request nor an expiry for that question, so a card left over
   * from the previous stream would wait for an answer nobody will read. The
   * `snapshot` frame is what makes that state visible, and it arrives after the
   * replay — so anything a tombstone closed above was closed with the remote's own
   * reason, and only the silent losses reach here.
   *
   * A card closed here is marked gone first, for the same reason an expiry marks it:
   * the abort path reports `cancelled` otherwise, and `cancelled` claims a human
   * declined a question the remote never got an answer for.
   *
   * @param hostId - host that just finished its replay.
   * @param pending - the question ids that host still holds.
   */
  #reconcileQuestions(hostId: string, pending: readonly string[]): void {
    const held = new Set(pending)
    let closed = 0
    for (const questionId of [...this.#questionWaitIds(hostId)]) {
      if (held.has(questionId)) continue
      const wait = this.#takeQuestionWait(hostId, questionId)
      if (wait === undefined) continue
      this.#markQuestionGone(wait.runtime, questionId)
      wait.controller.abort(new Error('the question is no longer pending on the remote'))
      closed++
    }
    let dropped = 0
    // A queued question has no card, so nothing aborts: it is simply a card the
    // flush would have opened for a question the remote cannot receive an answer to.
    for (const [pendingKey, queued] of [...this.#pendingQuestions]) {
      for (const request of queued) {
        if (pendingKey !== key(hostId, request.sessionId)) continue
        if (held.has(request.id)) continue
        this.#dropQueuedQuestion(hostId, request.id)
        dropped++
      }
    }
    if (closed === 0 && dropped === 0) return
    this.#ctx.logger.debug(
      'dsh-waypoint: %d question(s) on %s were no longer pending after its replay (%d closed, %d dropped)',
      closed + dropped,
      hostId,
      closed,
      dropped,
    )
  }

  /** Hold one question until its mirror runtime exists and a client shows it. */
  #enqueueQuestion(hostId: string, request: RemoteQuestionRequest): void {
    const pendingKey = key(hostId, request.sessionId)
    const queued = this.#pendingQuestions.get(pendingKey)
    if (queued === undefined) this.#pendingQuestions.set(pendingKey, [request])
    else if (!queued.some(item => item.id === request.id)) queued.push(request)
  }

  /**
   * Hand queued questions to the local UI once the mirror runtime exists.
   *
   * Mounting is the only gate that is still real: without a runtime there is no
   * Session to publish a card against. Whether the Client is showing that
   * Session is not — see `#dispatchQuestion` for why.
   */
  #flushPendingQuestions(record: MirrorRecord): void {
    if (!this.#runtimes.has(record.localSessionId)) return
    const pendingKey = key(record.hostId, record.remoteSessionId)
    const queued = this.#pendingQuestions.get(pendingKey)
    if (queued === undefined) return
    this.#pendingQuestions.delete(pendingKey)
    for (const request of queued) void this.#handleQuestion(record.hostId, request)
  }

  /** Report one question outcome, logging rather than throwing on failure. */
  async #answerRemoteQuestion(
    hostId: string,
    questionId: string,
    outcome: RemoteQuestionOutcome,
  ): Promise<void> {
    await this.#hosts.answerQuestion(hostId, questionId, outcome).catch(error => {
      // The remote may have timed the wait out already; that is not retryable,
      // because a resent answer would land on whatever question now holds the id.
      this.#ctx.logger.warn('dsh-waypoint: question answer failed: %s', String(error))
    })
  }

  /**
   * Whether any attached Client could answer a forwarded question.
   *
   * `user-questions/request` reaches a Client as a forwarded waterfall, and the
   * Host delivers one to owner Clients only. With none attached the forward is
   * never settled by either side: no card opens anywhere, and the local wait
   * parks the remote turn for the rest of its life. That is not a rare state —
   * it is every headless run and every closed window — so the bridge asks before
   * claiming, and hands the question back when the answer is no.
   *
   * A Host without the probe (an older release, or a test double that provides
   * only the seams the mirror patches) answers `undefined`, and the bridge keeps
   * the behaviour it had before this check existed.
   * @returns whether a Client that can answer a forwarded waterfall is attached.
   */
  #answeringClientAttached(): boolean {
    const gateway = this.#ctx.get('typertGateway') as { hasLiveClient?: () => boolean } | undefined
    if (gateway === undefined || typeof gateway.hasLiveClient !== 'function') return true
    try {
      return gateway.hasLiveClient()
    } catch (error) {
      // A probe that fails must not turn a question into a refusal: assume the
      // Client is there and let the ordinary path decide.
      this.#ctx.logger.debug('dsh-waypoint: Client probe failed: %s', String(error))
      return true
    }
  }

  /**
   * Ensure exactly one local mirror per remote Session.
   *
   * Creation is check-then-act across several awaits (workspace and session   * discovery, snapshot fetch), so a periodic sync and an on-demand
   * `host/session/create` can both observe no mapping and each create a local
   * Session for the same remote Session. Coalesce every caller by remote
   * identity: the first one creates, the others await and share its result.
   */
  async #ensureMirror(
    host: HostView,
    remote: RemoteSessionSummary,
    target: MirrorTarget,
    parentLocalId?: string,
    /**
     * Queue to move onto the runtime before it becomes discoverable, if any.
     *
     * A draft's queue lives on the lazy Agent the Host registered for it, while
     * the `turn/end` flush reads the runtime's Agent and `session-queue.ts` routes
     * a mutation through `runtimeForLocalSession`. Moving the items must therefore
     * happen before the runtime is exposed, not after this method returns.
     */
    migrateFrom?: MirrorInbox,
  ): Promise<MirrorRecord | undefined> {
    return singleFlight(
      this.#mirrorsInFlight,
      key(host.id, remote.sessionId),
      () => this.#ensureMirrorOnce(host, remote, target, parentLocalId, migrateFrom),
    )
  }

  async #ensureMirrorOnce(
    host: HostView,
    remote: RemoteSessionSummary,
    target: MirrorTarget,
    parentLocalId: string | undefined,
    migrateFrom?: MirrorInbox,
  ): Promise<MirrorRecord | undefined> {
    if (this.#anchorRemoved(host.id, target.anchor)) return undefined
    const ref = key(host.id, remote.sessionId)
    const existing = this.#state.sessions[ref]
    let reuse: Session | undefined
    if (existing !== undefined) {
      const live = this.#sessions.get(existing.localSessionId as SessionId)
      const runtime = this.#runtimes.get(existing.localSessionId)
      if (live !== undefined && runtime !== undefined && (!runtime.stopped || !remote.live)) {
        await this.#attach(target.workspace, live.id)
        if (this.#anchorRemoved(host.id, target.anchor) || this.#disposed) return undefined
        if (remote.live) {
          this.#startStream(runtime)
          this.#startAssistantStream(runtime)
        }
        return existing
      }
      const stalled = this.#runtimes.get(existing.localSessionId)
      if (stalled !== undefined) {
        stalled.stopped = true
        if (stalled.timer !== undefined) clearTimeout(stalled.timer)
        stalled.stream?.abort()
        stalled.assistant?.abort()
        this.#runtimes.delete(existing.localSessionId)
      }
      const registration = this.#registrations.get(existing.localSessionId)
      if (registration !== undefined) {
        await registration()
        this.#registrations.delete(existing.localSessionId)
      }
      if (live !== undefined) reuse = live
    }

    const snapshot = await this.#hosts.snapshot(host.id, remote.sessionId, this.#config.mirrorMaxEvents)
    const anchor = target.anchor
    await mkdir(anchor, { recursive: true })
    if (this.#anchorRemoved(host.id, anchor) || this.#disposed) return undefined
    // A long remote Session may only be available as a truncated tail; older
    // history stays in the remote UI. `seedWindow` is the whole rule.
    const seedWindowResult = seedWindow(snapshot)
    const seedEvents = seedWindowResult.events
    const seedEndSeq = seedWindowResult.endSeq
    // A seed window cannot place a replacement *in general*: `toSeedEvent`
    // deliberately appends them, because a window may start in the middle of a
    // replacement chain. A compaction checkpoint whose span this window still
    // holds is the exception `toSeedEvent` places; one whose span it lost becomes
    // an invisible append, so it is dropped here.
    // Build the table the seed will actually have *before* judging whether a
    // checkpoint fits. `toSeedEvent` places a checkpoint over this table's local
    // span; judging it against the unfiltered window kept the checkpoints whose
    // range survived only as noise (`agent/inbox/spliced`, injected context, the
    // compaction lock) or as a remote header. Those then degraded to `append`,
    // which is not a replacement, so the summary rendered as an ordinary user
    // bubble instead of the command's card.
    const seedable = seedEvents.filter(event =>
      !isMirrorNoise(event) && event.type !== 'request/header')
    const seedMap = new Map(seedable.map((event, index) => [event.seq, index]))
    const filtered = seedable.filter(event =>
      !(isCompactionCheckpoint(event) && localSpan(event, seedMap) === undefined))
    // Whether the remote agent can ask a *timed* question decides whether the
    // local `userQuestions` projection can ever track this Session at all: that
    // fold ignores every `tool/call` until a `request/header` declares an
    // `ask_user_question` schema carrying a `timeout` parameter.
    //
    // The remote header is usually far outside this window (the tail is capped by
    // `mirrorMaxEvents`), and replaying it verbatim would be wrong anyway — a
    // local `request/header` describes the tools *this* Session's model sees, and
    // no local model runs these. So the mirror writes its own anchor instead, and
    // the anchor carries that single tool and nothing else.
    const timedQuestions = declaresTimedQuestions(seedEvents)
    // The remote's own headers were dropped by the filter above, so this window is
    // header-free by construction. They describe the remote model's tool list, and
    // replaying one would make the local Session claim tools it cannot call — the
    // same reason `toWireEvent` strips `developer/message` tool-change blocks. When
    // the remote is timed, the local anchor replaces them; when it is not, the
    // mirror simply has no header, which is the pre-existing behaviour.
    const withoutRemoteHeaders = filtered
    const questionAnchor = timedQuestions ? localQuestionHeader(withoutRemoteHeaders) : undefined
    // A subagent address is authorized by the descriptor in the child log. A
    // window that lost it (over-cap child, or a trim that cut the prefix)
    // cannot answer a subagent history read, so leave that child unmirrored
    // instead of publishing a Session the client would reject.
    if (parentLocalId !== undefined && !withoutRemoteHeaders.some(event => event.type === 'subagent/descriptor')) {
      this.#ctx.logger.warn(
        'dsh-waypoint: subagent %s has no descriptor in its mirror window; skipping its local mirror',
        remote.sessionId,
      )
      return undefined
    }
    let latestTurn = 0
    for (const event of withoutRemoteHeaders) {
      if (event.type !== 'turn/start') continue
      const turn = (event.data as { turn?: unknown }).turn
      if (typeof turn === 'number') latestTurn = Math.max(latestTurn, turn)
    }
    // One table, two readers: `toSeedEvent` places events over it now, and the
    // runtime keeps it for translating live frames. Building it twice was how the
    // seed and the live path could disagree about where an event landed.
    const remoteToLocalSeq = new Map<number, number>()
    for (const [index, event] of withoutRemoteHeaders.entries()) remoteToLocalSeq.set(event.seq, index)
    const seqMap = remoteToLocalSeq

    // A seed never passes through `#appendEvent`, so the announcement turns
    // it would have recorded are collected here and handed to `#mountRuntime`.
    // Without them `changesEvent` cannot map a local seq to a remote turn and
    // the changed-files card is empty for every seeded mirror.
    const seededChanges = new Map<number, number>()
    for (const [index, event] of withoutRemoteHeaders.entries()) {
      if (event.type !== 'workspace/changes') continue
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      if (typeof turn === 'number') seededChanges.set(index, turn)
    }
    // The recording `#appendEvent` makes, for the window that never reaches it: a
    // seeded projection is what `workingDirectory.get` answers with after a
    // restart, so the `/cd` it carries is the panel's first runner directory.
    for (const event of withoutRemoteHeaders) this.#noteReplayedDirectory(host.id, event)
    // Seeded history carries attachment references too — the reason a mirrored
    // Session opened after a restart showed blank images until now. There is no
    // runtime yet, so these are fetched by coordinates and the failures are
    // logged rather than thrown: one unreachable object must not stop the seed.
    await this.#seedAttachments(host.id, filtered)

    if (reuse !== undefined) {
      // Re-attaching reuses the local Session, so the mapping must describe the
      // events actually in it. Positional rebuilding (local[i] ↔ remote[i]) only
      // holds when both logs have the same length and order, which they do not:
      // the local log contains `model/selection`, optimistic user messages, and
      // other events the remote never sent. An offset there silently pointed
      // every later remote seq at the wrong local node.
      //
      // What this positional table is still good for is *placement*, and only
      // when nothing better exists: a table restored from the record describes
      // the log this process actually built, so it wins whenever it verifies.
      // Neither may decide `lastSeq` — an unrelated mapping says nothing about
      // where the mirror had got to, and lowering the replay floor on that basis
      // appends history the transcript already holds. `#reconcileMapping` leaves
      // `lastSeq` alone for that reason, and `#transcriptBeyondRecord` answers the
      // same question from the log instead.
      const record = existing as MirrorRecord
      await this.#attach(target.workspace, reuse.id)
      if (this.#anchorRemoved(host.id, anchor) || this.#disposed) return undefined
      const restored = this.#restoredMapping(record, reuse, snapshot)
      await this.#mountRuntime(
        record,
        reuse,
        snapshot,
        restored?.mapping ?? new Map(),
        latestTurn,
        false,
        undefined,
        migrateFrom,
      )
      const runtime = this.#runtimes.get(record.localSessionId)
      if (runtime === undefined || runtime.stopped) return undefined
      if (restored !== undefined) runtime.replayWindow = restored.window
      // Re-add must replay the suffix produced while this workspace was removed,
      // including completed sessions which no longer have a live event stream.
      await this.#replaySnapshot(runtime, snapshot)
      await this.#save()
      if (remote.live) {
        this.#startStream(runtime)
        this.#startAssistantStream(runtime)
      }
      this.#ctx.logger.info(
        'dsh-waypoint: reattached remote session %s to local %s',
        remote.sessionId,
        reuse.id,
      )
      return record
    }

    const localId = existing?.localSessionId
      ?? (parentLocalId === undefined ? `session-${randomUUID()}` : remote.sessionId)
    let session: Session
    try {
      const seed = withoutRemoteHeaders.map((event, index) => toSeedEvent(event, index, seqMap))
      // The anchor must precede every `tool/call` in the folded log, so it goes
      // first. It is a local-only event: it is never sent to the remote and
      // carries no remote seq, which is why it is not in `seqMap`.
      if (questionAnchor !== undefined) seed.unshift(questionAnchor)
      const remoteCreatedAt = Date.parse(remote.createdAt)
      session = this.#sessions.create(localId as SessionId, {
        ...seed.length === 0 ? {} : { seed },
        meta: {
          cwd: anchor,
          ...Number.isFinite(remoteCreatedAt) ? { createdAt: remoteCreatedAt } : {},
          ...parentLocalId === undefined
            ? {}
            : { origin: 'subagent' as const, parentSession: parentLocalId as SessionId },
        },
      })
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: could not seed mirror for %s: %s', remote.sessionId, String(error))
      return undefined
    }
    await this.#attach(target.workspace, session.id)
    try {
      await this.#sessions.flush(session)
    } catch (error) {
      this.#ctx.logger.debug('dsh-waypoint: mirror flush failed: %s', String(error))
    }

    const record: MirrorRecord = existing === undefined
      ? {
          hostId: host.id,
          remoteSessionId: remote.sessionId,
          localSessionId: localId,
          remoteWorkspaceId: remote.workspaceId,
          anchor,
          ...parentLocalId === undefined ? {} : { parentSessionId: parentLocalId },
          lastSeq: (seedEndSeq ?? snapshot.cursor - 1) + 1,
          localSeqAtLastSeq: session.seq,
          updatedAt: new Date().toISOString(),
        }
      : {
          ...existing,
          remoteWorkspaceId: remote.workspaceId,
          anchor,
          ...parentLocalId === undefined ? {} : { parentSessionId: parentLocalId },
          lastSeq: (seedEndSeq ?? snapshot.cursor - 1) + 1,
          localSeqAtLastSeq: session.seq,
          updatedAt: new Date().toISOString(),
        }
    this.#state.sessions[ref] = record
    if (this.#anchorRemoved(host.id, anchor) || this.#disposed) {
      await this.#save()
      return undefined
    }
    await this.#mountRuntime(record, session, snapshot, remoteToLocalSeq, latestTurn, remote.live, seededChanges, migrateFrom)
    // A seed announced these turns without passing through the projection, so
    // their summaries were never fetched. Doing it here keeps the card readable
    // the moment a client can see the event, which is what the other two paths
    // guarantee by fetching before they append.
    for (const turn of seededChanges.values()) {
      await this.#prefetchTurn(localId, {
        hostId: host.id,
        remoteSessionId: remote.sessionId,
        turn,
      })
    }
    this.#ctx.logger.info(
      'dsh-waypoint: mirrored remote session %s as local %s',
      remote.sessionId,
      localId,
    )
    return record
  }

  /**
   * Drop mapping entries that the local log cannot vouch for.
   *
   * A mapping entry above the local log's last seq points at a node that does
   * not exist, so it is dropped; the snapshot re-supplies the placement.
   *
   * What this deliberately does **not** do is lower `lastSeq` to match. It used
   * to, on the reasoning that a record claiming more progress than the log can
   * explain must have recorded progress it never persisted. That reasoning is
   * backwards for a mirror, because `lastSeq` is the replay floor: lowering it
   * makes the next `#replaySnapshot` append events the transcript already holds,
   * and append is the one operation nothing can undo. The window that showed the
   * problem was an *absent* mapping — an empty snapshot, or one that was nothing
   * but headers and noise — which proved "nothing" and clamped `lastSeq` to 1,
   * so the following poll re-appended the entire remote history. A second
   * `goal/change` create is enough for DSH's strict goal fold to latch
   * `failure`, which freezes the local goal banner permanently and makes every
   * later goal mutation a stale-revision rejection on the host that owns it.
   *
   * An over-claiming record is therefore left as it is: replaying from it can
   * skip events, which is a hole {@link #noteGap} can describe, instead of
   * duplicating them, which nothing can undo. Whether the transcript really has
   * run past the record is answered by {@link #transcriptBeyondRecord}, which
   * reads the log rather than guessing from a mapping that a re-attach can only
   * build positionally.
   */
  #reconcileMapping(
    record: MirrorRecord,
    session: Session,
    remoteToLocal: Map<number, number>,
  ): void {
    const events = session.snapshotEvents()
    const lastLocalSeq = events.at(-1)?.seq
    if (lastLocalSeq === undefined) {
      // No local events at all: nothing the mapping claims can be honoured, and
      // nothing can be duplicated either — an empty log is the one case where
      // replaying the whole window is the correct answer.
      if (remoteToLocal.size > 0) {
        this.#ctx.logger.warn(
          'dsh-waypoint: dropping %d mapping entries for %s; the local log is empty',
          remoteToLocal.size,
          record.remoteSessionId,
        )
        remoteToLocal.clear()
      }
      record.lastSeq = 0
      record.localSeqAtLastSeq = 0
      return
    }
    let dropped = 0
    for (const [remoteSeq, localSeq] of [...remoteToLocal.entries()]) {
      if (localSeq > lastLocalSeq) {
        remoteToLocal.delete(remoteSeq)
        dropped += 1
      }
    }
    if (dropped > 0) {
      this.#ctx.logger.warn(
        'dsh-waypoint: dropped %d mapping entries for %s beyond local seq %s',
        dropped,
        record.remoteSessionId,
        String(lastLocalSeq),
      )
    }
  }

  /**
   * Whether the transcript holds remote events from beyond `lastSeq`.
   *
   * The mirror's Session log is memory-only, so `mirrors.json` is the only
   * durable statement about where the mirror had got to — and `#save()` is
   * fail-soft, so it can lag the runtime. When it does, replaying from
   * `lastSeq` appends events the transcript already holds.
   *
   * `localSeqAtLastSeq` is the local log length at the moment `lastSeq` last
   * advanced, which makes the check cheap: anything appended since then is
   * either the mirror's own bookkeeping — `model/selection`, a spliced inbox, an
   * abandoned-turn `turn/end`, the optimistic `user/message` a prompt appends
   * before the remote echoes it, a plugin record — or evidence that the
   * transcript already contains mirrored content the record does not account
   * for. Only the second case means the floor is behind the log, and it is
   * exactly the one a duplicated replay leaves behind: an assistant message or a
   * tool call cannot be produced locally.
   *
   * @param record - the persisted mirror record.
   * @param session - its live local Session.
   * @returns the first unaccounted local seq, or undefined when the record is
   *   consistent with the transcript.
   */
  #transcriptBeyondRecord(record: MirrorRecord, session: Session): number | undefined {
    const placed = record.localSeqAtLastSeq
    if (placed === undefined) return undefined
    if (session.seq <= placed) return undefined
    for (const event of session.snapshotEvents()) {
      if (event.seq < placed) continue
      if (MIRROR_LOCAL_APPENDS.has(event.type)) continue
      if (event.type.startsWith(PLUGIN_RECORD_PREFIX)) continue
      return event.seq
    }
    return undefined
  }

  /**
   * Note the local log length that the current `lastSeq` was reached at.
   *
   * Called wherever `lastSeq` advances, so {@link #transcriptBeyondRecord} can
   * tell afterwards whether the transcript grew from mirror bookkeeping or from
   * mirrored content the record does not know about.
   */
  #markPlaced(record: MirrorRecord, session: Session): void {
    record.localSeqAtLastSeq = session.seq
  }

  /**
   * Rebuild a replay table from the record, and prove it against both logs.
   *
   * The positional table a re-attach can build — `local[i] ↔ remote[i]` over the
   * same snapshot — is only right while both logs have the same length and order,
   * which they never do: the local log holds `model/selection`, optimistic
   * messages, and the mirror's own records. So the table the runtime *recorded*
   * is kept instead, and every pair is checked against the two logs before it is
   * believed: the real remote event type at that remote seq, and the real local
   * event type at the local seq it claims. One mismatch means the record
   * describes a different log, and no table is better than a wrong one.
   *
   * @param record - the persisted mirror record.
   * @param session - its live local Session.
   * @param snapshot - the snapshot this mount received.
   * @returns the verified table and the remote range it covers, or undefined.
   */
  #restoredMapping(
    record: MirrorRecord,
    session: Session,
    snapshot: SessionSnapshot,
  ): { mapping: Map<number, number>; window: { first: number; last: number } } | undefined {
    const pairs = record.replayWindow
    if (pairs === undefined || pairs.length === 0) return undefined
    const remoteType = new Map<number, string>()
    for (const event of snapshot.events) remoteType.set(event.seq, event.type)
    const localType = new Map<number, string>()
    for (const event of session.snapshotEvents()) localType.set(event.seq, event.type)
    const mapping = new Map<number, number>()
    let first = Number.POSITIVE_INFINITY
    let last = -1
    for (const [remote, local] of pairs) {
      const expected = remoteType.get(remote)
      // A pair the snapshot window no longer reaches cannot be checked, so it is
      // dropped rather than trusted: the range only ever shrinks to what both
      // sides can still prove.
      if (expected === undefined) continue
      if (localType.get(local) !== expected) return undefined
      mapping.set(remote, local)
      first = Math.min(first, remote)
      last = Math.max(last, remote)
    }
    if (mapping.size === 0) return undefined
    return { mapping, window: { first, last } }
  }

  /**
   * Whether a replacement's remote span lies inside the restored table.
   *
   * `{@link localSpan}` takes the intersection with what the table maps, which is
   * the right reading for a table covering the whole log and a wrong one for a
   * restored tail: a span reaching past its start would be replaced only in part,
   * leaving the compacted messages visible beside their summary. Inside the window
   * the table is complete, so the intersection is the span itself.
   *
   * @param runtime - the mirror that would place the event.
   * @param event - the remote event about to be replayed.
   * @returns false when the event must be dropped instead of placed.
   */
  #spanInsideWindow(runtime: MirrorRuntime, event: RemoteSessionEvent): boolean {
    const window = runtime.replayWindow
    if (window === undefined) return true
    const span = event.surfaceOp
    if (typeof span !== 'object') return true
    return span.startSeq >= window.first && span.endSeq <= window.last
  }

  /**
   * Store each live runtime's replay table on its record, for the next mount.
   *
   * Called from {@link #save} rather than from every advance: the table is only
   * read when a re-attach has no runtime of its own, so it has to be no fresher
   * than the file that carries `lastSeq`.
   */
  #rememberReplayWindows(): void {
    for (const runtime of this.#runtimes.values()) {
      const pairs = replayWindowPairs(runtime.remoteToLocalSeq, MIRROR_REPLAY_WINDOW)
      if (pairs === undefined) delete runtime.record.replayWindow
      else runtime.record.replayWindow = pairs
    }
  }

  async #mountRuntime(
    record: MirrorRecord,
    session: Session,
    snapshot: SessionSnapshot,
    remoteToLocalSeq: Map<number, number>,
    latestTurn: number,
    live: boolean,
    seededChanges: ReadonlyMap<number, number> = new Map(),
    migrateFrom?: MirrorInbox,
  ): Promise<void> {
    // Reconcile the persisted mapping against the local log before anything
    // replays. `lastSeq` is written with `#save()`, while the events are
    // persisted by DSH itself, so an unclean shutdown can leave the two out of
    // step: replaying from a stale `lastSeq` then duplicates history, and
    // trusting a mapping whose nodes are gone points at nothing.
    this.#reconcileMapping(record, session, remoteToLocalSeq)
    // A record that under-reports where the mirror had got to turns the replay
    // below into a second copy of history the transcript already holds. That is
    // the one failure with no way back: DSH's goal fold latches its first
    // strict-fold error, so a replayed `goal/change` create freezes the banner
    // for good and every later goal mutation is rejected as a stale revision.
    //
    // The content the transcript holds past `localSeqAtLastSeq` is, by
    // definition, already there — so the answer is to move the floor past it
    // rather than to replay it. The exact remote seqs of those local nodes were
    // never recorded, so the range is marked as a hole: uncertain beats
    // duplicated, and the mirror keeps following instead of stopping dead.
    const beyondRecord = this.#transcriptBeyondRecord(record, session)
    const repairedFrom = record.lastSeq
    if (beyondRecord !== undefined) {
      record.lastSeq = Math.max(record.lastSeq, snapshot.cursor)
      record.localSeqAtLastSeq = session.seq
    }
    const runtime = {
      record,
      agent: null as unknown as MirrorAgent,
      session,
      timer: undefined,
      stream: undefined,
      assistant: undefined,
      remoteToLocalSeq,
      pendingAssistantEnds: new Map(),
      assistantAttempt: undefined,
      durableAssistantSteps: new Set(),
      latestTurn,
      awaitingTurn: null,
      awaitingStarted: false,
      applyingRemote: false,
      running: false,
      stopped: false,
      lastError: null,
      pendingUsers: [],
      waiters: [],
      rejectedSelections: new Set(),
      handlingSelection: false,
      skippedRemoteSeqs: new Set(),
      changesTurns: new Map(seededChanges),
      closedTurns: new Set(),
      expiredQuestions: new Set(),
      diverged: undefined,
    } satisfies MirrorRuntime
    if (beyondRecord !== undefined) {
      this.#ctx.logger.warn(
        'dsh-waypoint: %s holds mirrored content from local seq %s past lastSeq %s; moving the '
          + 'replay floor to %s instead of appending it again',
        record.remoteSessionId,
        String(beyondRecord),
        String(repairedFrom),
        String(record.lastSeq),
      )
      this.#appendPlaceholder(runtime, {
        reason: 'record-behind',
        fromSeq: repairedFrom,
        toSeq: Math.max(repairedFrom, record.lastSeq - 1),
      })
    }
    // The remote log is the authority on which model this Session actually used.
    // A local deployment default only fills in when the remote log carries no
    // header (an empty tail, or a session too old to have one) — otherwise the
    // selector would advertise a model the remote never ran.
    const options = modelOptions(snapshot.events) ?? this.#defaultSelection()
    // The Agent stores a mutable selection; fall back to the documented default
    // only when neither the remote log nor this deployment names one.
    const agent = new RemoteMirrorAgent(this, runtime, this.#ctx, options ?? FALLBACK_MODEL)
    runtime.agent = agent
    let detach: () => void
    try {
      detach = this.#agents.enter(agent as never)
    } catch (error) {
      // A façade that never let go of this id would otherwise fail to mount on
      // every pass — and, before `#mirrorOne` contained it, take the whole host's
      // reconciliation with it. Only our own registration can be detached here;
      // any other occupant stays loud.
      const stale = this.#registrations.get(record.localSessionId)
      if (!isAlreadyRegisteredError(error) || stale === undefined) {
        await agent.scope.dispose()
        throw error
      }
      await stale()
      this.#registrations.delete(record.localSessionId)
      try {
        detach = this.#agents.enter(agent as never)
      } catch (retryError) {
        await agent.scope.dispose()
        throw retryError
      }
    }
    // A draft's queue belongs to the Agent the Host has registered for it — the
    // lazy façade — while the `turn/end` flush reads the *runtime's* Agent. Move
    // the items before the runtime is discoverable: `runtimeForLocalSession` is
    // what `session-queue.ts` consults, so answering with a runtime whose queue is
    // still empty routes a delete to an inbox that does not hold the item, and the
    // migration that follows would put the deleted message back in time for the
    // flush to send it.
    if (migrateFrom !== undefined) migrateMirrorInbox(migrateFrom, agent.inbox)
    this.#runtimes.set(record.localSessionId, runtime)
    this.#pinSeededTitle(runtime)
    this.#registrations.set(record.localSessionId, async () => { detach(); await agent.scope.dispose() })
    this.#flushPendingApprovals(record)
    this.#flushPendingQuestions(record)
    // A draft's queue is migrated just above and is already in step with the
    // turn that is about to start, so only a mount of an existing mirror reads
    // the log: it clears rows the log says were delivered, then hands the oldest
    // genuinely pending prompt to the remote.
    if (migrateFrom === undefined) {
      this.#reconcileQueuedInput(runtime)
      this.#drainInbox(runtime)
    }
    const localMode = this.#localSandboxMode(session)
    const remoteMode = latestRemoteSandboxMode(snapshot.events)
    if (localMode !== undefined && remoteMode !== undefined && localMode !== remoteMode) {
      void this.#hosts.setSandboxMode(record.hostId, record.remoteSessionId, localMode).catch(error => {
        this.#ctx.logger.warn('dsh-waypoint: initial sandbox mode failed: %s', String(error))
      })
    }
    await this.#save()
    this.#schedule(runtime)
    if (live) {
      this.#startStream(runtime)
      this.#startAssistantStream(runtime)
    }
  }

  /** Hold one approval until its mirror runtime exists and a client shows it. */
  #enqueueApproval(hostId: string, request: RemoteApprovalRequest): void {
    const pendingKey = key(hostId, request.sessionId)
    const queued = this.#pendingApprovals.get(pendingKey)
    if (queued === undefined) this.#pendingApprovals.set(pendingKey, [request])
    else if (!queued.some(item => item.id === request.id)) queued.push(request)
  }

  /** Hand queued approvals to the local UI once the mirror runtime exists. */
  #flushPendingApprovals(record: MirrorRecord): void {
    if (!this.#runtimes.has(record.localSessionId)) return
    const pendingKey = key(record.hostId, record.remoteSessionId)
    const queued = this.#pendingApprovals.get(pendingKey)
    if (queued === undefined) return
    this.#pendingApprovals.delete(pendingKey)
    for (const request of queued) void this.#handleApproval(record.hostId, request)
  }

  #schedule(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed) return
    // One timer per runtime, not one per reason to wait. A prompt schedules a
    // poll and so does the end of every poll; without this the earlier handle
    // is orphaned — invisible while the process runs, but `dispose` clears only
    // the last one, so an orphan outlives the mirror and keeps the process alive
    // for a whole poll interval after the work is done.
    if (runtime.timer !== undefined) clearTimeout(runtime.timer)
    runtime.timer = setTimeout(() => { void this.#poll(runtime) }, Math.max(500, this.#config.mirrorPollMs))
  }

  /**
   * Bring one mirrored Session up to date now, instead of on the next poll tick.
   *
   * `#ensureMirrorOnce` returns early while a runtime is live, so the poll timer
   * is the mirror's only incremental path. Waiting for it is wrong whenever a
   * caller already knows there is something to collect: `sync()` uses this to
   * settle a freshly mounted Session before returning, and tests use it to
   * exercise gap, rejection, and divergence handling without waiting on real
   * time (which would make those cases slow and flaky).
   *
   * @param remoteSessionId the remote Session to advance.
   * @returns false when the Session is not mirrored or has no live runtime.
   */
  async advance(remoteSessionId: string): Promise<boolean> {
    const record = Object.values(this.#state.sessions)
      .find(candidate => candidate.remoteSessionId === remoteSessionId)
    if (record === undefined) return false
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined) return false
    await this.#poll(runtime)
    return true
  }

  async #poll(runtime: MirrorRuntime): Promise<void> {
    if (runtime.stopped || this.#disposed) return
    try {
      const local = this.#sessions.get(runtime.session.id)
      if (local === undefined) {
        runtime.stopped = true
        runtime.stream?.abort()
        runtime.assistant?.abort()
        return
      }
      const snapshot = await this.#hosts.snapshot(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        this.#config.mirrorMaxEvents,
      )
      if (runtime.stopped || this.#disposed) return
      // A remote that restarted can resume its sequence numbers from the start.
      // That is a different history under the same id, so stop and say so
      // rather than silently overwriting what the user already read.
      if (this.#detectDivergence(runtime, snapshot)) {
        await this.#save()
        return
      }
      await this.#replaySnapshot(runtime, snapshot)
      runtime.record.updatedAt = new Date().toISOString()
      if (!snapshot.live && runtime.record.lastSeq >= snapshot.cursor) {
        if (runtime.running) this.#closeAbandonedTurn(runtime)
        // Backstop: a cold remote that is fully caught up cannot be running,
        // whatever `turnBoundary` reports. Without this, a prompt accepted but
        // never started by the remote left `running` true forever, so the mirror
        // polled forever and queued every later prompt in its inbox.
        if (runtime.running) this.#setRunning(runtime, false)
        // A queue restored from the log, or one left behind by the turn just
        // closed, has no `turn/end` of its own to wait for. Handing it over here
        // is what keeps "restored" from meaning "stuck until someone else's
        // next turn ends".
        this.#drainInbox(runtime)
        if (!runtime.running) {
          runtime.stopped = true
          runtime.stream?.abort()
          runtime.assistant?.abort()
        }
      }
      await this.#save()
      if (snapshot.live && !runtime.stopped) {
        this.#startStream(runtime)
        this.#startAssistantStream(runtime)
      }
    } catch (error) {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn(
        'dsh-waypoint: mirror poll %s failed: %s',
        runtime.record.remoteSessionId,
        runtime.lastError,
      )
    }
    this.#schedule(runtime)
  }

  /**
   * Detect a remote log that moved backwards and stop following it.
   *
   * The remote is authoritative, but "authoritative" cannot mean replacing a
   * transcript the user has already read without telling them. Stopping keeps
   * the local history intact and surfaces the divergence; re-adding the
   * workspace is the deliberate way to start over.
   *
   * @returns true when the mirror is now diverged and must not follow further.
   */
  #detectDivergence(runtime: MirrorRuntime, snapshot: SessionSnapshot): boolean {
    if (runtime.diverged !== undefined) return true
    const last = runtime.record.lastSeq
    // A cursor behind what we already mirrored means the remote's log restarted
    // or was replaced. The snapshot's own tail must be behind too; a truncated
    // window legitimately starts early but still ends past `lastSeq`.
    const tail = snapshot.events.at(-1)?.seq ?? snapshot.cursor - 1
    if (last > 0 && snapshot.cursor < last && tail < last - 1) {
      runtime.diverged = { reason: `remote cursor ${String(snapshot.cursor)} is behind mirror ${String(last)}` }
      runtime.stopped = true
      runtime.stream?.abort()
      runtime.assistant?.abort()
      this.#setRunning(runtime, false)
      this.#ctx.logger.warn(
        'dsh-waypoint: remote log for %s moved backwards (%s); mirror stopped instead of overwriting history',
        runtime.record.remoteSessionId,
        runtime.diverged.reason,
      )
      this.#appendPlaceholder(runtime, {
        reason: 'diverged',
        fromSeq: snapshot.cursor,
        toSeq: Math.max(snapshot.cursor, tail),
      })
      return true
    }
    return false
  }

  async #replaySnapshot(runtime: MirrorRuntime, snapshot: SessionSnapshot): Promise<void> {
    if (runtime.diverged !== undefined) return
    if (snapshot.truncated && (snapshot.events[0]?.seq ?? 0) > runtime.record.lastSeq) {
      const first = snapshot.events[0]?.seq
      this.#ctx.logger.warn(
        'dsh-waypoint: remote log for %s skipped ahead to seq %s (window %d); the gap is marked in the transcript',
        runtime.record.remoteSessionId,
        String(first ?? snapshot.cursor),
        this.#config.mirrorMaxEvents,
      )
      this.#noteGap(runtime, runtime.record.lastSeq, (first ?? snapshot.cursor) - 1)
      runtime.record.lastSeq = first ?? snapshot.cursor
      this.#markPlaced(runtime.record, runtime.session)
    }
    for (const event of snapshot.events) {
      if (event.seq < runtime.record.lastSeq) continue
      if (event.seq !== runtime.record.lastSeq) {
        // A gap is not an error to retry: the snapshot is the authority on the
        // remote log, so adopt its sequence and rebuild the mapping from it.
        // Throwing here used to make `#poll` replay the same snapshot forever,
        // reporting the same gap on every tick.
        this.#noteGap(runtime, runtime.record.lastSeq, event.seq - 1)
        this.#adoptSnapshotSequence(runtime, event.seq)
        if (event.seq < runtime.record.lastSeq) continue
      }
      if (this.#isClosedTurnEnd(runtime, event)) {
        // This turn was already closed locally; replaying the remote's own
        // `turn/end` would close it twice.
        runtime.skippedRemoteSeqs.add(event.seq)
        runtime.record.lastSeq = event.seq + 1
        this.#markPlaced(runtime.record, runtime.session)
        continue
      }
      // Where the local log stood before this event. `#appendEvent` appends
      // through the Session, so the delta is exactly "did a node get placed".
      const localBefore = runtime.session.seq
      try {
        // Fetch first, then project: the card's `summary()` read is synchronous,
        // so the cache has to be warm before any client can see the event. This
        // is what makes "the summary is already present once the event is
        // visible" true rather than merely intended.
        await this.#prefetchChanges(runtime, event)
        // Same ordering requirement as the summary above, and stricter: the
        // image loader does not retry a miss, so these bytes have to be in the
        // local store before any client can observe the message.
        await this.#prefetchAttachments(runtime, event)
        this.#appendEvent(runtime, event)
      } catch (error) {
        // One event the local projection rejects must not freeze every event
        // after it. Skipping keeps the mirror live; the transcript records the
        // hole so the loss is visible rather than silent.
        runtime.skippedRemoteSeqs.add(event.seq)
        this.#noteSkipped(runtime, event, error)
      }
      this.#noteProjection(runtime, event, runtime.session.seq > localBefore)
      runtime.record.lastSeq = event.seq + 1
      this.#markPlaced(runtime.record, runtime.session)
    }
  }

  /**
   * Adopt the snapshot's sequence after a gap.
   *
   * Every mapping entry at or beyond the gap describes a node the mirror cannot
   * prove is still on the local surface, so it is dropped; the snapshot above
   * the gap rebuilds it. Dropping is what makes this converge instead of
   * oscillating between the same two positions.
   */
  #adoptSnapshotSequence(runtime: MirrorRuntime, nextSeq: number): void {
    for (const seq of [...runtime.remoteToLocalSeq.keys()]) {
      if (seq >= nextSeq) runtime.remoteToLocalSeq.delete(seq)
    }
    // `changesTurns` is keyed by LOCAL seq while `nextSeq` is a REMOTE seq, so the
    // two cannot be compared directly. Translating through `remoteToLocalSeq` (which
    // runs above and is keyed by remote seq) drops exactly the announcements whose
    // source event is at or beyond the gap.
    const localAtOrBeyond = new Set(
      [...runtime.remoteToLocalSeq.entries()]
        .filter(([remoteSeq]) => remoteSeq >= nextSeq)
        .map(([, localSeq]) => localSeq),
    )
    for (const localSeq of [...runtime.changesTurns.keys()]) {
      if (!localAtOrBeyond.has(localSeq)) continue
      runtime.changesTurns.delete(localSeq)
    }
    for (const seq of [...runtime.skippedRemoteSeqs]) {
      if (seq >= nextSeq) runtime.skippedRemoteSeqs.delete(seq)
    }
    // Read the old position before overwriting it: the log line is the only
    // record of where the mirror used to be, and printing the new value twice
    // says nothing.
    const previous = runtime.record.lastSeq
    runtime.record.lastSeq = nextSeq
    this.#markPlaced(runtime.record, runtime.session)
    this.#ctx.logger.warn(
      'dsh-waypoint: remote log for %s jumped to seq %s (was %s); realigned from the snapshot',
      runtime.record.remoteSessionId,
      String(nextSeq),
      String(previous),
    )
  }

  /** Whether this event is a remote `turn/end` for a turn already closed here. */
  #isClosedTurnEnd(runtime: MirrorRuntime, event: RemoteSessionEvent): boolean {
    if (event.type !== 'turn/end' || runtime.closedTurns.size === 0) return false
    const turn = typeof event.data === 'object' && event.data !== null
      ? (event.data as { turn?: unknown }).turn
      : undefined
    return typeof turn === 'number' && runtime.closedTurns.has(turn)
  }

  /**
   * Report an event that advanced `lastSeq` without leaving a node behind.
   *
   * `lastSeq` tracks the remote position; the local Session has its own seq
   * space, so the two values legitimately differ. What must not differ is
   * progress: every consumed, non-noise event should have appended a node. When
   * one does not, this line is the only durable record that the mirror fell
   * behind — otherwise the symptom is a `mirrors.json` `lastSeq` ahead of the
   * session's own last seq, with nothing saying which event caused it.
   *
   * A filtered event is routine and logs at debug; a dropped one is a real loss
   * and logs as a warning naming the seq and type needed to chase it.
   */
  #noteProjection(runtime: MirrorRuntime, event: RemoteSessionEvent, grew: boolean): void {
    if (grew) return
    if (runtime.skippedRemoteSeqs.has(event.seq)) return
    if (isMirrorNoise(event) || unplaceableCheckpoint(event, runtime.remoteToLocalSeq)) {
      this.#ctx.logger.debug(
        'dsh-waypoint: filtered remote %s (seq %s) for %s by design',
        event.type,
        String(event.seq),
        runtime.record.remoteSessionId,
      )
      return
    }
    this.#ctx.logger.warn(
      'dsh-waypoint: remote %s (seq %s) advanced lastSeq to %s for %s without appending to the local log (local seq %s)',
      event.type,
      String(event.seq),
      String(event.seq + 1),
      runtime.record.remoteSessionId,
      String(runtime.session.seq),
    )
  }

  /** Record a hole in the mirrored log as a visible transcript entry. */
  #noteGap(runtime: MirrorRuntime, fromSeq: number, toSeq: number): void {
    if (toSeq < fromSeq) return
    this.#appendPlaceholder(runtime, {
      reason: 'gap',
      fromSeq,
      toSeq,
    })
  }

  /** Record one event the local projection rejected. */
  #noteSkipped(runtime: MirrorRuntime, event: RemoteSessionEvent, error: unknown): void {
    this.#ctx.logger.warn(
      'dsh-waypoint: skipped remote %s (seq %s) for %s: %s',
      event.type,
      String(event.seq),
      runtime.record.remoteSessionId,
      error instanceof Error ? error.message : String(error),
    )
    this.#appendPlaceholder(runtime, {
      reason: 'event-skipped',
      fromSeq: event.seq,
      toSeq: event.seq,
      eventType: event.type,
    })
  }

  /**
   * Append a local-only marker describing a hole in the mirrored log.
   *
   * A projected marker is the only honest shape: the reader sees that history is
   * missing and why, instead of a silently discontinuous transcript. It goes
   * through DSH's plugin-record namespace (`plugin:` types), so it is a normal
   * part of the local Session log and is never sent to the remote.
   */
  /**
   * Append a local-only marker describing a hole in the mirrored log.
   *
   * `appendPluginRecord` is the correct API: it commits an `ignorable: true`
   * record, which is exactly what a reader-side annotation is — the projection
   * skips it, and it never reaches the remote. It is also the only path that
   * satisfies the record contract, so it is tried first.
   *
   * It reaches a `Session` private, so a Session that is not a real instance
   * (the mirror's own test doubles) cannot take it. Falling back to `append`
   * keeps the marker — a hole nobody can see is the failure this whole
   * mechanism exists to prevent — at the cost that such a double records it as
   * an ordinary event, which is honest for a double and never happens in
   * production.
   */
  #appendPlaceholder(runtime: MirrorRuntime, detail: MirrorLogGap): void {
    try {
      appendPluginRecord(runtime.session, PLUGIN_RECORD, detail)
      return
    } catch (error) {
      // A real `Session` reaches its `#appendRecord` private and cannot fail
      // here for a reason this fallback could fix; a double implements only the
      // public surface, so this is the expected miss. The two are told apart by
      // whether the object answers the full `Session` surface.
      if (!isSessionLike(runtime.session)) {
        try {
          const append = runtime.session.append.bind(runtime.session) as (...args: unknown[]) => unknown
          append(PLUGIN_RECORD, detail)
          return
        } catch {
          // Fall through to the single warning below.
        }
      }
      this.#ctx.logger.warn(
        'dsh-waypoint: could not record a log gap for %s: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * Close a turn the remote Session opened but never ended, for example when the remote
   * DSH host restarted mid-step. Without this the mirror keeps reporting `running`, queues
   * every later prompt in its local inbox, and never follows the remote again.
   */
  #closeAbandonedTurn(runtime: MirrorRuntime): void {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const boundary = projections?.stateOf?.(runtime.session, 'turnBoundary') as
      | { openTurnStartSeq?: unknown }
      | undefined
    const event = abandonedTurnEnd(boundary, runtime.latestTurn)
    if (event === undefined) return
    try {
      runtime.session.append('turn/end', event as never)
      // Remember it, so the remote's own `turn/end` for this turn is skipped
      // instead of closing the same turn twice.
      runtime.closedTurns.add(event.turn)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not close the abandoned turn of %s: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
    this.#setRunning(runtime, false)
  }

  #startStream(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed || runtime.stream !== undefined) return
    const controller = new AbortController()
    runtime.stream = controller
    void this.#followStream(runtime, controller.signal).finally(() => {
      if (runtime.stream === controller) runtime.stream = undefined
    })
  }

  async #followStream(runtime: MirrorRuntime, signal: AbortSignal): Promise<void> {
    try {
      for await (const frame of this.#hosts.followSessionEvents(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        runtime.record.lastSeq,
        signal,
      )) {
        if (runtime.stopped || this.#disposed || signal.aborted) return
        if (frame.type === 'end') return
        if (frame.type !== 'event') continue
        const event = frame.event
        if (event.seq < runtime.record.lastSeq) continue
        if (event.seq !== runtime.record.lastSeq) {
          runtime.lastError = `remote event gap at ${event.seq}, mirror ${runtime.record.lastSeq}`
          return
        }
        // Same ordering as the replay path: a turn that arrives live must get
        // its card too, and this path previously skipped the fetch entirely.
        //
        // One event the projection rejects must not end the whole stream: the
        // replay path already survives that per event, and a live turn that dies
        // here would leave every later event unread.
        const localBefore = runtime.session.seq
        try {
          await this.#prefetchChanges(runtime, event)
          // The replay path has always fetched bytes before projecting; this
          // path did not, so an attachment that arrived live — a user typing
          // into the remote Session, or a remote `read_image` result — had its
          // reference projected against a store that would never be filled:
          // the stream advances `lastSeq`, so the later snapshot replay skips
          // the same seq and the image stays blank for good.
          await this.#prefetchAttachments(runtime, event)
          this.#appendEvent(runtime, event)
        } catch (error) {
          runtime.skippedRemoteSeqs.add(event.seq)
          this.#noteSkipped(runtime, event, error)
        }
        this.#noteProjection(runtime, event, runtime.session.seq > localBefore)
        runtime.record.lastSeq = event.seq + 1
        this.#markPlaced(runtime.record, runtime.session)
        runtime.record.updatedAt = new Date().toISOString()
        await this.#save()
      }
    } catch (error) {
      if (signal.aborted || runtime.stopped || this.#disposed) return
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn(
        'dsh-waypoint: mirror stream %s failed: %s',
        runtime.record.remoteSessionId,
        runtime.lastError,
      )
    }
  }

  #appendEvent(runtime: MirrorRuntime, event: RemoteSessionEvent): void {
    // A remote `/cd` names a directory in that host's world, and this is where its
    // spelling first becomes a string the rest of the process will spawn from.
    // Recorded before the projection below: the pair describes the remote, not this
    // log, so it stays correct even if the append is rejected.
    this.#noteReplayedDirectory(runtime.record.hostId, event)
    const before = (runtime.session as unknown as { seq: number }).seq
    runtime.applyingRemote = true
    let mappedSeq: number | undefined
    try {
      if (!isMirrorNoise(event) && !unplaceableCheckpoint(event, runtime.remoteToLocalSeq)
        && this.#spanInsideWindow(runtime, event)) {
        mappedSeq = appendRemoteEvent(
          runtime.session,
          remapRemoteEvent(event, runtime.remoteToLocalSeq, runtime.skippedRemoteSeqs),
          runtime,
        )
      }
    } finally {
      runtime.applyingRemote = false
    }
    const after = (runtime.session as unknown as { seq: number }).seq
    if (event.type === 'workspace/changes') {
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      const local = mappedSeq ?? (after > before ? after - 1 : undefined)
      if (typeof turn === 'number' && local !== undefined) runtime.changesTurns.set(local, turn)
    }
    if (mappedSeq !== undefined) {
      runtime.remoteToLocalSeq.set(event.seq, mappedSeq)
      this.#flushAssistantEnd(runtime, event.seq)
    } else if (after > before) {
      runtime.remoteToLocalSeq.set(event.seq, after - 1)
      this.#flushAssistantEnd(runtime, event.seq)
    }
    if (event.type === 'assistant/message') {
      const data = event.data as { turn?: unknown; step?: unknown }
      if (typeof data.turn === 'number' && typeof data.step === 'number') {
        runtime.durableAssistantSteps.add(`${data.turn}:${data.step}`)
        if (runtime.assistantAttempt?.turn === data.turn && runtime.assistantAttempt.step === data.step) {
          runtime.assistantAttempt.settled = true
        }
      }
    }
    const turn = typeof event.data === 'object' && event.data !== null
      ? (event.data as { turn?: unknown }).turn
      : undefined
    if (typeof turn !== 'number') return
    if (event.type === 'turn/start') {
      runtime.latestTurn = Math.max(runtime.latestTurn, turn)
      this.#setRunning(runtime, true)
      return
    }
    if (event.type !== 'turn/end') return
    runtime.latestTurn = Math.max(runtime.latestTurn, turn)
    if (runtime.awaitingTurn === null || turn >= runtime.awaitingTurn) {
      runtime.awaitingTurn = null
      runtime.awaitingStarted = false
      this.#setRunning(runtime, false)
      const reason = typeof event.data === 'object' && event.data !== null
        ? (event.data as { reason?: { kind?: unknown } }).reason?.kind
        : undefined
      if (reason === 'aborted') {
        runtime.agent.inbox.clear()
      } else {
        this.#drainInbox(runtime)
      }
    }
  }

  /**
   * Hand the oldest queued prompt to the remote when no turn is running.
   *
   * A queue item is delivered by exactly one of two events: a `turn/end` that
   * ends the turn it was queued during, or this method, which covers every other
   * way the mirror becomes idle — a mount that restored the queue from the log, a
   * remote that went cold mid-turn (an abandoned-turn close), and an idle remote
   * whose queued row was written by an earlier process. Before this existed the
   * second and third cases left the item queued forever: the dock showed it, and
   * nothing was ever going to read it.
   *
   * One item per call, like the native inbox: each queued prompt becomes its own
   * turn, and the next one waits for the turn this one starts.
   *
   * The removal splice is recorded *before* the send and its verdict is honoured:
   * a send the log could not mark as delivered would leave a row that a later
   * mount sends a second time.
   *
   * @param runtime - mirror whose queue is read.
   */
  #drainInbox(runtime: MirrorRuntime): void {
    if (this.#disposed || runtime.running) return
    // A remote the host archived cannot accept the prompt, so consuming the row
    // would only destroy it; leave it queued, where it stays editable.
    if (runtime.record.remoteArchived === true) return
    const inbox = runtime.agent.inbox
    if (!inbox.hasPending) return
    const next = inbox.nextTurn[0]
    if (next === undefined) return
    if (!inbox.remove(messageIdentity(next))) {
      this.#ctx.logger.warn(
        'dsh-waypoint: could not record the removal of a queued message for %s; leaving it queued',
        runtime.record.remoteSessionId,
      )
      return
    }
    this.prompt(runtime, next, 'queue')
  }

  /**
   * Drop restored queue rows whose prompt the Session's own log already delivered.
   *
   * Only a mount needs this, and only for a queue written by an earlier process:
   * the row it produced was left behind when the delivery was recorded without
   * the removal that should have cleared it. Sending it again would duplicate a
   * turn the user already ran; leaving it would keep a row no mutation can
   * resolve, because the live queue never held it. `deliveredQueuedInput` decides
   * from the log, and the removal splice makes the dock agree.
   *
   * @param runtime - mirror being mounted.
   */
  #reconcileQueuedInput(runtime: MirrorRuntime): void {
    const inbox = runtime.agent.inbox
    if (!inbox.hasPending) return
    const delivered = deliveredQueuedInput(
      runtime.session.snapshotEvents() as unknown as readonly QueuedInputEvent[],
    )
    for (const id of delivered) {
      if (!inbox.remove(id)) continue
      this.#ctx.logger.info(
        'dsh-waypoint: dropped the queued message %s of %s; its prompt is already in the log',
        id,
        runtime.record.remoteSessionId,
      )
    }
  }

  #onLocalSessionEvent(session: Session, event: SessionEvent): void {
    const candidate = event as unknown as { type?: string; data?: unknown }
    const runtime = [...this.#runtimes.values()].find(item => item.session.id === session.id)
    if (runtime === undefined || runtime.stopped) return
    if (candidate.type === 'session/title') {
      // A mirrored Session is a real local Session, so the local title service
      // treats it as one: it appends a fallback title on the first replayed user
      // message and, with a provider registered (the desktop composes one), starts
      // a generation whose route came from the *remote* request header. Pinning the
      // title is that service's own way to stand down — both paths short-circuit on
      // a user-sourced title — and it is what keeps this machine from writing a
      // title or spending a model call for a conversation the host owns.
      this.#pinMirroredTitle(runtime, candidate.data)
      return
    }
    if (candidate.type !== 'model/selection' && candidate.type !== 'sandbox/mode') return
    if (runtime.applyingRemote) return
    if (candidate.type === 'sandbox/mode') {
      const mode = (candidate.data as { mode?: unknown }).mode
      if (mode !== 'read-only' && mode !== 'workspace-write' && mode !== 'danger-full-access') return
      void this.#hosts.setSandboxMode(runtime.record.hostId, runtime.record.remoteSessionId, mode).catch(error => {
        runtime.lastError = error instanceof Error ? error.message : String(error)
        this.#ctx.logger.warn('dsh-waypoint: remote sandbox mode failed: %s', runtime.lastError)
      })
      return
    }
    const record = candidate.data as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return
    const selection = {
      provider: record.provider,
      model: record.model,
      ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
    }
    delete runtime.agent.options.reasoningEffort
    Object.assign(runtime.agent.options, selection)
    // The installer already forwarded this exact choice (it records locally first);
    // forwarding again would send the same selection twice for one pick.
    if (runtime.handlingSelection) return
    void this.#hosts.selectModel(runtime.record.hostId, runtime.record.remoteSessionId, selection).catch(error => {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn('dsh-waypoint: remote model selection failed: %s', runtime.lastError)
    })
  }

  /**
   * Pin one title on a mirrored Session so the local title service stands down.
   *
   * `rename` is the service's own pin: it appends a user-sourced `session/title`
   * and supersedes any automatic work already scheduled. Our own pinned append
   * comes back through the same listener, so a user-sourced event is ignored here.
   *
   * @param runtime - the mirror whose title is being pinned.
   * @param data - the `session/title` payload that was just appended.
   */
  #pinMirroredTitle(runtime: MirrorRuntime, data: unknown): void {
    const record = data as { title?: unknown; source?: { kind?: unknown } }
    if (record.source?.kind === 'user') return
    if (typeof record.title !== 'string' || record.title === '') return
    const service = this.#ctx.get('sessionTitle') as
      | { rename?: (session: Session, title: string) => unknown }
      | undefined
    if (service === undefined || typeof service.rename !== 'function') return
    try {
      service.rename(runtime.session, record.title)
    } catch (error) {
      // A rejected pin (a title that normalizes to empty, a disposed service) is a
      // missed optimisation, not a reason to fail the mount or the replay.
      this.#ctx.logger.debug(
        'dsh-waypoint: could not pin the mirrored title of %s: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * Pin the title a freshly mounted mirror was seeded with.
   *
   * A seed does not emit events, so the listener that pins replayed titles never
   * runs for the window this mount was built from. Without this, the first user
   * message the user reads would still drive the local title service.
   *
   * @param runtime - the mirror that was just mounted.
   */
  #pinSeededTitle(runtime: MirrorRuntime): void {
    const service = this.#ctx.get('sessionTitle') as
      | { get?: (session: Session) => { title?: unknown; source?: { kind?: unknown } } | undefined }
      | undefined
    const current = service?.get?.(runtime.session)
    if (current === undefined) return
    this.#pinMirroredTitle(runtime, { title: current.title, source: current.source })
  }

  #localSandboxMode(session: Session): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const mode = projections?.stateOf?.(session, 'sandboxMode')
    return mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access'
      ? mode
      : undefined
  }

  #defaultSelection(): { provider: string; model: string; reasoningEffort?: string } | undefined {
    const defaults = this.#ctx.get('agentDefaultModel') as unknown as {
      currentSelection?: () => unknown
    } | undefined
    const candidate = defaults?.currentSelection?.()
    if (typeof candidate !== 'object' || candidate === null) return undefined
    const record = candidate as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
    return {
      provider: record.provider,
      model: record.model,
      ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
    }
  }

  #flushAssistantEnd(runtime: MirrorRuntime, remoteSeq: number): void {
    const pending = runtime.pendingAssistantEnds.get(remoteSeq)
    if (pending === undefined) return
    const localSeq = runtime.remoteToLocalSeq.get(remoteSeq)
    if (localSeq === undefined) return
    runtime.pendingAssistantEnds.delete(remoteSeq)
    if (pending.outcome?.kind !== 'committed') {
      this.#emitAssistant(runtime, pending)
      return
    }
    this.#emitAssistant(runtime, {
      ...pending,
      outcome: { ...pending.outcome, seq: localSeq },
    })
  }

  #emitAssistant(runtime: MirrorRuntime, frame: RemoteAssistantFrame): void {
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/assistant-stream', { agent: runtime.agent, frame })
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: local assistant frame %s failed: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  #startAssistantStream(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed || runtime.assistant !== undefined) return
    const controller = new AbortController()
    runtime.assistant = controller
    void this.#followAssistant(runtime, controller.signal).finally(() => {
      if (runtime.assistant === controller) runtime.assistant = undefined
    })
  }

  async #followAssistant(runtime: MirrorRuntime, signal: AbortSignal): Promise<void> {
    try {
      for await (const frame of this.#hosts.followAssistantFrames(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        signal,
      )) {
        if (runtime.stopped || this.#disposed || signal.aborted) return
        if (frame.type === 'start') {
          runtime.awaitingStarted = true
          this.#setRunning(runtime, true)
          const start = frame as RemoteAssistantFrame & { startedAfterSeq?: number }
          const startedAfterSeq = typeof start.startedAfterSeq === 'number'
            ? runtime.remoteToLocalSeq.get(start.startedAfterSeq) ?? Math.max(0, runtime.session.seq - 1)
            : Math.max(0, runtime.session.seq - 1)
          runtime.assistantAttempt = {
            attemptId: start.attemptId,
            revision: start.revision,
            turn: start.turn ?? runtime.latestTurn,
            step: start.step ?? 0,
            index: 0,
            ended: false,
            settled: false,
            emitted: false,
          }
          const stepKey = `${runtime.assistantAttempt.turn}:${runtime.assistantAttempt.step}`
          if (runtime.durableAssistantSteps.has(stepKey)) {
            runtime.assistantAttempt.settled = true
            continue
          }
          runtime.assistantAttempt.emitted = true
          this.#emitAssistant(runtime, { ...start, startedAfterSeq } as RemoteAssistantFrame)
          continue
        }
        if (frame.type === 'chunk') {
          // Transient tool-call cards are completed by the durable assistant
          // message + tool/result pair. Forwarding partial tool-call chunks
          // leaves a second card stuck in "preparing" when the durable
          // settlement replaces only the first one.
          const chunkType = (frame.chunk as { type?: unknown } | undefined)?.type
          if (chunkType !== 'tool-call-delta') {
            const attempt = runtime.assistantAttempt
            if (attempt === undefined) {
              this.#emitAssistant(runtime, frame)
              continue
            }
            if (!attempt.emitted || attempt.settled) continue
            const forwarded = { ...frame, index: attempt.index } as RemoteAssistantFrame
            attempt.index += 1
            this.#emitAssistant(runtime, forwarded)
          }
          continue
        }
        const outcome = frame.outcome
        if (outcome === undefined) return
        let endFrame = frame
        if (runtime.assistantAttempt?.attemptId === frame.attemptId) {
          if (runtime.assistantAttempt.ended) continue
          if (!runtime.assistantAttempt.emitted) continue
          runtime.assistantAttempt.ended = true
          endFrame = { ...frame, index: runtime.assistantAttempt.index } as RemoteAssistantFrame
        }
        if (outcome.kind !== 'committed') {
          this.#emitAssistant(runtime, endFrame)
          continue
        }
        const localSeq = runtime.remoteToLocalSeq.get(outcome.seq)
        if (localSeq === undefined) {
          runtime.pendingAssistantEnds.set(outcome.seq, endFrame)
          continue
        }
        this.#emitAssistant(runtime, {
          ...endFrame,
          outcome: { ...outcome, seq: localSeq },
        })
      }
    } catch (error) {
      if (signal.aborted || runtime.stopped || this.#disposed) return
      this.#ctx.logger.warn(
        'dsh-waypoint: assistant stream %s failed: %s',
        runtime.record.remoteSessionId,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  #setRunning(runtime: MirrorRuntime, running: boolean): void {
    if (runtime.running === running) return
    runtime.running = running
    if (!running) {
      for (const waiter of runtime.waiters.splice(0)) waiter()
    }
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/status', {
        agent: runtime.agent,
        status: running ? 'running' : 'idle',
      })
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-waypoint: local agent status %s failed: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  async #attach(workspace: Workspace | undefined, sessionId: SessionId): Promise<void> {
    if (workspace === undefined) return
    try {
      await workspace.attachSession(sessionId)
    } catch (error) {
      this.#ctx.logger.debug('dsh-waypoint: attach mirror %s failed: %s', sessionId, String(error))
    }
  }

  /**
   * Archive one local Session as part of the plugin's own cleanup.
   *
   * Every caller of this method is internal bookkeeping — a removed workspace,
   * a pruned subagent mirror, a test-hidden mirror, an abandoned promotion — and
   * none of them may reach the remote. The archive interposer in
   * `remote/archive.ts` replaces the registry method itself, so the intent has
   * to travel out of band: {@link #localOnlyArchives} marks the id for the
   * duration of the call and {@link isLocalOnlyArchive} answers the interposer.
   *
   * `stopActivity` cannot carry that meaning. This method always passes `true`,
   * so a flag read at the interposer could not tell a user's archive from this
   * one. The actual reason archiving the remote would be wrong here is
   * different per caller: `#retireWorkspace` has already detached the mirror
   * Agent, and a remote archive of a Session the user only wanted hidden would
   * be irreversible from the local UI.
   */
  async #archive(sessionId: SessionId): Promise<void> {
    this.#localOnlyArchives.add(String(sessionId))
    try {
      await this.#workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      // Missing/active sessions are left alone; the new mirror is still usable.
      this.#ctx.logger.debug('dsh-waypoint: archive %s failed: %s', sessionId, String(error))
    } finally {
      this.#localOnlyArchives.delete(String(sessionId))
    }
  }

  /**
   * Whether an archive of this Session in flight is the plugin's own cleanup.
   *
   * Read by the host-side archive interposer to decide whether the action may
   * be forwarded to the remote host. Synchronous by design: the interposer
   * consults it before any await, while the marking call still holds the id.
   * @param localSessionId - the Session being archived.
   * @returns true when this archive must stay local.
   */
  isLocalOnlyArchive(localSessionId: string): boolean {
    return this.#localOnlyArchives.has(localSessionId)
  }

  /**
   * Whether an unarchive of this Session in flight is the plugin's own bookkeeping.
   *
   * Read by the host-side interposer next to {@link isLocalOnlyArchive}, and for
   * the same reason: a workspace restore unarchives its mirrors locally and must
   * not wake the remote host.
   * @param localSessionId - the Session being unarchived.
   * @returns true when this unarchive must stay local.
   */
  isLocalOnlyUnarchive(localSessionId: string): boolean {
    return this.#localOnlyUnarchives.has(localSessionId)
  }

  /** Repair sessions left orphaned by removals persisted before archival existed. */
  async #archiveRemovedSessions(): Promise<void> {
    const archived = new Set(this.#workspaceRegistry.archivedSessionIds)
    for (const record of Object.values(this.#state.workspaces)) {
      if (!record.removed) continue
      for (const session of Object.values(this.#state.sessions)) {
        if (session.hostId !== record.hostId || session.anchor !== record.anchor) continue
        const id = session.localSessionId as SessionId
        if (!archived.has(id)) await this.#archive(id)
      }
    }
  }

  #anchorFor(workspace: Workspace): string {
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.localWorkspaceId === String(workspace.id)) return record.anchor
    }
    return join(this.#config.stateDir, 'anchors', safe(String(workspace.id)))
  }

  async #load(): Promise<void> {
    try {
      const raw = await readFile(join(this.#config.stateDir, 'mirrors.json'), 'utf8')
      const parsed = JSON.parse(raw) as Partial<MirrorState>
      if (parsed.version === MIRROR_VERSION && parsed.sessions !== undefined && parsed.workspaces !== undefined) {
        this.#state = {
          version: MIRROR_VERSION,
          sessions: parsed.sessions,
          workspaces: parsed.workspaces,
          testHidden: Array.isArray(parsed.testHidden) ? parsed.testHidden : [],
        }
        // Older test-hiding code removed native rows but retained their ids.
        // Normalize those plugin-owned deletions before checking for user removal.
        for (const ref of this.#state.testHidden) {
          const workspace = this.#state.workspaces[ref]
          if (workspace !== undefined) workspace.localWorkspaceId = undefined
        }
      }
    } catch {
      // First run or a corrupt cache: rebuild from connected hosts.
    }
  }

  async #save(): Promise<void> {
    // The replay tables travel with the records that carry `lastSeq`: both
    // describe the same moment, and a mount that reads one has to read the other.
    this.#rememberReplayWindows()
    const snapshot = `${JSON.stringify(this.#state, null, 2)}\n`
    const task = this.#saveQueue.then(async () => {
      await mkdir(this.#config.stateDir, { recursive: true })
      const path = join(this.#config.stateDir, 'mirrors.json')
      const temp = `${path}.${randomUUID()}.tmp`
      await writeFile(temp, snapshot, { mode: 0o600 })
      await rename(temp, path)
    })
    this.#saveQueue = task.then(() => undefined, () => undefined)
    return task
  }
}


/** Whether a mapped replacement range covers every seq it claims to. */
