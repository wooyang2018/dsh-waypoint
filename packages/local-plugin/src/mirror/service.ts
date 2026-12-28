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
 * host. It is divided into seven marked sections, in this order: lifecycle, path
 * attribution, workspace and Session retirement, prompts/questions/approvals,
 * mounting and reconciliation, event replay and streaming, and the durable record.
 * Each banner names the methods that are its entry points, so this header does not
 * repeat the list — the banners are the index and cannot drift from the code.
 *
 * Everything above the class is a projection, a prompt-matching helper or a
 * table accessor factory. The boundary is mechanical: none of them read this
 * instance's maps, which is why they take their input as arguments. The class is
 * the last thing in the file and nothing follows it.
 *
 * The longest methods (`#mountRuntime`, `#sendPrompt`, `#poll`, `#syncHost`) are
 * long because they are decision sequences, not because they read a lot of state:
 * each names at most three private fields but calls six to twelve named steps.
 * When adding to one, add a step rather than an inline branch: the length is a
 * surrogate for "a decision sequence rendered as inline branches", which is the
 * thing to avoid.
 *
 * @module dsh-waypoint/mirror
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import { Session as SessionImpl } from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEvent, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceId, WorkspaceDomainState } from '@deepseek-ai/dsh-workspace'
import type {
  RemoteAssistantFrame,
  RemoteSessionEvent,
  RemoteSessionEventPage,
  RemoteSessionSummary,
  RemoteCommandExecuteResult,
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteGoalView,
  RemoteJobFollowFrame,
  RemoteJobListFrame,
  RemoteSessionPending,
  SessionSnapshot,
  RemoteWorkspace,
  PromptContentPart,
  PromptDeliveryMode,
  PromptFilePart,
  StartSubagentRequest,
  StartSubagentResult,
  SubagentInterruptReceipt,
  SubagentObservation,
  SubagentPromptContentPart,
  SubagentPromptReceipt,
  SubagentResultValue,
  SelectedModelResult,
  SelectedModel,
  RemoteMessageFeedbackDeleteRequest,
  RemoteMessageFeedbackDeleteResult,
  RemoteMessageFeedbackPutRequest,
  RemoteMessageFeedbackPutResult,
  RemoteSessionFeedbackRequest,
  RemoteSessionFeedbackResult,
} from '@dsh-waypoint/protocol'
import { resolveDshHome, type ResolvedConfig } from '../config.ts'
import { LocalError, asLocalError } from '../errors.ts'
import {
  MAX_FORWARDED_FILE_BYTES,
  MAX_FORWARDED_FILE_MB,
  assertForwardedPromptBudget,
} from '../limits.ts'
import { outdatedAgent } from '../remote/surface-manifest.ts'
import { LazyRemoteMirrorAgent, RemoteMirrorAgent } from './agents.ts'
import { mirrorPlacement } from './subagent-identity.ts'
import { classifyDirectory, relativeBelowAnchor, remoteRootContains } from './anchor-path.ts'
import { ApprovalBridge } from './approval-bridge.ts'
import { GoalActivationBridge } from './goal-activation-bridge.ts'
import { MirrorReplayWindows } from './replay-windows.ts'
import { ClientClaimState } from './client-claim.ts'
import { markPlaced, spanInsideWindow } from './event-projector.ts'
import {
  CompactionLedger,
  SYNTHETIC_COMPACTION_END_ERROR,
  compactionIdOf,
  compactionShadowMissing,
  compactionSpanOf,
} from './replay/compaction.ts'
import { ReplayEngine } from './replay/engine.ts'
import { createReplayState } from './replay/state.ts'
import { ProjectionLock } from './projection-lock.ts'
import {
  forwardFilePart,
  forwardImagePart,
  prefetchAttachments,
  seedAttachments,
  type AttachmentContext,
  type AttachmentStore,
} from './attachments.ts'
import { WorkspaceAttribution } from './attribution.ts'
import { singleFlight } from './inflight.ts'
import { MAX_CONCURRENT_POLLS, MAX_CONCURRENT_POLLS_PER_HOST, PollGatePool } from './poll-gate.ts'
import {
  queueMutationError,
} from './queue-mutations.ts'
import { QuestionBridge } from './question-bridge.ts'
import { PendingQueueBridge } from './pending-queue.ts'
import { settleAll } from './settle.ts'
import { isTestHidden, loadTestVisibility, type TestVisibility } from './test-visibility.ts'
import { localSeq, readAllBytes, runBounded } from './util.ts'
import { forkRefusalFor, remoteFailureCode } from './refusals.ts'
import {
  agentPresetState,
  goalProjectionState,
  inboxState,
  modelSelectionState,
  turnBoundaryState,
  type ProjectionSource,
} from './projections.ts'
import type { HostPhase, HostView } from '../hosts/types.ts'
import type {
  ArchiveWorkspaceSessionResult,
  HostNotice,
  MirrorWorkspaceState,
  SyncHostResult,
  UnarchiveArchivedResult,
} from '../host-api/contract.ts'
import type { ArchiveSupport, RemoteArchiveOutcome } from './contracts.ts'
import { installTitleWriteGuard } from './title-write-guard.ts'
import type { RemoteHostsService } from '../service.ts'
import type {
  ForwardOutcome,
  ForwardedPreset,
  ForwardedSubagentStart,
  ForwardedSubagentSpec,
  ForwardedSubagentPrompt,
  ForwardedSubagentPromptPart,
  DraftPermissionHandoff,
  MirrorModelSelection,
  MirrorQueueMutationRequest,
  MirrorQueueMutationValue,
  MirrorQueues,
  MirrorRecord,
  MirrorState,
  MirrorAgent,
  MirrorRuntime,
  PendingBlankSession,
  PendingUser,
  PromotionState,
  RemoteChangeTarget,
  WorkspaceRecord,
} from './types.ts'
import { FALLBACK_MODEL, UNSTATED_SELECTION, appendRemoteEvent, seedWindow, seedableInboxEvents,
  attachmentIdentity,
  canonicalPath,
  declaresTimedQuestions,
  isCompactionCheckpoint,
  eventRole,
  isMirrorLocalAppend,
  INJECTED_CONTEXT_SOURCES,
  isInjectedContext,
  SYSTEM_RECORD_WRITER,
  type MirrorRecordWriter,
  isUserPromptMessage,
  key,
  latestApprovalPolicy,
  latestPermissionPreset,
  latestSelection,
  localPathReferences,
  localQuestionHeader,
  localRangeSpan,
  localSpan,
  messageIdentityOf,
  messageRpcId,
  modelOptions,
  promptParts,
  replacementResolves,
  remapRemoteEvent,
  safe,
  toSeedEvent,
  toMirrorSelection,
  unrepresentableRemoteEvent,
  unplaceableCheckpoint,
} from './events.ts'
/*
 * These declaration blocks re-export nothing from `types.ts`, the documented leaf
 * module, because every shape below belongs there by ownership rather than by
 * convenience: the five adapter request shapes (`RemoteChangeTarget`,
 * `MirrorQueueMutationRequest`, `MirrorQueueMutationValue`, `ForwardedSubagentSpec`,
 * `ForwardedSubagentStart`) and the runtime records. `contracts.ts`,
 * `remote/session-queue.ts` and `remote/workspace-changes.ts` import them from
 * there, so no module has to reach through a 6 800-line class to name a shape.
 *
 * The re-exports this file carried while those three still pointed here are gone.
 */

const MIRROR_VERSION = 3

/**
 * Longest a mirror waits between polls after repeated failures.
 *
 * Equal to the configured upper bound of `mirrorPollMs`, so a backed-off mirror
 * is never slower than the slowest poll anyone can configure and a host that
 * comes back is picked up within half a minute. A dead host with twenty mirrors
 * then costs 40 requests a minute instead of 800.
 */
const POLL_BACKOFF_MAX_MS = 30_000

/**
 * Poll delay for one mirror with `failures` consecutive failed polls.
 *
 * The floor matches the interval a healthy mirror already uses, the ladder
 * doubles from there, and nothing a host can do makes a poll cheaper than the
 * configured interval.
 * @param failures - consecutive failures; 0 while the host answers.
 * @param pollMs - configured base interval.
 * @returns milliseconds to wait before the next poll.
 */
export function pollDelayMs(failures: number, pollMs: number): number {
  const base = Math.max(500, pollMs)
  if (failures <= 0) return base
  return Math.min(base * 2 ** Math.min(failures - 1, 16), POLL_BACKOFF_MAX_MS)
}

/**
 * How long a mirror waits before its next poll.
 *
 * While SSE is healthy and the last poll succeeded, snapshots are only a
 * reconciliation fallback, so polling slows to the same floor the catalog sync
 * uses. Any poll failure or stream exit returns to the fast interval and the
 * existing failure ladder.
 */
export function mirrorPollDelayMs(
  streamHealthy: boolean,
  pollFailures: number,
  mirrorPollMs: number,
): number {
  if (streamHealthy && pollFailures === 0) return Math.max(5_000, mirrorPollMs * 4)
  return pollDelayMs(pollFailures, mirrorPollMs)
}

/**
 * Consecutive `session/not-found` answers that mean the Session is really gone.
 *
 * One is not enough: a host that has just restarted, or a log read that raced a
 * write, reports it once and then answers again.
 */
const NOT_FOUND_STOP_STREAK = 2

/**
 * How many Sessions one sync pass mirrors at a time.
 *
 * The pass used to await one Session after another, which is fine for a host with a
 * handful and quadratic-feeling for one that has been used for a while: a manual sync
 * over 391 Sessions did not finish inside the five minutes the acceptance step allows,
 * and the step reported "the sync line never appeared" for a pass that was still
 * running.
 *
 * Bounded rather than unbounded because each mirror may open a snapshot read, and a
 * pass that fires 391 of those at once is a different kind of slow — it is the host
 * being asked to do 391 things in the same instant. Four keeps the round trips
 * overlapped without turning one pass into a burst.
 */
const MIRROR_PASS_CONCURRENCY = 4

/** Local placement for one mirror; a subagent child shares its parent's anchor. */
interface MirrorTarget {
  /** Workspace row a top-level mirror attaches to; a subagent child stays unattached. */
  readonly workspace?: Workspace
  readonly anchor: string
}

/**
 * Validate one parsed `mirrors.json` into this build's state, or refuse it.
 *
 * `undefined` is the refusal, and it is deliberately distinct from "no records":
 * the store reports a missing file separately, so a returned `undefined` here means
 * a file *was* present and does not describe this build's mapping. The record
 * store uses the parsed numeric version to decide whether that is a disposable
 * record from another build or damage this build must leave untouched.
 *
 * @param raw the parsed JSON document.
 * @returns the state it describes, or `undefined` when the shape is invalid.
 */
function parseMirrorState(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const parsed = raw as Partial<MirrorState>
  if (
    parsed.version !== MIRROR_VERSION
    || typeof parsed.workspaces !== 'object' || parsed.workspaces === null || Array.isArray(parsed.workspaces)
  ) {
    return undefined
  }
  return {
    workspaces: parsed.workspaces,
    testHidden: Array.isArray(parsed.testHidden) ? parsed.testHidden : [],
  }
}

/**
 * The remote facts every seed branch of `#ensureMirrorOnce` shares.
 *
 * Grouped into one object because the four helpers below each need three or four
 * of them; threading them as loose parameters made the call sites longer than the
 * code they replaced.
 */
interface SeedContext {
  readonly host: HostView
  readonly remote: RemoteSessionSummary
  readonly target: MirrorTarget
  readonly anchor: string
}

/**
 * What `#buildSeedWindow` answers: the seed's events and the tables both the seed
 * and the mounted runtime read.
 *
 * `events` and `filtered` are the same list today — nothing strips headers after
 * the window filter — and are kept apart because they are read for different
 * reasons: `events` is what `toSeedEvent` converts, `filtered` is the window whose
 * attachments are fetched.
 */
interface SeedBuild {
  readonly events: RemoteSessionEvent[]
  readonly filtered: RemoteSessionEvent[]
  readonly seqMap: Map<number, number>
  readonly latestTurn: number
  readonly seedEndSeq: number | undefined
  readonly questionAnchor: SessionEvent | undefined
  readonly seededChanges: ReadonlyMap<number, number>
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

/** The reasoning-effort values this deployment can name on a selection. */
export type ReasoningEffort = NonNullable<ModelSelection['reasoningEffort']>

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
 * How many assistant end frames may wait for a mapping at once.
 *
 * A frame is only released once its remote seq reaches `remoteToLocalSeq`, so an
 * entry whose seq the mirror skips never is. This bound is the backstop for the
 * cases the explicit drops cannot see; passing it costs the oldest waiting frame
 * rather than the whole mount.
 */
const PENDING_ASSISTANT_ENDS_LIMIT = 64

/**
 * The remote replace span of one event, when it is a well-formed bound range.
 *
 * A checkpoint is only meaningful as a replacement over a range, and a
 * malformed span has nothing to backfill. The caller treats absence as "not a
 * span", exactly as {@link localSpan} does.
 *
 * @param event - remote event about to be replayed.
 * @returns the replace bounds in remote numbering, or undefined.
 */
function replaceSpanOf(event: RemoteSessionEvent): { startSeq: number; endSeq: number } | undefined {
  const op = event.surfaceOp
  if (typeof op !== 'object' || op === null || op.op !== 'replace') return undefined
  if (!Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq)) return undefined
  if (op.startSeq > op.endSeq) return undefined
  return { startSeq: op.startSeq, endSeq: op.endSeq }
}

/**
 * The contiguous remote ranges of `span` that are absent from `present`.
 *
 * Used by both backfill paths to ask for exactly what is missing: events
 * already mapped (or already present in a seed snapshot) are never requested
 * again, and a range that would exceed `budget` is abandoned before a request.
 *
 * @param span - remote replace bounds.
 * @param present - remote seqs already held locally.
 * @param budget - most missing seqs this caller may fetch.
 * @returns the missing runs, or undefined when the budget cannot cover them.
 */
function missingRemoteRanges(
  span: { readonly startSeq: number; readonly endSeq: number },
  present: ReadonlySet<number>,
  budget: number,
): Array<{ first: number; last: number }> | undefined {
  const ranges: Array<{ first: number; last: number }> = []
  let missing = 0
  for (let seq = span.startSeq; seq <= span.endSeq; seq += 1) {
    if (present.has(seq)) continue
    missing += 1
    if (missing > budget) return undefined
    const last = ranges.at(-1)
    if (last !== undefined && last.last + 1 === seq) last.last = seq
    else ranges.push({ first: seq, last: seq })
  }
  return ranges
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
    /**
     * This mirror replays *any* remote plugin record, so the type admits the whole
     * namespace; the named entries above keep their payload types.
     *
     * A remote host commits records under its own owners' names
     * (`plugin:worktree/created` is one), and their payloads are that owner's
     * business — this side only has to carry the record through with its envelope
     * intact. Without this member the map would name two types and refuse every
     * remote one at the type level, which would push a cast into the call site for
     * no gain. An index signature merges with the named members, so a wrong payload
     * for `plugin:dsh-waypoint/log-gap` is still a compile error.
     */
    [key: `plugin:${string}`]: unknown
  }
}

/** `PendingBlankSession` and `PromotionState` live in `types.ts`; this file imports them. */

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

/**
 * The error an abandoned draft's materialization reports.
 *
 * Deliberately not a `LocalError`: nobody is waiting for that prompt any more,
 * and the lazy Agent suppresses the failure notice on this path, so the error is
 * only a control-flow signal for the queue's drain loop.
 * @returns the marker error.
 */
/**
 * The refusal for an operation whose host is not connected.
 *
 * Written twice before — once before starting a sync pass and once inside the
 * queued task that re-reads the host — because the host can drop between the two.
 * The duplicate is only four lines, but it is the same refusal, and the second copy
 * is exactly the one that would drift when the wording or the UI key changes.
 *
 * @returns the error to throw.
 */
function hostNotConnectedError(): LocalError {
  return new LocalError('host/not-connected', 'the host is not connected', {
    retryable: false,
    ui: { key: 'error.hostNotConnected' },
  })
}

function blankAbandonedError(): Error {
  return new Error('the draft was archived before its first prompt could be sent')
}

/**
 * Whether two selections name the same model and effort.
 *
 * Spelled out rather than compared field by field at each call site: an effort that
 * was dropped by one writer and kept by another is the same choice, and comparing
 * the objects whole would forward it twice.
 * @param left - first selection, if any.
 * @param right - second selection.
 * @returns whether they name the same model and effort.
 */
function sameSelection(
  left: MirrorModelSelection | undefined,
  right: MirrorModelSelection,
): boolean {
  return left !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

/**
 * The refusal for a permission preset the host would not adopt.
 *
 * A preset switch is three durable keys, so a failure is not cosmetic: the picker
 * would otherwise settle on a preset while the host keeps enforcing another one,
 * and the sandbox mode is what decides whether a tool may write. The browser gets
 * a stable `ui` key rather than the host's sentence, which is written in whatever
 * language that host runs in.
 *
 * @param name - the preset the user picked, for the log and the details.
 * @param cause - whatever the forwarded call rejected with, when it did.
 * @returns the error to throw.
 */
function permissionPresetFailed(name: string, cause: unknown): LocalError {
  const message = cause instanceof Error && cause.message !== ''
    ? `the host did not switch to preset "${name}": ${cause.message}`
    : `the host did not switch to preset "${name}"`
  return new LocalError('agent/error', message, {
    retryable: true,
    ...cause === undefined ? {} : { cause },
    ui: { key: 'error.mirrorPermissionPresetFailed', params: { preset: name } },
    details: { preset: name },
  })
}

/**
 * The refusal for a model pick the host would not adopt.
 *
 * A pick is the one thing this side asks the remote to change, so a failure has to
 * reach the person who chose it. The host's own sentence cannot be rendered (it is
 * written in whatever language that host runs in), so the browser gets a stable
 * `ui` key; `retryable` is true because the usual causes — a model not installed on
 * that host yet, a momentary disconnect — are worth trying again.
 *
 * @param cause - whatever the forwarded call rejected with.
 * @returns the error to throw.
 */
function selectionFailed(cause: unknown): LocalError {
  const message = cause instanceof Error && cause.message !== '' ? cause.message : 'model selection failed'
  // The wire code travels, for the same reason `refusals.ts` reads it: `agent/error`
  // is what this side calls *every* remote failure, so without it a host that
  // declined the model and a host that never answered are one error — and a caller
  // that wants to say "this model is not available here" has nothing to branch on.
  const remote = wireCodeOf(cause)
  if (remote === 'subagent/model-unconfirmed') {
    return new LocalError('subagent/model-unconfirmed', message, {
      retryable: false,
      cause,
      details: { remoteCode: remote },
      ui: { key: 'error.subagentModelUnconfirmed' },
    })
  }
  if (remote === 'subagent/model-unavailable') {
    return new LocalError('subagent/model-unavailable', message, {
      retryable: false,
      cause,
      details: { remoteCode: remote },
      ui: { key: 'error.subagentModelUnavailable' },
    })
  }
  if (remote === 'subagent/model-selection-unavailable') {
    return new LocalError('subagent/model-selection-unavailable', message, {
      retryable: true,
      cause,
      details: { remoteCode: remote },
      ui: { key: 'error.subagentModelSelectionUnavailable' },
    })
  }
  return new LocalError('agent/error', message, {
    retryable: true,
    cause,
    ...remote === undefined ? {} : { details: { remoteCode: remote } },
    ui: { key: 'error.modelSelectionFailed' },
  })
}

/**
 * The code the *host* answered with, when the cause is a failure that crossed the
 * tunnel.
 *
 * Deliberately narrower than `remoteFailureCode`: that helper falls back to
 * reading the error's own `code`, which for a locally-raised failure is this
 * side's taxonomy (`agent/unavailable`, `host/not-connected`). Recording one of
 * those as `details.remoteCode` would label a local refusal as something a remote
 * host said, and the reader that trusts this field — "did the host decline, or
 * did the transport fail?" — would then answer wrongly in the direction that
 * hides a real outage.
 *
 * @param cause - whatever the forwarded call rejected with.
 * @returns the wire code, or undefined when this failure never carried one.
 */
/**
 * Run one async task per item with at most `limit` in flight.
 *
 * Deliberately not `Promise.all`: the point is to overlap a long list without asking
 * the host to service the whole list at once. Order of completion does not matter —
 * every caller here collects failures by id rather than by sequence.
 *
 * @param items - work in the order it should start.
 * @param limit - how many run at a time; must be at least one.
 * @param run - the task for one item.
 * @returns once every item has finished, successfully or not.
 */
async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  const width = Math.max(1, Math.min(limit, items.length))
  let next = 0
  await Promise.all(Array.from({ length: width }, async () => {
    for (;;) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) return
      await run(item)
    }
  }))
}

function wireCodeOf(cause: unknown): string | undefined {
  const details = typeof cause === 'object' && cause !== null
    ? (cause as { details?: unknown }).details
    : undefined
  if (typeof details !== 'object' || details === null) return undefined
  const remote = (details as { remoteCode?: unknown }).remoteCode
  return typeof remote === 'string' && remote !== '' && remote !== 'agent/error' ? remote : undefined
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

/**
 * Whether a native draft was abandoned while its first prompt was being promoted.
 *
 * A function for the same reason as {@link isAbandonedBlank}: the flag is written
 * while this promotion is suspended at an `await`, which no control-flow analysis
 * can see.
 * @param promotion - the promotion in flight.
 * @returns whether the draft is gone.
 */
function isAbandonedPromotion(promotion: PromotionState): boolean {
  return promotion.abandoned === true
}

/**
 * `MirrorClock` and `SYSTEM_CLOCK` are declared in `types.ts` and re-exported here.
 *
 * They are re-exported rather than only imported because three test files reach for
 * them in the same statement as `RemoteMirrorService`, and a type only asks to be
 * found where its users already look. What matters is the direction: `attribution.ts`
 * and `client-claim.ts` import the clock from the leaf now, so the cycle those two
 * formed with this file is gone. A re-export adds no edge back.
 */
export { SYSTEM_CLOCK, type MirrorClock } from './types.ts'
import { SYSTEM_CLOCK, type MirrorClock } from './types.ts'

/**
 * What a {@link MirrorLocalFiles.stat} answer must carry.
 *
 * The three members the mirror reads, and nothing else: a real `Stats` has far
 * more, which is why the view can be a structural object.
 */
export interface MirrorLocalFileInfo {
  /** Whether the path names a regular file. */
  isFile(): boolean
  /** Whether the path names a directory. */
  isDirectory(): boolean
  /** Size in bytes, for the forward limit. */
  size: number
}

/**
 * Where one `@` reference's local bytes come from.
 *
 * A reference this side treats as local is an absolute path on *this* machine,
 * so resolving it means this machine's filesystem: `stat` decides whether the
 * path names a readable file at all — a miss, a directory and an oversized file
 * each answer differently — and `readFile` runs only once it does. Both are a
 * seam for the same reason the clock is: a POSIX client cannot hold the
 * drive-letter spelling a Windows client produces, so without one the only way
 * to assert that such a spelling's bytes cross is to run on Windows.
 *
 * Structural rather than `typeof fs.promises`: only these members are read, and
 * a real `Stats` satisfies them, so an injected object can be three closures.
 */
export interface MirrorLocalFiles {
  /** `stat` for one absolute path; rejects when the path cannot be reached. */
  readonly stat: (path: string) => Promise<MirrorLocalFileInfo>
  /** Read one file's bytes. */
  readonly readFile: (path: string) => Promise<Buffer>
}

/**
 * The local file view a running mirror uses unless one is injected.
 *
 * `node:fs/promises` itself, unmodified: every production call site takes this
 * default, so reading an `@` reference behaves exactly as it always did.
 */
export const SYSTEM_LOCAL_FILES: MirrorLocalFiles = { stat, readFile }

/**
 * How the mirror builds one local Session, and what a double has to answer.
 *
 * Building a Session is `ctx.sessionData.create` (header and stored record), then
 * `Session.fromData` (surface replay and the marker `mode` requires), then
 * `sessions.enter` (entry) and `sessions.announce` (publication), which the mirror
 * performs for both paths. That chain reaches two Host services and a concrete
 * class, none of which a double can satisfy — its store holds fake Session records,
 * not `Session` objects — so the seam lives here, the way
 * {@link MirrorLocalFiles} carries the filesystem: one structural interface, a real
 * default, and an injected double.
 */
export interface MirrorSessionFactory {
  /**
   * Create one local Session and enter it into the store, without announcing it.
   *
   * Announcement is the caller's step ({@link RemoteMirrorService}'s `#createSession`)
   * because it is the same step on both paths, and because a real store's `enter` and
   * `announce` are deliberately separate: the detach disposer has to be held before
   * `session/created` is dispatched, or a listener that throws leaks the entry.
   * An implementation therefore returns its Session in the entered,
   * pre-announcement state the real store produces — appends refused until the
   * announcement completes.
   *
   * The Session type is erased to `unknown` in the returned pair on purpose. A real
   * implementation returns a `Session`, and every production call site narrows it back
   * immediately; a double returns its own record, which cannot be structurally
   * reconciled with `Session` (the store interface is a `Service` over real instances).
   * Typing it as `Session` here pushed a cast into each fixture instead — the same
   * widening, but repeated and silent.
   *
   * @param id - identity of the new Session.
   * @param meta - storage metadata the header is built from.
   * @param seed - replay events for a mirrored Session, contiguous from seq 0.
   * @returns the entered Session and the disposer that detaches it.
   */
  readonly create: (
    id: SessionId,
    meta: SessionHeaderMeta,
    seed?: readonly SessionEvent[],
  ) => Promise<{ session: unknown; detach: () => void }>
}

/**
 * Translate one activation prompt into the parts this route forwards.
 *
 * Text travels as text. A staged `file` is read out of the *local* attachment
 * store and forwarded as bytes, because a receipt is per-Host authority and
 * cannot cross the tunnel — the host admits the bytes into its own store and
 * cites its own reference (see `PromptFilePart` and `#admitForwardedFileReference`
 * on the agent). That is the same admission the prompt route performs, which is
 * why this route no longer has to refuse a file outright. A staged `image` is
 * read the same way and forwarded as base64 plus its media type: the host
 * normalizes it through `attachments.admitPromptContent` and cites the
 * normalized reference it mints, so the two attachment kinds keep their
 * separate admission paths.
 *
 * Two refusals, both before anything crosses:
 *
 * - A host without `subagent.files` has the start route and not the admission
 *   inside it. Sending the bytes anyway would have that host refuse a start it
 *   otherwise serves, which reads as a broken plugin rather than as an agent one
 *   release behind — so the capability is what this checks, and the refusal is
 *   the same `outdatedAgent` every other forwarded route raises.
 * - A host without `subagent.images` likewise cannot admit an image, so an
 *   image is refused before sending rather than rejected on the host after the
 *   child has already been requested.
 * - A file over the forward limit fails here with the limit named. The number is
 *   `MAX_FORWARDED_FILE_BYTES`, derived from the agent's own body cap, so raising
 *   the cap moves both ends together.
 *
 * @param prompt - the activation spec's prompt, as DSH handed it over.
 * @param hostId - host the start is going to, for the capability check.
 * @param hosts - host registry, for the capability check.
 * @param store - local attachment store the staged bytes are read from.
 * @param localSessionId - the mirrored parent, for the refusal's details.
 * @returns the wire parts, in the order DSH produced them.
 * @throws LocalError for an image, an unforwardable file, or an incapable host.
 */
async function subagentPromptParts(
  prompt: readonly ForwardedSubagentPromptPart[],
  hostId: string,
  hosts: Pick<RemoteHostsService, 'supportsAgent'>,
  store: AttachmentStore | undefined,
  localSessionId: string,
): Promise<readonly StartSubagentRequest['prompt'][number][]> {
  const parts: StartSubagentRequest['prompt'][number][] = []
  /** Object ids already forwarded, so one attachment is never carried twice. */
  const forwarded = new Set<string>()
  for (const part of prompt) {
    if (part.type === 'text') {
      if (typeof part.text !== 'string') continue
      parts.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type !== 'file' && part.type !== 'image') {
      throw new LocalError(
        'mirror/unsupported',
        `subagent start: a mirrored Session can forward text, file and image parts; a ${part.type} part has no admission path on the host`,
        { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
      )
    }
    if (store === undefined) {
      // The bytes cannot become bytes on this machine at all, and the generic
      // "the start failed" sentence would send the user looking at the host.
      throw new LocalError('mirror/attachments-unavailable', 'this installation composes no attachment service', {
        retryable: false,
        ui: { key: 'error.mirrorAttachmentServiceUnavailable' },
      })
    }
    const isImage = part.type === 'image'
    if (!hosts.supportsAgent(hostId, isImage ? 'subagent.images' : 'subagent.files')) {
      throw outdatedAgent('subagent start', hostId, localSessionId)
    }
    const attachment = part.attachment
    if (attachment === undefined) {
      throw new LocalError('request/invalid', `subagent start: ${isImage ? 'an image' : 'a file'} part carries no attachment`, {
        retryable: false,
        ui: { key: 'error.mirrorAttachmentNotStaged' },
      })
    }
    // The same identity rule the prompt path uses: one file, one copy.
    const identity = attachmentIdentity(attachment)
    if (identity !== undefined && forwarded.has(identity)) continue
    if (identity !== undefined) forwarded.add(identity)
    if (isImage) {
      const image = await forwardImagePart({ attachment, ...part.name === undefined ? {} : { name: part.name } }, store)
      if (image.type !== 'image') {
        throw new LocalError('mirror/unsupported', 'subagent start: the local attachment store answered a non-image part', {
          retryable: false,
          ui: { key: 'error.mirrorUnsupported' },
        })
      }
      parts.push(image)
      continue
    }
    const data = await readAllBytes(
      store.readFileStream(attachment),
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
    const name = typeof part.name === 'string'
      ? part.name
      : (attachment as { name?: unknown }).name
    parts.push({
      type: 'file',
      data: data.toString('base64'),
      ...typeof name === 'string' ? { name } : {},
    })
  }
  assertForwardedPromptBudget(parts)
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
 * The abort a forwarded start reports when the caller's signal is already set.
 *
 * `name: 'AbortError'` is the shape DSH's subagent manager recognizes as caller
 * cancellation before publication; `cause` carries whether an already-started
 * remote child was actually disposed.
 */
function subagentStartAborted(cleanup?: 'disposed' | 'failed'): Error {
  return Object.assign(new Error('subagent start was cancelled by its caller'), {
    name: 'AbortError',
    ...cleanup === undefined ? {} : { cause: { cleanup } },
  })
}

/** A fresh read of a caller's abort state, never narrowed by an earlier check. */
function callerAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * The two roster questions, bound to one host service.
 *
 * A module function rather than a stored object, so narrowing a dependency does
 * not cost the class a field. A method needing only a roster can be handed one:
 * that is what makes the narrowing worth anything, and the reason this is not just
 * another forwarding wrapper.
 *
 * @param hosts - the host service to read the roster from.
 * @returns `list` and `supportsAgent`, bound to that service.
 */
function rosterOf(hosts: RemoteHostsService): Pick<RemoteHostsService, 'list' | 'supportsAgent'> {
  return { list: () => hosts.list(), supportsAgent: (id, capability) => hosts.supportsAgent(id, capability) }
}

/** Mirror remote sessions into local Sessions and custom Agents. */
/**
 * Whether a failed command round trip ran out of *waiting* rather than failed.
 *
 * The per-call bound aborts the fetch, and the abort reason travels up through
 * `RemoteHostsService#remoteFailure` into a `LocalError` whose message carries it.
 * Matching that sentence is unpleasant, but the alternatives are worse: the error
 * class is shared with every other host failure, and the code is `agent/error`,
 * which a genuine remote fault also uses. The sentence is written by this
 * repository's own client, so it is a constant this codebase owns.
 *
 * @param error - whatever the round trip rejected with.
 * @returns whether the wait, not the command, hit its limit.
 */
function isRequestTimeoutFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error && /request timed out after \d+ms/u.test(current.message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export class RemoteMirrorService {
  get #sessions(): Context['sessions'] {
    const value = this.#ctx.get('sessions')
    if (value === undefined) throw new Error('dsh-waypoint: sessions service is unavailable')
    return value
  }

  /**
   * Create a local Session and publish it to the store.
   *
   * Building one is four explicit steps, and each exists for a reason:
   *
   * 1. `sessionData.create(id, meta)` builds the current-format header and writes the
   *    stored record.
   * 2. `Session.fromData(data, { mode })` replays the data through the surface and
   *    appends the marker `mode` requires — `create` for new data, `restore` for
   *    opened stored data. Getting this wrong leaves a log that reads as a restore
   *    of something that never existed.
   * 3. `sessions.enter(session)` installs the publication hooks and puts it in the
   *    store. It returns the detach disposer, which the caller owns. The Session is
   *    still read-only: every append throws `cannot append before session/created
   *    completes` until step 4.
   * 4. `sessions.announce(session)` dispatches `session/created`. This step makes
   *    the Session visible — DSH's Session controller listens for that event and
   *    emits `api-session/added`, which is how the browser's Session list (and
   *    therefore `sessions.retain`) learns the id exists. Until it runs, the browser
   *    never receives `api-session/added`, and the first append — for a mirrored
   *    Session, its first projection — throws.
   *
   * The two steps are separate on purpose, and the order is the point: a
   * `session/created` listener that throws vetoes creation, so the caller must hold
   * the detach disposer before dispatching. This method therefore detaches and
   * rethrows when `announce` fails, leaving no entered-but-unpublished entry behind.
   *
   * @param id - identity of the new Session.
   * @param meta - storage metadata the header is built from.
   * @param seed - replay events for a mirrored Session, contiguous from seq 0.
   * @returns the live Session and the disposer that detaches it. The Session's
   *   title boundary is installed after construction and before announce; an
   *   unguardable Session is detached and never published.
   */
  async #createSession(
    id: SessionId,
    meta: SessionHeaderMeta,
    seed?: readonly SessionEvent[],
  ): Promise<{ session: Session; detach: () => void }> {
    const created = await this.#enterSession(id, meta, seed)
    const session = created.session as Session
    let unguard: () => void
    try {
      unguard = installTitleWriteGuard(session)
    } catch (error) {
      try {
        created.detach()
      } catch (detachError) {
        this.#log.debug('dsh-waypoint: detach after title guard failure failed: %s', String(detachError))
      }
      throw error
    }
    const detach = (): void => {
      unguard()
      created.detach()
    }
    try {
      this.#sessions.announce(session)
    } catch (error) {
      // A throwing `session/created` listener vetoes creation. The entry exists but
      // was never published, so it has to leave the store now: an unannounced Session
      // cannot be appended to and will never appear in a client's list, which is a
      // record no one can open or clean up.
      try {
        unguard()
        created.detach()
      } catch (detachError) {
        this.#log.debug('dsh-waypoint: detach after announce failed: %s', String(detachError))
      }
      throw error
    }
    // Deleting a shadow means detaching its live Session from the store, which
    // is the only public removal DSH offers. Keep the disposer next to the
    // façade registration so the delete path can reach it.
    let detached = false
    const detachOnce = (): void => {
      if (detached) return
      detached = true
      detach()
    }
    this.#sessionDetachers.set(String(id), detachOnce)
    return { session, detach: detachOnce }
  }

  /**
   * Build one Session and enter it into the store, without announcing it.
   *
   * Split out of {@link #createSession} only so the injected factory and the real
   * chain return the same pair; the announcement that follows is common to both.
   *
   * @param id - identity of the new Session.
   * @param meta - storage metadata the header is built from.
   * @param seed - replay events for a mirrored Session, contiguous from seq 0.
   * @returns the entered Session and the disposer that detaches it.
   */
  async #enterSession(
    id: SessionId,
    meta: SessionHeaderMeta,
    seed?: readonly SessionEvent[],
  ): Promise<{ session: unknown; detach: () => void }> {
    if (this.#sessionFactory !== undefined) return this.#sessionFactory.create(id, meta, seed)
    const data = await this.#sessionData.create(id, meta, {
      ...seed === undefined || seed.length === 0 ? {} : { seed },
    })
    const session = SessionImpl.fromData(data, { mode: 'create' })
    return { session, detach: this.#sessions.enter(session) }
  }

  get #sessionData(): Context['sessionData'] {
    const value = this.#ctx.get('sessionData')
    if (value === undefined) throw new Error('dsh-waypoint: sessionData service is unavailable')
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

  /**
   * The optional services, each behind one accessor.
   *
   * Each was a direct `ctx.get` at its call site, which is how a narrow read
   * becomes a dependency on the whole composition root: the method names `#ctx` and
   * can never be moved out. The three above are required and throw; these answer
   * `undefined` so each caller keeps its own fallback. Deliberately uncached —
   * `ctx.get` is a registry lookup, and caching would freeze the answer at first
   * use, so a service that registers later would never be seen.
   */
  get #storageDomain(): ReturnType<Context['get']> { return this.#ctx.get('storageDomain') }
  get #agentPresets(): { defaultId?: string } | undefined { return this.#ctx.get('agentPresets') }
  get #attachmentStore(): AttachmentStore | undefined {
    return this.#ctx.get('attachments') as unknown as AttachmentStore | undefined
  }
  get #defaultModelService(): { currentSelection?: () => unknown } | undefined {
    return this.#ctx.get('agentDefaultModel') as unknown as { currentSelection?: () => unknown }
  }

  /**
   * The five projection readers' view of this composition.
   *
   * `projections.ts` needs `get('sessionProjections')` and nothing else, so it
   * takes this rather than a `Context` — which is what lets the five readers be
   * called from a method that no longer holds the root. Built once; it delegates
   * to `#ctx` at call time so a late-registered service is still seen.
   */
  readonly #projections: ProjectionSource = { get: name => this.#ctx.get(name) as never }

  /**
   * The host roster: which hosts exist, and what each one can do.
   *
   * Eleven methods reach `#hosts` only for these two, which are answered from the
   * local record with no remote call. Narrowing stops here: the rest want
   * `promptSession`, `createSession`, `forkSession`, `snapshot` — real remote
   * calls, where a wider interface is a forwarding layer that removes no coupling.
   */
  get #roster(): Pick<RemoteHostsService, 'list' | 'supportsAgent'> { return rosterOf(this.#hosts) }

  /**
   * The one remote call command execution needs.
   *
   * A command runs where its Session log lives, so this is a real remote call and
   * a wider interface would only forward. Narrowing it to the single method keeps
   * the `/` bridge's coupling to the roster visible as one line.
   */
  get #commandRunner(): Pick<RemoteHostsService, 'executeCommand'> { return this.#hosts }

  /**
   * The three tables of the durable record, one accessor each.
   *
   * Thirty-eight methods reached `#state` for exactly one of these tables, and
   * naming the record to reach one table made each of them a reader of the whole
   * file format. `#load` keeps `#state` itself because it assigns the wrapper;
   * everyone else asks for the table it uses.
   *
   * Getters rather than fields, and reading through `#state` every time: `#load`
   * assigns a whole new record, so a captured table would keep pointing at the
   * pre-load object. That bug would be silent — writes would land in a document
   * nothing saves.
   */
  get #sessionRows(): Record<string, MirrorRecord> { return this.#sessionTable }
  /** Replace the session table wholesale; pruning drops many rows at once. */
  set #sessionRows(rows: Record<string, MirrorRecord>) { this.#sessionTable = rows }
  get #workspaceRows(): Record<string, WorkspaceRecord> { return this.#state.workspaces }
  /** Replace the workspace table wholesale, for the same reason. */
  set #workspaceRows(rows: Record<string, WorkspaceRecord>) { this.#state.workspaces = rows }
  get #hiddenRows(): string[] { return this.#state.testHidden }
  /** Replace the hidden list wholesale: hide and unhide are both list rewrites. */
  set #hiddenRows(rows: string[]) { this.#state.testHidden = rows }
  /**
   * The whole document, handed to the replay-window owner on every save.
   *
   * An accessor, not a field read at those call sites: `#load` assigns it whole and
   * the save path hands it to `MirrorReplayWindows.write`, which serialises it
   * through the record store. Naming it once here is what lets every other member
   * work through `#sessionRows` / `#workspaceRows` / `#hiddenRows`.
   */
  get #document(): MirrorState { return this.#state }
  set #document(next: MirrorState) { this.#state = next }

  /**
   * The attachment syncing helpers' view of this composition: a logger and the
   * store by name, which is all they read. Built per call — it is reached three
   * times, and a field would make `start` touch one more piece of state for a
   * value nothing keeps.
   */
  #forAttachments(): AttachmentContext {
    return { logger: this.#log, get: name => this.#ctx.get(name) }
  }

  #ctx: Context
  #hosts: RemoteHostsService
  #config: ResolvedConfig
  /**
   * The composition's logger, captured once.
   *
   * `ctx.logger` is a getter that answers a **different object on every access**,
   * so `this.#ctx.logger.warn(...)` rebuilt a delegating proxy 88 times and made
   * every one of those call sites depend on `#ctx` for nothing but logging.
   * Holding the object here is what lets those methods be reading a dependency
   * rather than the composition root.
   *
   * It is safe against a test that patches logging after construction: the getter
   * returns a fresh wrapper each time, but the wrapper delegates to the same
   * underlying record, so `ctx.logger.warn = spy` is still seen through a
   * reference captured earlier. `mirror-fixture.ts` and four Node-side cases rely
   * on exactly that, and they keep working unchanged.
   */
  readonly #log: Context['logger']
  /**
   * The composition's event bus, as the three things this class does with it.
   *
   * `on`, `root.on` and `emit` were called straight on `#ctx` at ten sites, and the
   * `emit` ones could not simply be called: they needed the composition object as
   * the receiver, which is why each read
   * `const emit = this.#ctx.emit as unknown as …; emit.call(this.#ctx, …)`. Naming
   * the bus is what lets those sites stop naming `#ctx`.
   *
   * Resolving through `#ctx` at call time rather than capturing bound methods, so a
   * test that replaces `ctx.emit` after construction still takes effect — the same
   * reason {@link #log} does. The receiver is kept because it is not an
   * implementation detail: the bus resolves listeners against the fiber it is
   * called on.
   */
  readonly #events: {
    on: Context['on']
    rootOn: Context['on']
    emit: (name: string, payload: unknown) => void
  }
  /** Wall clock; injectable so cooldowns and TTLs are testable without waiting. */
  readonly #clock: MirrorClock
  /**
   * The platform whose path spellings this mirror recognises.
   *
   * A parameter rather than `process.platform`, for the same reason `clock` is: the
   * decision this repository has had the most defects in is "is this a local path or
   * the host's", and on a Windows development machine the POSIX arm of that decision
   * is unprovable unless it can be asked for. `classifyDirectory` already takes the
   * platform; this is the seam that lets a test pass one.
   */
  readonly #platform: NodeJS.Platform
  /** This machine's filesystem, for the `@` references that mean a local file. */
  readonly #localFiles: MirrorLocalFiles
  /** Injected Session constructor; absent means the real DSH chain. */
  readonly #sessionFactory: MirrorSessionFactory | undefined
  readonly #recordWriter: MirrorRecordWriter
  /** DSH home whose persisted Sessions are evidence; absent means resolve it from the environment. */
  readonly #dshHome: string | undefined
  #state: MirrorState = { version: MIRROR_VERSION, workspaces: {}, testHidden: [] }
  /**
   * Mirrored Sessions are ephemeral projections. Their identity, replay
   * position and parent links live only for this process and are rebuilt from
   * the remote snapshot on the next start; `mirrors.json` stores only
   * workspace bindings.
   */
  #sessionTable: Record<string, MirrorRecord> = {}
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
  /** Approval streams, replay dedup and the queue that waits for a mount. */
  readonly #approvals: ApprovalBridge
  /** Remote goal activation edges forwarded into local Host events. */
  readonly #goalActivation: GoalActivationBridge
  /**
   * Pending-queue reads and queue mutations, forwarded to the owning host.
   *
   * A collaborator so the forwarding, its refusals and the capability questions
   * around it are one module rather than three more `#hosts` readers here; the
   * coupling check counts those readers, and this boundary is what it asks for.
   */
  readonly #pendingQueue: PendingQueueBridge
  /**
   * The client-claim tables: visible Sessions, queued notices, open claims.
   *
   * These three tables answer one heartbeat and nothing else, so they live in
   * their own class (see `client-claim.ts` for why that boundary and not another).
   * What stays here is what happens *because* a Session is visible — the approval
   * and question flush, the remount, the archived-notice warning — and the switch
   * marker that gates them, because that is behaviour rather than state.
   */
  readonly #claims: ClientClaimState
  #registrations = new Map<string, () => Promise<void>>()
  /**
   * The session-store detach disposers returned by `sessions.enter()` for every
   * shadow Session (materialized mirror or draft). Calling one removes the
   * Session from `ctx.sessions` and emits `session/disposed`; this is the
   * delete half of a shadow's lifetime.
   */
  #sessionDetachers = new Map<string, () => void>()
  /** Question streams, waits, replay dedup and the cards they open and close. */
  readonly #questions: QuestionBridge
  /** Which host and workspace a path belongs to: layers 1–3 of the routing rule. */
  readonly #attribution: WorkspaceAttribution
  /**
   * One projection lock per mirrored Session.
   *
   * The poll and the SSE stream are independent async loops that both project into
   * the same local log, and both await fetches between deciding an event is
   * unprojected and writing `lastSeq`. Without this they interleave there: the same
   * event is projected twice and `lastSeq` is written back to a smaller value.
   * Keyed by local Session id, and created on demand so the map only ever holds
   * live mirrors.
   */
  readonly #projectionLocks = new Map<string, ProjectionLock>()
  #mirrorsInFlight = new Map<string, Promise<MirrorRecord | undefined>>()
  #pendingBlanks = new Map<string, PendingBlankSession>()
  /** Native draft ids this service has claimed for promotion; kept until dispose. */
  #nativeDrafts = new Set<string>()
  /** Native draft Sessions already moved to a mirror; stale id renames are refused. */
  #renamedNativeDrafts = new WeakSet<Session>()
  /**
   * Retirement work in flight, keyed by host and anchor.
   *
   * A workspace can be removed and re-added faster than the removal's archive
   * loop finishes. Without this, the unarchive from the restore lands first and
   * the removal's archive overwrites it, so the re-added mirrors stay archived
   * and never remount. The restore awaits the matching entry instead.
   */
  #retirements = new Map<string, Promise<void>>()
  /**
   * Whether the host roster has ever held a host this process knows about.
   *
   * `#pruneOrphanedHosts` retires every mirror whose host is absent from the
   * roster, and absence is only evidence once the roster has been read: a store
   * file whose entries are all malformed loads as an empty list with warnings
   * rather than throwing, and a pass that ran during that window would retire
   * every mirror on this machine. One host is proof the registry is populated,
   * so the prune stays disabled until then.
   */
  #rosterPopulated = false
  #promotions = new Map<string, PromotionState>()
  #blankInFlight = new Map<string, Promise<{ localSessionId: string }>>()
  /**
   * Mirrors whose `attachSession` already failed once.
   *
   * Every sync pass and every re-attach retries the attach, so an unconditional
   * warning would repeat once a pass and bury the cause under its own symptom. One
   * line per Session is enough to find it; the entry goes when an attempt succeeds.
   */
  #attachWarned = new Set<string>()
  /**
   * Tail of the reconciliation chain.
   *
   * Passes are serialized rather than refused. Dropping a pass that collides with
   * a running one would be right for a timer and wrong for a person: a manual sync
   * pressed while the timer is busy must not answer "done" without running
   * anything.
   */
  #syncChain: Promise<unknown> = Promise.resolve()
  /** A pass is queued but has not started, so another tick would be redundant. */
  #syncQueued = false
  /**
   * The durable-record owner: both files, the serialising sidecar writer and the
   * in-memory replay tables. `#state` stays here because the record's content is
   * a mirror decision; this collaborator owns the files and the tables between
   * them.
   */
  readonly #replayWindows: MirrorReplayWindows
  /**
   * The ceiling on polls in flight, shared by every mirror in this process.
   *
   * Every mounted Session owns a timer, so without a gate a host with N mirrors
   * would open N `snapshot` reads at the same instant on one SSH tunnel: the
   * tunnel saturates, single polls time out, the backoff ladder spreads them out,
   * and the mirror reads as stuck rather than busy.
   * {@link PollGatePool} queues them instead (see `mirror/poll-gate.ts` for why the
   * limit belongs here rather than in the SSH layer, and for why there are two of
   * them: a per-host bound so one slow host cannot spend another host's turn, and
   * a process bound because the event loop is shared).
   */
  #polls = new PollGatePool(MAX_CONCURRENT_POLLS_PER_HOST, MAX_CONCURRENT_POLLS)
  #timer: NodeJS.Timeout | undefined
  #workspaceOff: Array<() => void> = []
  #internalWorkspaceDeletes = new Set<string>()
  #pendingWorkspaceDeletion: string | undefined
  #selectionOff: (() => void) | undefined
  #disposed = false
  /**
   * `mirrors.json` exists and cannot be used, so this process must not map over it.
   *
   * Set by {@link #load} when the file is unreadable, damaged, of the current
   * version with the wrong shape, or when a record of another version could not
   * be moved into the archive. The state stays empty, which is the same value a
   * first run starts from — and that is exactly why the flag has to exist: an empty
   * state makes the next sync create a fresh local Session for every remote one,
   * leaving the previous logs on disk with nothing pointing at them. Instead the user
   * is told and the file is left alone, so it can be inspected or repaired. A
   * readable record of another version is not refused: {@link #load} archives it
   * and lets this process rebuild.
   */
  #refuseRebuild = false
  /** Catalog cache invalidator installed by the plugin's catalog adapters. */
  #catalogInvalidate: ((sessionId?: string, hostId?: string) => void) | undefined
  /**
   * Archive receipts for the Forge adapter. A native Forge cleanup hook asks by
   * local Session id after its shadow was deleted; only the remote archive path
   * records an entry. It is routing state, not a worktree or archive registry,
   * and lives only until the adapter or host connection ends.
   */
  #forgeArchiveReceipts = new Map<string, { readonly hostId: string; readonly remoteSessionId: string }>()


  constructor(
    ctx: Context,
    hosts: RemoteHostsService,
    config: ResolvedConfig,
    clock: MirrorClock = SYSTEM_CLOCK,
    localFiles: MirrorLocalFiles = SYSTEM_LOCAL_FILES,
    sessionFactory?: MirrorSessionFactory,
    platform: NodeJS.Platform = process.platform,
    recordWriter: MirrorRecordWriter = SYSTEM_RECORD_WRITER,
    dshHome?: string,
  ) {
    this.#ctx = ctx
    this.#log = ctx.logger
    this.#events = {
      on: ((...args: Parameters<Context['on']>) => ctx.on(...args)) as Context['on'],
      // `ctx.root` became a symbol-keyed property: `ctx[Context.root]` is the root
      // context, and it is shared by every child. The symbol is a class static, so the
      // access has to go through `Context.root` rather than a string name.
      rootOn: ((...args: Parameters<Context['on']>) =>
        ctx[Context.root].on(...args)) as Context['on'],
      emit: (name, payload) => {
        const emit = ctx.emit as unknown as (this: Context, name: string, payload: unknown) => void
        emit.call(ctx, name, payload)
      },
    }
    this.#hosts = hosts
    this.#platform = platform
    this.#config = config
    this.#clock = clock
    this.#localFiles = localFiles
    this.#sessionFactory = sessionFactory
    this.#recordWriter = recordWriter
    this.#dshHome = dshHome
    this.#claims = new ClientClaimState({ clock })
    // The durable record owns only workspace bindings; Session mappings are
    // ephemeral and live in `#sessionTable` for this process.
    this.#replayWindows = new MirrorReplayWindows({
      stateDir: config.stateDir,
    })
    // Every collaborator is built here, from closures over this instance: the
    // constructor stays `(ctx, hosts, config)` plus the two seams that default,
    // so every fixture that calls it keeps working without naming a clock or a
    // filesystem. The queries they share are written once, so two bridges cannot
    // read the same state two slightly different ways.
    const queries = {
      runtimeFor: (hostId: string, remoteSessionId: string) => [...this.#runtimes.values()].find(
        item => item.record.hostId === hostId && item.record.remoteSessionId === remoteSessionId,
      ),
      recordFor: (hostId: string, remoteSessionId: string) => this.#sessionRows[key(hostId, remoteSessionId)],
      workspaceRemovedForAnchor: (hostId: string, anchor: string) =>
        Object.values(this.#workspaceRows).some(workspace =>
          workspace.hostId === hostId && workspace.anchor === anchor && workspace.removed),
      isSessionVisible: (localSessionId: string) => this.isSessionVisible(localSessionId),
    }
    this.#approvals = new ApprovalBridge({
      ctx,
      hosts,
      ...queries,
    })
    this.#questions = new QuestionBridge({
      ctx,
      hosts,
      ...queries,
    })
    this.#goalActivation = new GoalActivationBridge({
      ctx,
      hosts,
      recordFor: (hostId, remoteSessionId) => this.#sessionRows[key(hostId, remoteSessionId)],
    })
    this.#pendingQueue = new PendingQueueBridge({
      hosts,
      mirrorFor: (localSessionId: string) => this.mirrorFor(localSessionId),
    })
    this.#attribution = new WorkspaceAttribution({
      ctx,
      clock,
      recordWriter,
      records: () => Object.values(this.#workspaceRows),
      sessionRecords: () => Object.values(this.#sessionRows),
      runtimes: () => this.#runtimes.values(),
      isRemoved: record => this.#workspaceRemoved(record),
    })
  }

  // ==========================================================================
  // 1. Lifecycle
  //
  // Bringing the mirror up, taking it down, and the one entry point a client
  // calls to walk a host now.
  //
  // Entry points: start, dispose, syncHostNow
  // ==========================================================================

  /** Load mappings and begin periodic discovery. */
  async start(): Promise<void> {
    const loaded = this.#load()
    this.#workspaceOff.push(this.#events.on('domain/changed', change => {
      if (change.domain !== 'workspace') return
      if (change.table === '' && change.operation === 'put') {
        const pending = (change.value as { pendingMutation?: { operation?: string; workspaceId?: string } }).pendingMutation
        this.#pendingWorkspaceDeletion = pending?.operation === 'delete' ? pending.workspaceId : undefined
        return
      }
      if (change.table !== 'workspaces' || change.operation !== 'deleted') return
      if (this.#internalWorkspaceDeletes.has(change.key)) return
      for (const record of Object.values(this.#workspaceRows)) {
        if (record.localWorkspaceId !== change.key) continue
        void this.#retireWorkspace(record).catch(error => {
          this.#log.warn('dsh-waypoint: could not persist workspace removal: %s', String(error))
        })
      }
    }))
    // The registry can already be midway through a delete when this plugin
    // starts. Its durable pending marker distinguishes that transient cache
    // miss from a workspace removed while the plugin was stopped.
    const workspaceState = this.#storageDomain?.get('workspace')?.global.get() as WorkspaceDomainState | undefined
    const pending = workspaceState?.pendingMutation
    this.#pendingWorkspaceDeletion = pending?.operation === 'delete' ? pending.workspaceId : undefined
    this.#workspaceOff.push(this.#events.on('dsh-waypoint/workspace-added', (hostId, workspace) =>
      this.#restoreWorkspace(hostId, workspace)))
    const offCreated = this.#events.on('agent/created' as never, (async ({ agent }: {
      agent: { id: SessionId; session: Session; ctx: Context }
    }) => {
      // A resume must wait for persisted ownership before native queued work can be released.
      await loaded
      const mirrored = Object.values(this.#sessionRows).some(record => record.localSessionId === agent.id)
      const pendingBlank = this.#pendingBlanks.has(agent.id)
      if ((mirrored || pendingBlank) && !(agent instanceof RemoteMirrorAgent) && !(agent instanceof LazyRemoteMirrorAgent)) {
        throw new Error('Remote mirror is reconnecting; wait for the remote host before reopening this session.')
      }
    }) as never, { global: true, prepend: true } as never)
    const offDisposed = this.#events.on('agent/disposed' as never, ((agent: { id: SessionId }) => {
      const finalized = this.#promotions.get(String(agent.id))
      if (finalized?.finalized === true) {
        // The native draft was already redirected by a successful rename. Its
        // disposal releases only the original; the mirror and remote title are
        // the new conversation, not an abandoned promotion.
        this.#promotions.delete(String(agent.id))
        this.#nativeDrafts.delete(String(agent.id))
        return
      }
      const abandoned = this.#promotions.get(String(agent.id))
      this.#promotions.delete(String(agent.id))
      if (abandoned !== undefined) {
        // Marked before the archive is scheduled: a promotion suspended at
        // `createSession` has no remote id to archive yet, and the marker is what
        // stops it from mounting a mirror once that call answers.
        abandoned.abandoned = true
        void this.#archiveAbandonedPromotion(abandoned)
      }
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
    const offPreStep = this.#events.rootOn('agent/pre-step' as never, (async (payload: {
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
        this.#log.warn('dsh-waypoint: could not promote native draft %s: %s', agent.id, String(error))
        throw error
      }
    }) as never)
    const offSelection = this.#events.on('session/event' as never, ((session: Session, event: SessionEvent) => {
      this.#onLocalSessionEvent(session, event)
    }) as never, { global: true } as never)
    this.#selectionOff = () => { offSelection(); offCreated(); offDisposed(); offPreStep() }
    await loaded
    if (this.#disposed) return
    if (!this.#config.mirrorRemote) return
    // Catalog reconciliation is much less urgent than event delivery.
    this.#timer = setInterval(() => { void this.sync() }, Math.max(5_000, this.#config.mirrorPollMs * 4))
    await this.sync()
  }

  /** Stop mirrors and timers. */
  async dispose(): Promise<void> {
    this.#disposed = true
    // Before anything is cleared: a poll still waiting for a lane must settle
    // unrun rather than start against tables that are about to be emptied, and
    // its timer callback is `void`, so an invented rejection would be unhandled.
    this.#polls.dispose()
    if (this.#timer !== undefined) clearInterval(this.#timer)
    for (const off of this.#workspaceOff.splice(0)) off()
    this.#selectionOff?.()
    this.#selectionOff = undefined
    this.#claims.dispose()
    // A native workspace delete starts its retirement outside the sync chain;
    // let it finish before the shadow teardown below so no write outlives dispose.
    await Promise.allSettled([...this.#retirements.values()])
    const unfinishedPromotions = [...this.#promotions.entries()]
    this.#promotions.clear()
    for (const [sessionId, promotion] of unfinishedPromotions) {
      // A successful native rename already published this mirror and owns its
      // remote title. Shutdown removes the local projection only; archiving that
      // remote here would destroy the conversation the user just named.
      if (promotion.finalized === true) continue
      promotion.abandoned = true
      await this.#deleteShadow(String(sessionId))
      // The native draft that started the promotion is an ordinary local
      // Session the DSH owns; releasing the plugin archives it natively.
      await this.#workspaceRegistry.archiveSession(sessionId as SessionId, { stopActivity: true }).catch(error => {
        this.#log.debug('dsh-waypoint: could not archive abandoned native draft %s: %s', String(sessionId), String(error))
      })
      await this.#archiveAbandonedPromotion(promotion)
    }
    // A shadow is an in-memory projection: on shutdown it is deleted locally,
    // never archived, and the remote side is not called. A fresh start rebuilds
    // every remote-active Session from its snapshot.
    const shadowIds = new Set<string>([
      ...[...this.#runtimes.keys()],
      ...Object.values(this.#sessionRows).map(record => String(record.localSessionId)),
      ...this.#pendingBlanks.keys(),
    ])
    // A rename that already materialized a mirror may still be waiting for the
    // host's title answer. Flush in-memory and stop; an accepted value was not
    // yet appended locally, so do not pretend it was persisted or replayed.
    await Promise.allSettled([
      ...[...this.#pendingBlanks.values()].map(pending => pending.renaming),
      ...[...this.#promotions.values()].flatMap(state => state.renamingDone === undefined ? [] : [state.renamingDone]),
    ])
    await settleAll([...shadowIds].map(id => async () => { await this.#deleteShadow(id) }))
    this.#approvals.dispose()
    this.#questions.dispose()
    this.#goalActivation.dispose()
    this.#runtimes.clear()
    this.#registrations.clear()
    this.#sessionDetachers.clear()
    this.#pendingBlanks.clear()
    if (!this.#refuseRebuild) await this.#saveCritical()
  }

  /** Reconcile connected hosts with the local workspace/session catalog. */
  async sync(): Promise<void> {
    if (this.#disposed || this.#refuseRebuild) return
    // A pass that is queued but not started makes another tick redundant. A pass
    // that is already running is *not* a reason to drop this one: the caller
    // may be `start()` waiting for the first reconciliation.
    // `#syncQueued` stays set until the pass has *finished*, not until it starts.
    //
    // It used to be cleared as the queued task began, which meant a running pass did
    // not count as queued: the poll timer fires every `mirrorPollMs * 4` (6 s by
    // default), so any pass that took longer than that queued another behind it, and
    // another, without bound. A manual `syncHostNow` shares this chain and therefore
    // waited behind the backlog — measured as a sync that never reported its line
    // within the five minutes the acceptance step allows, on a host whose whole
    // catalogue is 75 Sessions.
    if (this.#syncQueued) return
    this.#syncQueued = true
    try {
      await this.#enqueueSync(async () => { await this.#syncAllHosts() })
    } finally {
      this.#syncQueued = false
    }
  }

  /**
   * Rebuild this host's mirrors now, on request.
   *
   * Manual sync is restore-mirror for every kept remote workspace: a workspace
   * that is not locally removed and not hidden by the test-visibility manifest
   * loses its shadows and unsent drafts, then an incremental reconciliation
   * re-seeds its active Sessions from remote snapshots. This never writes to the
   * host and never consults the local archive set; the periodic pass keeps its
   * incremental behaviour and only this entry point resets healthy shadows.
   *
   * Shares the chain with the periodic pass, so it never interleaves with one —
   * the workspace and Session creation below is check-then-act across several
   * awaits, and two passes racing would each build their own local row.
   * @param hostId - host to reconcile; it must be connected.
   * @returns what the local projection holds now, what this pass rebuilt, and what it skipped.
   * @throws when the host is unknown, disconnected, or mirroring is switched off.
   */
  async syncHostNow(hostId: string): Promise<SyncHostResult> {
    if (this.#disposed) throw new LocalError('agent/unavailable', 'the mirror service is disposed')
    if (this.#refuseRebuild) {
      // Not "nothing to do": doing anything here means minting new local Sessions for
      // remote ones whose mappings are sitting in a file this build could not read.
      throw new LocalError('mirror/unsupported', 'the mirror record could not be read, so mirroring is paused', {
        retryable: false,
        ui: { key: 'error.mirrorUnsupported' },
      })
    }
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined) throw new LocalError('host/not-found', 'unknown host', { details: { hostId } })
    if (host.phase !== 'connected') {
      throw hostNotConnectedError()
    }
    if (!this.#config.mirrorRemote) {
      throw new LocalError('request/invalid', 'mirroring is disabled in this profile', {
        retryable: false,
        ui: { key: 'error.mirrorDisabled' },
      })
    }
    const skipped = { removedWorkspaces: 0, hiddenWorkspaces: 0 }
    let rebuiltWorkspaces = 0
    let rebuiltSessions = 0
    await this.#enqueueSync(async () => {
      // Read again inside the chain: the host may have dropped since the click.
      const current = this.#hosts.list().find(item => item.id === hostId)
      if (current === undefined || current.phase !== 'connected') {
        throw hostNotConnectedError()
      }
      this.#testVisibility = await loadTestVisibility(this.#config.stateDir)
      const workspaces = await this.#hosts.workspaces(hostId)
      const kept: RemoteWorkspace[] = []
      for (const workspace of workspaces) {
        if (isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) {
          skipped.hiddenWorkspaces += 1
          continue
        }
        if (this.isWorkspaceRemoved(hostId, workspace.workspaceId, workspace.path)) {
          skipped.removedWorkspaces += 1
          continue
        }
        kept.push(workspace)
      }
      const before = new Set(Object.values(this.#sessionRows).map(record => record.localSessionId))
      for (const workspace of kept) {
        try {
          await this.#restoreWorkspaceBinding(hostId, workspace)
        } catch (error) {
          this.#log.warn(
            'dsh-waypoint: could not rebuild workspace mirror %s on %s: %s',
            workspace.workspaceId,
            hostId,
            String(error),
          )
        }
      }
      await this.#syncHost(current)
      const anchors = new Set<string>()
      for (const workspace of kept) {
        const record = this.#workspaceRows[key(hostId, workspace.workspaceId)]
        if (record === undefined || record.removed === true || record.localWorkspaceId === undefined) continue
        if (this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) === undefined) continue
        rebuiltWorkspaces += 1
        anchors.add(record.anchor)
      }
      rebuiltSessions = this.#newTopLevelShadows(hostId, anchors, before)
    })
    const after = this.#mirrorCounts(hostId)
    return {
      workspaces: after.workspaces,
      sessions: after.sessions,
      rebuiltWorkspaces,
      rebuiltSessions,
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
    // Drop poll gates for hosts this profile no longer has. Keyed off the
    // registry rather than off a removal event: `remove` is one of several ways a
    // host goes away, and the pass already has the authoritative list. Doing it
    // here also means the cost is one set comparison per pass, not a listener.
    this.#forgetGatesFor(this.#hosts.list().map(host => host.id))
    for (const host of this.#hosts.list()) {
      if (host.phase !== 'connected') continue
      try {
        await this.#syncHost(host)
      } catch (error) {
        this.#log.warn('dsh-waypoint: mirror sync for %s failed: %s', host.id, String(error))
      }
    }
    await this.#pruneDetachedSessions()
    await this.#pruneOrphanedHosts()
  }

  /**
   * Retire the mirrors of hosts the registry no longer holds.
   *
   * `HostsService.remove()` drops the record, the runtime and the tunnel; it does
   * not reach into `mirrors.json`, so every workspace and Session row that named
   * that host survives it. Those rows are not dead links — `hostIdFor` derives an
   * id from the canonical destination, so re-adding the same host returns the
   * same id — but until it comes back the sidebar draws rows whose mirrors cannot
   * mount, and opening one does nothing at all with no error to explain it.
   *
   * Reconciling against the roster heals every cause, not only the visible one: a
   * crash between the store write and the mirror save leaves the same shape, and
   * so does a `mirrors.json` edited by hand.
   *
   * The record is *retired*, never deleted. `#retireWorkspace` marks it removed,
   * detaches the anchor, archives the local Sessions and drops the local rows —
   * exactly what a workspace deleted on the host does — so a later re-add runs
   * `#restoreWorkspace` and reuses this history instead of duplicating it.
   */
  async #pruneOrphanedHosts(): Promise<void> {
    if (this.#disposed) return
    const roster = this.#roster.list()
    if (roster.length > 0) this.#rosterPopulated = true
    // A roster that has never been populated is not evidence of removal; see
    // {@link #rosterPopulated}.
    if (!this.#rosterPopulated) return
    const known = new Set(roster.map(host => host.id))
    const orphaned = Object.values(this.#workspaceRows).filter(record =>
      record.kind === 'workspace' && !known.has(record.hostId) && !this.#workspaceRemoved(record))
    if (orphaned.length === 0) return
    for (const record of orphaned) {
      try {
        await this.#retireWorkspace(record)
        // `#retireWorkspace` detaches the anchor and archives the Sessions but
        // deliberately leaves the local workspace row alone — the two removal
        // paths differ there — so the row would still be drawn, and opening it
        // does nothing because the host it names is gone. `remoteWorkspaceGone`
        // makes the same call for the same reason.
        await this.#deleteLocalWorkspace(record)
      } catch (error) {
        // One host's retirement must not stop the rest: a registry write that
        // raced a delete would otherwise leave every later orphan in place for
        // another pass, and this is already a best-effort reconciliation.
        this.#log.warn('dsh-waypoint: could not retire mirror of removed host %s: %s', record.hostId, String(error))
      }
    }
    this.#log.info(
      'dsh-waypoint: retired %d mirrored workspace(s) whose host is no longer registered',
      orphaned.length,
    )
    // The archive loop above already filed these Sessions; this is what makes the
    // retirement durable, and it runs once rather than per workspace.
    await this.#saveCritical()
  }

  /**
   * Settle and drop the poll gates of hosts that are no longer registered.
   *
   * A gate for a removed host holds no work — its mirrors are stopped by then —
   * but it is still a queue object and an entry in a map that would otherwise only
   * ever grow. The gate's own `dispose` settles anything still queued as
   * `undefined`, which is the contract every caller of `run` already handles.
   *
   * @param live ids of the hosts this profile still registers.
   */
  #forgetGatesFor(live: readonly string[]): void {
    const keep = new Set(live)
    for (const hostId of this.#polls.hostIds()) {
      if (keep.has(hostId)) continue
      this.#polls.forget(hostId)
    }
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
    for (const record of Object.values(this.#workspaceRows)) {
      if (record.kind !== 'workspace' || record.hostId !== hostId || record.removed === true || record.localWorkspaceId === undefined) continue
      if (this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) === undefined) continue
      workspaces += 1
    }
    let sessions = 0
    for (const record of Object.values(this.#sessionRows)) {
      if (record.hostId !== hostId || record.parentSessionId !== undefined) continue
      if (this.#sessions.get(record.localSessionId as SessionId) === undefined) continue
      sessions += 1
    }
    return { workspaces, sessions }
  }

  /**
   * Count top-level shadows this operation created inside the rebuilt anchors.
   *
   * A manual rebuild mints a new local id for every shadow it recreates, so
   * "before" is the set of local ids that existed before the reset. Shadows in
   * anchors that were not rebuilt are not part of this pass's report.
   */
  #newTopLevelShadows(hostId: string, anchors: ReadonlySet<string>, before: ReadonlySet<string>): number {
    let created = 0
    for (const record of Object.values(this.#sessionRows)) {
      if (record.hostId !== hostId || record.parentSessionId !== undefined) continue
      if (!anchors.has(record.anchor) || before.has(record.localSessionId)) continue
      if (this.#sessions.get(record.localSessionId as SessionId) === undefined) continue
      created += 1
    }
    return created
  }

  /** Drop shadow records whose live Session has disappeared from DSH's store. */
  async #pruneDetachedSessions(): Promise<void> {
    if (Object.keys(this.#sessionRows).length === 0) return
    let sessions: Context['sessions']
    try {
      sessions = this.#sessions
    } catch (error) {
      this.#log.warn('dsh-waypoint: skipping mirror-record pruning: %s', String(error))
      return
    }
    const gone = Object.values(this.#sessionRows)
      .filter(record => sessions.get(record.localSessionId as SessionId) === undefined)
      .map(record => String(record.localSessionId))
    for (const id of gone) await this.#deleteShadow(id)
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
    const turn = runtime.replay.changesTurns.get(localSeq)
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
    this.#attribution.noteRoutingMiss(miss)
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

  /** Install the hook that clears remote command/skill caches. */
  setCatalogInvalidator(hook: (sessionId?: string, hostId?: string) => void): void {
    this.#catalogInvalidate = hook
  }

  /** Map a remote sequence into this mirror's local numbering. */
  mapRemoteEventSeq(localSessionId: string, remoteSeq: number): number | undefined {
    return this.runtimeForLocalSession(localSessionId)?.replay.remoteToLocalSeq.get(remoteSeq)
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
   * Resolve a local workspace anchor to its remote filesystem context.
   *
   * The rule lives in `attribution.ts`; the method stays here because the
   * `remote/*` adapters reach attribution through the mirror.
   */
  remoteFileContext(workspaceRoot: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    return this.#attribution.remoteFileContext(workspaceRoot)
  }

  /**
   * Resolve one local Session id to its remote filesystem context.
   *
   * A materialized mirror's `workspace-root/change` replays the remote absolute
   * cwd, so rc5's stock `workspaceFileScope` lookup (which derives the root from
   * the current working directory) names a directory no local workspace anchor
   * equals. The adapter asks this method first, which is addressed by the
   * Session id the browser already holds and therefore survives a remote `/cd`.
   *
   * @param localSessionId - local mirror or draft Session id.
   * @returns the owning host, remote root and canonical local anchor, or
   *   undefined for a Session this process does not mirror.
   */
  remoteFileContextForSession(localSessionId: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    // `#runtimes` holds materialized mirrors that are mounted right now; a
    // mirror with a stopped/torn-down runtime stays in the session table, so
    // the record lookup below is the durable half of the same answer. A child
    // mirror is still a mirror, and its anchor is its own record's anchor.
    const runtime = this.#runtimes.get(localSessionId)
    const record = runtime?.record
      ?? Object.values(this.#sessionRows).find(row => row.localSessionId === localSessionId)
    if (record !== undefined) {
      const anchor = canonicalPath(record.anchor)
      const owner = Object.values(this.#workspaceRows).find(row =>
        row.hostId === record.hostId
        && row.remoteRoot !== undefined
        && !this.#workspaceRemoved(row)
        && canonicalPath(row.anchor) === anchor)
      if (owner?.remoteRoot !== undefined) {
        return { hostId: owner.hostId, remoteRoot: owner.remoteRoot, anchor }
      }
      // A session whose workspace row is gone but whose anchor is still the
      // mirror's anchor during retirement: answer from the pending blank if
      // it exists, otherwise leave the adapter to its legacy path.
    }
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending !== undefined) {
      return { hostId: pending.hostId, remoteRoot: pending.remoteRoot, anchor: canonicalPath(pending.anchor) }
    }
    return undefined
  }

  // ==========================================================================
  // 2. Path attribution
  //
  // Which host and workspace a remote path belongs to, and what an `@`
  // reference means. Read `mirror/path-owner.ts` and `mirror/attribution.ts` before changing
  // any of it: the rule is that a path is never resolved backwards into a host.
  //
  // Entry points: remoteContextForRemotePath, hostForRemotePathOnBehalfOf, #resolveTextReferences
  // ==========================================================================

  /**
   * Resolve a *remote* absolute path on one known host to the workspace that mirrors it.
   *
   * `hostId` is required for the reason `mirror/path-owner.ts` gives: a
   * remote path alone does not identify a host — two hosts can serve the same
   * directory name — so the caller supplies the host its Session is working for.
   *
   * @param path - an absolute POSIX path in that host's execution world.
   * @param hostId - the host whose workspaces may answer for this path.
   * @returns the workspace roots, when that host mirrors this path.
   */
  remoteContextForRemotePath(
    path: string,
    hostId: string,
  ): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    return this.#attribution.remoteContextForRemotePath(path, hostId)
  }

  /**
   * The workspace a Session's own remote path resolves to, catch-all records included.
   *
   * Layer 3 of the rule: the host comes from the Session, and only then is that
   * one host asked — the path never picks a host.
   *
   * @param sessionId - the Session the work is for.
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns that Session's host and the workspace covering the path, when known.
   */
  remoteContextForSessionPath(
    sessionId: string,
    path: string,
  ): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    return this.#attribution.remoteContextForSessionPath(sessionId, path)
  }

  /**
   * The hosts whose *real* workspaces claim a remote path.
   *
   * Layers 1–2 of the routing rule and its single source, in the unfurled form:
   * a caller that needs one host asks whether the answer is a single entry, and
   * one that needs to tell a genuine tie from "no real workspace names this"
   * reads the length.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns one entry per claiming host, after the exact-then-longest match.
   */
  remotePathClaimants(path: string): string[] {
    return this.#attribution.remotePathClaimants(path)
  }

  /**
   * Whether any mirrored workspace claims a remote absolute path.
   *
   * A different question from "whose is it": diagnostics and confinement checks
   * need to know that a path belongs to *some* mirror without deciding which
   * host, since they never route anything. Ungrouped records count here.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @returns whether at least one mirrored workspace encloses it.
   */
  ownsMirroredRemotePath(path: string): boolean {
    return this.#attribution.ownsMirroredRemotePath(path)
  }

  /**
   * Remember that a remote absolute path was observed inside one host's world.
   *
   * Evidence, not authority: layering still decides first when the string alone
   * names one real workspace, so this cannot reopen the defect where a Session
   * overruled a longer root. It settles only what the string could not, and it is
   * keyed on the path rather than on a moment in time.
   *
   * @param path - the remote absolute path an adapter produced.
   * @param hostId - the host whose world it was produced in.
   */
  noteMintedRemotePath(path: string, hostId: string): void {
    this.#attribution.noteMintedRemotePath(path, hostId)
  }

  /**
   * The workspace that covers a remote path, on the host that produced it.
   *
   * The persistent counterpart of {@link noteMintedRemotePath}: unlike a resolve,
   * it needs no Session, because the producer of the string is the fact being
   * recalled. Catch-all records *are* consulted here, which is the one place they
   * may answer — the host is an input, only the record is confirmed.
   *
   * @param path - a remote absolute path, typically a subprocess `cwd`.
   * @returns its covering workspace on the producing host, or undefined when
   *   nothing produced it, or its workspace is gone.
   */
  mintedContextForPath(path: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    return this.#attribution.mintedContextForPath(path)
  }

  /**
   * The host that produced a remote absolute path, whether or not a workspace covers it.
   *
   * Separate from {@link mintedContextForPath} because they answer different
   * questions: that one asks which workspace the path belongs to and therefore
   * drops anything outside every root, which is right for routing a `cwd` and
   * useless for deciding whether an `@` reference came from the host's menu. A
   * menu offer outside every mirrored root is exactly the case the menu is for.
   *
   * @param path - a remote absolute path.
   * @returns the producing host, or undefined when nothing here produced it.
   */
  mintedHostForPath(path: string): string | undefined {
    return this.#attribution.mintedHostForPath(path)
  }

  /**
   * Record that a Session's sandbox policy was resolved, keyed by its anchor.
   *
   * A mirror Session's `header.cwd` is its local anchor, and an anchor maps to
   * exactly one host — which is how a Session whose record is still being
   * written can still be attributed. The Session is also remembered as the most
   * recent asker.
   *
   * @param sessionId - the Session's id.
   * @param anchor - the Session's current working directory.
   */
  noteSessionAnchor(sessionId: string, anchor: string): void {
    this.#attribution.noteSessionAnchor(sessionId, anchor)
  }

  /**
   * The Session whose sandbox policy was resolved recently enough to mean this work.
   *
   * Used only where the path cannot decide on its own: to break a tie between hosts
   * that serve the same exact directory, and to confirm a Session's own host covers
   * a path only a catch-all record encloses. The value expires because that
   * ordering is the whole argument.
   *
   * @param now - clock override for tests and diagnostics.
   * @returns the Session id, or undefined when none resolved one recently enough.
   */
  lastResolvedSession(now = this.#clock.now()): string | undefined {
    return this.#attribution.lastResolvedSession(now)
  }

  /**
   * The host a Session belongs to, when its anchor has been seen.
   *
   * @param sessionId - the Session's id.
   * @returns the host id, or undefined when this Session is not mirrored.
   */
  hostIdForSession(sessionId: string): string | undefined {
    return this.#attribution.hostIdForSession(sessionId)
  }

  /**
   * The host to attribute a remote path to, for work done on a Session's behalf.
   *
   * Three layers, in the order `mirror/path-owner.ts` fixes: one real
   * workspace claims the path (exact root, then longest enclosing); two tie and
   * only the Session can settle it by naming one of the claimants; none claims it
   * and the Session's own host answers through any record, `ungrouped` included.
   *
   * @param path - an absolute POSIX path in some host's execution world.
   * @param sessionId - the Session the work is for, when known.
   * @returns the host id, or undefined when it cannot be established.
   */
  hostForRemotePathOnBehalfOf(path: string, sessionId?: string): string | undefined {
    return this.#attribution.hostForRemotePathOnBehalfOf(path, sessionId)
  }

  /**
   * Record the local Session a client currently shows.
   *
   * The heartbeat that carries this is also the trigger for work that is waiting
   * on something: it flushes requests queued before their mirror mounted, and
   * resumes following a live mirror the user just opened. It never decides
   * whether a human can be asked — a pending question or approval is published
   * against its own Session.
   */
  reportVisibleSession(sessionId: string | undefined): void {
    this.#claims.report(sessionId)
    // Token streams are transient UI: keep one open only for a Session a client
    // currently shows. Claims expire on the TTL, so any heartbeat (including
    // `undefined` after the last tab closes) closes stale assistant streams; a
    // captured Session keeps its main stream and poll unchanged.
    for (const runtime of this.#runtimes.values()) this.#syncAssistantStream(runtime)
    if (sessionId === undefined) return
    const runtime = this.#runtimes.get(sessionId)
    if (runtime !== undefined) {
      this.#approvals.flush(runtime.record)
      this.#questions.flush(runtime.record)
      // Mounted but possibly cold: the host may have restarted since this mirror
      // was built. `#startStream` is idempotent for a live Session and cheap when
      // a stream already exists, so opening the conversation is what resumes it.
      if (!runtime.stopped) this.#startStream(runtime)
    }
  }

  /** Whether a connected client reported this Session visible within the freshness window. */
  isSessionVisible(sessionId: string): boolean {
    return this.#claims.isVisible(sessionId)
  }

  /** Consume one mirror Session that should be revealed after promotion. */
  takeOpenSession(): { localSessionId?: string; sourceSessionId?: string } {
    return this.#claims.takeOpen()
  }

  /** Consume only the mirror id, retained for small unit tests. */
  takeOpenSessionId(): string | undefined {
    return this.takeOpenSession().localSessionId
  }

  #queueOpenSession(localSessionId: string, sourceSessionId: string): void {
    this.#claims.queueOpen(localSessionId, sourceSessionId)
  }

  /** Local workspace ids that represent remote workspaces. */
  localWorkspaceIds(): string[] {
    return this.mirroredWorkspaces().map(workspace => workspace.id)
  }

  /** Active mirrored workspaces with the titles shown in the local sidebar. */
  mirroredWorkspaces(): Array<{ id: string; hostId: string; title: string }> {
    return Object.values(this.#workspaceRows)
      .filter(workspace => workspace.localWorkspaceId !== undefined && !this.#workspaceRemoved(workspace))
      .map(workspace => ({ id: workspace.localWorkspaceId!, hostId: workspace.hostId, title: workspace.title }))
  }

  /** Whether the test-only manifest excludes this remote workspace from UI listings. */
  isTestHidden(remoteWorkspaceId: string, remotePath: string): boolean {
    return isTestHidden(remotePath, remoteWorkspaceId, this.#testVisibility)
  }

  /** Find the local mirror workspace for one remote workspace. */
  localWorkspaceId(hostId: string, remoteWorkspaceId: string): string | undefined {
    const record = this.#workspaceRows[key(hostId, remoteWorkspaceId)]
    return record === undefined || this.#workspaceRemoved(record) ? undefined : record.localWorkspaceId
  }

  /**
   * The remote workspace a *local* workspace id mirrors, with the host that owns it.
   *
   * The counterpart to {@link localWorkspaceId}, and the question the Host's own
   * `workspaceController.rename` asks: every caller of that method — the sidebar,
   * the Settings context menu, another Client — addresses a workspace by the id in
   * this machine's registry, because the stock implementation resolves it against
   * `ctx.workspaceRegistry`. A rename interposer therefore has to walk from the
   * local row back to the registration that owns the title, not forward from a
   * remote id nobody on this side passes.
   * @param localWorkspaceId - a workspace id as this Host's registry knows it.
   * @returns the owning host and remote registration, or `undefined` when this
   *   workspace is not a mirror — the answer that leaves the stock method in place.
   */
  remoteWorkspaceFor(localWorkspaceId: string): { hostId: string; remoteWorkspaceId: string } | undefined {
    for (const record of Object.values(this.#workspaceRows)) {
      if (record.kind !== 'workspace' || record.localWorkspaceId !== localWorkspaceId) continue
      if (record.removed === true) return undefined
      return { hostId: record.hostId, remoteWorkspaceId: record.remoteWorkspaceId }
    }
    return undefined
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
    const record = this.#workspaceRows[key(hostId, remoteWorkspaceId)]
    if (record === undefined || record.kind !== 'workspace') {
      return this.isWorkspaceRemoved(hostId, remoteWorkspaceId, remotePath) ? 'removed' : 'unmirrored'
    }
    if (this.#workspaceRemoved(record)) return 'removed'
    return record.localWorkspaceId === undefined ? 'unmirrored' : 'active'
  }

  // ==========================================================================
  // 3. Workspace and Session retirement
  //
  // A workspace that vanished, a Session nobody can reach, and the bookkeeping
  // that lets a removal survive a restart.
  //
  // Entry points: remoteWorkspaceGone, #retireWorkspace
  // ==========================================================================

  /**
   * Forget the local mirror of a workspace that no longer exists on its host.
   *
   * This is a remote fact, not a local removal decision: the local row, every
   * shadow under its anchor and the binding record all go, and no tombstone is
   * written. If the host registers the same directory again, the next sync
   * mirrors it fresh.
   */
  async remoteWorkspaceGone(hostId: string, remoteWorkspaceId: string): Promise<void> {
    const record = this.#workspaceRows[key(hostId, remoteWorkspaceId)]
    if (record === undefined || record.kind !== 'workspace') return
    await this.#forgetWorkspaceMirror(record)
    delete this.#workspaceRows[key(hostId, remoteWorkspaceId)]
    try {
      await this.#saveCritical()
    } catch (error) {
      this.#log.warn('dsh-waypoint: could not persist remote workspace removal %s: %s', remoteWorkspaceId, String(error))
    }
  }

  /**
   * Delete every shadow belonging to one workspace anchor and remove its local row.
   *
   * The workspace record itself is left to the caller: a local removal keeps it
   * as a tombstone, while a remote removal deletes it outright.
   */
  async #forgetWorkspaceMirror(record: WorkspaceRecord): Promise<void> {
    await this.#deleteShadowsAtAnchor(record.hostId, record.anchor)
    try {
      await this.#deleteLocalWorkspace(record)
    } catch (error) {
      this.#log.warn('dsh-waypoint: could not remove local workspace row %s: %s', record.remoteWorkspaceId, String(error))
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
    const record = this.#workspaceRows[key(hostId, remoteWorkspaceId)]
    if (record === undefined) return
    await this.#retitleWorkspace(record, hostId, remoteTitle)
  }

  /**
   * Move one mirror record to the title that now matches its host.
   *
   * `remoteTitle` is the drift alarm, and a user's local rename never rewrites
   * it — only a title that actually changed on the host does.
   * @param record - mirror record to retitle.
   * @param hostId - host owning the workspace.
   * @param remoteTitle - title the host now reports.
   */
  async #retitleWorkspace(record: WorkspaceRecord, hostId: string, remoteTitle: string): Promise<void> {
    const host = this.#roster.list().find(item => item.id === hostId)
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
          this.#log.warn('dsh-waypoint: could not retitle local workspace %s: %s', record.localWorkspaceId, String(error))
        }
      }
    }
    try {
      await this.#saveCritical()
    } catch (error) {
      this.#log.warn('dsh-waypoint: could not persist workspace title: %s', String(error))
    }
  }

  /** A removed local workspace can only be resumed through an explicit add. */
  isWorkspaceRemoved(hostId: string, remoteWorkspaceId?: string, remoteRoot?: string): boolean {
    return Object.values(this.#workspaceRows).some(record => record.kind === 'workspace' && record.hostId === hostId
      && (remoteWorkspaceId !== undefined && record.remoteWorkspaceId === remoteWorkspaceId
        || remoteRoot !== undefined && record.remoteRoot === remoteRoot)
      && this.#workspaceRemoved(record))
  }

  /**
   * Whether a remote session belongs to a workspace that was removed locally.
   * An explicit workspace id is authoritative when this machine knows that
   * workspace: a removed one hides its sessions, an active one keeps them even
   * when a broader removed directory encloses it. cwd is only a fallback for
   * unattributed Sessions and workspace ids with no local record; sessions may
   * run in a subdirectory of their workspace, so that fallback matches by path
   * containment rather than only by exact workspace root.
   */
  isSessionWorkspaceRemoved(hostId: string, remoteWorkspaceId?: string | null, cwd?: string | null): boolean {
    if (remoteWorkspaceId !== undefined && remoteWorkspaceId !== null) {
      const record = this.#workspaceRows[key(hostId, remoteWorkspaceId)]
      if (record?.kind === 'workspace') return this.#workspaceRemoved(record)
    }
    if (cwd === undefined || cwd === null) return false
    return Object.values(this.#workspaceRows).some(record => {
      if (record.kind !== 'workspace' || record.hostId !== hostId) return false
      if (record.remoteRoot === undefined || !this.#workspaceRemoved(record)) return false
      return remoteRootContains(record.remoteRoot, cwd)
    })
  }

  /** One host's mirrored places, for schedule target mapping. */
  mirroredPlaces(hostId: string): Array<{
    readonly kind: 'workspace' | 'ungrouped'
    readonly anchor: string
    readonly remoteRoot: string | undefined
    readonly remoteWorkspaceId: string | undefined
    readonly fromWorkspaceId: string | undefined
  }> {
    return Object.values(this.#workspaceRows)
      .filter(record => record.hostId === hostId)
      .map(record => ({
        kind: record.kind,
        anchor: record.anchor,
        remoteRoot: record.remoteRoot,
        remoteWorkspaceId: record.kind === 'workspace' ? record.remoteWorkspaceId : undefined,
        fromWorkspaceId: record.kind === 'ungrouped' ? record.fromWorkspaceId : undefined,
      }))
  }

  /** Whether a local anchor currently belongs to a removed record. */
  isAnchorRemoved(hostId: string, anchor: string): boolean {
    return this.#anchorRemoved(hostId, anchor)
  }

  #anchorRemoved(hostId: string, anchor: string): boolean {
    return Object.values(this.#workspaceRows).some(record =>
      record.hostId === hostId && record.anchor === anchor && this.#workspaceRemoved(record))
  }

  /**
   * Whether this workspace's local row is gone, as a pure question.
   *
   * A deletion can happen while the plugin is offline, so a record whose local
   * workspace is no longer in the registry describes a workspace the user removed.
   * That answer is read from the Settings page on every poll, from the sidebar, and
   * from the routing predicates — all of them synchronous and all of them expecting
   * an answer, not a side effect.
   *
   * This predicate must stay a pure question: scheduling the retirement here
   * (`void this.#retireWorkspace(...)`) would let a Settings poll trigger archive
   * RPCs and a `#saveCritical()` inside the request's microtask.
   * {@link #maybeRetire} is the half that acts, and only the reconciliation passes
   * call it.
   *
   * @param record - the workspace record to test.
   * @returns true when the workspace counts as removed.
   */
  #workspaceRemoved(record: WorkspaceRecord): boolean {
    if (record.removed) return true
    return record.localWorkspaceId !== undefined
      && record.localWorkspaceId !== this.#pendingWorkspaceDeletion
      && this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) === undefined
  }

  /**
   * Persist the removal {@link #workspaceRemoved} just proved, if it proved one.
   *
   * Only the reconciliation entries call this — `#syncHost` and
   * `#pruneDetachedSessions`, the two places already doing a walk of the catalog.
   * A read-only caller gets the answer and no RPC; a pass that is already retiring
   * workspaces gets the retirement it needs to finish the job.
   *
   * @param record - a workspace record.
   * @returns true when the record counts as removed, whether or not this call
   *   started the retirement.
   */
  #maybeRetire(record: WorkspaceRecord): boolean {
    if (!this.#workspaceRemoved(record)) return false
    if (!record.removed) {
      void this.#retireWorkspace(record).catch(error => {
        this.#log.warn('dsh-waypoint: could not persist workspace removal: %s', String(error))
      })
    }
    return true
  }

  async #retireWorkspace(record: WorkspaceRecord): Promise<void> {
    record.removed = true
    // A restore may race this retirement. Publishing the in-flight retirement
    // lets restore wait for the deletion instead of racing it.
    const retirement = this.#runRetirement(record)
    this.#retirements.set(`${record.hostId}\u0000${record.anchor}`, retirement)
    try {
      await retirement
    } finally {
      this.#retirements.delete(`${record.hostId}\u0000${record.anchor}`)
    }
  }

  async #runRetirement(record: WorkspaceRecord): Promise<void> {
    // The user removed the local workspace row: delete its shadows and keep a
    // tombstone that only an explicit Restore mirror clears.
    await this.#forgetWorkspaceMirror(record)
    await this.#saveCritical()
  }

  /**
   * Rebind a workspace mirror to its current remote registration, clearing a
   * local tombstone and reusing the anchor. Returns the bound record when one is
   * known; the caller decides whether and how to sync.
   */
  async #restoreWorkspaceBinding(hostId: string, remote: RemoteWorkspace): Promise<WorkspaceRecord | undefined> {
    const ref = key(hostId, remote.workspaceId)
    let match = this.#workspaceRows[ref]
    if (match === undefined || match.kind !== 'workspace') {
      match = Object.values(this.#workspaceRows).find(record =>
        record.hostId === hostId && record.kind === 'workspace'
        && record.remoteRoot === remote.path && this.#workspaceRemoved(record))
    }
    if (match === undefined) return undefined
    const wasRemoved = this.#workspaceRemoved(match)
    await this.#retirements.get(`${hostId}\u0000${match.anchor}`)
    const oldRef = Object.entries(this.#workspaceRows).find(([, record]) => record === match)?.[0]
    if (oldRef !== undefined && oldRef !== ref) delete this.#workspaceRows[oldRef]
    await this.#deleteShadowsAtAnchor(hostId, match.anchor)
    const label = this.#roster.list().find(item => item.id === hostId)?.label ?? match.hostId
    const existingLocal = match.localWorkspaceId === undefined
      ? undefined
      : this.#workspaceRegistry.get(match.localWorkspaceId as WorkspaceId)
    this.#workspaceRows[ref] = {
      ...match, remoteWorkspaceId: remote.workspaceId, remoteRoot: remote.path,
      localWorkspaceId: existingLocal === undefined ? undefined : match.localWorkspaceId,
      removed: false,
      remoteTitle: wasRemoved ? remote.title : match.remoteTitle ?? remote.title,
      title: wasRemoved ? `${label} · ${remote.title}` : match.title,
    }
    const host = this.#roster.list().find(item => item.id === hostId && item.phase === 'connected')
    if (host !== undefined) await this.#ensureWorkspace(host, remote)
    await this.#saveCritical()
    return this.#workspaceRows[ref]
  }

  /**
   * Re-registering a remote workspace through the API is an explicit add: a
   * local tombstone for the same directory is cleared and the mirror is rebuilt
   * from the remote. Restore mirror uses the same binding helper directly.
   */
  async #restoreWorkspace(hostId: string, remote: RemoteWorkspace): Promise<void> {
    const ref = key(hostId, remote.workspaceId)
    const match = this.#workspaceRows[ref] ?? Object.values(this.#workspaceRows).find(record =>
      record.hostId === hostId && record.kind === 'workspace'
      && record.remoteRoot === remote.path && this.#workspaceRemoved(record))
    if (match === undefined || !this.#workspaceRemoved(match)) return
    await this.#restoreWorkspaceBinding(hostId, remote)
    await this.sync()
  }

  /**
   * Restore mirror for one remote workspace: a purely local rebuild.
   *
   * Never writes to the host: no workspace create/delete, no session archive or
   * unarchive, no cancel. It clears a local tombstone, reuses the workspace's
   * anchor (also when the host minted a new registration id for the same path),
   * deletes every local shadow and unsent draft of that workspace, then runs an
   * incremental reconciliation so the remote-active Sessions are seeded fresh from
   * their snapshots. Healthy shadows in other workspaces keep their local ids.
   * Remote-archived Sessions stay absent, and a running remote turn is not
   * affected — the new shadow will follow it from the snapshot.
   */
  async restoreWorkspaceMirror(hostId: string, remoteWorkspaceId: string): Promise<SyncHostResult> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined) throw new LocalError('host/not-found', 'unknown host', { details: { hostId } })
    if (host.phase !== 'connected') throw hostNotConnectedError()
    if (!this.#config.mirrorRemote) {
      throw new LocalError('request/invalid', 'mirroring is disabled in this profile', {
        retryable: false,
        ui: { key: 'error.mirrorDisabled' },
      })
    }
    const workspaces = await this.#hosts.workspaces(hostId)
    const remote = workspaces.find(workspace => workspace.workspaceId === remoteWorkspaceId)
    if (remote === undefined) {
      throw new LocalError('request/invalid', `remote workspace ${remoteWorkspaceId} is not registered on host ${hostId}`, {
        retryable: false,
      })
    }
    let rebuiltWorkspaces = 0
    let rebuiltSessions = 0
    await this.#enqueueSync(async () => {
      const current = this.#hosts.list().find(item => item.id === hostId)
      if (current === undefined || current.phase !== 'connected') throw hostNotConnectedError()
      this.#testVisibility = await loadTestVisibility(this.#config.stateDir)
      const before = new Set(Object.values(this.#sessionRows).map(record => record.localSessionId))
      await this.#restoreWorkspaceBinding(hostId, remote)
      await this.#syncHost(current)
      const record = this.#workspaceRows[key(hostId, remote.workspaceId)]
      if (record !== undefined && record.removed !== true && record.localWorkspaceId !== undefined
        && this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) !== undefined) {
        rebuiltWorkspaces = 1
        rebuiltSessions = this.#newTopLevelShadows(hostId, new Set([record.anchor]), before)
      }
    })
    const after = this.#mirrorCounts(hostId)
    return {
      workspaces: after.workspaces,
      sessions: after.sessions,
      rebuiltWorkspaces,
      rebuiltSessions,
      skipped: { removedWorkspaces: 0, hiddenWorkspaces: 0 },
    }
  }

  async #deleteShadowsAtAnchor(hostId: string, anchor: string): Promise<void> {
    const shadowIds = Object.values(this.#sessionRows)
      .filter(session => session.hostId === hostId && session.anchor === anchor)
      .map(session => String(session.localSessionId))
    for (const pending of this.#pendingBlanks.values()) {
      if (pending.hostId === hostId && pending.anchor === anchor) shadowIds.push(pending.localSessionId)
    }
    for (const id of [...new Set(shadowIds)]) await this.#deleteShadow(id)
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
    return this.#sessionRows[key(hostId, remoteSessionId)]?.localSessionId
  }

  /** In-memory shadow records of this process, for diagnostics and tests. */
  mirrorRecords(): MirrorRecord[] {
    return Object.values(this.#sessionRows).map(record => ({ ...record }))
  }

  /** Create a mirror on demand and return its local session id. */
  async ensureRemoteSession(hostId: string, remoteSessionId: string): Promise<string | undefined> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined || host.phase !== 'connected') return undefined
    const mapped = this.#sessionRows[key(hostId, remoteSessionId)]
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
    const all = await this.#hosts.sessions(hostId, undefined, true)
    const summary = all.sessions.find(item => item.sessionId === remoteSessionId)
    if (summary === undefined) return undefined
    const placement = mirrorPlacement(summary)
    if (placement.kind === 'subagent') {
      // Children are only reachable through their mirrored parent's catalog.
      // Whatever workspace a registry lists them under is ignored here exactly
      // as it is in the periodic pass; only the mirrored parent anchors them.
      const parent = this.#sessionRows[key(hostId, placement.parentRemoteSessionId)]
      if (parent === undefined) return undefined
      return (await this.#ensureMirror(host, summary, { anchor: parent.anchor }, parent.localSessionId))?.localSessionId
    }
    if (placement.kind === 'none') return undefined
    const workspace = (await this.#hosts.workspaces(hostId)).find(item => item.workspaceId === placement.remoteWorkspaceId)
    if (workspace === undefined || isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) return undefined
    if (this.isSessionWorkspaceRemoved(hostId, summary.workspaceId, summary.cwd)) return undefined
    const localWorkspace = await this.#ensureWorkspace(host, workspace)
    if (localWorkspace === undefined) return undefined
    const record = await this.#ensureMirror(host, summary, {
      workspace: localWorkspace,
      anchor: this.#anchorFor(localWorkspace),
    })
    return record?.localSessionId
  }

  #detached(runtime: MirrorRuntime): boolean {
    return this.#disposed || this.#runtimes.get(runtime.record.localSessionId) !== runtime
      || this.#anchorRemoved(runtime.record.hostId, runtime.record.anchor)
  }

  /**
   * The pending input one local Session holds, as its own log describes it.
   *
   * Read through `sessionProjections` — the `inbox` projection the queue dock
   * renders — rather than from this process's arrays. The projection is folded
   * from the replayed `agent/inbox/spliced` events the *remote* wrote, so it is the
   * offline answer: right after a restart, a host reconnect or a workspace
   * re-sync, and the only answer while the host cannot be asked.
   *
   * `undefined` means this composition has no projection service (the test
   * doubles), or the Session has no replayed splices yet.
   *
   * @param session - local Session whose queue is wanted.
   * @returns the two queues, or undefined when no projection answers for it.
   */
  queuedInput(session: Session): MirrorQueues | undefined {
    return inboxState(this.#projections, session)
  }

  /**
   * The queue the owning host currently reports for one mounted mirror.
   *
   * The live answer, and the one a dock mutation is checked against: the
   * projection is a replay of what the host already wrote, while this is the queue
   * as the host reads it now. `undefined` leaves the caller on
   * {@link queuedInput}, and there are two ways to get there: no read yet and —
   * deliberately — a **disconnected host**. A connected agent without the
   * `session.pending` route is refused, not mistaken for an offline one.
   *
   * That last one is not an oversight. `runtime.pending` is the last answer the
   * host gave, and nothing on this side can tell how old it is: a queue the host
   * has since drained would keep being rendered as current input, with no sign
   * that it is a copy. The replay is the honest fallback instead — it is what the
   * host actually wrote down, so a disconnected dock shows the queue the host last
   * committed rather than a snapshot of a read nobody can date. The cost is
   * accepted: an item the host has accepted but not yet spilled into its log is
   * invisible until the connection returns.
   *
   * @param runtime - mirror whose pending queue is wanted.
   * @returns the owner's two queues, or undefined when this side must fall back.
   */
  pendingQueues(runtime: MirrorRuntime): MirrorQueues | undefined {
    if (this.#hostPhase(runtime.record.hostId) !== 'connected') return undefined
    if (!this.#roster.supportsAgent(runtime.record.hostId, 'session.pending')) {
      throw outdatedAgent('pending queue read', runtime.record.hostId, runtime.record.localSessionId)
    }
    const pending = runtime.pending
    if (pending === undefined) return undefined
    return { 'next-turn': pending.queue['next-turn'], 'next-step': pending.queue['next-step'] }
  }

  /** One host's connection phase, as the registry currently reports it. */
  #hostPhase(hostId: string): HostPhase | undefined {
    return this.#roster.list().find(host => host.id === hostId)?.phase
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
   * Apply one queue mutation on the host that owns the Session.
   *
   * The queue is the remote Agent's inbox: it mints the item ids, it decides
   * whether a steer is allowed, and its own `updateQueue` is the only code that
   * touches the list the loop drains. This side forwards and then re-reads, so the
   * dock shows the owner's queue rather than a local edit that happened to succeed.
   *
   * Answering this call locally is circular reasoning: it would say "the remote has
   * no such item to find", and the remote would have no such item only because the
   * id had been minted locally. The id is the host's, so the host can find it.
   *
   * A refusal travels back as the host phrased it — `session/queue-item-not-found`
   * for an item that is no longer pending, `session/steer-unavailable` for a steer
   * the running turn will not take — because the dock already branches on those
   * codes. A host that cannot be asked is a failure, not a silent local fallback:
   * an edit that lands only here is the divergence this method exists to remove.
   *
   * **A mutation is not a read, which is why this path does not consult
   * {@link pendingQueues}.** A disconnected host makes that read answer `undefined`
   * so the dock shows the replayed projection instead of an undated snapshot, but
   * the same disconnect must not turn an edit into a silent success. So the forward
   * happens either way and fails on the transport — `host/not-connected` from
   * `RemoteHostsService` — rather than being answered against a row this machine
   * only remembers. The refresh below is likewise best-effort: when the host is
   * gone it throws, is logged at debug, and the dock keeps showing the replayed
   * queue until the connection returns.
   *
   * @param runtime mirror whose queued item is being edited.
   * @param request the item and the requested mutation.
   * @returns the acceptance receipt the Host returns on success.
   */
  async applyMirrorQueueMutation(
    runtime: MirrorRuntime,
    request: MirrorQueueMutationRequest,
  ): Promise<MirrorQueueMutationValue> {
    const { action } = request
    // The contract defines three kinds. A caller that sends another one is refused
    // here rather than forwarded, so a future variant cannot reach a remote switch
    // that reads an unknown kind as "remove the user's message".
    const kind = (action as { readonly kind?: unknown }).kind
    if (kind !== 'edit' && kind !== 'remove' && kind !== 'steer') {
      throw queueMutationError('gateway/bad-request', `queue action ${String(kind)} is not supported`, {})
    }
    // Both native refusals run before anything crosses the tunnel, so a refused
    // edit costs nothing and changes nothing on either side.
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
    if (this.#detached(runtime)) {
      throw queueMutationError('session/queue-item-not-found', 'queued item is no longer pending', {
        itemId: request.itemId,
      })
    }
    const hostId = runtime.record.hostId
    const remoteSessionId = runtime.record.remoteSessionId
    if (!this.#pendingQueue.serves(hostId)) {
      throw outdatedAgent('queue edit', hostId, runtime.record.localSessionId)
    }
    // A removal that fails on the host leaves the staged uploads bound; only that
    // host knows whether the receipts are now unreachable, so nothing is retired
    // here. The item is still pending, which is the answer the caller needs.
    await this.#pendingQueue.mutate(hostId, remoteSessionId, request)
    // Read the owner's queue before answering: the dock must not show a row the
    // host has already dropped, and a mutation the host accepted but has not yet
    // written into its log would otherwise leave the two disagreeing for a poll.
    // Best-effort on purpose — a mutation that succeeded and a refresh that could
    // not be made is still a successful mutation, and `pendingQueues` ignores the
    // stale snapshot while the host is away.
    await this.#refreshPending(runtime).catch(error => {
      this.#log.debug(
        'dsh-waypoint: could not refresh the pending queue of %s: %s',
        remoteSessionId,
        String(error),
      )
    })
    // The native command retires the receipts a removed occurrence bound, and only
    // the owning host can do that — it holds the binding. A `steer` keeps them,
    // because that message is about to be sent.
    return { accepted: true }
  }

  /** Route one prompt from the local Agent façade to the remote session. */
  prompt(runtime: MirrorRuntime, message: unknown, mode: PromptDeliveryMode): void {
    if (this.#detached(runtime)) {
      // A steered message has already been taken off the caller's queue, so a
      // silent return destroys the only copy of it — the failure this fixes. A
      // queued send is deliberately inert instead: a stale Agent the Host still
      // holds after its workspace was removed must not reach the remote, and must
      // not fail inside a Session the user can no longer open either.
      if (mode === 'steer') throw new Error('remote mirror is no longer active')
      return
    }
    if (runtime.record.parentSessionId !== undefined) {
      if (promptParts(message).length === 0) {
        // DSH continues a failed ordinary turn with an empty prompt; a subagent
        // has its own continuation controls and no ordinary turn to continue.
        this.#reportPromptError(runtime, new LocalError(
          'mirror/unsupported',
          'subagent continuation: this child has no failed ordinary turn to continue; send it a message instead',
          { retryable: false, ui: { key: 'error.mirrorSubagentContinuationEmpty' } },
        ))
        return
      }
      void this.#sendSubagentPrompt(runtime, message, mode).catch(error => {
        this.#reportPromptError(runtime, error)
      })
      return
    }
    if (promptParts(message).length === 0) {
      // DSH's own "continue the turn that just ended": an empty-content prompt is
      // a continuation, not a prompt with nothing in it. Dropping it here is what
      // made a retry on a mirrored Session do nothing at all.
      //
      // A continuation is a message too, and it carries the caller's id just as a
      // typed prompt does: the remote records it as a `retry` message, and the
      // client settles the retry button's own echo the same way.
      const rpcId = messageRpcId(message)
      if (rpcId !== undefined && !this.#roster.supportsAgent(runtime.record.hostId, 'session.prompt-identity')) {
        this.#reportPromptError(runtime, outdatedAgent('prompt identity', runtime.record.hostId, runtime.record.localSessionId))
        return
      }
      void this.#sendContinuation(runtime, rpcId).catch(error => {
        this.#reportPromptError(runtime, error)
      })
      return
    }
    void this.#sendPrompt(runtime, message, mode).catch(error => {
      this.#reportPromptError(runtime, error)
    })
  }

  // ==========================================================================
  // 4. Prompts, questions and approvals
  //
  // Everything the user says or is asked, and how it reaches the host.
  // The Agent façades that call into this live in agents.ts.
  //
  // Entry points: #sendPrompt, prompt, cancel, applyMirrorQueueMutation
  // ==========================================================================

  /**
   * Ask the host to continue the turn that ended without a usable answer.
   *
   * Nothing is committed locally before the host answers: a continuation adds no
   * user bubble (nothing was typed), and the host's own turn events arrive through
   * the replay like any other step. A refusal — `session/agent-busy` when a turn is
   * running or input is already queued — travels to the notice surface, because a
   * retry that cannot happen has to say why.
   *
   * @param runtime - mirror whose turn is continued.
   * @param requestId - the caller's identity for this continuation, forwarded so
   *   the remote's `retry` message carries it.
   */
  async #sendContinuation(runtime: MirrorRuntime, requestId?: string): Promise<void> {
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    await this.#hosts.promptContinuation(runtime.record.hostId, runtime.record.remoteSessionId, requestId)
  }

  /**
   * Awaitable prompt used by promotion, which must not archive before acceptance,
   * and by the queue flush, which has to know whether the host ever took the
   * message before it decides what a failure means.
   *
   * @param runtime - mirror to send through.
   * @param message - the local user message.
   * @param mode - how the remote should treat it.
   * @param onAccepted - called once the host has accepted the prompt. Everything
   *   this method throws after that point is a local reporting problem, not a
   *   delivery the caller may replay.
   */
  async #sendPrompt(
    runtime: MirrorRuntime,
    message: unknown,
    mode: PromptDeliveryMode,
    onAccepted?: () => void,
  ): Promise<void> {
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    if (promptParts(message).length === 0) throw new Error('prompt has no content')
    // The prompt keeps the identity it arrived with. The client that submitted it
    // settles its own echo when a durable message comes back carrying this id, and
    // retires the uploads it bound to it — so the id has to reach the process that
    // writes that message. An agent that cannot record it is refused rather than
    // asked to mint its own: an id this side never sees again leaves the client's
    // echo on screen beside the real message, forever, with no event that could
    // take it away.
    const rpcId = messageRpcId(message)
    if (rpcId !== undefined && !this.#roster.supportsAgent(runtime.record.hostId, 'session.prompt-identity')) {
      throw outdatedAgent('prompt identity', runtime.record.hostId, runtime.record.localSessionId)
    }
    const pending: PendingUser = { ...rpcId === undefined ? {} : { rpcId } }
    runtime.pendingUsers.push(pending)
    if (!runtime.running) runtime.awaitingTurn = runtime.latestTurn + 1
    this.#setRunning(runtime, true)
    if (runtime.stopped || runtime.timer === undefined) {
      runtime.stopped = false
      runtime.lastError = null
      this.#schedule(runtime)
    }
    try {
      const { text, content } = await this.#promptContent(message, runtime)
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      // No selection travels with the prompt. The host's own `promptSession`
      // re-runs its `selectModel` whenever the request names a provider and model,
      // which made every message a second writer of a choice this machine had only
      // replayed — so a prompt after another client's pick, or after a restart,
      // silently put the old model back. The choice is forwarded once, by
      // `installSelection`, on the operation that exists for it.
      await this.#hosts.promptSession(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        text,
        mode,
        content,
        rpcId,
      )
      // The host has the prompt from here on. What this method can still throw
      // below is about this side's bookkeeping, so a caller must not read it as
      // "nothing was delivered".
      onAccepted?.()
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      // Two outcomes the host's answer leaves open, and neither is a failure.
      // The echo may have arrived while the RPC was in flight: its node is
      // already in the log, so there is nothing left to do. A cancel marks its
      // own entry before it clears the queue, which is what tells a stopped
      // prompt from a forwarded one — and a prompt the user stopped is not a
      // failure to report either: the host took the prompt and took the cancel,
      // and what becomes of that turn is the host's to say.
      if (pending.echoed === true || pending.cancelled === true) return
      // Nothing is appended here. The host has the prompt, and its own
      // `user/message` is the message: this side renders the replay, so the
      // bubble the user sees is the one the remote actually committed, at the
      // position the remote wrote it. Appending a local copy instead made this
      // log a second writer of a message it does not own — and every cost the
      // mirror then carried (matching the echo back by text and attachments,
      // cancelled entries claiming other clients' messages, a prompt placed
      // before its own `turn/start`) was a consequence of that duplication
      // rather than a problem of its own.
    } catch (error) {
      const index = runtime.pendingUsers.indexOf(pending)
      if (index >= 0) runtime.pendingUsers.splice(index, 1)
      // A prompt the user stopped is not a failure: the host took the cancel, and
      // what becomes of the turn is the host's to say. Reporting "prompt failed"
      // for the message the user just stopped is noise, and stopping here would
      // be a local copy of a `turn/end` the remote may never write.
      if (pending.cancelled === true) return
      runtime.lastError = error instanceof Error ? error.message : String(error)
      // The host never took the prompt, so nothing is running for it — and the
      // `running` this method set above was its own optimism, which is the one
      // thing it may take back. A turn the remote is running is untouched: only
      // its own `turn/end` stops that.
      this.#setRunning(runtime, false)
      throw error
    } finally {
      // A prompt that got as far as the host is not this side's to keep. The
      // entry answers one question — "was this prompt accepted or cancelled?" —
      // and a send that has answered is past it: the echo either already
      // retired the entry, or it never will, and an entry nobody can retire is
      // an unbounded table that grows with every message ever typed.
      const index = runtime.pendingUsers.indexOf(pending)
      if (index >= 0) runtime.pendingUsers.splice(index, 1)
    }
  }

  /**
   * Route one prompt from a mirrored child's Agent façade to the owning host.
   *
   * A child Session is addressed through its parent on DSH's subagent routes.
   * The generic Session prompt route refuses a subagent-owned Session, so the
   * façade must not send there. Text `@` resolution, image admission and `file`
   * refusal stay in {@link forwardSubagentPrompt}, shared with the browser
   * adapter, so the two callers cannot drift.
   */
  async #sendSubagentPrompt(runtime: MirrorRuntime, message: unknown, mode: PromptDeliveryMode): Promise<void> {
    const rpcId = messageRpcId(message)
    const receipt = await this.forwardSubagentPrompt(runtime.record.localSessionId, {
      requestId: rpcId ?? randomUUID(),
      delivery: mode,
      content: promptParts(message).map(part => ({
        type: part.type,
        ...part.type === 'text'
          ? { text: part.text }
          : { attachment: part.attachment, ...part.name === undefined ? {} : { name: part.name } },
      })),
    })
    if (receipt === undefined) {
      throw new LocalError('mirror/unsupported', 'subagent prompt: this child is not a materialized mirror', {
        retryable: false,
        ui: { key: 'error.mirrorUnsupported' },
      })
    }
    if (this.#detached(runtime)) return
    // The host accepted the message into its own child inbox. Nothing is
    // appended locally: the host's durable user message returns through replay.
    // Only now is there a remote turn to follow; a refused prompt left the
    // idle/running state exactly as it was.
    if (!runtime.running) runtime.awaitingTurn = runtime.latestTurn + 1
    if (runtime.stopped || runtime.timer === undefined) {
      runtime.stopped = false
      runtime.lastError = null
    }
    this.#setRunning(runtime, true)
    this.#schedule(runtime)
  }

  /** Interrupt a mirrored subagent through the owning host's child route. */
  async #interruptSubagentMirror(runtime: MirrorRuntime): Promise<void> {
    if (this.#detached(runtime)) return
    const receipt = await this.forwardSubagentInterrupt(runtime.record.localSessionId)
    if (receipt === undefined) {
      throw new LocalError('mirror/unsupported', 'subagent interrupt: this child is not a materialized mirror', {
        retryable: false,
        ui: { key: 'error.mirrorUnsupported' },
      })
    }
    // Only the host ends a turn. Its `turn/end` arrives through replay and
    // drives `#setRunning(false)`; a poll makes that arrival prompt when no
    // live stream is attached.
    if (!this.#detached(runtime)) this.#schedule(runtime)
  }

  /**
   * Tell the user that one model pick could not be adopted by the host.
   *
   * The path taken by a pick that arrived through the Agent façade, whose
   * `select` is synchronous and therefore has no caller to throw at. A pick that
   * came through the Host's `selectModel` or the `host/session/model` route has a
   * caller and gets the failure thrown instead, with the same `ui` key.
   *
   * @param runtime - mirror whose pick failed.
   * @param error - failure as caught.
   */
  reportSelectionFailure(runtime: MirrorRuntime, error: unknown): void {
    runtime.lastError = error instanceof Error ? error.message : String(error)
    this.#log.warn('dsh-waypoint: remote model selection failed: %s', runtime.lastError)
    this.#queueNotice({
      kind: 'mirrorPromptFailed',
      localSessionId: runtime.record.localSessionId,
      ui: error instanceof LocalError && error.ui !== undefined
        ? error.ui
        : { key: 'error.modelSelectionFailed' },
    })
  }

  /**
   * Tell the user a forwarded command is still running after its wait expired.
   *
   * The same channel a failed preset switch uses, and for the same reason: the
   * composer's call has already returned by the time this is known, so there is no
   * caller left to land a sentence on. Silence here is the reading that costs the
   * most — the user saw their command "time out" and assumes it failed, while the
   * host is still working and will append `command/done` shortly.
   *
   * @param localSessionId - the mirrored Session the line was sent for.
   * @param line - the command line, so the notice can name it.
   */
  #reportCommandStillRunning(localSessionId: string, line: string): void {
    const name = line.trim().split(/\s+/u)[0] ?? line.trim()
    this.#queueNotice({
      kind: 'mirrorPromptFailed',
      localSessionId,
      ui: {
        key: 'error.mirrorCommandStillRunning',
        params: { command: name, seconds: String(Math.round(this.#config.mirrorCommandTimeoutMs / 1_000)) },
      },
    })
  }

  /**
   * Tell the user that one permission-preset switch could not be adopted.
   *
   * The same channel {@link reportSelectionFailure} uses, and for the same
   * reason: `permissionPresets.set` is synchronous in DSH's contract, so a refusal
   * of the forwarded `/permission <preset>` line has no caller left to land on. A
   * warning in the log is not enough — the picker reverts to the preset the host
   * still enforces, and without this notice the user sees a switch undo itself with
   * no explanation anywhere.
   *
   * The local Session is addressed by id rather than by runtime because the
   * refusing call may have no mounted runtime at all: a mirror whose sidebar row
   * was never opened still has a preset picker, and a notice needs only the id the
   * claim heartbeat is matched against. The runtime is therefore looked up through
   * {@link runtimeForLocalSession}, and only its `lastError` is conditional.
   *
   * The sentence is always the preset one, unlike {@link reportSelectionFailure},
   * which prefers an error's own `ui` reference. That asymmetry is deliberate:
   * there is exactly one cause here that is not already preset-specific — a
   * disconnected host, which refuses with `error.hostNotConnected` before anything
   * is forwarded — and that is the case this copy files under "check the
   * connection and try again". Falling back to the bare connection sentence would
   * tell the user their host is down without telling them the preset they picked
   * was never applied, which is the revert they are looking at.
   *
   * @param localSessionId - the mirrored Session whose preset switch failed.
   * @param name - the preset the user picked, for the log and the copy.
   * @param error - failure as caught.
   */
  reportPermissionFailure(localSessionId: string, name: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const runtime = this.runtimeForLocalSession(localSessionId)
    if (runtime !== undefined) runtime.lastError = message
    this.#log.warn(
      'dsh-waypoint: remote permission preset switch to "%s" failed for %s: %s',
      name,
      localSessionId,
      message,
    )
    this.#queueNotice({
      kind: 'mirrorPermissionFailed',
      localSessionId,
      ui: { key: 'error.mirrorPermissionPresetFailed', params: { preset: name } },
    })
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
    this.#log.warn('dsh-waypoint: remote prompt failed: %s', runtime.lastError)
    this.#queueNotice({
      kind: 'mirrorPromptFailed',
      localSessionId: runtime.record.localSessionId,
      ui: error instanceof LocalError && error.ui !== undefined
        ? error.ui
        : { key: 'error.mirrorPromptFailed' },
    })
    try {
      this.#events.emit('agent/error', {
        agent: runtime.agent,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    } catch (emitError) {
      this.#log.warn('dsh-waypoint: prompt error notification failed: %s', String(emitError))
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
   * - A `file` part on a host without `session.file-attachment` fails here. Asking
   *   anyway would `route/not-found` or be dropped, and either way the local
   *   transcript would already show the accepted message.
   * - A file whose base64 payload cannot fit the prompt body fails with the
   *   limit named, instead of a generic `request/too-large` from the agent's
   *   framing layer. The 9 MiB figure is the 12 MiB body cap minus base64's
   *   4/3 expansion; keeping both numbers in one place makes the reason clear.
   *   One file is not the whole body, though: after every part is assembled,
   *   the encoded total of all images and files is checked against that same
   *   12 MiB ceiling (`assertForwardedPromptBudget`), naming every contributor.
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
    const attachments = this.#attachmentStore
    for (const part of promptParts(message)) {
      if (part.type === 'text') {
        const resolved = await this.#resolveTextReferences(part.text, runtime, forwarded)
        if (resolved.text !== '') content.push({ type: 'text', text: resolved.text })
        content.push(...resolved.files)
        continue
      }
      if (attachments === undefined) {
        // The attachment cannot become bytes on this machine at all, and the
        // generic "the message was not forwarded" sentence would send the user
        // looking at the remote host instead of at this installation.
        throw new LocalError('mirror/attachments-unavailable', 'this installation composes no attachment service', {
          retryable: false,
          ui: { key: 'error.mirrorAttachmentServiceUnavailable' },
        })
      }
      if (part.type === 'image') {
        content.push(await forwardImagePart(part, attachments))
        continue
      }
      const file = await forwardFilePart(part, runtime.record.hostId, this.#hosts, attachments, forwarded)
      if (file !== undefined) content.push(file)
    }
    assertForwardedPromptBudget(content)
    const text = content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map(part => part.text)
      .join('\n')
      .trim()
    if (content.length === 0) {
      // Every part was dropped before it could be carried (an empty text part,
      // for instance), so sending this prompt would deliver nothing while the
      // local transcript shows an accepted message.
      throw new LocalError('request/invalid', 'the prompt has no content to forward', {
        retryable: false,
        ui: { key: 'error.mirrorPromptEmpty' },
      })
    }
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
   * treatment, with the namespace question itself answered by
   * {@link classifyDirectory} ({@link #isRemoteReference}). Ownership is read as
   * provenance first and containment second, because the menu offers paths from
   * outside every workspace too — see {@link #isRemoteMenuPath}.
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
    if (!this.#roster.supportsAgent(runtime.record.hostId, 'session.file-attachment')) {
      // Without the capability the bytes cannot cross, so a reference would be
      // sent as text the remote cannot read. Say so instead, naming the path.
      // A mention the remote menu produced is not this machine's file at all,
      // so it must not reach this refusal either.
      const references = localPathReferences(text, this.#platform)
      let reference: (typeof references)[number] | undefined
      for (const item of references) {
        if (!await this.#isRemoteReference(item.path, runtime)) { reference = item; break }
      }
      if (reference === undefined) return { text, files }
      // The same refusal every other forwarded route gives a host that cannot serve
      // it: `outdatedAgent` names the operation, the host, and the fix, and it is
      // what the terminal, fork, goal, team, job and approval paths all raise. A
      // hand-built `agent/unavailable` with its own `ui` key would show a user two
      // different codes and two different sentences for one deployment fact.
      throw outdatedAgent('file attachment', runtime.record.hostId, runtime.record.localSessionId)
    }
    let rewritten = text
    for (const reference of localPathReferences(text, this.#platform)) {
      // A path the remote `@` menu offered is already spelled for the machine
      // that owns it. Forwarding it as text is the whole point: the remote
      // resolves it, and this side never has to be able to open it.
      if (await this.#isRemoteReference(reference.path, runtime)) continue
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
        throw new LocalError('request/invalid', `local path is a directory; mirrored Sessions forward file references only: ${reference.path}`, {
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
   * PROVENANCE OUTRANKS CONTAINMENT. Both arms above are containment tests, and
   * the remote `@` menu exists partly to offer paths *outside* every mirrored
   * root — a file the user can see on the host but not through any mounted
   * workspace. Containment cannot answer for those: "no root contains it" is
   * equally true of such an offer and of a mistyped local path. `mintedHostForPath`
   * answers the more direct question — did our own menu produce this string — and
   * a string a host produced belongs to that host whatever it resolves to. That is
   * also why it is `mintedHostForPath` and not `mintedContextForPath`: the latter
   * adds a workspace-containment check, which is the very test that cannot decide
   * this.
   *
   * @param path - the reference's absolute path, quotes already removed.
   * @param runtime - mirror forwarding the prompt.
   * @returns whether the path belongs to the Session's remote workspace.
   */
  #isRemoteMenuPath(path: string, runtime: MirrorRuntime): boolean {
    // Checked first, because it is the only arm that can speak for an offer from
    // outside every root, and because it costs a map lookup rather than a walk of
    // the workspace table.
    if (this.mintedHostForPath(path) !== undefined) return true
    if (this.remoteContextForRemotePath(path, runtime.record.hostId) !== undefined) return true
    const own = this.remoteFileContext(runtime.record.anchor)
    if (own === undefined) return false
    const root = own.remoteRoot.endsWith('/') ? own.remoteRoot.slice(0, -1) : own.remoteRoot
    if (root === '') return false
    return path === root || path.startsWith(`${root}/`)
  }

  /**
   * Whether an `@` path travels as text because it names a file on the host.
   *
   * Ownership answers first, and it now includes provenance: the remote `@` menu
   * is the only producer of a path inside the Session's mirrored workspace, so
   * such a path is the host's by construction — and a path the menu produced
   * from *outside* that workspace is the host's for the same reason, which is
   * why {@link #isRemoteMenuPath} asks who minted the string before it asks what
   * contains it. What ownership still cannot settle is a POSIX-absolute path
   * outside every root that nothing recorded — on a Windows client that spelling
   * cannot be local, so it is the host's; on a POSIX client it could be either,
   * and a file this machine can open is the one the user meant, which is why
   * that case keeps the local reading. That is the same question
   * {@link classifyDirectory} answers, asked once instead of re-derived here.
   *
   * @param path - the reference's absolute path, quotes already removed.
   * @param runtime - mirror forwarding the prompt.
   * @returns whether the path belongs to the host and must not be read here.
   */
  async #isRemoteReference(path: string, runtime: MirrorRuntime): Promise<boolean> {
    // Provenance is asked inside `#isRemoteMenuPath` now, and it must stay there:
    // that method is the one that speaks for a menu offer from outside every
    // mirrored root, and a caller that only asks ownership would otherwise read
    // such an offer off this disk. Keeping the check here as well would let the
    // two lists drift again, which is how the paths below came to be classified
    // by this machine's contents in the first place.
    //
    // `@/var/folders/…/absent.md` (mistyped, want a refusal) and
    // `@/srv/remote-only/notes.md` (offered by the menu, want a forward) are the
    // same shape and neither exists here, so the disk could only ever satisfy
    // one of them. On Windows `classified.localPossible` was false for both, so
    // the disagreement never surfaced — the suites that encode it passed against
    // the wrong branch. It surfaced on POSIX CI, where both reach the read.
    if (this.#isRemoteMenuPath(path, runtime)) return true
    const classified = classifyDirectory(path, this.#platform, this)
    if (classified.kind !== 'remote') return false
    // `localPossible` is a statement about *spelling*, not about this machine's
    // contents: on POSIX every `/…` is a spelling the local filesystem could hold,
    // so it is true for a remote directory that happens to start at `/`. That made
    // this test useless exactly where the product runs — a path the remote `@` menu
    // offered from outside the mirrored workspace was read as local, the read
    // failed, and the whole prompt was refused with `mirrorLocalPathUnavailable`.
    //
    // The question the caller actually needs answered is whether this machine can
    // *hold* that file, so ask the filesystem instead of the spelling. A local file
    // the user really meant exists and is therefore still forwarded as bytes; a
    // remote-only path does not exist here and travels as text for the host to
    // resolve.
    if (!classified.localPossible) return true
    // Everything this method can still decide is decided. What is left is a path
    // this machine *could* spell, that no menu produced, and that nothing here
    // records as the host's — so the honest answer is "local", and the caller
    // turns an unreadable local path into a refusal naming it.
    //
    // The rule this replaces ended with `(await #readLocalFile(path)) === undefined`:
    // "unreadable here, therefore the host's". That is the opposite inference, and
    // it made a mistyped path silently forward as text on POSIX — the bug CI
    // reported as `nothing may be delivered as a dead path`. It also inferred a
    // host from a path, which `mirror/path-owner.ts` forbids;
    // provenance is the only fact that can name one, and it was checked above.
    return false
  }

  /**
   * Read one local file selected by an `@` reference.
   *
   * `stat` decides, not the text: an `@`-prefixed absolute path is a *candidate*
   * and only the filesystem can say whether it names a readable file. A miss, a
   * directory, or an oversized file each answer distinctly so the caller can
   * report the right cause. Both reads go through {@link MirrorLocalFiles}, which
   * is this machine's filesystem unless a test injected another view.
   *
   * @param path - absolute path as written in the prompt.
   * @returns the bytes plus a display name, a directory marker, or undefined.
   */
  async #readLocalFile(
    path: string,
  ): Promise<{ kind: 'file'; data: Buffer; name: string } | { kind: 'directory' } | undefined> {
    let info: MirrorLocalFileInfo
    try {
      info = await this.#localFiles.stat(path)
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
    const data = await this.#localFiles.readFile(path)
    return { kind: 'file', data, name: basename(path) }
  }

  /** Route cancellation to the remote session only after the remote accepts it. */
  cancel(runtime: MirrorRuntime): void {
    if (this.#detached(runtime)) return
    if (runtime.record.parentSessionId !== undefined) {
      void this.#interruptSubagentMirror(runtime).catch(error => {
        runtime.lastError = error instanceof Error ? error.message : String(error)
        this.#log.warn('dsh-waypoint: subagent interrupt failed: %s', runtime.lastError)
        this.#queueNotice({
          kind: 'mirrorPromptFailed',
          localSessionId: runtime.record.localSessionId,
          ui: error instanceof LocalError && error.ui !== undefined
            ? error.ui
            : { key: 'error.mirrorSubagentInterruptFailed' },
        })
      })
      return
    }
    void this.#hosts.cancelSession(runtime.record.hostId, runtime.record.remoteSessionId).then(() => {
      // Drop the entries the cancel just invalidated. They are the prompts the
      // remote may or may not have accepted; keeping them would let one of them
      // pair with the next message another client sends.
      // Marked before the array is cleared: the sender needs to know its own
      // entry was cancelled rather than consumed by a remote echo.
      for (const pending of runtime.pendingUsers) pending.cancelled = true
      runtime.pendingUsers.length = 0
      // Nothing is written, and nothing is stopped. The turn belongs to the
      // remote: its own `turn/end` arrives through the replay and is what stops
      // the local Agent, so a cancel cannot leave a local log that says "this
      // turn ended" while the remote's says otherwise — that divergence is the
      // whole reason nothing is appended here. `awaitingTurn` is
      // deliberately left alone: it names the turn the forwarded prompt is
      // waiting for, and an end for an *older* turn arriving after the cancel
      // must not be read as that turn's end.
      //
      // One poll is scheduled so the end arrives promptly even when no stream is
      // live: a cold Session is only reachable by polling, and the user who just
      // pressed Stop is the one waiting for the UI to agree with the host.
      this.#schedule(runtime)
    }).catch(error => {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#log.warn('dsh-waypoint: remote cancel failed: %s', runtime.lastError)
      // Keep the local Agent running so the UI can offer Stop again.
      this.#setRunning(runtime, true)
    })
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
    const host = this.#roster.list().find(item => item.id === hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const record = Object.values(this.#workspaceRows).find(workspace => {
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
    const options = await this.#blankSelection(host.id)
    const { session } = await this.#createSession(localId as SessionId, {
      cwd: record.anchor,
      ...preset === undefined ? {} : { agentPreset: preset },
    })
    await this.#attach(workspace, session.id)
    try {
      await this.#sessions.flush(session)
    } catch (error) {
      this.#log.debug('dsh-waypoint: blank session flush failed: %s', String(error))
    }
    const pending = {
      hostId: host.id,
      localSessionId: localId,
      localWorkspaceId,
      remoteWorkspaceId,
      remoteRoot: record.remoteRoot ?? record.anchor,
      anchor: record.anchor,
      workspace,
      session,
      selection: options,
    } as PendingBlankSession
    const agent = new LazyRemoteMirrorAgent(this, pending, this.#ctx, options)
    pending.agent = agent
    try {
      const detach = this.#agents.enter(agent as never)
      this.#registrations.set(localId, async () => { detach() })
      this.#pendingBlanks.set(localId, pending)
      await this.#saveCritical()
      return { localSessionId: localId }
    } catch (error) {
      const dispose = this.#registrations.get(localId)
      this.#registrations.delete(localId)
      this.#pendingBlanks.delete(localId)
      if (dispose !== undefined) {
        try {
          await dispose()
        } catch (disposeError) {
          this.#log.debug('dsh-waypoint: blank rollback detach failed: %s', String(disposeError))
        }
      }
      try {
        await workspace.detachSession(session.id)
      } catch (detachError) {
        this.#log.debug('dsh-waypoint: blank rollback workspace detach failed: %s', String(detachError))
      }
      await this.#deleteShadow(localId)
      throw error
    }
  }

  /** Resolve the mirrored workspace containing a native draft Session. */
  #mirroredWorkspaceFor(session: Session): WorkspaceRecord | undefined {
    const cwd = session.header.cwd
    if (typeof cwd !== 'string') return undefined
    // The anchor lookup is the one classification (see `anchor-path.ts`); the
    // record is then found by the canonical anchor it answered with, so this
    // cannot drift from what the adapters match.
    const owner = this.remoteFileContext(cwd)
    if (owner === undefined) return undefined
    return Object.values(this.#workspaceRows).find(record =>
      record.hostId === owner.hostId
      && record.remoteWorkspaceId !== null
      && record.localWorkspaceId !== undefined
      && !this.#workspaceRemoved(record)
      && canonicalPath(record.anchor) === owner.anchor)
  }

  /** Rename a native mirrored-workspace draft by materializing its remote first. */
  renameNativeDraftFor(localSessionId: string, title: string): Promise<{ title: string; seq: number }> | undefined {
    const live = this.#sessions.get(localSessionId as SessionId)
    if (live === undefined) return undefined
    if (live.header.parentSession !== undefined) return undefined
    // Only an unsent native draft in a mirrored workspace belongs here. A titled
    // mirror or a plugin draft is already in `mirrorFor`; an ordinary local
    // Session outside the mirrored anchors goes straight back to DSH's method.
    if (this.mirrorFor(localSessionId) !== undefined) return undefined
    if (this.#nativeDrafts.has(localSessionId) === false) {
      if (this.#renamedNativeDrafts.has(live)) {
        return Promise.reject(new Error('this native draft has moved to its remote mirror; rename the mirrored Session instead'))
      }
      const events = live.snapshotEvents() as unknown as Array<{ type?: unknown }>
      if (events.some(event => event.type === 'turn/start')) return undefined
      if (this.#promotions.has(localSessionId) === false && this.#mirroredWorkspaceFor(live) === undefined) {
        return undefined
      }
    }
    return this.#renameNativeDraft(live, title)
  }

  #nativePromotion(agent: { id: SessionId; session: Session }, target: WorkspaceRecord): PromotionState {
    if (target.remoteWorkspaceId === null || target.localWorkspaceId === undefined) throw new Error('mirrored workspace is unavailable')
    const key = String(agent.id)
    let promotion = this.#promotions.get(key)
    if (promotion === undefined) {
      promotion = { hostId: target.hostId, remoteWorkspaceId: target.remoteWorkspaceId, sentMessageIds: new Set(), localDraftId: key }
      this.#promotions.set(key, promotion)
    } else if (promotion.hostId !== target.hostId || promotion.remoteWorkspaceId !== target.remoteWorkspaceId) {
      throw new Error('remote promotion target changed')
    }
    this.#nativeDrafts.add(key)
    if (isAbandonedPromotion(promotion)) throw blankAbandonedError()
    return promotion
  }

  /**
   * Create the remote Session once and mount its one mirror for a native draft.
   * Renaming and a first prompt await the same operation; a failed mount keeps
   * the known remote id so a retry adopts it instead of creating another.
   */
  async #prepareNativeDraft(
    agent: { id: SessionId; session: Session },
    target: WorkspaceRecord,
    promotion: PromotionState,
  ): Promise<void> {
    for (;;) {
      if (promotion.mirrorLocalId !== undefined) return
      if (promotion.preparing !== undefined) {
        await promotion.preparing
        continue
      }
      const operation = this.#prepareNativeOnce(agent, target, promotion)
      promotion.preparing = operation
      try {
        await operation
      } finally {
        if (promotion.preparing === operation) delete promotion.preparing
      }
      return
    }
  }

  async #prepareNativeOnce(
    agent: { id: SessionId; session: Session },
    target: WorkspaceRecord,
    promotion: PromotionState,
  ): Promise<void> {
    if (target.remoteWorkspaceId === null || target.localWorkspaceId === undefined) throw new Error('mirrored workspace is unavailable')
    if (isAbandonedPromotion(promotion)) throw blankAbandonedError()
    const host = this.#hosts.list().find(item => item.id === target.hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const workspace = this.#workspaceRegistry.get(target.localWorkspaceId as WorkspaceId)
    if (workspace === undefined) throw new Error('mirrored workspace is not attached')
    if (promotion.remoteSessionId === undefined) {
      await this.#checkDraftCapabilities(target.hostId, String(agent.id), undefined, promotion)
      const preset = this.#agentPresetFor(agent.session)
      const created = await this.#hosts.createSession(target.hostId, {
        workspaceId: target.remoteWorkspaceId,
        ...preset === undefined ? {} : { agentPreset: preset },
      })
      if (preset !== undefined && created.agentPreset !== preset) {
        throw new Error(`remote agent selected preset ${created.agentPreset ?? 'unknown'}, expected ${preset}`)
      }
      promotion.remoteSessionId = created.sessionId
      if (isAbandonedPromotion(promotion)) await this.#stopAbandonedPromotion(promotion)
    }
    const remoteSessionId = promotion.remoteSessionId
    const summary: RemoteSessionSummary = {
      sessionId: remoteSessionId,
      workspaceId: target.remoteWorkspaceId,
      cwd: target.remoteRoot ?? target.anchor,
      createdAt: this.#clock.stamp(),
      live: true,
      eventCount: 0,
    }
    const record = await this.#ensureMirror(host, summary, { workspace, anchor: target.anchor })
    if (record === undefined) throw new Error('could not create the remote mirror')
    promotion.mirrorLocalId = record.localSessionId
    if (isAbandonedPromotion(promotion)) await this.#stopAbandonedPromotion(promotion)
    if (this.#runtimes.get(record.localSessionId) === undefined) throw new Error('remote mirror Agent is unavailable')
  }

  /** Refuse before createSession what the host would be unable to apply afterwards. */
  async #checkDraftCapabilities(
    hostId: string,
    localSessionId: string,
    pending?: PendingBlankSession,
    promotion?: PromotionState,
  ): Promise<void> {
    if (!this.#roster.supportsAgent(hostId, 'session.create')) {
      throw outdatedAgent('session create', hostId, localSessionId)
    }
    if (!this.#roster.supportsAgent(hostId, 'session.rename')
      && (pending?.renameIntent === true || promotion?.renaming === true)) {
      throw outdatedAgent('session rename', hostId, localSessionId)
    }
    if (pending?.permissionPreset !== undefined && !this.#roster.supportsAgent(hostId, 'session.command')) {
      throw outdatedAgent('permission preset', hostId, localSessionId)
    }
    if (pending?.approvalPolicy !== undefined && !this.#roster.supportsAgent(hostId, 'session.approval')) {
      throw outdatedAgent('approval policy', hostId, localSessionId)
    }
  }

  /** Promote the first prompt of a native local draft into a fresh remote mirror. */
  async #promoteNativeDraft(
    agent: { id: SessionId; session: Session },
    messages: readonly unknown[],
    target: WorkspaceRecord,
  ): Promise<void> {
    const promotionKey = String(agent.id)
    const promotion = this.#nativePromotion(agent, target)
    promotion.promptClaimed = true
    await this.#prepareNativeDraft(agent, target, promotion)
    const rename = promotion.renamingDone
    if (rename !== undefined) {
      // The first prompt is not the rename caller. A refused title must not
      // swallow the user's message; the mounted mirror carries it under the
      // remote's old (or empty) title, and a later rename can retry.
      try { await rename } catch (error) {
        this.#log.warn('dsh-waypoint: draft title did not reach the remote; sending the prompt on the existing mirror: %s', String(error))
      }
    }
    if (isAbandonedPromotion(promotion)) await this.#stopAbandonedPromotion(promotion)
    const remoteSessionId = promotion.remoteSessionId!
    const localSessionId = promotion.mirrorLocalId!
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime === undefined) throw new Error('remote mirror Agent is unavailable')
    if (promotion.handedOver !== true) {
      await this.#applyDraftSelection(target.hostId, remoteSessionId, agent.session, runtime)
      await this.#applyDraftPermission(target.hostId, remoteSessionId, {
        localSessionId,
        permissionPreset: latestPermissionPreset(agent.session),
        approvalPolicy: latestApprovalPolicy(agent.session),
      })
      promotion.handedOver = true
    }
    for (const message of messages) {
      if (isAbandonedPromotion(promotion)) await this.#stopAbandonedPromotion(promotion)
      const id = messageIdentityOf(message)
      if (id !== undefined && promotion.sentMessageIds.has(id)) continue
      await this.#sendPrompt(runtime, message, 'queue')
      if (id !== undefined) promotion.sentMessageIds.add(id)
    }
    if (promotion.finalized === true) {
      // Rename already queued the opening of this mirror and released the
      // original. Keep the one archive, not a second call from this retry path.
      this.#promotions.delete(promotionKey)
      this.#nativeDrafts.delete(promotionKey)
      return
    }
    this.#promotions.delete(promotionKey)
    this.#nativeDrafts.delete(promotionKey)
    this.#queueOpenSession(localSessionId, promotionKey)
    setTimeout(() => { void this.#archivePromotedNative(agent.id) }, 0)
  }

  async #archivePromotedNative(agentId: SessionId): Promise<void> {
    try {
      await this.#workspaceRegistry.archiveSession(agentId, { stopActivity: true })
    } catch (error) {
      this.#log.debug('dsh-waypoint: native draft archive after promotion failed: %s', String(error))
      return
    }
    // DSH may announce native disposal asynchronously (or not at all in a double).
    // Release the completed promotion once the original native Session is actually
    // archived, so an in-flight pre-step can keep reusing the one mirror.
    this.#nativeDrafts.delete(String(agentId))
    // Keep the finalized promotion until disposal: an already-running native
    // Agent still enters pre-step while its archive settles. That path reuses
    // this mirror; only the original's disposal or plugin shutdown removes it.
  }

  /** Remove a native draft's temporary promotion after it was materialized and named. */
  #retireRenamedNative(key: string, promotion: PromotionState): void {
    if (this.#promotions.get(key) !== promotion) return
    const original = this.#sessions.get(key as SessionId)
    if (original !== undefined) this.#renamedNativeDrafts.add(original)
    // Keep the promotion marker until the native Agent is retired. An archived
    // local Session is still in the process briefly; its old Agent's pre-step
    // must reuse the existing mirror, not turn into a second createSession.
    promotion.finalized = true
    promotion.handedOver = true
    this.#queueOpenSession(promotion.mirrorLocalId!, key)
    void this.#archivePromotedNative(key as SessionId)
  }

  /** Rename a native mirrored-workspace draft by materializing its remote first. */
  async #renameNativeDraft(session: Session, title: string): Promise<{ title: string; seq: number }> {
    const target = this.#mirroredWorkspaceFor(session)
    if (target === undefined) throw new Error('this Session is not a native mirrored-workspace draft')
    const key = String(session.id)
    const hostId = this.#requireConnectedHost(key, target.hostId)
    if (!this.#roster.supportsAgent(hostId, 'session.rename')) throw outdatedAgent('session rename', hostId, key)
    const agent = { id: session.id, session }
    const promotion = this.#nativePromotion(agent, target)
    if (promotion.renamingDone !== undefined) {
      return await promotion.renamingDone
    }
    if (promotion.finalized === true) {
      return await this.#renameKnownRemote(hostId, promotion.mirrorLocalId!, promotion.remoteSessionId!, title)
    }
    promotion.renaming = true
    let operation: Promise<{ title: string; seq: number }>
    operation = (async () => {
      await this.#prepareNativeDraft(agent, target, promotion)
      if (isAbandonedPromotion(promotion)) await this.#stopAbandonedPromotion(promotion)
      const mirrorId = promotion.mirrorLocalId!
      const remoteSessionId = promotion.remoteSessionId!
      const accepted = await this.#renameKnownRemote(hostId, mirrorId, remoteSessionId, title)
      promotion.acceptedTitle = accepted.title
      promotion.renamed = true
      return accepted
    })()
    promotion.renamingDone = operation
    let accepted: { title: string; seq: number }
    try {
      accepted = await operation
    } finally {
      promotion.renaming = false
      if (promotion.renamingDone === operation) delete promotion.renamingDone
    }
    if (!promotion.promptClaimed && !isAbandonedPromotion(promotion) && this.#promotions.get(key) === promotion) {
      // No first prompt is waiting on the old native Agent. Opening the accepted
      // mirror and releasing the original makes the next prompt go straight to
      // that same remote Session, never through a second materialization.
      this.#retireRenamedNative(key, promotion)
    }
    return accepted
  }

  /** Materialize the remote Session behind one blank local Session. */
  async materializeBlank(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    for (;;) {
      const rename = pending.renaming
      if (rename !== undefined) {
        // Wait for an in-flight title before a follow-up caller (a prompt or
        // Forge) gets the delegate. A refused title does not fail the draft:
        // the mounted mirror still serves the caller under the remote's name.
        try {
          await rename
        } catch {
          // The refusal is reported to the rename caller; the draft stays usable.
        }
      }
      if (pending.delegate !== undefined) return pending.delegate
      const delegate = await this.#materializeBlankOperation(pending)
      // The single-flight adopted this delegate even when Forge opened the
      // draft first. A rename that joined during the mount is awaited before
      // returning, so a prompt cannot overtake its title. A failed mount lets
      // the next caller retry the same known remote identity.
      pending.delegate = delegate
      if (pending.renaming === undefined) return delegate
    }
  }

  /** Start or join the one materialization; all callers adopt the settled delegate. */
  #materializeBlankOperation(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    if (pending.materializing !== undefined) return pending.materializing
    const operation = this.#materializeBlankOnce(pending).then((delegate) => {
      pending.delegate = delegate
      return delegate
    })
    pending.materializing = operation
    void operation.finally(() => {
      if (pending.materializing === operation) delete pending.materializing
    }).catch(() => {})
    return operation
  }

  /** One remote rename of an unstarted draft; the first prompt awaits this same promise. */
  #renameUnstartedBlank(pending: PendingBlankSession, title: string): Promise<{ title: string; seq: number }> {
    if (pending.renaming !== undefined) return pending.renaming
    pending.renameIntent = true
    const operation = (async () => {
      const delegate = await this.#materializeBlankOperation(pending)
      pending.delegate = delegate as RemoteMirrorAgent
      pending.agent.attachDelegate(delegate as RemoteMirrorAgent)
      const accepted = await this.#renameKnownRemote(pending.hostId, pending.localSessionId, pending.remoteSessionId!, title)
      pending.renamed = true
      return accepted
    })()
    pending.renaming = operation
    // A refused rename still lets the first prompt send under the remote's old
    // (or empty) name; a successful one reuses the mounted runtime. Only a
    // failed materialization leaves the draft ready to retry.
    void operation.then(() => {
      if (pending.renaming === operation) delete pending.renaming
    }, () => {
      if (pending.renaming === operation) delete pending.renaming
    })
    return operation
  }

  /**
   * Install the Forge archive receipt sink and return its remover. Called by
   * the plugin's Forge adapter; the mirror never knows the adapter's type.
   */
  setForgeArchiveReceipts(onClear: () => void): () => void {
    return () => {
      this.#forgeArchiveReceipts.clear()
      onClear()
    }
  }

  /** The host and remote Session behind a mirrored Session archived locally. */
  forgeArchiveReceipt(localSessionId: string): { readonly hostId: string; readonly remoteSessionId: string } | undefined {
    return this.#forgeArchiveReceipts.get(localSessionId)
  }

  /** Forget Archive receipts when the owning Forge adapter is disposed or a host disconnects. */
  forgetForgeArchiveReceipts(hostId?: string): void {
    if (hostId === undefined) {
      this.#forgeArchiveReceipts.clear()
      return
    }
    for (const [localId, receipt] of this.#forgeArchiveReceipts) {
      if (receipt.hostId === hostId) this.#forgeArchiveReceipts.delete(localId)
    }
  }

  /**
   * Resolve the owning remote Session for an allowed Forge call. A draft enters
   * the existing first-prompt materialization single-flight; the remote id is
   * read again after that shared operation settles, never cached.
   */
  async remoteSessionForForgePanel(localSessionId: string): Promise<string> {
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

  /** Archive a remote Session that only an abandoned draft ever created. */
  async #archiveAbandonedBlank(pending: PendingBlankSession): Promise<void> {
    const remoteSessionId = pending.remoteSessionId
    if (remoteSessionId !== undefined && remoteSessionId !== '') {
      await this.#archiveRemoteSession(pending.hostId, remoteSessionId)
    }
    await this.#deleteShadow(pending.localSessionId)
  }

  async #materializeBlankOnce(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    // The draft can be archived (or disposed) during any await below, and the
    // entry that carried it is gone from `#pendingBlanks` once that happens. The
    // marker travels on this object, so each step re-checks it rather than
    // trusting the map.
    if (isAbandonedBlank(pending)) throw blankAbandonedError()
    const host = this.#hosts.list().find(item => item.id === pending.hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    if (pending.remoteSessionId === undefined) {
      await this.#checkDraftCapabilities(pending.hostId, pending.localSessionId, pending)
    }
    // The same pre-flight, for the two permission choices a draft can hold. Each
    // is handed over through the route that owns it: a preset as the
    // `/permission <preset>` command, a policy through the approval route. An
    // agent missing either cannot apply the choice, and refusing here rather than
    // after `createSession` is what keeps the failure from leaving a live remote
    // Session the sidebar can never show — the protocol has no delete-session
    // route, and the user's first prompt would then have to be refused on top of
    // it.
    if (pending.remoteSessionId === undefined
      && pending.permissionPreset !== undefined
      && !this.#roster.supportsAgent(pending.hostId, 'session.command')) {
      throw outdatedAgent('permission preset', pending.hostId, pending.localSessionId)
    }
    if (pending.remoteSessionId === undefined
      && pending.approvalPolicy !== undefined
      && !this.#roster.supportsAgent(pending.hostId, 'session.approval')) {
      throw outdatedAgent('approval policy', pending.hostId, pending.localSessionId)
    }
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
    if (this.#sessionRows[ref] === undefined) {
      this.#sessionRows[ref] = {
        hostId: pending.hostId,
        remoteSessionId,
        localSessionId: pending.localSessionId,
        anchor: pending.anchor,
        lastSeq: 0,
        localSeqAtLastSeq: 0,
        updatedAt: this.#clock.stamp(),
      }
    }
    const summary: RemoteSessionSummary = {
      sessionId: remoteSessionId,
      workspaceId: pending.remoteWorkspaceId,
      cwd: pending.remoteRoot,
      createdAt: this.#clock.stamp(),
      live: true,
      eventCount: 0,
    }
    let record
    try {
      record = await this.#ensureMirror(host, summary, {
        workspace: pending.workspace,
        anchor: pending.anchor,
      }, undefined)
      if (record === undefined) throw new Error('could not create the remote mirror')
    } catch (error) {
      if (!this.#runtimes.has(pending.localSessionId) && !this.#registrations.has(pending.localSessionId)) {
        try {
          const detach = this.#agents.enter(pending.agent as never)
          this.#registrations.set(pending.localSessionId, async () => { detach() })
        } catch (restoreError) {
          this.#log.warn('dsh-waypoint: could not restore lazy Agent %s: %s', pending.localSessionId, String(restoreError))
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
    // These two are awaited in order and each is a remote round trip, so the
    // prompt behind this materialization waits for both. A title is deliberately
    // not among them: rename materializes the remote Session first and writes
    // the title there directly; an unnamed draft has no title to hand over.
    // A refusal or mount failure is reported to this caller, while the mounted
    // remote Session (if any) stays adopted for a Forge open or retry.
    try {
      await this.#handOverDraftStep('selection', pending, () =>
        this.#applyDraftSelection(pending.hostId, remoteSessionId, pending.session, runtime, pending.selection))
      await this.#handOverDraftStep('permission', pending, () =>
        this.#applyDraftPermission(pending.hostId, remoteSessionId, pending))
    } catch (error) {
      pending.delegate = runtime.agent as RemoteMirrorAgent
      throw error
    }
    pending.delegate = runtime.agent as RemoteMirrorAgent
    return runtime.agent as RemoteMirrorAgent
  }

  /**
   * Run one step of a draft's hand-over, naming it if it fails.
   *
   * Only the failure is logged. A successful materialization is the common case and
   * must stay quiet, and `reportBlankFailure` already carries the cause — what it
   * could not say is *which* of the three steps raised, and that omission is what
   * let "the first prompt vanished" survive several rounds of investigation.
   *
   * @param step - the hand-over step being attempted.
   * @param pending - the draft being materialized, for the log line.
   * @param run - the step itself.
   */
  async #handOverDraftStep(
    step: string,
    pending: PendingBlankSession,
    run: () => Promise<void>,
  ): Promise<void> {
    try {
      await run()
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: draft %s failed while handing over its %s: %s',
        pending.localSessionId,
        step,
        String(error),
      )
      throw error
    }
  }


  /**
   * Hand a draft's permission preset and approval policy to the remote Session.
   *
   * A draft keeps both off its own log, because that log becomes the mirror's
   * transcript at materialization — a local `permission/preset` or
   * `approval/policy` would replay into that transcript as a fact the host never
   * recorded. The remote Session exists now, so this is the one moment they can
   * still be delivered, and it has to land *before* the first prompt: a turn
   * started under the wrong sandbox mode is a silently different conversation.
   *
   * Preset first, then the policy, each through the forwarded operation the
   * picker itself uses. Awaiting both is deliberate, and a refusal is raised
   * rather than logged: the caller is the prompt that has not been sent yet, so
   * failing here costs a retry, while swallowing it costs a turn nobody asked
   * for. A draft that was never given either value forwards nothing.
   *
   * The two ids are checked against the mirror before anything is forwarded: the
   * forwarded operations resolve their target from the Session, so a Session that
   * no longer names this remote Session would address another conversation.
   *
   * @param hostId - host the Session was created on.
   * @param remoteSessionId - the Session that now exists remotely.
   * @param handoff - the choices and the local Session that now mirrors it.
   */
  async #applyDraftPermission(
    hostId: string,
    remoteSessionId: string,
    handoff: DraftPermissionHandoff,
  ): Promise<void> {
    const { localSessionId, permissionPreset, approvalPolicy } = handoff
    if (permissionPreset === undefined && approvalPolicy === undefined) return
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.hostId !== hostId || target.remoteSessionId !== remoteSessionId) {
      throw new Error(`the draft no longer addresses remote Session ${remoteSessionId}`)
    }
    if (permissionPreset !== undefined) {
      await this.setPermissionPresetOnHost(localSessionId, permissionPreset)
    }
    if (approvalPolicy !== undefined) {
      await this.forwardApprovalPolicy(localSessionId, approvalPolicy)
    }
  }

  /**
   * Hand a draft's model pick to the remote Session it just materialized.
   *
   * A draft keeps its pick on the draft record rather than in its own log, since
   * there is no remote Session to address yet — and because that log becomes the
   * mirror's transcript, a local `model/selection` would replay into it as a fact
   * the host never recorded. The remote Session exists now and its first prompt is
   * about to be forwarded, so this is the one moment the choice can still be
   * delivered — and it has to land *before* that prompt, or the turn the prompt
   * starts runs under whatever model the host had.
   *
   * Awaiting it is deliberate. The prompt is what the user is waiting for, and a
   * selection that arrives after it is a silently different turn; a refusal is
   * therefore raised to the sender rather than swallowed, which is when a prompt
   * fails with "this model is not available" instead of running on another one.
   *
   * Materialization may also route through `#promoteNativeDraft`, whose Session is
   * an ordinary local one whose log really does hold the pick; there the runtime's
   * in-flight entry is already set, and this method's own dedup keeps it to one
   * forward. That log is archived rather than reused, so its nodes never become
   * mirror facts.
   *
   * @param hostId - host the Session was created on.
   * @param remoteSessionId - the Session that now exists remotely.
   * @param session - the local draft.
   * @param runtime - the mounted mirror.
   * @param pending - the draft record holding the pick, when the Session had one.
   */
  async #applyDraftSelection(
    hostId: string,
    remoteSessionId: string,
    session: Session,
    runtime: MirrorRuntime,
    stored?: MirrorModelSelection,
    pending?: PendingBlankSession,
  ): Promise<void> {
    // Two answers to "which route does this draft run under", and only one of them
    // is safe here. A pick the user made on the draft must win; failing that, the
    // route creation resolved — which consults the *host's* catalog — must win over
    // re-deriving one locally. `selectionForBlank` falls back to this deployment's
    // default, and on a host whose only credential is a route this profile never
    // names, that fallback sent `deepseek-official` somewhere it has never been
    // served: `selectModel` never answered, materialization never returned, and the
    // first prompt was swallowed with no error on either side.
    const selection = this.selectionForBlank(session, pending) ?? stored
    if (selection === undefined) return
    const inFlight = runtime.pendingSelection
    if (inFlight !== undefined && inFlight.provider === selection.provider
      && inFlight.model === selection.model && inFlight.reasoningEffort === selection.reasoningEffort) {
      // Already forwarded (and still unconfirmed) for this exact choice.
      return
    }
    await this.#forwardSelection(hostId, remoteSessionId, selection, runtime)
  }

  /** Read the blank Session's selected Agent preset, falling back to its header. */
  #agentPresetFor(session: Session): string | undefined {
    const selected = agentPresetState(this.#projections, session)
    if (selected !== undefined) return selected
    const header = session.header as { agentPreset?: unknown }
    return typeof header.agentPreset === 'string' && header.agentPreset !== '' ? header.agentPreset : undefined
  }

  #defaultAgentPreset(): string | undefined {
    return this.#agentPresets?.defaultId
  }

  /** Log a lazy materialization failure without turning the blank Session into a local run. */
  reportBlankFailure(agent: LazyRemoteMirrorAgent, error: unknown): void {
    this.#log.warn('dsh-waypoint: could not start remote Session for %s: %s', agent.id, String(error))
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
      this.#events.emit('agent/error', {
        agent,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    } catch (emitError) {
      this.#log.warn('dsh-waypoint: blank Session error notification failed: %s', String(emitError))
    }
  }

  /**
   * The model selection a blank Agent should show before the mirror exists.
   *
   * Read order, and each rung is a different fact:
   *
   * 1. the pick the draft record holds — the user chose it here and it has not
   *    been sent anywhere yet;
   * 2. the `modelSelection` projection, then the newest replayed
   *    `model/selection` node, which is what a *reused* draft carries: a Session
   *    materialized once before holds the host's own events, and those are read
   *    from the log rather than from a record that no longer exists;
   * 3. the deployment default, which is the last resort.
   *
   * Nothing appends `model/selection` locally any more, so rung 2 exists only for
   * the reuse path.
   *
   * `pending` is a parameter because the caller that has already left
   * `#pendingBlanks` — `#applyDraftSelection` runs after the entry is removed —
   * still holds the record by reference. A caller that only has the Session gets
   * the same answer while the entry is there.
   *
   * @param session - the Session whose choice is wanted.
   * @param pending - the draft record, when the caller already holds it.
   * @returns the selection, or undefined when nothing names one.
   */
  selectionForBlank(session: Session, pending?: PendingBlankSession): MirrorModelSelection | undefined {
    const record = pending ?? this.#pendingBlanks.get(String(session.id))
    if (record?.selection !== undefined) return { ...record.selection }
    const state = modelSelectionState(this.#projections, session)
    return toMirrorSelection(state?.pending)
      ?? toMirrorSelection(state?.lastUsed)
      ?? latestSelection(session)
  }

  /**
   * Record a model pick made on a draft, without writing its log.
   *
   * The blank Session's log becomes the mirror's transcript at materialization
   * (`#materializeBlankOnce` reuses that Session), so a `model/selection` appended
   * here would replay into the mirror as a fact the host never recorded — and
   * `#transcriptBeyondRecord` would then read it as remote content past the
   * record. The choice lives on the draft record instead and is handed to the
   * host by {@link #applyDraftSelection}.
   *
   * @param localSessionId - the draft whose model changes.
   * @param selection - exact provider, model and optional reasoning effort.
   * @returns whether a draft record was there to record it on.
   */
  selectForBlank(localSessionId: string, selection: MirrorModelSelection): boolean {
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) return false
    pending.selection = {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    }
    return true
  }

  /**
   * Resolve the mirror record for a local Session id.
   *
   * The Settings page needs this to tell a mirrored Session (which has a remote
   * host behind it) from an ordinary local one before offering remote models.
   */
  mirrorFor(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined {
    const record = Object.values(this.#sessionRows)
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
   * Whether local title writers must leave this exact Session to its remote.
   *
   * A mounted mirror is a live Session in a session row or runtime. A native
   * draft of a mirrored workspace is identified by its own canonical anchor;
   * an ordinary local draft elsewhere is not protected. The mirror-owned
   * drafts' local writes are also refused at append, so an ownership query
   * cannot accidentally turn a native draft into a local-title consumer.
   */
  titleOwnedSession(session: Session): boolean {
    const id = String(session.id)
    if ([...this.#runtimes.values()].some(item => item.session === session)) return true
    if ([...this.#pendingBlanks.values()].some(pending => pending.session === session)) return true
    // Holding the live object in the store is not enough: a stale id can also be
    // in a mirror row that was not mounted in this process, and the row's proven
    // remote relationship is what makes that row's live Session mirror-owned.
    if (Object.values(this.#sessionRows).some(record => record.localSessionId === id)) return true
    if (this.#nativeDraftSession(session) === true) return true
    return false
  }

  /** Only a native draft under a live exact object is mirror-owned by anchor. */
  titleOwnedNativeDraft(session: Session): boolean {
    if (this.#renamedNativeDrafts.has(session)) return false
    if (this.mirrorFor(String(session.id)) !== undefined) return false
    if (session.header.parentSession !== undefined) return false
    const events = session.snapshotEvents() as unknown as Array<{ type?: unknown }>
    if (events.some(event => event.type === 'turn/start')) return false
    if (this.#promotions.get(String(session.id))?.finalized === true
      || this.#nativeDraftSession(session) === true) return true
    if (this.mirrorFor(String(session.id)) !== undefined) return false
    return this.#mirroredWorkspaceFor(session) !== undefined
  }

  /** Whether the store still holds the exact Session under an id that is being moved. */
  #nativeDraftSession(session: Session): boolean | undefined {
    if (this.#sessions.get(session.id) !== session) return undefined
    const id = String(session.id)
    if (this.#nativeDrafts.has(id) || this.#promotions.has(id)) {
      return this.#promotions.get(id)?.acceptedTitle === undefined
    }
    // A mirrored draft already claimed by rename or first prompt can't begin
    // title generation. Before a claim, the native draft is unowned only when
    // its canonical cwd is outside every live mirrored workspace.
    return this.#mirroredWorkspaceFor(session) !== undefined
  }

  /**
   * The id-only title-service hook. It can only protect when a live Session or
   * a known draft/promotion/remote association proves ownership; an unknown id
   * is left to the stock title service unchanged.
   */
  titleOwnedSessionId(localSessionId: string): boolean {
    if (this.mirrorFor(localSessionId) !== undefined || this.#nativeDrafts.has(localSessionId)) return true
    const live = this.#sessions.get(localSessionId as SessionId)
    return live !== undefined && this.titleOwnedNativeDraft(live)
  }

  /**
   * Whether this Host mirrors a Session, answered synchronously.
   *
   * The goal adapter decides *per call* between the stock synchronous method (a
   * Session that lives here) and a forwarded promise (one that does not), and it
   * has to answer before it produces a value: an `await` here would already have
   * turned the call asynchronous, which is the shape that crashed the Host.
   */
  isMirrored(localSessionId: string): boolean {
    return this.mirrorFor(localSessionId) !== undefined
  }

  /**
   * Run one slash command against the Session that owns it.
   *
   * This and the mirror's own `/` bridge ask the same question first: which
   * remote Session answers, and how to address it. The command has to execute in
   * the process holding the Session log, and for a draft that means materializing
   * the remote Session first — both are {@link catalogAddressFor} plus
   * {@link remoteSessionForCommand}, which is why they are shared rather than
   * restated.
   *
   * @param localSessionId - the mirrored Session the command was typed in.
   * @param line - the complete command line, leading slash included.
   * @param signal - caller cancellation, forwarded to the remote handler.
   * @returns the remote's settled answer.
   */
  async executeCommandOnHost(
    localSessionId: string,
    line: string,
    signal?: AbortSignal,
    attachments?: readonly import('@dsh-waypoint/protocol').RemoteCommandAttachment[],
  ): Promise<RemoteCommandExecuteResult> {
    const address = this.catalogAddressFor(localSessionId)
    if (address === undefined) throw new Error('this Session is not a remote mirror')
    const remoteSessionId = await this.remoteSessionForCommand(localSessionId)
    try {
      return await this.#commandRunner.executeCommand(
        address.hostId,
        remoteSessionId,
        line,
        signal,
        this.#config.mirrorCommandTimeoutMs,
        attachments,
      )
    } catch (error) {
      // The per-call bound limits *waiting*, not running. Reaching it while the
      // host is still working used to surface as a failure and told the user their
      // command had died, while the host's `command/done` was still coming and
      // nothing later corrected that reading. `running` is what the wire has for
      // it, and the notice is where the user hears it.
      if (signal?.aborted === true || !isRequestTimeoutFailure(error)) throw error
      this.#reportCommandStillRunning(localSessionId, line)
      return { kind: 'running' }
    }
  }

  /**
   * Resolve the remote composition a mirrored Session's catalogs answer from.
   *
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
    const record = Object.values(this.#sessionRows)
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
   * Record a model selection for one mirrored Session.
   *
   * The record-only half of {@link installSelection}, and it records nothing in a
   * materialized mirror's log: the host owns that event. For a draft it records
   * the pick on the draft record rather than in the Session log — see
   * {@link selectForBlank} for why the log cannot hold it.
   *
   * @param localSessionId - mirrored Session, draft or materialized.
   * @param selection - exact provider, model and optional reasoning effort.
   */
  setSelection(localSessionId: string, selection: MirrorModelSelection): void {
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime === undefined) {
      // A brand-new mirrored conversation has no runtime yet: the remote Session
      // only comes into existence once the first prompt materializes it, so the
      // pick is kept where materialization can find it and hand it over.
      if (!this.selectForBlank(localSessionId, selection)) {
        throw new Error('this Session is not a remote mirror')
      }
      return
    }
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    // A materialized mirror has no local selection to write. The host records the
    // choice in its own log and the replayed `model/selection` is what this side
    // then holds; appending a copy here would make this log a second writer of a
    // fact it does not own, and a stale local copy would outlive the point where it
    // was true. The in-flight pick is remembered in the runtime instead, which the
    // picker reads until the echo arrives.
    runtime.pendingSelection = { ...selection }
  }

  /**
   * The selection this mirror would report for one local Session.
   *
   * The model the host last recorded, or the pick still in flight — never a
   * prompt field. Exposed for tests and diagnostics, and deliberately separate
   * from the Agent façade: a mirror's Agent reports no local route at all (see
   * `RemoteMirrorAgent.model`), so the Agent cannot be used to observe what a
   * mirror chose.
   * @param localSessionId - local mirror Session.
   * @returns the selection the host has or will have, or undefined when none applies.
   */
  /** Whether the newest pick for this mounted child is uncertain, not a usable model claim. */
  selectionUnconfirmed(localSessionId: string): boolean {
    return this.#runtimes.get(localSessionId)?.selectionUnconfirmed === true
  }

  /** The reported model for a Session; undefined while the newest pick is unconfirmed. */
  forwardedSelection(localSessionId: string): MirrorModelSelection | undefined {
    if (this.selectionUnconfirmed(localSessionId)) return undefined
    const runtime = this.#runtimes.get(localSessionId)
    return runtime === undefined ? undefined : this.selectionFor(runtime)
  }

  /**
   * The model one mirror reports and shows as chosen.
   *
   * Read from the host's own record first, then this side's last replay, then the
   * Agent's options — which is what a re-attached draft Session already holds. An
   * in-flight pick wins over all three: the user just chose it, and until the echo
   * lands the newest recorded value is the one it replaced.
   *
   * The last rung exists only for a reused draft whose `model/selection` is in its
   * own log; it is not a fallback for a materialized mirror, whose authoritative
   * answer is the replayed event. A caller deciding whether the host is already
   * on a selection must pass `fallbackToOptions = false`: the Agent's options are
   * this profile's guess when the remote log has never named a model.
   *
   * @param runtime - the mirror whose choice to read.
   * @param fallbackToOptions - whether the Agent's options may answer.
   * @returns the selection, or undefined when nothing names one.
   */
  selectionFor(runtime: MirrorRuntime, fallbackToOptions = true): MirrorModelSelection | undefined {
    if (runtime.pendingSelection !== undefined) return { ...runtime.pendingSelection }
    if (runtime.selectionUnconfirmed === true) return undefined
    const state = modelSelectionState(this.#projections, runtime.session)
    return toMirrorSelection(state?.pending)
      ?? toMirrorSelection(state?.lastUsed)
      ?? latestSelection(runtime.session)
      ?? (fallbackToOptions ? toMirrorSelection(runtime.agent.options) : undefined)
  }

  /**
   * Reconcile one host's catalog into local mirrors.
   *
   * Every top-level Session is mirrored. One the host attributes to a registered
   * workspace attaches to that workspace's local row; one the host leaves outside
   * every workspace enters the host's ungrouped home and appears under DSH's
   * Ungrouped bucket. Nothing is inferred from `cwd`: the host's own `workspaceId`
   * is the fact for attribution, and only an unattributed Session uses `cwd` to
   * pick its ungrouped home.
   * @param host - connected host to reconcile.
   * @param stats - optional collector for a manual pass's "what was skipped".
   */
  /**
   * Attach the per-host approval and question streams once.
   *
   * Both bridges only receive a frame from a stream they have opened. The catalog
   * pass attached them as a side effect, which left a profile with mirroring off
   * with no stream at all — and a draft created in a mirrored workspace lives
   * there too, so its remote approval had no local card. Mounting a mirror opens
   * them for that host, and `ensureStream` is idempotent.
   * @param host - connected host whose streams should be open.
   */
  #ensureHostStreams(host: HostView): void {
    this.#approvals.ensureStream(host)
    this.#questions.ensureStream(host)
    this.#goalActivation.ensureStream(host)
  }

  async #syncHost(host: HostView): Promise<void> {
    // `#maybeRetire`, not the predicate: this pass is already walking the catalog
    // and is the place a removal should be persisted from. `#workspaceRemoved` is
    // read all over the read-only surface (Settings, the sidebar, routing), and a
    // side effect there put archive RPCs inside a Settings poll.
    for (const record of Object.values(this.#workspaceRows)) {
      if (record.hostId === host.id) this.#maybeRetire(record)
    }
    this.#ensureHostStreams(host)
    await this.#reconcileTestHidden(host)
    const workspaces = await this.#hosts.workspaces(host.id)
    const remoteWorkspaceIds = new Set(workspaces.map(workspace => workspace.workspaceId))
    // A remote registration that no longer exists is a remote fact, not a local
    // removal decision: forget its binding and delete its shadows. A local
    // tombstone survives only while the remote workspace is still there, so a
    // directory re-registered on the host is mirrored again automatically unless
    // the user removed the local row.
    for (const [ref, record] of Object.entries(this.#workspaceRows)) {
      if (record.hostId !== host.id || record.kind !== 'workspace') continue
      if (remoteWorkspaceIds.has(record.remoteWorkspaceId)) continue
      // A local tombstone is the user's own removal decision, matched by id and
      // directory: it survives a remote re-registration until Restore mirror (or
      // an explicit re-add) clears it.
      if (record.removed === true) continue
      await this.#forgetWorkspaceMirror(record)
      delete this.#workspaceRows[ref]
    }
    const byId = new Map<string, { workspace: Workspace; anchor: string }>()
    for (const workspace of workspaces) {
      if (isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) {
        continue
      }
      let local: Workspace | undefined
      try {
        local = await this.#ensureWorkspace(host, workspace)
      } catch (error) {
        // One broken workspace must not end the pass. This loop creating or
        // attaching rows can fail on a single entry (a directory that vanished,
        // a registry write that raced a delete), and letting it escape would stop
        // every later workspace *and* every Session of this host from
        // reconciling — the same trap `#mirrorOne` already guards for Sessions.
        this.#log.warn(
          'dsh-waypoint: could not mirror workspace %s on %s: %s',
          workspace.workspaceId,
          host.id,
          String(error),
        )
        continue
      }
      if (local === undefined) {
        // Removed locally: the row stays gone. Manual sync counts this skip
        // itself before resetting the kept workspaces.
        continue
      }
      byId.set(workspace.workspaceId, { workspace: local, anchor: this.#anchorFor(local) })
    }
    const all = await this.#hosts.sessions(host.id, undefined, true)
    const archivedRemote = new Set(all.archivedSessionIds)
    const subagents = new Set<string>()
    const children: RemoteSessionSummary[] = []
    const failed: string[] = []
    const activeTopLevel = new Set<string>()
    // Classify first, mirror after: the filters are pure bookkeeping, and folding them
    // into the same loop as the work is what forced one Session to finish before the
    // next could start.
    const toMirror: { summary: RemoteSessionSummary, target: MirrorTarget }[] = []
    for (const summary of all.sessions) {
      if (archivedRemote.has(summary.sessionId)) continue
      const placement = mirrorPlacement(summary)
      if (placement.kind === 'subagent') {
        subagents.add(summary.sessionId)
        children.push(summary)
        continue
      }
      if (placement.kind === 'none') {
        if (placement.reason === 'subagent-without-parent') {
          this.#log.warn(
            'dsh-waypoint: remote subagent %s reports no parent Session; it cannot be mirrored and any existing shadow is pruned',
            summary.sessionId,
          )
          children.push(summary)
        }
        continue
      }
      // Only a Session the host attributes to a registered, mirrored workspace is
      // mirrored. `cwd` is never used to infer a workspace, and ungrouped
      // Sessions have no local shadow.
      const target = byId.get(placement.remoteWorkspaceId)
      if (target === undefined) continue
      activeTopLevel.add(summary.sessionId)
      toMirror.push({ summary, target: { workspace: target.workspace, anchor: target.anchor } })
    }
    // Remote archive, remote deletion, ungrouping and a remote workspace that
    // disappeared all have the same local consequence: the shadow has no remote
    // counterpart to project, so it is deleted. A remote unarchive brings the id
    // back into `toMirror`, which seeds a fresh shadow below.
    for (const record of Object.values(this.#sessionRows)) {
      if (record.hostId !== host.id || record.parentSessionId !== undefined) continue
      if (activeTopLevel.has(record.remoteSessionId)) continue
      await this.#deleteShadow(record.localSessionId)
    }
    await forEachConcurrently(toMirror, MIRROR_PASS_CONCURRENCY, async ({ summary, target }) =>
      await this.#mirrorOne(host, summary, target, failed))
    await this.#mirrorSubagentDag(host, children, failed)
    await this.#pruneMirroredSubagents(host.id, subagents)
    if (failed.length > 0) {
      // One line per pass rather than one per retry: the same Session fails again
      // every pass until its remote is fixed, and the first few ids are enough to
      // find it.
      this.#log.warn(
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
   * poison event — rejects it. Letting that escape would reject the whole pass, and
   * since `sync()` only catches per host, every Session listed after it in the same
   * catalog would silently stop reconciling: the mirrors the user was about to open
   * would never get their Agent back. Containing the rejection keeps the rest of the
   * catalog moving and names what was skipped.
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
      this.#log.warn(
        'dsh-waypoint: could not mirror %s on %s: %s',
        summary.sessionId,
        host.id,
        String(error),
      )
    }
  }

  /**
   * Mirror remote subagent children under the local parents that named them.
   *
   * The remote catalog lists children with `origin: 'subagent'` and the parent id
   * they name. Each becomes a local subagent Session under its mirrored parent.
   * Because the catalog can arrive in any order and nests to any depth, every
   * starting summary walks its parent links to the topmost unvisited ancestor and
   * installs from there down. One pass therefore converges the whole DAG without
   * assuming a depth bound. A missing or non-subagent parent stops that chain with
   * a warning; a cycle is reported and its members left unmirrored. Existing
   * records are revisited too, so their stored role and live header are checked.
   *
   * @param host - the host whose catalog these children came from.
   * @param children - summaries classified as subagent children, including
   *   malformed `origin: 'subagent'` summaries that lack a parent.
   * @param failed - collected failures, appended to by `#mirrorOne`.
   */
  async #mirrorSubagentDag(
    host: HostView,
    children: readonly RemoteSessionSummary[],
    failed: string[],
  ): Promise<void> {
    const byId = new Map<string, RemoteSessionSummary>()
    for (const summary of children) byId.set(summary.sessionId, summary)
    const processed = new Set<string>()
    const resolveChain = async (start: RemoteSessionSummary): Promise<void> => {
      const chain: RemoteSessionSummary[] = []
      const seen = new Set<string>()
      let cursor: RemoteSessionSummary | undefined = start
      while (cursor !== undefined) {
        if (processed.has(cursor.sessionId)) break
        const placement = mirrorPlacement(cursor)
        if (placement.kind !== 'subagent') {
          processed.add(cursor.sessionId)
          return
        }
        if (seen.has(cursor.sessionId)) {
          this.#log.warn(
            'dsh-waypoint: subagent catalog reports a parent cycle at %s; its members stay unmirrored unless already mirrored',
            cursor.sessionId,
          )
          for (const node of seen) processed.add(node)
          return
        }
        seen.add(cursor.sessionId)
        chain.push(cursor)
        const parentSummary = byId.get(placement.parentRemoteSessionId)
        if (parentSummary === undefined) {
          // The parent is outside the reported subagent set: it must be a
          // mirrored top-level Session, or it is genuinely missing.
          if (this.#sessionRows[key(host.id, placement.parentRemoteSessionId)] === undefined) {
            this.#log.warn(
            'dsh-waypoint: subagent %s names parent %s, which is not reported as a subagent on %s and has no mirrored parent shadow',
            cursor.sessionId,
            placement.parentRemoteSessionId,
            host.id,
            )
            for (const node of seen) processed.add(node)
          }
          break
        }
        if (mirrorPlacement(parentSummary).kind !== 'subagent') {
          this.#log.warn(
            'dsh-waypoint: subagent %s names parent %s, whose reported summary is not a subagent on %s',
            cursor.sessionId,
            placement.parentRemoteSessionId,
            host.id,
          )
          for (const node of seen) processed.add(node)
          return
        }
        cursor = parentSummary
      }
      // Revalidate or install from the topmost ancestor down, so every child
      // sees its parent's anchor and local id as soon as `#mirrorOne` returns.
      // Existing records are visited too: that is where a stored role or live
      // header that disagrees with the reported identity is repaired.
      for (const node of chain.reverse()) {
        const placement = mirrorPlacement(node)
        if (placement.kind !== 'subagent') continue
        const parent = this.#sessionRows[key(host.id, placement.parentRemoteSessionId)]
        if (parent === undefined) {
          this.#log.warn(
            'dsh-waypoint: subagent %s could not find a local parent shadow for %s after ordering; it stays unmirrored',
            node.sessionId,
            placement.parentRemoteSessionId,
          )
          processed.add(node.sessionId)
          continue
        }
        await this.#mirrorOne(host, node, { anchor: parent.anchor }, failed, parent.localSessionId)
        processed.add(node.sessionId)
      }
    }
    for (const summary of children) {
      await resolveChain(summary)
    }
  }

  /** Remove mirrored children no longer reported, anchored or attached to a parent record. */
  async #pruneMirroredSubagents(
    hostId: string,
    subagents: ReadonlySet<string>,
  ): Promise<void> {
    let changed = false
    for (const record of Object.values(this.#sessionRows)) {
      if (record.hostId !== hostId) continue
      if (record.parentSessionId === undefined) continue
      // A parent that was deleted earlier in this loop also took its descendants
      // with it through `#deleteShadow`; those records no longer exist and must
      // not be visited again.
      if (this.#sessionRows[key(hostId, record.remoteSessionId)]?.localSessionId !== record.localSessionId) continue
      const parent = Object.values(this.#sessionRows).find(candidate =>
        candidate.hostId === hostId
        && candidate.localSessionId === record.parentSessionId)
      if (subagents.has(record.remoteSessionId) && !this.#anchorRemoved(hostId, record.anchor) && parent !== undefined) continue
      if (parent === undefined) {
        this.#log.info(
          'dsh-waypoint: pruning mirrored subagent %s on %s because its local parent record %s is gone',
          record.remoteSessionId,
          hostId,
          String(record.parentSessionId),
        )
      }
      await this.#deleteShadow(record.localSessionId)
      changed = true
    }
    if (changed) await this.#saveCritical()
  }

  /**
   * Apply the test-only manifest to already-mirrored workspaces. Hidden entries
   * archive local Sessions and remove the local workspace row; removing an
   * entry unarchives the Sessions and lets the normal sync rebuild the row.
   */
  async #reconcileTestHidden(host: HostView): Promise<void> {
    let changed = false
    const entries = Object.entries(this.#workspaceRows)
      .filter(([, record]) => record.hostId === host.id && record.kind === 'workspace')
    for (const [ref, record] of entries) {
      const hidden = record.remoteRoot !== undefined
        && isTestHidden(record.remoteRoot, record.remoteWorkspaceId ?? '', this.#testVisibility)
      const tracked = this.#hiddenRows.includes(ref)
      if (hidden) {
        if (record.remoteRoot === undefined || tracked) continue
        await this.#deleteShadowsAtAnchor(host.id, record.anchor)
        try {
          await this.#deleteLocalWorkspace(record)
        } catch (error) {
          this.#log.warn('dsh-waypoint: could not hide test workspace %s: %s', ref, String(error))
        }
        this.#hiddenRows.push(ref)
        changed = true
      } else if (tracked) {
        // Un-hiding only drops the marker: the same pass re-creates the workspace
        // row and seeds its shadows fresh from the remote.
        this.#hiddenRows = this.#hiddenRows.filter(item => item !== ref)
        changed = true
      }
    }
    if (changed) await this.#saveCritical()
  }

  // ==========================================================================
  // 5. Mounting and reconciliation
  //
  // Turning a remote directory and its Sessions into local rows. This is the
  // pass `syncHostNow` drives.
  //
  // Entry points: #ensureWorkspace, #ensureMirror, #ensureMirrorOnce, #mountRuntime
  // ==========================================================================

  async #ensureWorkspace(host: HostView, remote: RemoteWorkspace): Promise<Workspace | undefined> {
    if (this.isWorkspaceRemoved(host.id, remote.workspaceId, remote.path)) return undefined
    const ref = key(host.id, remote.workspaceId)
    const existing = this.#workspaceRows[ref]
    if (existing !== undefined) {
      if (this.#workspaceRemoved(existing)) return undefined
      if (existing.remoteRoot !== remote.path) {
        existing.remoteRoot = remote.path
        await this.#saveCritical()
      }
      // Only a title that changed on the host rewrites the local row.
      if (existing.remoteTitle !== remote.title) {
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
      await this.#saveCritical()
      return workspace
    }
    const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), safe(remote.workspaceId))
    await mkdir(anchor, { recursive: true })
    const title = `${host.label} · ${remote.title}`
    const workspace = await this.#workspaceRegistry.create(anchor, title)
    this.#workspaceRows[ref] = {
      hostId: host.id,
      remoteWorkspaceId: remote.workspaceId,
      kind: 'workspace',
      localWorkspaceId: String(workspace.id),
      anchor,
      remoteRoot: remote.path,
      title,
      remoteTitle: remote.title,
      updatedAt: this.#clock.stamp(),
    }
    if (this.#workspaceRemoved(this.#workspaceRows[ref]!)) return undefined
    await this.#saveCritical()
    return workspace
  }

  /**
   * Best-effort archive of what an abandoned promotion left behind.
   *
   * Two shapes, depending on how far the promotion got: a remote Session created
   * before its local mirror existed, and — when the draft was archived after the
   * mirror mounted — that mirror with it. Both sides go, because the promotion
   * exists for one draft and that draft is gone; the protocol has no route to
   * delete a Session, so the remote half is archived rather than left live.
   * @param promotion - the abandoned promotion.
   */
  async #archiveAbandonedPromotion(promotion: PromotionState): Promise<void> {
    if (promotion.remoteSessionId === undefined) return
    const local = promotion.mirrorLocalId
    if (local !== undefined) await this.#deleteShadow(local)
    await this.#archiveRemoteSession(promotion.hostId, promotion.remoteSessionId)
  }

  /**
   * Clean up a promotion whose draft was archived while it was in flight.
   *
   * Called from the checks after each await in `#promoteNativeDraft`, which must
   * stop there instead of finishing work for a draft nobody can see.
   * @param promotion - the abandoned promotion.
   * @throws the marker error the promotion path reports, always.
   */
  async #stopAbandonedPromotion(promotion: PromotionState): Promise<never> {
    await this.#archiveAbandonedPromotion(promotion)
    throw blankAbandonedError()
  }

  /** Archive one remote Session left behind by a failed materialization. */
  async #archiveRemoteSession(hostId: string, remoteSessionId: string): Promise<void> {
    try {
      await this.#hosts.archiveSession(hostId, remoteSessionId)
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not archive abandoned remote Session %s: %s',
        remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * What this host can do about an archive, as one answer with three cases.
   *
   * Both capability halves are required. Archiving the remote is only safe when the
   * remote can be unarchived again: DSH's `ArchivedSessionGate` rejects every model
   * step of an archived Session, so a remote archived by a plugin that cannot
   * unarchive it would leave the local mirror restored-but-dead. A host missing
   * either capability is `unsupported`, and the caller refuses with the fact named
   * rather than archiving locally only: a row hidden here and live there is the
   * divergence the remote-first order exists to prevent.
   *
   * `not-connected` is deliberately **not** folded into `unsupported`, which is what
   * this used to do by answering a bare boolean. `supportsAgent` reads the runtime's
   * cached health document, and a disconnect clears it, so a host that is merely down
   * looked exactly like an agent that predates the archive pair. Two user-visible
   * consequences came from that confusion, both measured on a real host:
   *
   * - archiving a mirror on a disconnected host was refused with
   *   `error.remoteArchiveUnsupported` ("update the remote agent"), and no notice was
   *   queued — so the row did not move and nothing explained why;
   * - unarchiving one was *forwarded past*: the interposer read "this agent cannot
   *   restore" and unarchived the local Session alone, which is precisely the
   *   restored-but-dead mirror {@link installRemoteSessionArchive} exists to prevent.
   *
   * The distinction is the point: `not-connected` is retryable and the user fixes it
   * by reconnecting, `unsupported` needs a reinstall. Collapsing them again would
   * bring both defects back.
   * @param hostId - host owning the remote Session.
   * @returns `ok` when both halves can be forwarded, `not-connected` when the host
   *   is not connected right now, `unsupported` when its agent cannot archive.
   */
  archiveSupport(hostId: string): ArchiveSupport {
    if (this.#roster.list().find(host => host.id === hostId)?.phase !== 'connected') return 'not-connected'
    return this.#roster.supportsAgent(hostId, 'session.archive')
      && this.#roster.supportsAgent(hostId, 'session.unarchive')
      ? 'ok'
      : 'unsupported'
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
   *   locally in any of those cases, and a host without `session.fork` is not a
   *   delegation case: the local fork it would fall back to is exactly the empty
   *   child the design forbids.
   *
   * `atSeq` needs translating, and that is the subtle half. The client names a
   * boundary in its **projection's** numbering (the chat's "branch from here"
   * reads a local `turn/end`), while the host cuts its own log: mirror seeds drop
   * events (remote `request/header`s, injected context) and inject local ones (the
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
      this.#log.warn(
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
    this.#log.info(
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
   * @param spec - DSH's activation spec minus the live Agent and the caller's signal.
   * @param signal - the caller's optional local cancellation. It is checked before
   *   every remote call and while that call or the local mirror is in flight. Once
   *   the host has created the child, cancellation waits for its id and is
   *   compensated on the owning host through the dedicated activation dispose,
   *   never a generic Session cancel; any local shadow already built for it is
   *   removed. The error is an `AbortError` whose `cause.cleanup` says whether that
   *   dispose succeeded. A mirror that throws or cannot be built is compensated the
   *   same way, with `cleanup` in the refusal's `details` and the mirror failure as
   *   its `cause`.
   * @returns the child's identity on both sides, or undefined when this Session is
   *   not a mirror (the caller then delegates to DSH's own local start).
   * @throws LocalError for a draft parent, an agent that predates the route or
   *   the receipt lifecycle capability, a backend the host never composed, or a
   *   child that could not be mirrored.
   * @throws AbortError when `signal` is aborted before or during the start.
   */
  async forwardSubagentStart(
    localSessionId: string,
    spec: ForwardedSubagentSpec,
    signal?: AbortSignal,
  ): Promise<ForwardedSubagentStart | undefined> {
    const target = this.mirrorFor(localSessionId)
    // Not a mirror: an ordinary local Session starts its child locally, exactly as
    // it always did, and DSH's own parent binding is already correct there.
    if (target === undefined) return undefined
    // An already-cancelled start never touches the host, and is answered before
    // even draft, connectivity or capability checks that could otherwise turn a
    // cancellation into a refusal.
    if (callerAborted(signal)) throw subagentStartAborted()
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
    if (!this.#hosts.supportsAgent(hostId, 'subagent.receipt-lifecycle')) {
      throw outdatedAgent('subagent start', hostId, localSessionId)
    }
    // An already-cancelled start is answered before any remote request, including
    // reading attachment bytes or resolving `@` references.
    if (callerAborted(signal)) throw subagentStartAborted()
    const directory = spec.cwd === undefined
      ? undefined
      : this.#remoteSubagentDirectory(localSessionId, hostId, spec.cwd)
    const request: StartSubagentRequest = {
      provider: spec.provider,
      label: spec.label,
      prompt: await subagentPromptParts(
        spec.prompt,
        hostId,
        this.#hosts,
        this.#attachmentStore,
        localSessionId,
      ),
      delivery: spec.delivery,
      ...spec.name === undefined ? {} : { name: spec.name },
      ...directory === undefined ? {} : { cwd: directory },
      ...spec.agentPreset === undefined ? {} : { agentPreset: spec.agentPreset },
      ...spec.maxDepth === undefined ? {} : { maxDepth: spec.maxDepth },
      ...spec.outputSchema === undefined ? {} : { outputSchema: spec.outputSchema as Record<string, unknown> },
    }
    if (callerAborted(signal)) throw subagentStartAborted()
    let child: StartSubagentResult
    try {
      child = await this.#hosts.startRemoteSubagent(hostId, target.remoteSessionId, request)
    } catch (error) {
      throw translatedSubagentStartFailure(error, hostId, localSessionId, spec.provider)
    }
    if (callerAborted(signal)) {
      const cleanup = await this.#discardStartedChild(hostId, target.remoteSessionId, child.childId, true)
      throw subagentStartAborted(cleanup)
    }
    let localChild: string | undefined
    let mirrorFailure: unknown
    try {
      localChild = await this.ensureRemoteSession(hostId, child.childId)
    } catch (error) {
      mirrorFailure = error
    }
    // Once the host has created the child, every unsuccessful path owns its
    // cleanup. A shadow can exist even when the mirror later threw, so remove
    // whatever the local registry still holds for this id.
    if (callerAborted(signal)) {
      await this.#discardLocalShadow(hostId, child.childId)
      const cleanup = await this.#discardStartedChild(hostId, target.remoteSessionId, child.childId, true)
      throw subagentStartAborted(cleanup)
    }
    if (localChild === undefined) {
      await this.#discardLocalShadow(hostId, child.childId)
      const cleanup = await this.#discardStartedChild(hostId, target.remoteSessionId, child.childId)
      throw new LocalError(
        'mirror/unsupported',
        `subagent start: the host started ${child.childId} under ${target.remoteSessionId}, but its child could not be `
          + `mirrored here (host ${hostId}); it is still available in the remote DSH web UI`,
        {
          retryable: false,
          ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId, hostId, remoteSessionId: child.childId, cleanup },
          ...mirrorFailure === undefined ? {} : { cause: mirrorFailure },
        },
      )
    }
    this.#log.info(
      'dsh-waypoint: started remote subagent %s for %s, mirrored locally as %s',
      child.childId,
      target.remoteSessionId,
      localChild,
    )
    return {
      hostId,
      parentRemoteSessionId: target.remoteSessionId,
      remoteSessionId: child.childId,
      localSessionId: localChild,
      name: child.name,
      ...child.messageId === undefined ? {} : { messageId: child.messageId },
    }
  }

  /**
   * Deliver one browser-authored message to a mirrored child on its host.
   *
   * The child's inbox lives in the process that owns its parent, so a local
   * prompt would deliver into this machine's queue for a conversation the remote
   * drives. Text parts still resolve local `@` references the way a normal
   * prompt does — a path typed here names a file only this machine holds — and
   * image parts travel as encoded bytes read from the local attachment store;
   * the host admits them into its own store. A file part is refused before
   * sending because the continuation route has no file admission.
   *
   * @param localChildId - the mirrored child Session the message targets.
   * @param request - identity, delivery, content and optional browser zone.
   * @returns the host's inbox receipt, or undefined when the child is not a
   *   materialized mirror (the caller keeps the stock local prompt).
   * @throws LocalError for a draft child, an agent that predates the route, or
   *   a host that refuses the message.
   */
  async forwardSubagentPrompt(
    localChildId: string,
    request: ForwardedSubagentPrompt,
  ): Promise<SubagentPromptReceipt | undefined> {
    const target = this.mirrorFor(localChildId)
    if (target === undefined || target.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localChildId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'subagent.prompt')) {
      throw outdatedAgent('subagent prompt', hostId, localChildId)
    }
    const parentRecord = this.#localRecordFor(target)
    const parentRemoteSessionId = parentRecord === undefined
      ? undefined
      : this.mirrorFor(parentRecord)?.remoteSessionId
    if (parentRemoteSessionId === undefined || parentRemoteSessionId === '') {
      // The route is addressed under the parent, and guessing one would send the
      // prompt to a tree the child does not belong to. Say what is missing.
      throw new LocalError(
        'mirror/unsupported',
        `subagent prompt: the parent of mirrored child ${localChildId} is not available on this side; `
          + 'no message was sent',
        {
          retryable: false,
          ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId: localChildId, hostId },
        },
      )
    }
    const content = await this.#continuationContent(request, localChildId, parentRecord)
    return this.#hosts.promptRemoteSubagent(
      hostId,
      parentRemoteSessionId,
      target.remoteSessionId,
      {
        requestId: request.requestId,
        delivery: request.delivery,
        content,
        ...request.clientTimeZone === undefined ? {} : { clientTimeZone: request.clientTimeZone },
      },
    )
  }

  /**
   * Read one continuation's content as protocol parts.
   *
   * Text parts run through the same `@`-reference resolution a normal prompt
   * uses; a missing runtime means no local path context to resolve against, so
   * text travels as written. Image parts read the local attachment store and
   * carry bytes; a `file` part has no arm in DSH's subagent content union and is
   * refused with a sentence naming it.
   */
  async #continuationContent(
    request: ForwardedSubagentPrompt,
    localChildId: string,
    parentLocalId: string | undefined,
  ): Promise<SubagentPromptContentPart[]> {
    const attachments = this.#attachmentStore
    const forwarded = new Set<string>()
    const runtime = this.runtimeForLocalSession(localChildId)
      ?? (parentLocalId === undefined ? undefined : this.runtimeForLocalSession(parentLocalId))
    const content: SubagentPromptContentPart[] = []
    for (const part of request.content) {
      if (part.type === 'text') {
        const text = part.text ?? ''
        if (runtime === undefined) {
          content.push({ type: 'text', text })
          continue
        }
        const resolved = await this.#resolveTextReferences(text, runtime, forwarded)
        if (resolved.files.length > 0) {
          throw new LocalError(
            'mirror/unsupported',
            'subagent prompt: a local @path reference cannot be forwarded to a subagent; '
              + 'attach the file or reference it by path in the prompt text instead',
            { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
          )
        }
        if (resolved.text !== '') content.push({ type: 'text', text: resolved.text })
        continue
      }
      if (part.type === 'image') {
        if (attachments === undefined) {
          throw new LocalError('mirror/attachments-unavailable', 'this installation composes no attachment service', {
            retryable: false,
            ui: { key: 'error.mirrorAttachmentServiceUnavailable' },
          })
        }
        const forwardedPart = await forwardImagePart(
          { attachment: part.attachment, ...part.name === undefined ? {} : { name: part.name } },
          attachments,
        )
        if (forwardedPart.type === 'image') content.push(forwardedPart)
        continue
      }
      if (part.type === 'file') {
        throw new LocalError(
          'mirror/unsupported',
          'subagent prompt: a file attachment cannot be forwarded to a subagent; '
            + 'send the text and image parts only',
          { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
        )
      }
      throw new LocalError('request/invalid', `subagent prompt: unsupported content part "${part.type}"`, {
        retryable: false,
        ui: { key: 'error.mirrorUnsupported' },
      })
    }
    assertForwardedPromptBudget(content)
    return content
  }

  /** The local parent record of a child mirror, if the record names one. */
  #localRecordFor(target: { hostId: string; remoteSessionId: string }): string | undefined {
    return Object.values(this.#sessionRows)
      .find(entry => entry.hostId === target.hostId && entry.remoteSessionId === target.remoteSessionId)
      ?.parentSessionId
  }

  /** Whether a local Session is a mirror of a remote subagent child. */
  #subagentMirror(localSessionId: string): boolean {
    const record = Object.values(this.#sessionRows)
      .find(entry => entry.localSessionId === localSessionId)
    return record?.parentSessionId !== undefined
  }

  /**
   * Interrupt a running mirrored child's turn on its host.
   *
   * @param localChildId - the mirrored child Session to interrupt.
   * @returns the host's admission receipt, or undefined when the child is not a
   *   materialized mirror (the caller keeps DSH's synchronous local interrupt).
   * @throws LocalError for a draft child, an agent that predates the route, or
   *   a host that refuses the interrupt.
   */
  async forwardSubagentInterrupt(localChildId: string): Promise<SubagentInterruptReceipt | undefined> {
    const target = this.mirrorFor(localChildId)
    if (target === undefined || target.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localChildId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'subagent.interrupt')) {
      throw outdatedAgent('subagent interrupt', hostId, localChildId)
    }
    const parentRecord = this.#localRecordFor(target)
    const parentRemoteSessionId = parentRecord === undefined
      ? undefined
      : this.mirrorFor(parentRecord)?.remoteSessionId
    if (parentRemoteSessionId === undefined || parentRemoteSessionId === '') {
      throw new LocalError(
        'mirror/unsupported',
        `subagent interrupt: the parent of mirrored child ${localChildId} is not available on this side; `
          + 'nothing was interrupted',
        {
          retryable: false,
          ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId: localChildId, hostId },
        },
      )
    }
    return this.#hosts.interruptRemoteSubagent(hostId, parentRemoteSessionId, target.remoteSessionId)
  }

  /**
   * Apply a user-authority model choice to a materialized child on its owning host.
   *
   * The child route, not the Session-level controller, is the only path DSH
   * accepts for a subagent. Nothing is written locally and no provisional model
   * is displayed: only the host's normalized receipt (after its durable barrier)
   * fills the pending picker value until replay supersedes it. An unconfirmed
   * refusal clears the old display rather than restoring a model that may no
   * longer be running.
   */
  async forwardSubagentModel(
    localChildId: string,
    request: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string },
    signal?: AbortSignal,
  ): Promise<SelectedModelResult | undefined> {
    const target = this.mirrorFor(localChildId)
    if (target === undefined || target.remoteSessionId === '') return undefined
    if (!this.#subagentMirror(localChildId)) {
      throw new LocalError(
        'mirror/unsupported',
        `subagent model selection: ${localChildId} is not a materialized subagent mirror; nothing was changed`,
        { retryable: false, ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId: localChildId, hostId: target.hostId } },
      )
    }
    const hostId = this.#requireConnectedHost(localChildId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'subagent.model-selection')) {
      throw outdatedAgent('subagent model selection', hostId, localChildId)
    }
    const parentRecord = this.#localRecordFor(target)
    const parentRemoteSessionId = parentRecord === undefined
      ? undefined
      : this.mirrorFor(parentRecord)?.remoteSessionId
    if (parentRemoteSessionId === undefined || parentRemoteSessionId === '') {
      throw new LocalError(
        'mirror/unsupported',
        `subagent model selection: the parent of mirrored child ${localChildId} is not available on this side; `
          + 'nothing was changed',
        { retryable: false, ui: { key: 'error.mirrorUnsupported' },
          details: { localSessionId: localChildId, hostId } },
      )
    }
    const runtime = this.#runtimes.get(localChildId)
    const generation = (runtime?.selectionGeneration ?? 0) + 1
    const epoch = runtime?.selectionEpoch ?? 0
    const previous = runtime?.pendingSelection
    if (runtime !== undefined) runtime.selectionGeneration = generation
    try {
      const result = await this.#hosts.selectRemoteSubagentModel(
        hostId, parentRemoteSessionId, target.remoteSessionId,
        {
          provider: request.provider,
          model: request.model,
          ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
        },
        signal,
      )
      const response = result?.selected
      if (typeof response?.provider !== 'string' || response.provider === ''
        || typeof response.model !== 'string' || response.model === ''
        || response.reasoningEffort !== undefined
          && (typeof response.reasoningEffort !== 'string' || response.reasoningEffort === '')) {
        throw new LocalError('subagent/model-unconfirmed', 'the host answered without a usable normalized model choice',
          { retryable: false, ui: { key: 'error.subagentModelUnconfirmed' } })
      }
      const selected: SelectedModel = {
        provider: response.provider,
        model: response.model,
        ...response.reasoningEffort === undefined ? {} : { reasoningEffort: response.reasoningEffort },
      }
      if (runtime !== undefined && runtime.selectionGeneration === generation
        && (runtime.selectionEpoch ?? 0) === epoch) {
        runtime.selectionUnconfirmed = false
        runtime.pendingSelection = { ...selected }
      }
      if (runtime !== undefined && runtime.selectionGeneration === generation
        && (runtime.selectionEpoch ?? 0) === epoch
        && sameSelection(latestSelection(runtime.session), selected)) runtime.selectionUnconfirmed = false
      return { selected }
    } catch (error) {
      const failure = selectionFailed(error)
      if (runtime !== undefined && failure.code === 'subagent/model-unconfirmed') {
        if (runtime.selectionGeneration === generation) {
          runtime.pendingSelection = undefined
          runtime.selectionUnconfirmed = true
          runtime.selectionGeneration = generation + 1
          runtime.selectionEpoch = (runtime.selectionEpoch ?? 0) + 1
        }
        throw new LocalError(failure.code, failure.message, {
          retryable: false,
          ui: failure.ui,
          details: { ...failure.details, localSessionId: localChildId, hostId },
          cause: failure.cause,
        })
      }
      if (runtime !== undefined && runtime.selectionGeneration === generation
        && (runtime.selectionEpoch ?? 0) === epoch) runtime.pendingSelection = previous
      throw failure
    }
  }

  /**
   * Write one message-feedback value on the host that owns the Session.
   *
   * A local Session and a draft keep the stock write: the draft's log is this
   * machine's. A materialized mirror forwards, and a host that predates the
   * route refuses rather than writing into this machine's projection.
   *
   * @param localSessionId - local mirror the caller addressed.
   * @param request - target message, desired value and observed version.
   * @returns the host's strict result, or undefined when the Session is not a
   *   materialized mirror (the caller keeps the stock method).
   */
  async forwardMessageFeedbackPut(
    localSessionId: string,
    request: RemoteMessageFeedbackPutRequest,
  ): Promise<RemoteMessageFeedbackPutResult | undefined> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.message-feedback')) {
      throw outdatedAgent('message feedback', hostId, localSessionId)
    }
    return this.#hosts.putMessageFeedback(hostId, target.remoteSessionId, request)
  }

  /**
   * Delete one message-feedback value on the host that owns the Session.
   *
   * @param localSessionId - local mirror the caller addressed.
   * @param request - target message and observed version.
   */
  async forwardMessageFeedbackDelete(
    localSessionId: string,
    request: RemoteMessageFeedbackDeleteRequest,
  ): Promise<RemoteMessageFeedbackDeleteResult | undefined> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.message-feedback')) {
      throw outdatedAgent('message feedback', hostId, localSessionId)
    }
    return this.#hosts.deleteMessageFeedback(hostId, target.remoteSessionId, request)
  }

  /**
   * Record one Session-level remark on the host that owns the Session.
   *
   * @param localSessionId - local mirror the caller addressed.
   * @param request - optional remark and category.
   */
  async forwardSessionFeedback(
    localSessionId: string,
    request: RemoteSessionFeedbackRequest,
  ): Promise<RemoteSessionFeedbackResult | undefined> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.feedback')) {
      throw outdatedAgent('session feedback', hostId, localSessionId)
    }
    return this.#hosts.recordSessionFeedback(hostId, target.remoteSessionId, request)
  }

  /**
   * Install one model selection on the Session that owns it.
   *
   * The one operation behind both entry points — the Host's own
   * `sessionController.selectModel` (interposed by `remote/namespaces.ts`) and the
   * plugin's `host/session/model` route the model directory commits through. Its
   * state split is the part that cannot be shared with either caller:
   *
   * - a **draft** has no remote Session yet, so the choice is recorded on the
   *   draft record (`PendingBlankSession.selection`), and materialization forwards
   *   it once the remote Session exists and before its first prompt (the remote
   *   then runs that model);
   * - a **materialized** mirror forwards the choice and nothing else. The host
   *   records it in its own log, and the replayed `model/selection` is what this
   *   side then shows.
   *
   * Neither branch writes this log. A draft's `model/selection` was the last local
   * writer of a type the mirror replays as a host fact, and — because
   * materialization reuses that same Session — it survived into the mirror and
   * made `#transcriptBeyondRecord` read it as remote content past the record.
   *
   * This is the *only* path that tells the host about a model choice. Prompts do
   * not carry one: the remote's `promptSession` re-runs its own `selectModel`
   * whenever the request names a provider and model, so a prompt-carried selection
   * made every message re-impose whatever this machine had last replayed — stale
   * after another client's pick, or after a restart.
   *
   * @param localSessionId - the mirrored Session whose model changes.
   * @param selection - exact provider, model and optional reasoning effort.
   * @returns false when this Session is not a mirror (the caller then delegates).
   * @throws when the host refuses the pick; nothing is recorded in that case.
   */
  async installSelection(localSessionId: string, selection: MirrorModelSelection, signal?: AbortSignal): Promise<SelectedModelResult | false> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return false
    const requested = {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    }
    if (target.remoteSessionId === '') {
      const pending = this.#pendingBlanks.get(localSessionId)
      const previous = pending === undefined ? undefined : this.selectionForBlank(pending.session, pending)
      if (!sameSelection(previous, selection)) this.setSelection(localSessionId, selection)
      return { selected: requested }
    }
    if (this.#subagentMirror(localSessionId)) {
      const forwarded = await this.forwardSubagentModel(localSessionId, requested, signal)
      if (forwarded === undefined) {
        throw new LocalError('mirror/unsupported', 'subagent model selection: the child is not materialized on a mirror',
          { retryable: false, ui: { key: 'error.mirrorUnsupported' }, details: { localSessionId, hostId: target.hostId } })
      }
      return forwarded
    }
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime !== undefined && sameSelection(this.selectionFor(runtime, false), selection)) return { selected: requested }
    if (runtime === undefined) return this.#forwardSelection(hostId, target.remoteSessionId, selection, undefined, signal)
    return this.#forwardSelection(hostId, target.remoteSessionId, selection, runtime, signal)
  }

  /**
   * Send one model choice to the host that owns it, and remember it in flight.
   *
   * The remembered value is not a cache of a remote fact: it is what the picker
   * shows for the round trip, and it is dropped the moment the host's own
   * `model/selection` echo lands (`#appendEvent`), because from then on the replayed
   * event answers the same question with the host's value.
   *
   * A refused pick throws with a `ui` key the browser can localize. It must not be
   * recorded locally: a pick this machine shows and the host never adopted is
   * exactly the divergence the remote-first rule removes.
   *
   * @param hostId - the host owning the Session.
   * @param remoteSessionId - the Session on that host.
   * @param selection - the exact choice.
   * @param runtime - the mounted mirror, when one exists.
   */
  async #forwardSelection(
    hostId: string,
    remoteSessionId: string,
    selection: MirrorModelSelection,
    runtime?: MirrorRuntime,
    signal?: AbortSignal,
  ): Promise<SelectedModelResult> {
    // Nothing to forward: neither side named a route, so the host runs its own
    // default. Nothing on this side claims to have chosen a model for it.
    const requested: SelectedModel = {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    }
    if (selection.unstated === true) return { selected: requested }
    const generation = (runtime?.selectionGeneration ?? 0) + 1
    const epoch = runtime?.selectionEpoch ?? 0
    if (runtime !== undefined) {
      runtime.selectionGeneration = generation
      runtime.selectionUnconfirmed = false
    }
    const previous = runtime?.pendingSelection
    if (runtime !== undefined) runtime.pendingSelection = { ...selection }
    try {
      const result = await this.#hosts.selectModel(hostId, remoteSessionId, requested, signal)
      const selected = result.selected
      if (runtime !== undefined && runtime.selectionGeneration === generation
        && (runtime.selectionEpoch ?? 0) === epoch) runtime.pendingSelection = { ...selected }
      return { selected: { ...selected } }
    } catch (error) {
      // Restore what the picker showed before, so an ordinary refusal does not
      // stay on screen. An unconfirmed pick is different: it may have landed and
      // there is no trustworthy old value to restore, so reads report no model.
      const failure = selectionFailed(error)
      if (runtime !== undefined && runtime.selectionGeneration === generation) {
        if (failure.code === 'subagent/model-unconfirmed') {
          runtime.pendingSelection = undefined
          runtime.selectionUnconfirmed = true
          runtime.selectionEpoch = (runtime.selectionEpoch ?? 0) + 1
          runtime.selectionGeneration = generation + 1
          runtime.selectionEpoch = (runtime.selectionEpoch ?? 0) + 1
        } else if ((runtime.selectionEpoch ?? 0) === epoch) {
          runtime.selectionUnconfirmed = false
          runtime.pendingSelection = previous
        }
      }
      throw failure
    }
  }

  /**
   * Switch one mirrored Session's permission preset on the host that owns it.
   *
   * A preset is three facts, not one — `permission/preset`, `sandbox/mode` and
   * `approval/policy` — and the picker's own `set` writes all three by calling the
   * bare log appenders. On a mirror that was a local permission state the host
   * never adopted: the picker showed a preset, the host kept running another, and
   * the only forwarding that existed was a listener that turned a local
   * `sandbox/mode` into one remote write, with the other two keys left behind.
   *
   * The host already owns the operation. `/permission <preset>` is an ordinary
   * command registered by the permission service, and a mirrored Session's
   * commands execute in the process holding its log, so forwarding the line lands
   * all three events where they belong and the replay brings them back. Nothing is
   * written here.
   *
   * @param localSessionId - the mirrored Session whose preset changes.
   * @param name - the preset the user picked, exactly as the catalog spelled it.
   * @returns `not-mirror` when this Session is not a mirror (the caller keeps the
   *   stock method), `draft` when the switch was recorded on the draft and will
   *   travel with its first prompt, `forwarded` once the host has settled it.
   * @throws when the host refuses, when it does not parse the line, or when it is
   *   not connected; nothing is written locally in any of those cases.
   */
  async setPermissionPresetOnHost(localSessionId: string, name: string): Promise<ForwardOutcome> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return 'not-mirror'
    if (target.remoteSessionId === '') {
      // A draft has no remote Session to switch yet, and its own log is not a
      // place to keep the choice: materialization reuses that log as the mirror's
      // transcript. Recording it on the record is what lets an empty composer
      // pick a preset at all — refusing here showed the user nothing while their
      // pick went nowhere.
      const pending = this.#pendingBlanks.get(localSessionId)
      if (pending === undefined) return 'not-mirror'
      pending.permissionPreset = name
      return 'draft'
    }
    this.#requireConnectedHost(localSessionId, target.hostId)
    let answer: RemoteCommandExecuteResult
    try {
      answer = await this.executeCommandOnHost(localSessionId, `/permission ${name}`)
    } catch (error) {
      throw permissionPresetFailed(name, error)
    }
    // `unknown` is the registry's admission miss: the line did not parse or this
    // host registers no such command. Reading it as success would report a preset
    // the host never saw, which is the divergence this forward exists to remove.
    if (answer.kind !== 'settled' || answer.result.kind !== 'success') {
      throw permissionPresetFailed(name, undefined)
    }
    return 'forwarded'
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
   * @returns `not-mirror` when this Session is not a mirror (the caller keeps the
   *   stock method), `draft` when the policy was recorded on the draft and will
   *   travel with its first prompt, `forwarded` once the host has recorded it.
   * @throws when the host refuses or is not connected; nothing is written locally.
   */
  async forwardApprovalPolicy(
    localSessionId: string,
    policy: 'ask' | 'never',
  ): Promise<ForwardOutcome> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return 'not-mirror'
    if (target.remoteSessionId === '') {
      // Same third answer the preset switch gives, for the same reason: a draft's
      // policy is recorded here and handed over at materialization, because its
      // own `approval/policy` would replay into the mirror as a host fact.
      const pending = this.#pendingBlanks.get(localSessionId)
      if (pending === undefined) return 'not-mirror'
      pending.approvalPolicy = policy
      return 'draft'
    }
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.approval')) {
      throw outdatedAgent('approval policy', hostId, localSessionId)
    }
    await this.#hosts.setApprovalPolicy(hostId, target.remoteSessionId, policy)
    return 'forwarded'
  }

  /**
   * Switch one mirrored Session's agent preset on the host that owns it.
   *
   * The host's registry is the only authority here, and it is the only thing that
   * can answer "is this switch still allowed": DSH refuses one on a Session that
   * has already run a turn, decided from that host's own committed log. A local
   * guess would read this machine's replay instead and the two need not agree —
   * an earlier version of the adapter therefore refused every switch outright,
   * which hid the real reason behind "this mirror does not support it".
   *
   * A draft keeps the stock method: its preset lives in the local header and is
   * consumed by `createSession`, which is the one place it can still mean
   * something.
   *
   * @param localSessionId - the mirrored Session whose preset is changing.
   * @param preset - preset id the host advertises.
   * @returns `not-mirror` for a Session this side does not mirror, `switched`
   *   with the id the host committed, or `refused` with the host's own sentence.
   * @throws when the host is not connected, or predates the route.
   */
  async forwardPreset(localSessionId: string, preset: string): Promise<ForwardedPreset> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return { kind: 'not-mirror' }
    // A draft has no remote Session, so there is nothing to switch: its preset is
    // chosen before any exists and travels with the creation request.
    if (target.remoteSessionId === '') return { kind: 'not-mirror' }
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.preset')) {
      throw outdatedAgent('agent preset', hostId, localSessionId)
    }
    try {
      const receipt = await this.#hosts.selectPreset(hostId, target.remoteSessionId, preset)
      return { kind: 'switched', preset: receipt.preset }
    } catch (error) {
      // The host's refusal is an answer, not a local failure. "This Session has
      // already started" is exactly what the user needs to read, so it is carried
      // out rather than turned into a generic mirror error.
      const message = error instanceof Error ? error.message : String(error)
      return { kind: 'refused', message, hostId }
    }
  }

  /**
   * Translate the directory a caller asked a child to start in.
   *
   * DSH resolves a relative request against the parent, so an absent `cwd` needs
   * no translation. What arrives here is either a path in the anchor's namespace
   * (a caller that read the Session's header) or one already in the remote world
   * (a child of a `/cd`ed parent); only the first has to be rewritten, and a path
   * outside this host's mirrored workspaces cannot name a directory there.
   *
   * The order that matters lives in {@link classifyDirectory}: the anchor is
   * matched **before** the "already remote" test, because on POSIX an anchor is
   * itself absolute. A copy that tested for `/` first reached 1.4.0 and made every
   * forwarded start name a directory that exists only on this machine.
   */
  #remoteSubagentDirectory(localSessionId: string, hostId: string, cwd: string): string {
    const classified = classifyDirectory(cwd, this.#platform, this)
    if (classified.kind === 'anchor') {
      if (classified.workspace.hostId !== hostId) throw this.#subagentCwdRefusal(cwd, hostId, localSessionId)
      return classified.remotePath
    }
    // No anchor holds it, so a POSIX-absolute name is already the host's spelling.
    if (classified.kind === 'remote') return classified.path
    throw this.#subagentCwdRefusal(cwd, hostId, localSessionId)
  }

  /**
   * A subagent's `cwd` that cannot be resolved to a directory on its host.
   *
   * Reached from two places in one resolution: a workspace that belongs to a
   * different host, and a name no anchor and no remote spelling claims. The answer
   * is the same and the message names the directory either way, so it is written
   * once — the two branches differ in why they got here, not in what the caller
   * needs to be told.
   *
   * @param cwd - the directory as written.
   * @param hostId - the host the child was meant to start on.
   * @param localSessionId - the Session asking, for the error details.
   * @returns the error to throw.
   */
  #subagentCwdRefusal(cwd: string, hostId: string, localSessionId: string): LocalError {
    return new LocalError(
      'mirror/unsupported',
      `subagent start: "${cwd}" is not a directory on ${hostId}, so the child cannot start there`,
      { retryable: false, ui: { key: 'error.mirrorUnsupported' }, details: { localSessionId, hostId } },
    )
  }

  /**
   * Report what the activation a start created settled on, as the host computed it.
   *
   * The result is not reconstructed here. DSH's `SubagentResult` is a computed
   * contract value — the last non-empty assistant content, a staged `structured`
   * payload, a stop reason decided at teardown — while this side holds a
   * *projection* of the child's log, which is neither complete (the mirror window
   * slides) nor the thing DSH computed. So the loop asks the host until it answers,
   * which is the same wait DSH's own promise gives a caller.
   *
   * A host that answers `subagent/unknown-child` holds no activation: it restarted
   * since the start, or never created this one. DSH's contract for a lost capture
   * is a rejection, so that is what a caller gets — never an invented result.
   *
   * @param start - the child this side started.
   * @returns the host's result.
   * @throws LocalError when the activation is gone, or when the host's agent cannot
   *   report one at all (an agent that predates `subagent.control`).
   */
  async awaitForwardedSubagent(start: ForwardedSubagentStart): Promise<SubagentResultValue> {
    if (!this.#hosts.supportsAgent(start.hostId, 'subagent.control')) {
      throw new LocalError(
        'subagent/receipt-lost',
        `subagent start: the remote agent on ${start.hostId} cannot report a forwarded child's result; reinstall it`,
        {
          retryable: false,
          ui: { key: 'error.agentOutdated' },
          details: { hostId: start.hostId, localSessionId: start.localSessionId },
        },
      )
    }
    const begun = Date.now()
    for (;;) {
      let observation: SubagentObservation
      try {
        observation = await this.#hosts.observeRemoteSubagent(
          start.hostId,
          start.parentRemoteSessionId,
          start.remoteSessionId,
        )
      } catch (error) {
        throw this.#subagentResultFailure(error, start)
      }
      if (observation.state === 'settled') return observation.result
      if (observation.state === 'failed') {
        throw new LocalError(
          'subagent/receipt-lost',
          `subagent start: the host could not capture the child's result: ${observation.message}`,
          {
            retryable: false,
            ui: { key: 'error.agentError' },
            details: { hostId: start.hostId, localSessionId: start.localSessionId },
          },
        )
      }
      // A child is usually quick after its turn ends; a long run falls back to the
      // mirror's own polling cadence rather than hammering the tunnel.
      const waitMs = Date.now() - begun < 10_000 ? 1_000 : 5_000
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }
  }

  /**
   * Turn an observation failure into the caller's vocabulary.
   *
   * `subagent/unknown-child` is the one answer that is not a transport or host
   * fault: the activation is gone, so the result is unobtainable, which DSH
   * reports as a rejected result rather than a value. Everything else — a
   * disconnected host, a route the agent does not advertise — keeps its own
   * reporting path.
   *
   * @param error - whatever the observation call rejected with.
   * @param start - the child this side started.
   * @returns the error to throw.
   */
  #subagentResultFailure(error: unknown, start: ForwardedSubagentStart): unknown {
    const remoteCode = (error as { details?: { remoteCode?: unknown } }).details?.remoteCode
    if (remoteCode !== 'subagent/unknown-child') return error
    return new LocalError(
      'subagent/receipt-lost',
      `subagent start: the host no longer holds the activation for subagent ${start.remoteSessionId}; `
        + 'its result is unavailable (the host may have restarted)',
      {
        retryable: false,
        ui: { key: 'error.agentError' },
        details: { hostId: start.hostId, localSessionId: start.localSessionId, remoteSessionId: start.remoteSessionId },
      },
    )
  }

  /**
   * Close one child's activation on the host that owns it.
   *
   * This is `dispose()` on the object the host's runtime returned — release the run
   * and its slot — not a cancel of the child Session's current turn, which DSH
   * refuses once the child has finished. A host that answers `unknown-child` holds
   * no activation, and releasing nothing is the idempotent success `dispose()`
   * promises. Any other failure travels: a teardown that did not happen may have
   * left a child running, and hiding that would make it invisible.
   *
   * A connected host without `subagent.control` is refused explicitly: the route
   * and capability ship together with the current agent, so a missing one is an
   * outdated agent rather than a reason to imitate teardown with a Session cancel.
   *
   * @param start - the child this side started.
   */
  async stopForwardedSubagent(start: ForwardedSubagentStart): Promise<void> {
    if (!this.#hosts.supportsAgent(start.hostId, 'subagent.control')) {
      throw outdatedAgent('subagent stop', start.hostId, start.localSessionId)
    }
    try {
      await this.#hosts.disposeRemoteSubagent(start.hostId, start.parentRemoteSessionId, start.remoteSessionId)
    } catch (error) {
      const remoteCode = (error as { details?: { remoteCode?: unknown } }).details?.remoteCode
      if (remoteCode !== 'subagent/unknown-child') throw error
      // The host no longer has a handle. A newer host also says this only for a
      // handle it never held; an older one also says it for a settled receipt it
      // evicted. In neither case can this side prove the activation is released,
      // so reporting success would claim something nobody observed.
      throw new LocalError(
        'subagent/release-unconfirmed',
        `subagent stop: ${start.hostId} holds no activation handle for ${start.remoteSessionId}, so its release `
          + 'cannot be confirmed; the child may still be running on that host',
        {
          retryable: false,
          ui: { key: 'error.subagentReleaseUnconfirmed' },
          details: {
            hostId: start.hostId,
            localSessionId: start.localSessionId,
            remoteSessionId: start.remoteSessionId,
          },
          cause: error,
        },
      )
    }
  }

  /**
   * Dispose a child the host already started, when this side is abandoning it.
   *
   * This is the owning host's `activation.dispose()`, never a generic Session
   * cancel: DSH's ordinary `sessionController.cancel` refuses a subagent Session,
   * so the old "cancel the orphan" compensation could not stop one at all.
   * Failure is reported instead of hidden: the child may still be running.
   */
  async #discardStartedChild(
    hostId: string,
    parentRemoteSessionId: string,
    childId: string,
    callerAborted = false,
  ): Promise<'disposed' | 'failed'> {
    if (!this.#hosts.supportsAgent(hostId, 'subagent.control')) {
      this.#log.warn(
        'dsh-waypoint: cannot dispose abandoned subagent %s on %s; the host lacks subagent.control',
        childId,
        hostId,
      )
      if (callerAborted) {
        throw Object.assign(new Error('subagent start was cancelled by its caller, and the host cannot dispose the started child'), {
          name: 'AbortError',
          cause: { cleanup: 'failed' as const },
        })
      }
      return 'failed'
    }
    try {
      await this.#hosts.disposeRemoteSubagent(hostId, parentRemoteSessionId, childId)
      return 'disposed'
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not dispose abandoned subagent %s on %s: %s',
        childId,
        hostId,
        String(error),
      )
      if (callerAborted) {
        throw Object.assign(new Error('subagent start was cancelled by its caller, and the started child could not be disposed'), {
          name: 'AbortError',
          cause: { cleanup: 'failed' as const, error },
        })
      }
      return 'failed'
    }
  }

  /** Remove the local shadow for a child a start has abandoned, when one was recorded. */
  async #discardLocalShadow(hostId: string, remoteSessionId: string): Promise<void> {
    const record = this.#sessionRows[key(hostId, remoteSessionId)]
    if (record === undefined) return
    try {
      await this.#deleteShadow(record.localSessionId)
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not remove cancelled subagent mirror %s on %s: %s',
        remoteSessionId,
        hostId,
        String(error),
      )
    }
  }

  /** The live runtime of a mirror a fork names. */
  async #forkableRuntime(localSessionId: string): Promise<MirrorRuntime | undefined> {
    const mounted = this.#runtimes.get(localSessionId)
    return mounted !== undefined && !mounted.stopped ? mounted : undefined
  }

  /**
   * Translate a projection seq into the source event seq a remote fork names.
   *
   * The two logs are different numbering spaces, so this is a translation and
   * never a guess. `remoteToLocalSeq` is the authority: the mirror records where
   * every remote event landed, and it is not injective — several remote events can
   * map to one local seq (injected context that was dropped, or an event that
   * projected nothing) — while a few local events have no remote counterpart at
   * all (the question anchor, a local `model/selection`, the title this side
   * pinned so the local title service would stand down).
   *
   * The rule, in order:
   *
   * 1. **Exact** — the requested local seq is where remote events landed: answer
   *    the largest of them, so a point standing for several events includes all.
   * 2. **Last visible** — the point is local-only (a question anchor or a pinned
   *    title, which is what the chat's "branch from here" can actually produce):
   *    answer the greatest remote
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
    const window = runtime.replay.replayWindow
    for (const [remoteSeq, mappedLocal] of runtime.replay.remoteToLocalSeq) {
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
      this.#log.debug(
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
   *   failure. A host without `session.goals` is *not* a delegation case: writing
   *   the goal here would produce the banner-that-never-leaves the design exists to
   *   remove, so it gets the same answer a disconnected host does.
   *
   * `op: 'get'` (the read) travels the same path on purpose, for the one fact
   * this side genuinely does not have: `activation` lives only in the process
   * running the conversation, and a replayed `goal/change` always folds to
   * `disarmed` *by design* — that is what keeps this side's round driver from
   * treating a mirror as drivable. So this read is not a second reader of the
   * goal the replay already projects; it is the only reader of a separate fact,
   * and the goal's own state is never taken from it.
   * @param localSessionId - the mirrored Session the operation was addressed to.
   * @param request - operation and its fields.
   * @returns the remote's answer, or undefined for a Session that is not mirrored.
   */
  async forwardGoal(localSessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult | undefined> {
    const mirror = this.mirrorFor(localSessionId)
    if (mirror === undefined) return undefined
    if (request.op === 'get') {
      // A read never creates the remote Session: a draft is an ordinary local
      // Session until its first prompt, and it therefore holds no remote goal.
      if (mirror.remoteSessionId === '') return { op: 'get' }
      const readHostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
      if (!this.#hosts.supportsAgent(readHostId, 'session.goal-read')) {
        throw outdatedAgent('goal read', readHostId, localSessionId)
      }
      return await this.#hosts.goalOperation(readHostId, mirror.remoteSessionId, { op: 'get' })
    }
    const hostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.goals')) {
      // A host without the capability is not an invitation to write the goal here:
      // the local banner would be exactly the divergence this method exists to end.
      // The operation did not happen, and that is what it reports.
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
      this.#log.warn(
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
   * Ask the owning host for its goal view on a mirrored Session.
   *
   * Used for one field only — `activation` — because that value is process-local
   * on the host and a replayed `goal/change` always folds to `disarmed` here. The
   * goal's own state comes from the local projection and is never overwritten
   * with this answer.
   *
   * @param localSessionId - the mirrored Session whose goal to read.
   * @returns the host's view (`undefined` when it holds no goal), or `undefined`
   *   for a Session that is not a materialized mirror.
   */
  async remoteGoal(localSessionId: string): Promise<{ readonly view?: RemoteGoalView } | undefined> {
    const answer = await this.forwardGoal(localSessionId, { op: 'get' })
    if (answer === undefined) return undefined
    return answer.view === undefined ? {} : { view: answer.view }
  }

  /**
   * Save one Team mode selection on the host that owns the Session.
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

  /** Start one pending read generation for this runtime. */
  #nextPendingGeneration(runtime: MirrorRuntime): number {
    runtime.pendingReadGeneration += 1
    return runtime.pendingReadGeneration
  }

  /**
   * Apply one pending answer only if it belongs to the latest read started.
   *
   * The read may have started before a queue mutation or a live `turn/end`
   * refresh; its response arriving later must not overwrite that newer answer.
   */
  #applyPending(runtime: MirrorRuntime, generation: number, pending: RemoteSessionPending | undefined): void {
    if (pending === undefined || this.#detached(runtime)) return
    if (generation !== runtime.pendingReadGeneration) return
    runtime.pending = pending
  }

  /**
   * Read the owner's pending input inside a PollGate lane already held by this
   * call, without asking the gate for a second lane.
   */
  async #readPendingInLane(runtime: MirrorRuntime): Promise<void> {
    if (this.#detached(runtime)) return
    const generation = this.#nextPendingGeneration(runtime)
    const pending = await this.#pendingQueue.read(runtime.record.localSessionId)
    this.#applyPending(runtime, generation, pending)
  }

  /**
   * Read one mirrored Session's pending input from its owner and remember it.
   *
   * The read takes a lane from the same {@link PollGatePool} as polling, so a
   * mount, queue mutation or live turn end cannot bypass the concurrency bound.
   * Failure is deliberately swallowed by every caller and logged at debug: this
   * is a convenience read, and a failed one costs freshness, not correctness.
   *
   * @param runtime - mirror whose pending input is read.
   */
  async #refreshPending(runtime: MirrorRuntime): Promise<void> {
    if (this.#detached(runtime)) return
    await this.#polls.run(runtime.record.hostId, async () => {
      await this.#readPendingInLane(runtime)
    })
  }

  /**
   * Reads what one mirrored Session has accepted but not yet acted on.
   *
   * The queue and a pending plan selection are process state of the host that
   * runs the conversation, and neither is derivable here: a queued message reaches
   * this side only as `agent/inbox/spliced` history, and a selection awaiting the
   * next pre-step is not written to the log at all. This is a read, not a write, so
   * it costs nothing to be wrong about — and it is wrong in exactly one direction.
   *
   * Three answers, matching {@link forwardGoal}'s shape:
   * - `undefined` — not a mirror, no connected host, or an agent predating the
   *   route. Every caller then reads the replayed projections, which is the
   *   offline answer: correct after a replay, empty before one.
   * - a value — the owner's own queue and plan state.
   * - a throw — reserved for a connected host that answered with something other
   *   than a pending document. A poll failure is reported by the caller, never
   *   here, because a pending read must not be able to stop the mirror from
   *   following its Session.
   * @param localSessionId - the mirrored Session whose pending input is wanted.
   * @returns the owner's pending input, or undefined when this side must fall back.
   */
  async forwardPending(localSessionId: string): Promise<RemoteSessionPending | undefined> {
    const mirror = this.mirrorFor(localSessionId)
    if (mirror === undefined || mirror.remoteSessionId === '') return undefined
    return this.#polls.run(mirror.hostId, async () => {
      const runtime = this.#runtimes.get(localSessionId)
      if (runtime === undefined || this.#detached(runtime)) {
        return this.#pendingQueue.read(localSessionId)
      }
      const generation = this.#nextPendingGeneration(runtime)
      const pending = await this.#pendingQueue.read(localSessionId)
      this.#applyPending(runtime, generation, pending)
      return pending
    })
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
    if (!this.#roster.supportsAgent(hostId, 'session.jobs')) {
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
  /**
   * Stop one job in the host that owns it.
   *
   * A job id names a child the *remote* process started: its registry is the only
   * thing that can signal it, and its `spillPaths` name files on that disk. The
   * mirror used to refuse this outright, which told the user "this cannot be
   * stopped" about a job that the host could stop perfectly well.
   *
   * @param localSessionId - mirrored Session the job belongs to.
   * @param jobId - id in the owning host's registry.
   * @returns `not-mirror` when this Session is not mirrored (the stock method then
   *   owns it), `forwarded` once the host took the request.
   * @throws when the host is not connected, or predates the route.
   */
  async forwardJobKill(localSessionId: string, jobId: string): Promise<'forwarded' | 'not-mirror'> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return 'not-mirror'
    // A draft has no remote Session and therefore no remote job roster.
    if (target.remoteSessionId === '') return 'not-mirror'
    const hostId = this.#requireConnectedHost(localSessionId, target.hostId)
    if (!this.#hosts.supportsAgent(hostId, 'session.job-kill')) {
      throw outdatedAgent('job kill', hostId, localSessionId)
    }
    await this.#hosts.killJob(hostId, target.remoteSessionId, jobId)
    return 'forwarded'
  }

  forwardJobOutput(
    localSessionId: string,
    jobId: string,
    from: number | undefined,
    signal: AbortSignal,
  ): AsyncIterable<RemoteJobFollowFrame> | undefined {
    const mirror = this.mirrorFor(localSessionId)
    if (mirror === undefined || mirror.remoteSessionId === '') return undefined
    const hostId = this.#requireConnectedHost(localSessionId, mirror.hostId)
    if (!this.#roster.supportsAgent(hostId, 'session.jobs')) {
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
    const phase = this.#roster.list().find(host => host.id === hostId)?.phase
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
   * Called by the host-side archive interposer **before** anything is written
   * locally, so a failure here leaves the row where the user can retry it. A
   * failure is reported, never thrown: the interposer reads `failed` as "nothing
   * was archived anywhere" and refuses with the reason named, while the notice
   * queued here is what a person can actually read — the sidebar logs a refusal it
   * does not render.
   *
   * The answer is four-valued rather than "the remote id, or nothing", because
   * "nothing" was three different facts. Archiving a **pending blank** — a draft the
   * user created and then disposed of before sending anything — has no remote
   * Session to forward to and no failure to report, but the old `undefined` made it
   * look exactly like a remote archive that had failed: the interposer refused, the
   * local archive never ran, and the draft stayed in the Session list while every
   * attempt to remove it produced a "check the remote connection" notice.
   *
   * @param localSessionId - the local mirror Session a user archived.
   * @returns what this attempt did; see {@link RemoteArchiveOutcome}.
   */
  async archiveRemoteFor(localSessionId: string): Promise<RemoteArchiveOutcome> {
    const target = this.mirrorFor(localSessionId)
    if (target === undefined) return { kind: 'not-mirrored' }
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
      // first prompt cannot materialize one after the user archived it, then
      // delete the local draft: there is nothing remote to archive.
      await this.#deleteShadow(localSessionId)
      return { kind: 'no-remote-session' }
    }
    try {
      // Remote first, and the local mirror is detached only once the host agreed.
      // Detaching first was the ordering this file's header removed: a failed
      // archive then left a Session that was still in the list with no façade Agent
      // behind it, so clicking it answered `resume failed … SessionPersistenceNotFound`
      // and the retry the refusal asks for was against a conversation that could no
      // longer open. The refusal is only honest if the row it leaves behind still
      // works.
      await this.#hosts.archiveSession(target.hostId, target.remoteSessionId)
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not archive remote Session %s for local %s: %s',
        target.remoteSessionId,
        localSessionId,
        String(error),
      )
      // Nothing is archived anywhere, so the row stays visible and the caller is
      // about to refuse. The notice is still queued because the sidebar renders a
      // refusal only for running work and logs every other one: this is the
      // channel that actually explains to a person why the row did not go away.
      this.#queueNotice({
        kind: 'remoteArchiveFailed',
        localSessionId,
        hostId: target.hostId,
        remoteSessionId: target.remoteSessionId,
        ui: { key: 'error.remoteArchiveFailed' },
      })
      return { kind: 'failed' }
    }
    // Remote archive succeeded. The shadow is a projection, not a second
    // archive state: delete it rather than hiding it in DSH's local archive set.
    // A draft still in materialization is not a mounted mirror. Its archive
    // archives the remote Session through the existing abandonment path, but it
    // must not leave a worktree-cleanup receipt for a Session that never became
    // the active mirror shown in the sidebar.
    if (drafting === undefined) {
      this.#forgeArchiveReceipts.set(localSessionId, { hostId: target.hostId, remoteSessionId: target.remoteSessionId })
    }
    await this.#deleteShadow(localSessionId)
    return { kind: 'archived', remoteSessionId: target.remoteSessionId }
  }

  /**
   * Unarchive one remote Session from the Settings archive browser and rebuild its shadow.
   *
   * The remote call is the only write. A success is reported as such even when
   * the local shadow cannot be recreated, because the host has already moved the
   * Session out of its archive set; `rebuild` says what happened locally and the
   * next reconciliation can retry an `unavailable` or `failed` shadow. No local
   * archive registry method is involved: shadows are projections, not a second
   * archive state.
   */
  async unarchiveArchivedSession(hostId: string, remoteSessionId: string): Promise<UnarchiveArchivedResult> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined) throw new LocalError('host/not-found', 'unknown host', { details: { hostId } })
    if (host.phase !== 'connected') throw hostNotConnectedError()
    if (!this.#config.mirrorRemote) {
      throw new LocalError('request/invalid', 'mirroring is disabled in this profile', {
        retryable: false,
        ui: { key: 'error.mirrorDisabled' },
      })
    }
    const support = this.archiveSupport(hostId)
    if (support === 'not-connected') throw hostNotConnectedError()
    if (support === 'unsupported') {
      throw new LocalError('mirror/unsupported', `the remote host cannot unarchive a Session, so "${remoteSessionId}" stays archived`, {
        retryable: false,
        details: { hostId, remoteSessionId },
        ui: { key: 'error.remoteArchiveUnsupported' },
      })
    }
    await this.#hosts.unarchiveSession(hostId, remoteSessionId)
    try {
      const localSessionId = await this.ensureRemoteSession(hostId, remoteSessionId)
      if (localSessionId === undefined) return { unarchived: true, rebuild: 'unavailable' }
      return { unarchived: true, localSessionId, rebuild: 'rebuilt' }
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: remote Session %s was unarchived on %s, but its shadow could not be rebuilt: %s',
        remoteSessionId,
        hostId,
        String(error),
      )
      return { unarchived: true, rebuild: 'failed' }
    }
  }

  /**
   * Archive one active remote Session from the Settings workspace browser.
   *
   * The remote archive is the only write and must succeed first; a failure
   * leaves the local shadow untouched. On success the shadow is deleted when
   * one exists, and a deletion failure is reported as `shadow: 'failed'` so the
   * remote success is not misreported and the next sync can finish the cleanup.
   * No local archive registry method is involved.
   */
  async archiveWorkspaceSession(hostId: string, remoteSessionId: string): Promise<ArchiveWorkspaceSessionResult> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined) throw new LocalError('host/not-found', 'unknown host', { details: { hostId } })
    if (host.phase !== 'connected') throw hostNotConnectedError()
    if (!this.#config.mirrorRemote) {
      throw new LocalError('request/invalid', 'mirroring is disabled in this profile', {
        retryable: false,
        ui: { key: 'error.mirrorDisabled' },
      })
    }
    const support = this.archiveSupport(hostId)
    if (support === 'not-connected') throw hostNotConnectedError()
    if (support === 'unsupported') {
      throw new LocalError('mirror/unsupported', `the remote host cannot archive a Session, so "${remoteSessionId}" stays active`, {
        retryable: false,
        details: { hostId, remoteSessionId },
        ui: { key: 'error.remoteArchiveUnsupported' },
      })
    }
    await this.#hosts.archiveSession(hostId, remoteSessionId)
    const localSessionId = this.localSessionId(hostId, remoteSessionId)
    if (localSessionId === undefined) return { archived: true, shadow: 'none' }
    // This is also a real archive completion: the Settings workspace browser
    // may have been the window that removed the shadow, so its later native
    // cleanup query needs the same ephemeral route as the Session archive.
    this.#forgeArchiveReceipts.set(localSessionId, { hostId, remoteSessionId })
    try {
      await this.#deleteShadow(localSessionId)
      return { archived: true, shadow: 'deleted' }
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: remote Session %s was archived on %s, but deleting shadow %s failed: %s',
        remoteSessionId,
        hostId,
        localSessionId,
        String(error),
      )
      return { archived: true, shadow: 'failed' }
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
    this.#claims.queueNotice(notice)
  }

  /**
   * Consume the notices pending for one Session.
   *
   * Called by the claim endpoint so delivery needs no extra request. The caller
   * renders each entry with its own locale; this side never sends prose.
   *
   * Scoped by Session because delivery destroys: a claim from the client showing
   * conversation A must not take conversation B's notice with it. Doing so was
   * silent — the client filtered what it could not place on screen, after the queue
   * had already forgotten it.
   *
   * @param localSessionId the Session now on screen, when there is one.
   * @returns notices to show for it, oldest first.
   */
  takeNotices(localSessionId?: string): MirrorNotice[] {
    return this.#claims.takeNotices(localSessionId)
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
   * The capability gate lives here rather than in the interposer because this is
   * the only place that knows the Session is a mirror: the interposer has to let
   * a draft and an ordinary local Session through to the stock method, so it
   * cannot refuse without first deciding which kind it holds. The two refusals
   * are different answers and must not collapse into one — a disconnected host
   * has no health document, so `supportsAgent` answers false for it exactly as
   * it does for an agent one release behind, and telling a user to reinstall an
   * agent that is merely offline sends them to fix the wrong thing.
   *
   * @param localSessionId - the mirrored Session a user renamed.
   * @param title - the title to store, as the caller framed it.
   * @returns the title the remote accepted, plus this log's current head as the
   * optimistic `seq` a caller reports before the replayed event lands.
   * @throws when the Session is not a mirror, the host is not connected, the
   * agent cannot rename a remote Session, or the host refuses the rename.
   */
  async renameRemoteFor(localSessionId: string, title: string): Promise<{ title: string; seq: number }> {
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending !== undefined && pending.delegate === undefined) {
      return await this.#renameUnstartedBlank(pending, title)
    }
    const target = this.mirrorFor(localSessionId)
    if (target === undefined || target.remoteSessionId === '') {
      throw new Error('this Session is not a remote mirror')
    }
    return await this.#renameKnownRemote(target.hostId, localSessionId, target.remoteSessionId, title)
  }

  /** Forward the raw title to one known remote Session; only success is returned. */
  async #renameKnownRemote(
    hostId: string,
    localSessionId: string,
    remoteSessionId: string,
    title: string,
  ): Promise<{ title: string; seq: number }> {
    const connected = this.#requireConnectedHost(localSessionId, hostId)
    if (!this.#roster.supportsAgent(connected, 'session.rename')) {
      throw outdatedAgent('session rename', connected, localSessionId)
    }
    const accepted = await this.#hosts.renameSession(connected, remoteSessionId, title)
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

  /**
   * Stop following one mirror: no more polls, no more streams, not running.
   *
   * This is the *quiet* stop — a poll that found the Session gone, a remote that
   * reported a lost log, a cold remote that settled. The runtime stays in
   * `#runtimes` and its registration stays with the Host, because the Session is
   * still there and a later `ensureRemoteSession` may pick it up again.
   *
   * The timer is cleared when it exists even though callers inside `#poll` have
   * already had theirs fire: a fired handle is harmless to clear, and clearing
   * unconditionally is what makes this the single definition of "stopped" rather
   * than one of two slightly different ones.
   *
   * @param runtime - the mirror to stop.
   * @param reportIdle - whether the local Agent should be told it went idle. A poll
   *   that stops because the remote is gone does report it; one that stops because
   *   the log diverged has already said something more specific.
   */
  #haltRuntime(runtime: MirrorRuntime, reportIdle: boolean): void {
    runtime.stopped = true
    // Nothing will translate these now, and the runtime is about to be dropped:
    // leaving them behind keeps frames alive past the only code that could send
    // them.
    runtime.replay.pendingAssistantEnds.clear()
    if (runtime.timer !== undefined) clearTimeout(runtime.timer)
    runtime.stream?.abort()
    runtime.assistant?.abort()
    if (reportIdle) this.#setRunning(runtime, false)
  }


  #stopRuntime(localSessionId: string): void {
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime !== undefined) {
      this.#haltRuntime(runtime, true)
      this.#runtimes.delete(localSessionId)
    }
    const registration = this.#registrations.get(localSessionId)
    if (registration === undefined) return
    this.#registrations.delete(localSessionId)
    void registration().catch(error => {
      this.#log.debug('dsh-waypoint: mirror detach failed: %s', String(error))
    })
  }

  /**
   * Delete one shadow Session and every trace of it that belongs to this plugin.
   *
   * This is the only way a mirror leaves the machine: archiving a mirror first
   * asks the remote to archive it, and a remote archive/delete observed by sync
   * lands here too. The operation is local-only: it stops following the remote,
   * detaches the façade Agent and the live Session from DSH's store (which emits
   * `session/disposed` and removes the row), detaches the Session from its
   * workspace accounting, deletes the plugin-owned on-disk Session artifact and
   * drops the in-memory mapping. It never cancels, archives or otherwise writes
   * to the remote host, so a running remote turn keeps running and a rebuilt
   * mirror can follow it from a fresh snapshot.
   *
   * Children of a mirrored subagent are deleted first: once their parent is
   * gone nothing would keep them reachable or prune them later.
   *
   * @param localSessionId - local id of the shadow to remove.
   */
  async #deleteShadow(localSessionId: string): Promise<void> {
    const id = String(localSessionId)
    for (const child of Object.values(this.#sessionRows)) {
      if (child.parentSessionId === id) await this.#deleteShadow(child.localSessionId)
    }
    const entry = Object.entries(this.#sessionRows).find(([, record]) => record.localSessionId === id)
    const pending = this.#pendingBlanks.get(id)
    const anchor = entry?.[1].anchor ?? pending?.anchor
    // Stop following before anything is detached: a stream or poll that wakes
    // during the teardown must see a stopped runtime, not recreate the row.
    const runtime = this.#runtimes.get(id)
    if (runtime !== undefined) {
      this.#haltRuntime(runtime, false)
      this.#runtimes.delete(id)
    }
    const registration = this.#registrations.get(id)
    this.#registrations.delete(id)
    if (registration !== undefined) {
      try {
        await registration()
      } catch (error) {
        this.#log.debug('dsh-waypoint: shadow agent detach failed for %s: %s', id, String(error))
      }
    }
    const detach = this.#sessionDetachers.get(id)
    this.#sessionDetachers.delete(id)
    if (detach !== undefined) {
      try {
        detach()
      } catch (error) {
        this.#log.warn('dsh-waypoint: could not detach shadow Session %s from the store: %s', id, String(error))
      }
    }
    this.#pendingBlanks.delete(id)
    if (anchor !== undefined) {
      for (const workspace of Object.values(this.#workspaceRows)) {
        if (workspace.localWorkspaceId === undefined || workspace.anchor !== anchor) continue
        const row = this.#workspaceRegistry.get(workspace.localWorkspaceId as WorkspaceId)
        if (row === undefined) continue
        try {
          await row.detachSession(id as SessionId)
        } catch (error) {
          this.#log.warn('dsh-waypoint: could not detach shadow Session %s from its workspace: %s', id, String(error))
        }
      }
    }
    if (entry !== undefined) delete this.#sessionRows[entry[0]]
    await this.#removeShadowArtifacts(id)
    if (entry !== undefined || pending !== undefined || runtime !== undefined) {
      await this.#saveCritical().catch(error => {
        this.#log.warn('dsh-waypoint: could not persist deletion of shadow Session %s: %s', id, String(error))
      })
    }
  }

  /**
   * Remove the persisted Session directory a shadow's id owns, if DSH wrote one.
   *
   * Mirrors are in-memory projections, but `sessionData.create` may still have
   * written a header directory under `$DSH_HOME/sessions/<bucket>/<id>`. Leaving
   * it behind would let DSH's next startup adopt the old projection as a local
   * Session. Only a direct child name equal to this local id is touched and only
   * after the path is proved to sit below the sessions root.
   */
  async #removeShadowArtifacts(localSessionId: string): Promise<void> {
    const id = String(localSessionId)
    if (id === '' || id === '.' || id === '..' || basename(id) !== id) {
      this.#log.warn('dsh-waypoint: refusing to remove shadow artifact with unsafe Session id %j', id)
      return
    }
    const root = resolve(this.#dshHome ?? resolveDshHome(), 'sessions')
    let buckets: string[]
    try {
      buckets = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
    } catch {
      return
    }
    for (const bucket of buckets) {
      const target = resolve(root, bucket, id)
      const relation = relative(root, target)
      if (relation === '' || relation.startsWith('..') || resolve(root, relation) !== target) continue
      try {
        await stat(target)
      } catch {
        continue
      }
      try {
        await rm(target, { recursive: true, force: true })
      } catch (error) {
        this.#log.warn('dsh-waypoint: could not remove shadow artifact %s: %s', target, String(error))
      }
    }
  }

  /**
   * Ensure exactly one local mirror per remote Session.
   *
   * Creation is check-then-act across several awaits (workspace and session
   * discovery, snapshot fetch), so a periodic sync and an on-demand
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
     */
  ): Promise<MirrorRecord | undefined> {
    return singleFlight(
      this.#mirrorsInFlight,
      key(host.id, remote.sessionId),
      () => this.#ensureMirrorOnce(host, remote, target, parentLocalId),
    )
  }

  async #ensureMirrorOnce(
    host: HostView,
    remote: RemoteSessionSummary,
    target: MirrorTarget,
    parentLocalId: string | undefined,
  ): Promise<MirrorRecord | undefined> {
    if (this.#anchorRemoved(host.id, target.anchor)) return undefined
    const ref = key(host.id, remote.sessionId)
    const existing = this.#sessionRows[ref]
    let reuse: Session | undefined
    if (existing !== undefined) {
      const expectedRole = parentLocalId === undefined ? 'top-level' : 'subagent'
      const storedRole = existing.parentSessionId === undefined ? 'top-level' : 'subagent'
      if (expectedRole !== storedRole || existing.parentSessionId !== parentLocalId) {
        // A previous on-demand call may have built the remote child as an
        // ordinary top-level mirror, or under a different local parent. It can
        // never self-heal through the fast path above, so delete it and seed
        // the correct role fresh.
        await this.#deleteShadow(existing.localSessionId)
        delete this.#sessionRows[ref]
      }
    }
    const current = this.#sessionRows[ref]
    if (current !== undefined) {
      const live = this.#sessions.get(current.localSessionId as SessionId)
      const header = live?.header
      const headerMatchesRole = parentLocalId === undefined
        ? header !== undefined && header.origin !== 'subagent' && header.parentSession === undefined
        : header !== undefined && header.origin === 'subagent' && String(header.parentSession ?? '') === parentLocalId
      if (live !== undefined && !headerMatchesRole) {
        await this.#deleteShadow(current.localSessionId)
        delete this.#sessionRows[ref]
      }
    }
    const kept = this.#sessionRows[ref]
    if (kept !== undefined) {
      const live = this.#sessions.get(kept.localSessionId as SessionId)
      const runtime = this.#runtimes.get(kept.localSessionId)
      if (live !== undefined && runtime !== undefined && (!runtime.stopped || !remote.live)) {
        await this.#attach(parentLocalId === undefined ? target.workspace : undefined, live.id)
        if (this.#anchorRemoved(host.id, target.anchor) || this.#disposed) return undefined
        runtime.remoteLive = remote.live
        if (remote.live) this.#startStream(runtime)
        this.#syncAssistantStream(runtime)
        return kept
      }
      if (live !== undefined) {
        // A draft being materialized keeps the local Session the user is
        // looking at; a stopped runtime is revived on its live Session. Only a
        // cold record (no live Session) is deleted and seeded fresh below.
        reuse = await this.#teardownStalled(kept)
      } else {
        await this.#deleteShadow(kept.localSessionId)
      }
    }

    // Read *before* the anchor exists, as this did before pages were added. The
    // order is load-bearing: a local removal that lands while the snapshot is in
    // flight is what the `#anchorRemoved` check below is for, and creating the
    // anchor first would make that check answer about a directory this call had
    // just made.
    const snapshot = await this.#mergeCompactionSpansIntoSeed(
      host.id,
      remote.sessionId,
      await this.#deepenSeedWindow(
        host.id,
        remote.sessionId,
        await this.#hosts.snapshot(host.id, remote.sessionId, this.#config.mirrorMaxEvents),
      ),
    )
    const anchor = target.anchor
    await mkdir(anchor, { recursive: true })
    if (this.#anchorRemoved(host.id, anchor) || this.#disposed) return undefined
    const built = this.#buildSeedWindow(snapshot, parentLocalId, remote.sessionId)
    if (built === undefined) return undefined
    // The recording `#appendEvent` makes, for the window that never reaches it: a
    // seeded projection is what `workingDirectory.get` answers with after a
    // restart, so the `/cd` it carries is the panel's first runner directory.
    for (const event of built.events) this.#attribution.noteReplayedDirectory(host.id, event)
    // Seeded history carries attachment references too — the reason a mirrored
    // Session opened after a restart showed blank images until now. There is no
    // runtime yet, so these are fetched by coordinates and the failures are
    // logged rather than thrown: one unreachable object must not stop the seed.
    await seedAttachments(this.#forAttachments(), this.#hosts, host.id, built.filtered)

    const context: SeedContext = { host, remote, target, anchor }
    if (reuse !== undefined && kept !== undefined) {
      return this.#reattachExisting(context, kept as MirrorRecord, reuse, snapshot, built)
    }
    // Every creation gets a fresh local identity. The remote snapshot is the
    // only history a shadow has, so there is nothing to resume under an old id.
    const localId = parentLocalId === undefined ? `session-${randomUUID()}` : remote.sessionId
    const session = await this.#createSeeded(context, localId, built, parentLocalId)
    if (session === undefined) return undefined
    const record = this.#persistRecord(context, ref, kept, session, localId, built, snapshot, parentLocalId)
    if (this.#anchorRemoved(host.id, anchor) || this.#disposed) {
      await this.#saveCritical()
      return undefined
    }
    await this.#mountRuntime(record, session, snapshot, built.seqMap, built.latestTurn, remote.live, built.seededChanges)
    // A seed announced these turns without passing through the projection, so
    // their summaries were never fetched. Doing it here keeps the card readable
    // the moment a client can see the event, which is what the other two paths
    // guarantee by fetching before they append.
    await runBounded([...built.seededChanges.values()], MIRROR_PASS_CONCURRENCY, async turn => {
      await this.#prefetchTurn(localId, {
        hostId: host.id,
        remoteSessionId: remote.sessionId,
        turn,
      })
    })
    // A top-level shadow keeps its workspace grouping; a subagent is addressed
    // by its parent Session and must never be attached to the workspace row.
    await this.#attach(parentLocalId === undefined ? target.workspace : undefined, session.id)
    this.#log.info(
      'dsh-waypoint: mirrored remote session %s as local %s',
      remote.sessionId,
      localId,
    )
    return record
  }

  /** Stop whatever is still attached to a record whose runtime is gone. */
  async #teardownStalled(existing: MirrorRecord): Promise<Session | undefined> {
    const live = this.#sessions.get(existing.localSessionId as SessionId)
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
    return live
  }

  /** Re-attach a live local Session (a materializing draft or stopped mirror) and replay its snapshot. */
  async #reattachExisting(
    context: SeedContext,
    record: MirrorRecord,
    reuse: Session,
    snapshot: SessionSnapshot,
    built: SeedBuild,
  ): Promise<MirrorRecord | undefined> {
    const { remote, target, anchor } = context
    await this.#attach(record.parentSessionId === undefined ? target.workspace : undefined, reuse.id)
    if (this.#anchorRemoved(context.host.id, anchor) || this.#disposed) return undefined
    await this.#mountRuntime(
      record,
      reuse,
      snapshot,
      new Map(),
      built.latestTurn,
      false,
    )
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined || runtime.stopped) return undefined
    await this.#replaySnapshot(runtime, snapshot)
    await this.#saveCritical()
    if (remote.live) {
      runtime.remoteLive = true
      this.#startStream(runtime)
      this.#syncAssistantStream(runtime)
    }
    this.#log.info(
      'dsh-waypoint: reattached remote session %s to local %s',
      remote.sessionId,
      reuse.id,
    )
    return record
  }

  /**
   * Build the seed window, its filters and the tables both seed paths read.
   *
   * Pure with respect to the service: it reads the snapshot, the parent Session id
   * and the remote Session id, and touches no mirror state. That is what lets the
   * window rule be exercised from one `SessionSnapshot`, and it is why the two
   * side effects of seeding — recording replayed directories and fetching
   * attachments — stay in the caller.
   *
   * @param snapshot - the remote snapshot the mirror just fetched.
   * @param parentLocalId - the parent Session, when this mirror is a subagent.
   * @param remoteSessionId - the remote Session, for diagnostics only.
   * @returns the window and its tables, or undefined when the child cannot be seeded.
   */
  /**
   * Widen a truncated snapshot toward the configured window, page by page.
   *
   * A snapshot is bounded by one reply, so a Session longer than that bound comes
   * back marked `truncated` and the mirror silently kept only the newest part of
   * it. `mirrorMaxEvents` says how much history this side wants, and the paged read
   * is what makes that a setting rather than a coincidence of reply size.
   *
   * The rule `seedWindow` enforces — a seed starts on a complete turn — is
   * untouched: pages are read backwards and the *window* still decides its own
   * boundary, so widening it can only move that boundary earlier, never into the
   * middle of a turn.
   *
   * A host without the page capability is refused explicitly: the route is part
   * of the current agent contract, so its absence means the host runs an older
   * agent that must be reinstalled.
   *
   * @param hostId - host the Session lives on.
   * @param remoteSessionId - remote Session being seeded.
   * @param snapshot - the newest page, already fetched.
   * @returns a snapshot at least as wide as the first one.
   */
  async #deepenSeedWindow(
    hostId: string,
    remoteSessionId: string,
    snapshot: SessionSnapshot,
  ): Promise<SessionSnapshot> {
    const wanted = this.#config.mirrorMaxEvents
    if (!snapshot.truncated || snapshot.events.length >= wanted) return snapshot
    if (!this.#hosts.supportsAgent(hostId, 'session.event-page')) {
      throw outdatedAgent('seed history read', hostId)
    }
    let events = [...snapshot.events]
    let oldest = events[0]?.seq ?? 0
    // Bounded by `wanted` rather than by a page count: the loop stops when the
    // window is deep enough, when the log runs out, or when a page adds nothing —
    // the last of which is what keeps a host with an incomplete log from spinning.
    while (events.length < wanted && oldest > 0) {
      const count = Math.min(wanted - events.length, wanted)
      let page
      try {
        page = await this.#hosts.eventPage(hostId, remoteSessionId, Math.max(oldest - count, 0), count)
      } catch {
        break
      }
      if (page.events.length === 0) break
      const first = page.events[0]?.seq ?? oldest
      if (first >= oldest) break
      events = [...page.events, ...events]
      oldest = first
    }
    return { ...snapshot, events, truncated: oldest > 0 }
  }

  /**
   * Fetch the missing remote events of one replace range, bounded and staged.
   *
   * Shared by the live backfill and the seed merge. A page holds a contiguous
   * slice of the durable log, so the missing runs are read run by run, in order,
   * until every seq in each run is present. Nothing is returned unless all of
   * them were read: a partial range would let a checkpoint replace only part of
   * what it summarised, or make a seed claim history it does not hold. A host
   * host without the page capability is refused explicitly; a failed request, a
   * page that makes no progress, or a budget shortfall all answer nothing.
   *
   * @param hostId - host the Session lives on.
   * @param remoteSessionId - remote Session being read.
   * @param ranges - missing remote ranges, ascending and disjoint.
   * @param budget - most remote events this read may request in total.
   * @returns the fetched events in ascending seq order, or undefined.
   */
  async #fetchRemoteSpanEvents(
    hostId: string,
    remoteSessionId: string,
    ranges: readonly { first: number; last: number }[],
    budget: number,
  ): Promise<RemoteSessionEvent[] | undefined> {
    if (!this.#hosts.supportsAgent(hostId, 'session.event-page')) {
      throw outdatedAgent('compaction history read', hostId)
    }
    const needed = ranges.reduce((sum, range) => sum + (range.last - range.first + 1), 0)
    if (needed > budget) return undefined
    const staged = new Map<number, RemoteSessionEvent>()
    for (const range of ranges) {
      let from = range.first
      while (from <= range.last) {
        const remaining = range.last - from + 1
        const allowance = budget - staged.size
        if (allowance <= 0) return undefined
        const count = Math.min(remaining, allowance)
        let page: RemoteSessionEventPage
        try {
          page = await this.#hosts.eventPage(hostId, remoteSessionId, from, count)
        } catch (error) {
          this.#log.warn(
            'dsh-waypoint: could not read remote events %s–%s of %s for a compaction span: %s',
            String(from),
            String(range.last),
            remoteSessionId,
            error instanceof Error ? error.message : String(error),
          )
          return undefined
        }
        if (page.events.length === 0) return undefined
        let furthest = from - 1
        for (const event of page.events) {
          if (event.seq < from || event.seq > range.last) continue
          if (!staged.has(event.seq)) {
            if (staged.size >= budget) return undefined
            staged.set(event.seq, event)
          }
          furthest = Math.max(furthest, event.seq)
        }
        if (furthest < from) return undefined
        const next = Math.max(page.nextSeq, furthest + 1)
        if (next <= from) return undefined
        if (next > range.last) break
        if (!page.more) return undefined
        from = next
      }
    }
    const events: RemoteSessionEvent[] = []
    for (const range of ranges) {
      for (let seq = range.first; seq <= range.last; seq += 1) {
        const event = staged.get(seq)
        if (event === undefined) return undefined
        events.push(event)
      }
    }
    return events
  }

  /**
   * Merge the events a seed's compaction checkpoint needs but its window lost.
   *
   * Opening a long compressed Session serves only its newest tail, so a
   * checkpoint whose replace span reaches before that tail used to be dropped and
   * the mirror showed only the command line. The host's explicit page route is
   * the same one `#deepenSeedWindow` uses; here it fills just the seqs a
   * checkpoint cites that the snapshot does not hold, and only when every one of
   * them can be read inside `mirrorMaxEvents`. The merged events are sorted by
   * seq so `seedWindow` still decides its complete-turn boundary, and a boundary
   * or budget that cannot reach the span start leaves today's drop in place.
   *
   * @param hostId - host the Session lives on.
   * @param remoteSessionId - remote Session being seeded.
   * @param snapshot - the (possibly deepened) snapshot.
   * @returns the snapshot, widened only when a checkpoint span was completed.
   */
  async #mergeCompactionSpansIntoSeed(
    hostId: string,
    remoteSessionId: string,
    snapshot: SessionSnapshot,
  ): Promise<SessionSnapshot> {
    const present = new Set(snapshot.events.map(event => event.seq))
    const candidates: Array<{ event: RemoteSessionEvent; span: { startSeq: number; endSeq: number } }> = []
    for (const event of snapshot.events) {
      if (!isCompactionCheckpoint(event)
        && event.type !== 'compaction/summary' && event.type !== 'compaction/prune') continue
      const span = compactionSpanOf(event)
      if (span === undefined) continue
      if (missingRemoteRanges(span, present, this.#config.mirrorMaxEvents)?.length === 0) continue
      candidates.push({ event, span })
    }
    // No checkpoint needs any seq the snapshot lacks: an ordinary seed must not
    // touch the host capability probe at all (and some compositions have no such
    // probe to call).
    if (candidates.length === 0) return snapshot
    let budget = this.#config.mirrorMaxEvents
    let merged = [...snapshot.events]
    let changed = false
    for (const { span } of candidates) {
      const ranges = missingRemoteRanges(span, present, budget)
      if (ranges === undefined || ranges.length === 0) continue
      const fetched = await this.#fetchRemoteSpanEvents(hostId, remoteSessionId, ranges, budget)
      if (fetched === undefined) continue
      const additions = fetched.filter(item => !present.has(item.seq))
      if (additions.length === 0) continue
      const candidate = [...merged, ...additions].sort((left, right) => left.seq - right.seq)
      // `seedWindow` may still drop the opening partial turn of a truncated seed.
      // A boundary that cannot reach the span start would leave only part of the
      // checkpoint's range in the seed, so it keeps today's drop instead.
      const windowed = seedWindow({ ...snapshot, events: candidate })
      if ((windowed.events[0]?.seq ?? 0) > span.startSeq) continue
      merged = candidate
      for (const item of additions) present.add(item.seq)
      budget -= additions.length
      changed = true
    }
    if (!changed) return snapshot
    // The merge filled a span inside the window, not the window's missing
    // prefix; `deepen` and `seedWindow` still own the start boundary.
    return { ...snapshot, events: merged }
  }

  #buildSeedWindow(
    snapshot: SessionSnapshot,
    parentLocalId: string | undefined,
    remoteSessionId: string,
  ): SeedBuild | undefined {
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
    // range survived only as injected context or as a remote header. Those then
    // degraded to `append`, which is not a replacement, so the summary rendered as
    // an ordinary user bubble instead of the command's card.
    //
    // The rule is "this event would be projected", which is the union of two
    // facts: `isInjectedContext` drops a message, and a `local-only` type is
    // rewritten here rather than replayed. Asking `eventRole` rather than naming a
    // type is what keeps this filter and the classification table from drifting: a
    // hand-written exception for one remembered type would seed the next
    // `local-only` type silently.
    //
    // `local-only` covers this plugin's own `plugin:dsh-waypoint/` records, so they
    // are dropped here while every *remote* `plugin:` record is kept: a remote
    // record is remote content, and filtering it out with the prefix left the
    // projection it feeds permanently empty with nothing reporting it. `toSeedEvent`
    // carries its `ignorable` marker onto the seed, which is what makes DSH read the
    // seeded node as a record rather than an unrecognised required event.
    const seedableBeforeQueueCheck = seedEvents.filter(event =>
      !isInjectedContext(event) && eventRole(event.type) !== 'local-only')
    const seedable = seedableInboxEvents(seedableBeforeQueueCheck)
    if (seedable.length !== seedableBeforeQueueCheck.length) {
      this.#log.warn(
        'dsh-waypoint: dropped %d inbox splice(s) from the seed window of %s; their queue state precedes the window',
        seedableBeforeQueueCheck.length - seedable.length,
        remoteSessionId,
      )
    }
    const seedMap = new Map(seedable.map((event, index) => [event.seq, index]))
    const afterCheckpoints = seedable.filter(event =>
      !(isCompactionCheckpoint(event) && localSpan(event, seedMap) === undefined))
    const replayMap = new Map(afterCheckpoints.map((event, index) => [event.seq, index]))
    const suppressedCompactions = new Set<string>()
    for (const event of afterCheckpoints) {
      if (event.type !== 'compaction/summary' || !unrepresentableRemoteEvent(event, replayMap)) continue
      const id = compactionIdOf(event)
      if (id !== undefined) suppressedCompactions.add(id)
    }
    const filtered = afterCheckpoints.filter(event => {
      if (unrepresentableRemoteEvent(event, replayMap)) return false
      const id = compactionIdOf(event)
      return id === undefined || !suppressedCompactions.has(id)
    })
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
      this.#log.warn(
        'dsh-waypoint: subagent %s has no descriptor in its mirror window; skipping its local mirror',
        remoteSessionId,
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
    return { events: withoutRemoteHeaders, filtered, seqMap, latestTurn, seedEndSeq, questionAnchor, seededChanges }
  }

  /**
   * Create the local Session a fresh mirror is seeded into.
   *
   * @param context - the host, remote Session, placement and anchor.
   * @param localId - the local Session id this mirror is being given.
   * @param built - the seed window built for the same snapshot.
   * @param parentLocalId - the parent Session, when this mirror is a subagent.
   * @returns the created Session, or undefined when seeding failed.
   */
  async #createSeeded(
    context: SeedContext,
    localId: string,
    built: SeedBuild,
    parentLocalId: string | undefined,
  ): Promise<Session | undefined> {
    const { remote, anchor } = context
    const { events, seqMap, questionAnchor } = built
    let session: Session
    try {
      const seed = events.map((event, index) => toSeedEvent(event, index, seqMap, localId))
      // The anchor must precede every `tool/call` in the folded log, so it goes
      // first. It is a local-only event: it is never sent to the remote and
      // carries no remote seq, which is why it is not in `seqMap`.
      if (questionAnchor !== undefined) seed.unshift(questionAnchor)
      const remoteCreatedAt = Date.parse(remote.createdAt)
      // A mirrored Session keeps the remote's creation instant so the two logs sort the
      // same way, and a subagent mirror keeps its parent. The seed is the folded remote
      // history; see {@link #createSession} for why this is four steps now.
      session = (await this.#createSession(localId as SessionId, {
        cwd: anchor,
        createdAt: Number.isFinite(remoteCreatedAt) ? remoteCreatedAt : Date.now(),
        ...parentLocalId === undefined
          ? {}
          : { origin: 'subagent' as const, parentSession: parentLocalId as SessionId },
      }, seed)).session
    } catch (error) {
      this.#log.warn('dsh-waypoint: could not seed mirror for %s: %s', remote.sessionId, String(error))
      return undefined
    }
    try {
      await this.#sessions.flush(session)
    } catch (error) {
      this.#log.debug('dsh-waypoint: mirror flush failed: %s', String(error))
    }
    return session
  }

  /**
   * Write the record one freshly seeded mirror is mapped by, and return it.
   *
   * The record is stored before the caller's last anchor check, so a workspace
   * removed during seeding still leaves a record for the removal pass to retire
   * rather than an unmapped local Session.
   *
   * @param context - the host, remote Session, placement and anchor.
   * @param ref - the mirror key of that remote Session.
   * @param existing - the record this mount replaces, when one was already stored.
   * @param session - the local Session just seeded.
   * @param localId - its id, as the record stores it.
   * @param built - the seed window the session was seeded from.
   * @param snapshot - the snapshot the window came from.
   * @param parentLocalId - the parent Session, when this mirror is a subagent.
   * @returns the stored record.
   */
  #persistRecord(
    context: SeedContext,
    ref: string,
    existing: MirrorRecord | undefined,
    session: Session,
    localId: string,
    built: SeedBuild,
    snapshot: SessionSnapshot,
    parentLocalId: string | undefined,
  ): MirrorRecord {
    const { host, remote, anchor } = context
    const seedEndSeq = built.seedEndSeq
    const record: MirrorRecord = existing === undefined
      ? {
          hostId: host.id,
          remoteSessionId: remote.sessionId,
          localSessionId: localId,
          anchor,
          ...parentLocalId === undefined ? {} : { parentSessionId: parentLocalId },
          lastSeq: (seedEndSeq ?? snapshot.cursor - 1) + 1,
          localSeqAtLastSeq: session.seq,
          updatedAt: this.#clock.stamp(),
        }
      : {
          ...existing,
          localSessionId: localId,
          anchor,
          parentSessionId: parentLocalId,
          lastSeq: (seedEndSeq ?? snapshot.cursor - 1) + 1,
          localSeqAtLastSeq: session.seq,
          updatedAt: this.#clock.stamp(),
        }
    this.#sessionRows[ref] = record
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
   * but headers and dropped context — which proved "nothing" and clamped `lastSeq` to 1,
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
        this.#log.warn(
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
      this.#log.warn(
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
   * Both the mirror's Session log and its position are in memory, so this is a
   * check inside one mounted runtime: an existing Session handed to a fresh
   * runtime may already hold content the record does not account for. When it
   * does, replaying from `lastSeq` appends events the transcript already holds.
   *
   * `localSeqAtLastSeq` is the local log length at the moment `lastSeq` last
   * advanced, which makes the check cheap: anything appended since then is
   * either the mirror's own bookkeeping — `model/selection`, the anchor, a
   * pinned title, a plugin record — or evidence that the transcript already
   * contains mirrored content the record does not account for. Only the second
   * case means the floor is behind the log, and it is exactly the one a
   * duplicated replay leaves behind: an assistant message or a tool call cannot
   * be produced locally.
   *
   * @param record - the mounted mirror's record.
   * @param session - its live local Session.
   * @returns the first unaccounted local seq, or undefined when the record is
   *   consistent with the transcript.
   */
  #transcriptBeyondRecord(record: MirrorRecord, session: Session): number | undefined {
    const placed = record.localSeqAtLastSeq
    if (session.seq <= placed) return undefined
    for (const event of session.snapshotEvents()) {
      if (event.seq < placed) continue
      // One predicate, not a set plus a prefix test: `isMirrorLocalAppend` folds
      // the `plugin:` class in, which is the second half of what this loop used
      // to spell out by hand.
      if (isMirrorLocalAppend(event.type)) continue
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
    markPlaced(record, session)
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
    return spanInsideWindow(runtime.replay, event)
  }

  async #mountRuntime(
    record: MirrorRecord,
    session: Session,
    snapshot: SessionSnapshot,
    remoteToLocalSeq: Map<number, number>,
    latestTurn: number,
    live: boolean,
    seededChanges: ReadonlyMap<number, number> = new Map(),
  ): Promise<void> {
    // Reconcile the mapping against the local log before anything replays.
    // `lastSeq` lives with this runtime, while the events belong to the Session,
    // so the two can disagree when a runtime is rebuilt over an existing Session:
    // replaying from a stale `lastSeq` then duplicates history, and trusting a
    // mapping whose nodes are gone points at nothing.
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
    // The seed bypasses `#appendEvent`, so no `turn/start` project has happened
    // for history the mount was built from. Read the local turn boundary once:
    // a seeded log whose last turn is still open is a remote turn that may be
    // running, and reporting idle until the next poll would hide Stop from the
    // user and let `whenIdle()` resolve immediately.
    const seededOpenTurn = turnBoundaryState(this.#projections, session)?.openTurnStartSeq != null
    const runtime = {
      // Identity.
      record,
      agent: null as unknown as MirrorAgent,
      session,
      // Following lifecycle.
      timer: undefined,
      stream: undefined,
      streamHealthy: false,
      remoteLive: live,
      assistant: undefined,
      running: seededOpenTurn,
      stopped: false,
      lastError: null,
      waiters: [],
      // Position and replay.
      replay: createReplayState(record, {
        remoteToLocalSeq,
        changesTurns: new Map(seededChanges),
        compaction: CompactionLedger.fromLocalEvents(
          session.snapshotEvents() as Iterable<{ readonly type?: unknown; readonly data?: unknown }>,
        ),
      }),
      applyingRemote: false,
      latestTurn,
      awaitingTurn: null,
      // Streaming assistant.
      assistantAttempt: undefined,
      durableAssistantSteps: new Set(),
      // Pending sends, queue and in-flight model pick.
      pendingUsers: [],
      pending: undefined,
      pendingReadGeneration: 0,
      // Card de-duplication.
      expiredQuestions: new Set(),
      expiredApprovals: new Set(),
      remoteAnswered: new Set(),
      approvalCalls: new Map(),
      // Convergence, terminal state and once-per-runtime warnings.
      pollFailures: 0,
      notFoundStreak: 0,
      noiseWarned: false,
      diverged: undefined,
    } satisfies MirrorRuntime
    if (beyondRecord !== undefined) {
      this.#log.warn(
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
    const detach = await this.#enterAgentScope(record.localSessionId, agent)
    // A draft's queue belongs to the Agent the Host has registered for it — the
    this.#runtimes.set(record.localSessionId, runtime)
    this.#registrations.set(record.localSessionId, async () => { detach(); await agent.scope.dispose() })
    // A profile with mirroring switched off never runs a sync pass, so `#syncHost`
    // never gets to attach the per-host streams. A Session can still exist there:
    // a draft started in a mirrored workspace materializes on the host without a
    // catalog pass. Without these streams the remote's approval or question has no
    // local card at all, and the remote tool call waits for an answer nobody can
    // give. Attaching on mount covers every host that has a mirror to show.
    const hostForStreams = this.#hosts.list().find(item => item.id === record.hostId)
    if (hostForStreams !== undefined) this.#ensureHostStreams(hostForStreams)
    this.#approvals.flush(record)
    this.#questions.flush(record)
    // The queue belongs to the owning host, so a mount reads it rather than
    // draining it: what this side shows is the host's own answer, and the last
    // answer it replayed is what a disconnected mirror falls back to.
    void this.#refreshPending(runtime).catch(error => {
      this.#log.debug(
        'dsh-waypoint: could not read the pending queue of %s: %s',
        record.remoteSessionId,
        String(error),
      )
    })
    await this.#saveCritical()
    this.#schedule(runtime)
    if (live) {
      this.#startStream(runtime)
      this.#syncAssistantStream(runtime)
    }
    // A mount is the second chance to *notice* a latched goal, for a Session that
    // diverged while nothing was mounted. It only reports: see `#noticeLatchedGoal`.
    this.#noticeLatchedGoal(runtime)
  }

  /**
   * Report a latched goal projection, once, without acting on it.
   *
   * A latch is the one failure a replay cannot leave: `applyGoalProjection` keeps
   * the first event it could not place and answers every later event with that
   * same state, so the banner freezes at a value that still looks valid. The only
   * recovery is a different log, and this method deliberately does not build one.
   *
   * Reporting is the whole reaction, because recovery is not this side's to
   * perform on its own. A mirrored Session holds no persisted log: reopening it
   * re-seeds from the host snapshot, and that is exactly what would fix a fold
   * that latched on an event the replay filter has since learned to keep. So the
   * remedy already exists, costs the user one click, and moves nothing they are
   * looking at unless they ask — which is why latching a rebuild onto a poll timer
   * would be a strictly worse way to get the same result.
   *
   * A mount and a poll tick both call this, and both stay cheap: one projection
   * read, no round trip, and nothing at all for a healthy mirror.
   *
   * @param runtime - the mirror just mounted or replayed into.
   */
  /**
   * Whether a mirrored Session's goal fold has latched, and why.
   *
   * The check runs after every replay step rather than on a timer, because the
   * latch happens *during* a replay: the event that triggers it is the one just
   * appended, and the state is frozen from that moment on. Reading `failure` is
   * also the only way to tell "the host has no goal" from "this side stopped
   * listening" — both are the same `current: null` otherwise.
   *
   * @param runtime - the mirror just replayed into.
   * @returns the latched reason, or undefined while the fold is healthy.
   */
  #latchedGoal(runtime: MirrorRuntime): string | undefined {
    return goalProjectionState(this.#projections, runtime.session)?.failure ?? undefined
  }

  #noticeLatchedGoal(runtime: MirrorRuntime): void {
    const failure = this.#latchedGoal(runtime)
    if (failure === undefined) return
    // Once per runtime. The poll runs on a timer, so without this the user would
    // get a toast per tick for a condition that has not changed.
    if (runtime.latchedGoalNoticed === true) return
    runtime.latchedGoalNoticed = true
    this.#log.warn(
      'dsh-waypoint: the goal of %s stopped folding (%s); it stays at that value until the Session is reopened',
      runtime.record.remoteSessionId,
      failure,
    )
    this.#queueNotice({
      kind: 'mirrorGoalLatched',
      localSessionId: runtime.record.localSessionId,
      ui: { key: 'toast.mirrorGoalLatched' },
    })
  }

  /**
   * Enter one freshly built Agent with the Host, reclaiming a stale registration.
   *
   * An occupied id is reclaimed only when `#registrations` still holds *our*
   * disposer for it: any other occupant is somebody else's Agent and stays loud.
   * The scope is disposed on both failure paths, because it holds claims on the
   * composition — leaking one leaks it for the life of the process, once per
   * failed mount.
   *
   * @param localSessionId - the Session whose registration this is.
   * @param agent - the façade to register.
   * @returns the function that detaches it, for `#registrations`.
   */
  async #enterAgentScope(
    localSessionId: string,
    agent: RemoteMirrorAgent,
  ): Promise<() => void> {
    try {
      return this.#agents.enter(agent as never)
    } catch (error) {
      const stale = this.#registrations.get(localSessionId)
      if (!isAlreadyRegisteredError(error) || stale === undefined) {
        await agent.scope.dispose()
        throw error
      }
      await stale()
      this.#registrations.delete(localSessionId)
      try {
        return this.#agents.enter(agent as never)
      } catch (retryError) {
        await agent.scope.dispose()
        throw retryError
      }
    }
  }

  #schedule(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed) return
    // One timer per runtime, not one per reason to wait. A prompt schedules a
    // poll and so does the end of every poll; without this the earlier handle
    // is orphaned — invisible while the process runs, but `dispose` clears only
    // the last one, so an orphan outlives the mirror and keeps the process alive
    // for a whole poll interval after the work is done.
    if (runtime.timer !== undefined) clearTimeout(runtime.timer)
    runtime.timer = setTimeout(
      // Through the gate, which is why this is the only place a scheduled poll
      // starts: a tick that cannot get a lane waits instead of adding another
      // `snapshot` to the tunnel. `#poll` catches everything it can fail with,
      // and the trailing `catch` is the second belt — the promise now comes from
      // the gate, and an unhandled rejection on it would end the process during
      // a teardown race that is already shutting the mirror down.
      () => {
        void this.#polls.run(runtime.record.hostId, () => this.#poll(runtime)).catch((error: unknown) => {
          this.#log.warn(
            'dsh-waypoint: mirror poll %s threw: %s',
            runtime.record.remoteSessionId,
            String(error),
          )
        })
      },
      mirrorPollDelayMs(runtime.streamHealthy, runtime.pollFailures, this.#config.mirrorPollMs),
    )
  }

  /**
   * Bring one mirrored Session up to date now, instead of on the next poll tick.
   *
   * **Only tests call this.** `#ensureMirrorOnce` returns early while a runtime is
   * live, so on a mounted mirror the poll timer is the only incremental path the
   * plugin itself takes; the fixture's `poll()` helper and the mirror suites are
   * what drive a tick deterministically instead of waiting out `mirrorPollMs`.
   * An earlier version of this comment claimed `sync()` settled a freshly mounted
   * Session with it, which it never did — the wrong claim is what would have led
   * someone to add a second caller next to the timer.
   *
   * Kept rather than removed: it is not dead code, it is a test seam. That check
   * is `test/support/mirror-fixture.ts`'s `poll()` —
   * every mirror suite drives its polls through it — plus the direct callers in
   * `mirror-poll-backoff`, `mirror-projection-lock`, `mirror-replay-duplicate` and
   * `mirror-continuation`. Deleting it would mean deleting the way determinism is
   * asserted in this package.
   *
   * It goes through the same {@link PollGate} as the timer, because the gate answers
   * "how many `snapshot` reads may be in flight at once". A caller that skipped it
   * would make that bound a lie precisely in the process that has both paths, and
   * the review that added the gate to the timer found this second door open.
   *
   * @internal
   * @param remoteSessionId the remote Session to advance.
   * @returns false when the Session is not mirrored, has no live runtime, or the
   *   service is being torn down — the gate settles unrun work as `undefined` and
   *   `#poll` answers `void`, so a disposal is read from the flag rather than from
   *   the gate's own answer.
   */
  async advance(remoteSessionId: string): Promise<boolean> {
    const record = Object.values(this.#sessionRows)
      .find(candidate => candidate.remoteSessionId === remoteSessionId)
    if (record === undefined) return false
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined) return false
    if (this.#disposed) return false
    // A rejecting `#poll` is already contained there, so nothing needs catching; the
    // `await` is what makes "advance" mean "this tick finished".
    await this.#polls.run(record.hostId, () => this.#poll(runtime))
    return true
  }

  async #poll(runtime: MirrorRuntime): Promise<void> {
    if (runtime.stopped || this.#disposed) return
    try {
      const local = this.#sessions.get(runtime.session.id)
      if (local === undefined) {
        this.#haltRuntime(runtime, false)
        return
      }
      const includePending = this.#hosts.supportsAgent(runtime.record.hostId, 'session.snapshot-pending')
      const pendingGeneration = includePending ? this.#nextPendingGeneration(runtime) : undefined
      const snapshot = await this.#hosts.snapshot(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        this.#config.mirrorMaxEvents,
        runtime.record.lastSeq > 0 ? runtime.record.lastSeq : undefined,
        includePending,
      )
      if (runtime.stopped || this.#disposed) return
      // A remote that restarted can resume its sequence numbers from the start.
      // That is a different history under the same id, so stop and say so
      // rather than silently overwriting what the user already read.
      if (this.#detectDivergence(runtime, snapshot)) {
        return
      }
      // Whether this pass advanced the mirror's position, read before the
      // replay. The position is memory-only, so a pass that advances it writes
      // nothing: `mirrors.json` holds workspace bindings and test visibility, not
      // where any Session has got to.
      const lastSeqBefore = runtime.record.lastSeq
      await this.#replaySnapshot(runtime, snapshot)
      // The remote answered: the ladder, the streak and the reported failure are
      // over until something fails again.
      runtime.pollFailures = 0
      runtime.notFoundStreak = 0
      runtime.lastError = null
      // The queue belongs to the owner and the snapshot is authoritative for it.
      // A capable host returns it in the same round trip; an older host gets one
      // sequential read inside this poll's lane. Either path stays inside the
      // gate and applies only if no newer read has started in the meantime.
      if (pendingGeneration !== undefined) {
        if (snapshot.pending !== undefined) this.#applyPending(runtime, pendingGeneration, snapshot.pending)
        else {
          this.#log.debug(
            'dsh-waypoint: snapshot for %s omitted pending input',
            runtime.record.remoteSessionId,
          )
        }
      } else {
        try {
          await this.#readPendingInLane(runtime)
        } catch (error) {
          this.#log.debug(
            'dsh-waypoint: could not refresh the pending queue of %s: %s',
            runtime.record.remoteSessionId,
            String(error),
          )
        }
      }
      this.#settleColdRemote(runtime, snapshot)
      runtime.remoteLive = snapshot.live
      if (runtime.record.lastSeq !== lastSeqBefore) {
        runtime.record.updatedAt = this.#clock.stamp()
      }
      if (snapshot.live && !runtime.stopped) this.#startStream(runtime)
      this.#syncAssistantStream(runtime)
      // After the replay, so a latch the replay just produced is what gets
      // noticed. Reporting only: this path runs on a timer, and a rebuild from a
      // timer would replace the Session under a user who never asked.
      this.#noticeLatchedGoal(runtime)
    } catch (error) {
      if (this.#disposed) return
      const message = error instanceof Error ? error.message : String(error)
      // One report per distinct failure: `runtime.lastError` is the previous
      // round's message, so a repeat is a log line nobody needs at warn level.
      if (runtime.lastError === message) {
        this.#log.debug('dsh-waypoint: mirror poll %s still failing: %s', runtime.record.remoteSessionId, message)
      } else {
        this.#log.warn('dsh-waypoint: mirror poll %s failed: %s', runtime.record.remoteSessionId, message)
      }
      runtime.lastError = message
      runtime.pollFailures += 1
      // Only "the Session is gone" ends the follow. Authentication and protocol
      // failures are repaired on the host (a reinstall, a new token) and the
      // mirror must pick itself back up when they are, so they back off instead
      // of stopping for good.
      const code = remoteFailureCode(error)
      runtime.notFoundStreak = code === 'session/not-found' ? runtime.notFoundStreak + 1 : 0
      if (runtime.notFoundStreak >= NOT_FOUND_STOP_STREAK) {
        this.#haltRuntime(runtime, false)
        this.#log.warn(
          'dsh-waypoint: remote Session %s is gone from its host; mirror stopped following it',
          runtime.record.remoteSessionId,
        )
        return
      }
      this.#schedule(runtime)
      return
    }
    this.#schedule(runtime)
  }

  /**
   * Decide what a poll that found no live remote log means for this mirror.
   *
   * A remote with no in-memory log is what a restart leaves behind, and also what a
   * turn still running there looks like from here — so it can justify stopping the
   * local Agent only when the mirrored log agrees the turn is over. Otherwise the
   * honest answer is "not observable from here", which is not "finished".
   *
   * Nothing is written either way: the turn is the remote's, and a cold remote's
   * own `turn/end`s are already in this projection. What the decision changes is
   * what this side *reports* — a closed-but-running mirror is the backstop for a
   * prompt the remote accepted and never started, without which `running` stays
   * true forever and every later prompt queues behind a turn nobody is running.
   *
   * @param runtime - the mirror this poll belongs to.
   * @param snapshot - what the poll read; only `live` and `cursor` are consulted.
   */
  #settleColdRemote(runtime: MirrorRuntime, snapshot: SessionSnapshot): void {
    if (snapshot.live || runtime.record.lastSeq < snapshot.cursor) return
    const boundary = turnBoundaryState(this.#projections, runtime.session)
    // `openTurnStartSeq` is `number | null`: set when a turn opens, `null` once it
    // ends. `!= null` therefore covers both "no projection" and "says closed".
    const turnStillOpen = boundary?.openTurnStartSeq != null
    if (runtime.running && !turnStillOpen) {
      this.#setRunning(runtime, false)
    } else if (turnStillOpen) {
      runtime.lastError = 'remote has no live log for an open turn; waiting for it to come back'
    }
    if (runtime.running) return
    this.#haltRuntime(runtime, false)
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
      // The floor is this runtime's own in-memory position, which was never read
      // back from disk; a snapshot cursor behind it is therefore evidence about
      // the remote log rather than about a write this side may have lost.
      runtime.diverged = { reason: `remote cursor ${String(snapshot.cursor)} is behind mirror ${String(last)}` }
      this.#haltRuntime(runtime, true)
      this.#log.warn(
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
    // No lock here: the loop below awaits a summary and attachment fetch per event,
    // which is the window in which the SSE stream can project the same seq, and
    // `#projectEvent` is where that window is covered. Taking the lock around this
    // call instead would deadlock — the lock is per mirror and not re-entrant.
    await this.#replaySnapshotLocked(runtime, snapshot)
  }

  /**
   * The body of {@link #replaySnapshot}, run with this mirror's projection lock held.
   *
   * @param runtime - the mirror being advanced.
   * @param snapshot - the remote page to project.
   */
  async #replaySnapshotLocked(runtime: MirrorRuntime, snapshot: SessionSnapshot): Promise<void> {
    if (runtime.diverged !== undefined) return
    if (snapshot.truncated && (snapshot.events[0]?.seq ?? 0) > runtime.record.lastSeq) {
      const first = snapshot.events[0]?.seq
      this.#log.warn(
        'dsh-waypoint: remote log for %s skipped ahead to seq %s (window %d); the gap is marked in the transcript',
        runtime.record.remoteSessionId,
        String(first ?? snapshot.cursor),
        this.#config.mirrorMaxEvents,
      )
      this.#noteGap(runtime, runtime.record.lastSeq, (first ?? snapshot.cursor) - 1)
      // `#adoptSnapshotSequence` rather than a bare assignment, for the reason the
      // gap branch below gives: the verified replay window this mount restored
      // describes a numbering the jump has just left behind, and a window that
      // predates the hole keeps answering questions about it. `#remoteBoundaryFor`
      // skips every table entry outside the window, so a fork asked for a message
      // the transcript does show is answered with the newest event *inside* the
      // stale range — a cut one turn earlier than the user pointed at, with no
      // error — and `#spanInsideWindow` refuses a replacement whose span the log
      // does hold. Neither is a safe failure the user can see. The entries below
      // `first` are still valid and stay: adopting drops only those at or beyond
      // the new position.
      this.#adoptSnapshotSequence(runtime, first ?? snapshot.cursor)
    }
    for (const event of snapshot.events) {
      // The steady-state poll asks the remote for a delta, but an older agent
      // ignores `from` and answers with the newest window anyway. Everything
      // below the mirror's position has already been consumed, so skipping it
      // here keeps it out of `#projectEvent` — no projection lock, no replay
      // bookkeeping. `#projectEventLocked` still re-checks under the lock, so
      // this early exit never carries the duplicate decision on its own.
      if (event.seq < runtime.record.lastSeq) continue
      const outcome = await this.#projectEvent(runtime, event, 'snapshot')
      if (outcome !== 'past-gap') continue
      // A gap is not an error to retry: the snapshot is the authority on the remote
      // log, so adopt its sequence and rebuild the mapping from it. Throwing here
      // would make `#poll` replay the same snapshot forever, reporting the same gap
      // on every tick.
      //
      // Read the floor *before* adopting: `#noteGap`'s `from` is where the mirror
      // actually stood, and adopting first would name the far side of the hole.
      const hole = { from: runtime.record.lastSeq, to: event.seq - 1 }
      this.#noteGap(runtime, hole.from, hole.to)
      this.#adoptSnapshotSequence(runtime, event.seq)
      // Adopting may have moved the floor past this event (it deletes every mapping
      // entry at or beyond the hole), so project it only if it is still next.
      if (event.seq >= runtime.record.lastSeq) await this.#projectEvent(runtime, event, 'snapshot')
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
    // Read the old position before overwriting it: the log line is the only
    // record of where the mirror stood, and printing the new value twice says
    // nothing.
    const previous = runtime.record.lastSeq
    new ReplayEngine(runtime.replay).adoptSnapshot(nextSeq, runtime.session.seq)
    this.#log.warn(
      'dsh-waypoint: remote log for %s jumped to seq %s (was %s); realigned from the snapshot',
      runtime.record.remoteSessionId,
      String(nextSeq),
      String(previous),
    )
  }

  /**
   * Run one projection step with exclusive access to this mirror's tables.
   *
   * Both arrival paths go through here. The section handed over covers the whole
   * decide → fetch → append → record unit, not just the append: the awaits inside
   * are exactly where the other loop can slip in.
   *
   * @param runtime - the mirror whose tables the work moves.
   * @param work - the step; it may await, and must not re-enter this method.
   * @returns whatever the step returns.
   */
  /**
   * Project one remote event, deciding first whether it may be projected at all.
   *
   * Both arrival paths — the snapshot replay and the live stream — have to answer the
   * same question before they append anything: is this event exactly the next one this
   * mirror is owed, already consumed, or past a hole? The answer comes from one place
   * because the three outcomes have *different* repairs (`session-events.md` §5): a
   * duplicate is ignored, a gap is handed to the next snapshot, and only a divergent
   * tail stops the mirror. Four copies of that comparison had accumulated — two in the
   * replay path, two in the stream — and a change to one of them would not have failed
   * anything, because the lock guarantees mutual exclusion, not agreement.
   *
   * This runs under the projection lock, and the position is re-read *inside* it: the
   * other loop may have projected this seq (or a later one) while this one was
   * awaiting the fetches of an earlier event. That await is the reason the whole
   * decide → fetch → append → record unit is the critical section rather than just the
   * append.
   *
   * @param runtime the mirror being advanced.
   * @param event the remote event to consider.
   * @returns what happened, so a caller can log or stop accordingly. `duplicate` and
   *   `past-gap` are ordinary: a reconnect replays, and a gap is repaired by the next
   *   snapshot, not by this call.
   */
  async #projectEvent(
    runtime: MirrorRuntime,
    event: RemoteSessionEvent,
    origin: 'snapshot' | 'stream',
  ): Promise<'duplicate' | 'past-gap' | 'projected' | 'skipped'> {
    return this.#projectionStep(runtime, () => this.#projectEventLocked(runtime, event, origin))
  }

  /**
   * The projection step, run with this mirror's lock already held.
   *
   * Split from {@link #projectEvent} so a compaction backfill can happen inside
   * the same critical section — before `#appendEvent` decides placement — without
   * re-entering the non-reentrant lock. Nothing here may call `#projectEvent` or
   * `#projectionStep`.
   *
   * @param runtime the mirror being advanced.
   * @param event the remote event to consider.
   * @returns what happened, for the caller to log or stop accordingly.
   */
  async #projectEventLocked(
    runtime: MirrorRuntime,
    event: RemoteSessionEvent,
    origin: 'snapshot' | 'stream',
  ): Promise<'duplicate' | 'past-gap' | 'projected' | 'skipped'> {
    // Re-read both guards inside the lock: another pass may have consumed this seq
    // or advanced the floor past it while this one waited for a lane.
    if (runtime.stopped || this.#disposed) return 'duplicate' as const
    const incoming = new ReplayEngine(runtime.replay).incoming(event.seq)
    if (incoming === 'duplicate') return 'duplicate' as const
    if (incoming === 'past-gap') {
      // A gap is not a failure, and `lastError` is the field that says "the mirror's
      // last reported failure" — the poll clears it on every successful pass and uses
      // it to suppress a repeating warning, so writing a gap there made a healthy
      // mirror look like a failing one and left the string behind for good once the
      // stream returned. The caller decides what to do about the hole; this answers
      // only that one is there.
      return 'past-gap' as const
    }
    const compactionId = compactionIdOf(event)
    if (compactionId !== undefined && runtime.replay.compaction.isSuppressed(compactionId)) {
      this.#skipEvent(runtime, event.seq)
      return 'skipped' as const
    }
    const backfillSpan = compactionSpanOf(event)
    const needsBackfill = backfillSpan !== undefined && (
      compactionShadowMissing(event, runtime.replay.remoteToLocalSeq)
      || (isCompactionCheckpoint(event)
        && (!replacementResolves(event, runtime.replay.remoteToLocalSeq) || !this.#spanInsideWindow(runtime, event))
        && !this.#spanAlreadyBackfilled(runtime, event))
    )
    if (needsBackfill) {
      const complete = await this.#backfillCompactionSpan(runtime, event)
      if (!complete) {
        if (event.type === 'compaction/summary') this.#suppressCompaction(runtime, event)
        this.#skipEvent(runtime, event.seq)
        return 'skipped' as const
      }
    }
    if ((event.type === 'compaction/summary' || event.type === 'compaction/prune')
      && unrepresentableRemoteEvent(event, runtime.replay.remoteToLocalSeq)) {
      if (event.type === 'compaction/summary') this.#suppressCompaction(runtime, event)
      this.#skipEvent(runtime, event.seq)
      return 'skipped' as const
    }
    // Where the local log stood before this event. `#appendEvent` appends through the
    // Session, so the delta is exactly "did a node get placed".
    const localBefore = runtime.session.seq
    let skipped = false
    try {
      // Fetch first, then project, on every path: the card's `summary()` read is
      // synchronous and the image loader does not retry a miss, so the bytes have to
      // be in the local store before any client can observe the event. The stream
      // skipped both for a while, which is how a live `read_image` result could end
      // up permanently blank.
      await this.#prefetchChanges(runtime, event)
      await prefetchAttachments(this.#forAttachments(), this.#hosts, runtime, event)
      this.#appendEvent(runtime, event, origin)
    } catch (error) {
      // One event the local projection rejects must not freeze every event after it.
      // Skipping keeps the mirror live; the transcript records the hole so the loss
      // is visible rather than silent.
      skipped = true
      this.#noteSkipped(runtime, event, error)
    }
    this.#noteProjection(runtime, event, runtime.session.seq > localBefore)
    if (skipped) this.#skipEvent(runtime, event.seq)
    else this.#advancePosition(runtime, event)
    return skipped ? 'skipped' as const : 'projected' as const
  }

  async #projectionStep<T>(runtime: MirrorRuntime, work: () => Promise<T>): Promise<T> {
    const key = runtime.record.localSessionId
    let lock = this.#projectionLocks.get(key)
    if (lock === undefined) {
      lock = new ProjectionLock()
      this.#projectionLocks.set(key, lock)
    }
    const entered = await lock.run(work)
    // A `dispose` during a step must not leave the map holding a lock nothing
    // will ever take again; the runtime is gone with it.
    if (runtime.stopped && this.#projectionLocks.get(key) === lock) this.#projectionLocks.delete(key)
    return entered
  }

  /**
   * Record one successfully projected event.
   *
   * The single advance path for both arrival loops, so they cannot disagree about
   * what "consumed" means: extend the proved range, remember where the local log
   * stood, move the remote position past it.
   *
   * @param runtime - the mirror that projected it.
   * @param event - the remote event.
   */
  #advancePosition(runtime: MirrorRuntime, event: RemoteSessionEvent): void {
    new ReplayEngine(runtime.replay).advance(event.seq, runtime.session.seq)
  }

  /**
   * Record one event the local projection rejected, moving the position past it.
   *
   * A poison event must not freeze every later one, and it must not be retried
   * forever either: the seq is remembered as skipped and the position advances, so
   * the transcript records one hole instead of the mirror stalling.
   *
   * @param runtime - the mirror that rejected it.
   * @param remoteSeq - the event's remote seq.
   */
  #skipEvent(runtime: MirrorRuntime, remoteSeq: number): void {
    new ReplayEngine(runtime.replay).skip(remoteSeq, runtime.session.seq)
  }

  /**
   * Report an event that advanced `lastSeq` without leaving a node behind.
   *
   * `lastSeq` tracks the remote position; the local Session has its own seq
   * space, so the two values legitimately differ. What must not differ is
   * progress: every consumed event that is not dropped by design should have
   * appended a node. When one does not, this line is the only durable record that
   * the mirror fell behind — otherwise the symptom is a `mirrors.json` `lastSeq`
   * ahead of the session's own last seq, with nothing saying which event caused
   * it.
   *
   * A filtered event is routine and logs at debug — with one exception. A
   * dropped `user/message` is not routine, because the sources it carries are
   * *conversation*: an automatic turn, a relay from another agent, a schedule or
   * a webhook. A filter that treated every non-human source as noise would drop a
   * goal round here, at debug, and the only visible symptom would be a goal banner
   * that stopped following the host days later. That warning is
   * repeated once per Session (`noiseWarned`), because a single prompt-shaped
   * source the table forgot would otherwise print on every poll forever.
   *
   * @param runtime - the mirror that consumed the event.
   * @param event - the remote event.
   * @param grew - whether the local log gained a node.
   */
  #noteProjection(
    runtime: MirrorRuntime,
    event: RemoteSessionEvent,
    grew: boolean,
  ): void {
    if (grew) return
    if (runtime.replay.skippedRemoteSeqs.has(event.seq)) return
    if (isInjectedContext(event) || unplaceableCheckpoint(event, runtime.replay.remoteToLocalSeq)
      || unrepresentableRemoteEvent(event, runtime.replay.remoteToLocalSeq)) {
      // A source the table names is dropped by design, and saying so at debug is
      // right. A source it does *not* name is dropped on the structural half of the
      // rule — a declared `ContextForm` — which is the one path where a producer
      // meaning to open a real turn could disappear silently. That distinction is
      // the whole reason the warn exists: the goal failure was found by noticing an
      // unexplained drop, not by a test.
      const source = event.type === 'user/message'
        ? (event.data as { source?: { kind?: unknown; form?: unknown } }).source
        : undefined
      if (source !== undefined && !INJECTED_CONTEXT_SOURCES.has(String(source.kind))
        && runtime.noiseWarned !== true) {
        runtime.noiseWarned = true
        this.#log.warn(
          'dsh-waypoint: dropped remote user message (seq %s) for %s because it declares the context form %s; if that producer opens real turns, name it in INJECTED_CONTEXT_SOURCES in mirror/events.ts',
          String(event.seq),
          runtime.record.remoteSessionId,
          String(source.form),
        )
        return
      }
      this.#log.debug(
        'dsh-waypoint: filtered remote %s (seq %s) for %s by design',
        event.type,
        String(event.seq),
        runtime.record.remoteSessionId,
      )
      return
    }
    this.#log.warn(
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
    this.#log.warn(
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
   *
   * The injected record writer commits an `ignorable: true` record, which is
   * exactly what a reader-side annotation is: the projection skips it, and it
   * never reaches the remote. A failed write is reported and leaves no marker.
   */
  #appendPlaceholder(runtime: MirrorRuntime, detail: MirrorLogGap): void {
    try {
      this.#recordWriter.append(runtime.session, PLUGIN_RECORD, detail)
      return
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not record a log gap for %s: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  #startStream(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed || runtime.stream !== undefined) return
    const controller = new AbortController()
    runtime.stream = controller
    runtime.streamHealthy = false
    void this.#followStream(runtime, controller).finally(() => {
      if (runtime.stream !== controller) return
      runtime.stream = undefined
      runtime.streamHealthy = false
      if (!runtime.stopped && !this.#disposed) this.#schedule(runtime)
    })
  }

  // ==========================================================================
  // 6. Event replay and streaming
  //
  // The remote log arriving here: the poll, the SSE stream, the assistant
  // frames, and the sequence mapping that keeps all three in one history.
  //
  // Entry points: #poll, #followStream, #appendEvent
  // ==========================================================================

  async #followStream(runtime: MirrorRuntime, controller: AbortController): Promise<void> {
    const signal = controller.signal
    try {
      for await (const frame of this.#hosts.followSessionEvents(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        runtime.record.lastSeq,
        signal,
      )) {
        if (runtime.stopped || this.#disposed || signal.aborted) return
        if (frame.type === 'end') return
        if (frame.type === 'ready') {
          if (runtime.stream === controller && !runtime.stopped && !this.#disposed) {
            runtime.streamHealthy = true
            this.#schedule(runtime)
          }
          continue
        }
        if (frame.type !== 'event') continue
        const event = frame.event
        // The outer check is an early exit only: it keeps a replayed suffix from
        // taking a lane and a lock just to be told it is a duplicate. The decision
        // itself is `#projectEvent`'s, taken under the lock below.
        if (event.seq < runtime.record.lastSeq) continue
        if (event.seq !== runtime.record.lastSeq) {
          // A gap is not a failure, and `lastError` is the field that says "the
          // mirror's last reported failure" — `#poll` clears it on every successful
          // pass and uses it to suppress a repeating warning, so writing a gap there
          // made a healthy mirror look like a failing one and left the string behind
          // for good once the stream returned. The gap ends this stream and the
          // snapshot replay repairs it; the log line is where it belongs.
          this.#log.warn(
            'dsh-waypoint: live stream for %s is at seq %s while the mirror is at %s; handing the gap to the '
              + 'snapshot replay',
            runtime.record.remoteSessionId,
            String(event.seq),
            String(runtime.record.lastSeq),
          )
          return
        }
        // The whole decide → fetch → append → record unit runs under the projection
        // lock inside `#projectEvent`, which re-reads the position after taking it:
        // the poll may have projected this seq (or a later one) while this loop was
        // awaiting the fetches of an earlier event.
        const outcome = await this.#projectEvent(runtime, event, 'stream')
        if (outcome === 'past-gap') {
          // A gap that appeared while this stream was running rather than before it
          // started: the same handling as the pre-check above, for the same reason.
          this.#log.warn(
            'dsh-waypoint: live stream for %s reached seq %s after the mirror advanced past it; handing the gap '
              + 'to the snapshot replay',
            runtime.record.remoteSessionId,
            String(event.seq),
          )
          return
        }
        if (outcome !== 'duplicate') {
          runtime.record.updatedAt = this.#clock.stamp()
        }
      }
    } catch (error) {
      if (signal.aborted || runtime.stopped || this.#disposed) return
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#log.warn(
        'dsh-waypoint: mirror stream %s failed: %s',
        runtime.record.remoteSessionId,
        runtime.lastError,
      )
    }
  }

  #appendEvent(runtime: MirrorRuntime, event: RemoteSessionEvent, origin: 'snapshot' | 'stream'): void {
    // A remote `/cd` names a directory in that host's world, and this is where its
    // spelling first becomes a string the rest of the process will spawn from.
    // Recorded before the projection below: the pair describes the remote, not this
    // log, so it stays correct even if the append is rejected.
    this.#attribution.noteReplayedDirectory(runtime.record.hostId, event)
    if (event.type === 'agent-preset/selected' || event.type === 'workspace-root/change') {
      try {
        this.#catalogInvalidate?.(runtime.record.localSessionId, runtime.record.hostId)
      } catch (error) {
        this.#log.debug('dsh-waypoint: catalog invalidation failed: %s', String(error))
      }
    }
    // A preset switch replayed from the remote is the mirror's own committed
    // record, but the rc5 client caches command/skill compositions per Session
    // and only drops them when the Host announces `agent-preset/selected`
    // (`dsh-client-ui-commands` resets that Session's directory; ui-skill
    // clears). The hook above only invalidates this plugin's remote catalog
    // cache and aliases; announce the Host event for the local mirror id so
    // the browser's own caches follow the remote's switch as they do locally.
    // This is a soft invalidation hint only: nothing is written and a missing
    // listener or a rejected emit is contained.
    if (event.type === 'agent-preset/selected') {
      const preset = (event.data as { agentPreset?: unknown } | undefined)?.agentPreset
      if (typeof preset === 'string' && preset !== '') {
        try {
          const announce = this.#ctx.emit as unknown as (name: string, sessionId: string, agentPreset: string) => void
          announce.call(this.#ctx, 'agent-preset/selected', runtime.record.localSessionId, preset)
        } catch (error) {
          this.#log.debug('dsh-waypoint: agent-preset/selected announcement failed: %s', String(error))
        }
      }
    }
    // A browser answering a card this side is also showing. The decision is a
    // Remote Session fact, so the replay is how it reaches this mirror; the
    // listener has to run before the append so a card closed here cannot be
    // re-opened by the same pass, and it runs either way because the audit event
    // itself is bookkeeping the mirror may drop.
    this.#noteRemoteAnswer(runtime, event)
    const before = localSeq(runtime.session)
    runtime.applyingRemote = true
    let mappedSeq: number | undefined
    try {
      if (!isInjectedContext(event) && !unplaceableCheckpoint(event, runtime.replay.remoteToLocalSeq)
        && !unrepresentableRemoteEvent(event, runtime.replay.remoteToLocalSeq)
        && this.#spanInsideWindow(runtime, event)) {
        mappedSeq = appendRemoteEvent(
          runtime.session,
          remapRemoteEvent(event, runtime.replay.remoteToLocalSeq, runtime.replay.skippedRemoteSeqs, runtime.record.localSessionId),
          runtime,
          this.#recordWriter,
        )
      }
    } finally {
      runtime.applyingRemote = false
    }
    this.#recordProjectedEvent(runtime, event, before, mappedSeq)
    const placed = mappedSeq !== undefined || localSeq(runtime.session) > before
    if (placed && (event.type === 'compaction/start' || event.type === 'compaction/end')) {
      runtime.replay.compaction.observe(event)
    }
    if (event.type === 'model/selection') {
      // The host's own record of the choice has arrived, so the in-flight value
      // this side was showing is no longer needed — and keeping it would let a
      // stale pick outlive the fact that replaced it. The replayed event is the
      // answer from here on.
      runtime.pendingSelection = undefined
      runtime.selectionUnconfirmed = false
      runtime.selectionEpoch = (runtime.selectionEpoch ?? 0) + 1
      runtime.selectionGeneration = (runtime.selectionGeneration ?? 0) + 1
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
      this.#setRunning(runtime, false)
      const reason = typeof event.data === 'object' && event.data !== null
        ? (event.data as { reason?: { kind?: unknown } }).reason?.kind
        : undefined
      // The remote drains its own queue at its own turn and step boundaries, so
      // there is nothing to hand it here: what this side needs is the resulting
      // queue, and that is one read away. An aborted turn is the same case — the
      // remote's cancel keeps the inbox unless the caller drops it, and the read
      // reports whichever it chose.
      void reason
      if (origin === 'stream') {
        void this.#refreshPending(runtime).catch(error => {
          this.#log.debug(
            'dsh-waypoint: could not refresh the pending queue of %s: %s',
            runtime.record.remoteSessionId,
            String(error),
          )
        })
      }
    }
  }

  /**
   * Record the local-seq bookkeeping for one event that was placed in the log.
   *
   * Shared by the live projection path and the compaction backfill so the
   * mapping table, the `workspace/changes` turn index and the flush of any
   * assistant end frame waiting on this remote seq cannot drift apart. Live-only
   * state (pending selection, durable assistant steps, turn running) stays in
   * the caller: a backfilled event is historical, not this mount's current
   * turn boundary.
   *
   * @param runtime - the mirror that placed the event.
   * @param event - the remote event.
   * @param before - local seq before the append attempt.
   * @param mappedSeq - local seq the append reported, when it returned one.
   */
  #recordProjectedEvent(
    runtime: MirrorRuntime,
    event: RemoteSessionEvent,
    before: number,
    mappedSeq: number | undefined,
  ): void {
    const flushed = new ReplayEngine(runtime.replay)
      .recordProjected(event, before, localSeq(runtime.session), mappedSeq)
    if (flushed !== undefined) this.#flushAssistantEnd(runtime, flushed)
  }

  /**
   * Close one compaction transaction locally when its remote summary cannot be
   * represented, and suppress the rest of that transaction while it replays.
   *
   * `compaction/start` was already appended when the summary arrived, so simply
   * dropping the summary would leave an open lock that every following turn
   * crosses. The synthetic error end is the one legal way to close it without a
   * summary; the checkpoint and the remote end for the same id are then skipped.
   *
   * @param runtime - the mirror whose transaction is being closed.
   * @param event - the unrepresentable summary event.
   */
  #suppressCompaction(runtime: MirrorRuntime, event: RemoteSessionEvent): void {
    const data = event.data as { compactionId?: unknown }
    const compactionId = typeof data.compactionId === 'string' ? data.compactionId : undefined
    if (compactionId === undefined) return
    const active = runtime.replay.compaction.suppress(compactionId)
    if (active === undefined) return
    runtime.applyingRemote = true
    try {
      const append = runtime.session.append.bind(runtime.session) as (...args: unknown[]) => unknown
      append('compaction/end', {
        compactionId: active.compactionId,
        ...active.sourceCommandId === undefined ? {} : { sourceCommandId: active.sourceCommandId },
        turn: active.turn,
        error: SYNTHETIC_COMPACTION_END_ERROR,
      })
      runtime.replay.compaction.closedSynthetically()
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not close unrepresentable compaction %s of %s: %s',
        compactionId,
        runtime.record.remoteSessionId,
        error instanceof Error ? error.message : String(error),
      )
    } finally {
      runtime.applyingRemote = false
    }
  }

  /**
   * Rebuild a compaction span whose replace/shadow range lies outside this
   * mount's proved range by fetching the missing remote events first.
   *
   * Runs inside the projection lock, before the citing summary/prune/checkpoint
   * is appended. A host without the page capability is refused when the missing
   * range is fetched; a failed, incomplete, over-budget or deliberately skipped
   * range appends nothing and returns false so the caller drops the citing event
   * (and closes an open compaction consistently where necessary). Everything
   * fetched is validated and staged before a single local append, but
   * `Session.append` is append-only and cannot be rolled back: if a later
   * append fails, the prefix that already landed is accounted for (the record's
   * local watermark, and a proved range ending before the failed event) and
   * never claimed as the whole span.
   *
   * @param runtime - the mirror about to project the citing event.
   * @param source - the compaction event whose remote span is missing.
   * @returns whether the full span is now represented locally.
   */
  async #backfillCompactionSpan(runtime: MirrorRuntime, source: RemoteSessionEvent): Promise<boolean> {
    if (runtime.stopped || this.#disposed) return true
    const span = compactionSpanOf(source)
    if (span === undefined) return true
    const hostId = runtime.record.hostId
    const remoteSessionId = runtime.record.remoteSessionId
    for (let seq = span.startSeq; seq <= span.endSeq; seq += 1) {
      if (runtime.replay.skippedRemoteSeqs.has(seq)) {
        this.#log.debug(
          'dsh-waypoint: not backfilling compaction span %s–%s of %s: seq %s was deliberately skipped',
          String(span.startSeq),
          String(span.endSeq),
          remoteSessionId,
          String(seq),
        )
        return false
      }
    }
    const present = new Set(runtime.replay.remoteToLocalSeq.keys())
    const budget = this.#config.mirrorMaxEvents
    const ranges = missingRemoteRanges(span, present, budget)
    if (ranges === undefined) {
      this.#log.warn(
        'dsh-waypoint: compaction span %s–%s of %s exceeds the backfill budget (%d events)',
        String(span.startSeq),
        String(span.endSeq),
        remoteSessionId,
        budget,
      )
      return false
    }
    if (ranges.length === 0) return true
    const fetched = await this.#fetchRemoteSpanEvents(hostId, remoteSessionId, ranges, budget)
    if (fetched === undefined) return false
    // Every event the checkpoint names must now be accounted for: already mapped,
    // or fetched in full. Anything else means the page could not prove the span.
    const fetchedSeqs = new Set(fetched.map(event => event.seq))
    for (let seq = span.startSeq; seq <= span.endSeq; seq += 1) {
      if (!present.has(seq) && !fetchedSeqs.has(seq)) {
        this.#log.warn(
          'dsh-waypoint: compaction span %s–%s of %s is incomplete (missing remote seq %s); keeping the command line only',
          String(span.startSeq),
          String(span.endSeq),
          remoteSessionId,
          String(seq),
        )
        return false
      }
    }
    const selectedBeforeReplayFilter = fetched.filter(event =>
      !isInjectedContext(event) && eventRole(event.type) !== 'local-only')
    // A surface replacement can only be laid over a log that holds at least one
    // node from the span; a span made only of injected context or local-only
    // records has nothing to replace and is dropped rather than appended.
    const prospectiveAll = new Map(runtime.replay.remoteToLocalSeq)
    let prospectiveLocal = localSeq(runtime.session)
    for (const event of selectedBeforeReplayFilter) {
      if (!prospectiveAll.has(event.seq)) prospectiveAll.set(event.seq, prospectiveLocal)
      prospectiveLocal += 1
    }
    const selected = selectedBeforeReplayFilter.filter(event =>
      !unrepresentableRemoteEvent(event, prospectiveAll))
    const prospective = new Map(runtime.replay.remoteToLocalSeq)
    let nextLocal = localSeq(runtime.session)
    for (const event of selected) {
      if (!prospective.has(event.seq)) prospective.set(event.seq, nextLocal)
      nextLocal += 1
    }
    if (localRangeSpan(span.startSeq, span.endSeq, prospective) === undefined) {
      this.#log.debug(
        'dsh-waypoint: compaction span %s–%s of %s holds no placeable local node; keeping the command line only',
        String(span.startSeq),
        String(span.endSeq),
        remoteSessionId,
      )
      return false
    }
    try {
      for (const event of selected) {
        await this.#prefetchChanges(runtime, event)
        await prefetchAttachments(this.#forAttachments(), this.#hosts, runtime, event)
      }
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: could not prefetch compaction span %s–%s of %s: %s',
        String(span.startSeq),
        String(span.endSeq),
        remoteSessionId,
        error instanceof Error ? error.message : String(error),
      )
      return false
    }
    let appended = 0
    for (const event of selected) {
      this.#attribution.noteReplayedDirectory(hostId, event)
      runtime.applyingRemote = true
      let mappedSeq: number | undefined
      const before = localSeq(runtime.session)
      try {
        mappedSeq = appendRemoteEvent(
          runtime.session,
          remapRemoteEvent(
            event,
            runtime.replay.remoteToLocalSeq,
            runtime.replay.skippedRemoteSeqs,
            runtime.record.localSessionId,
          ),
          runtime,
          this.#recordWriter,
        )
      } catch (error) {
        this.#log.warn(
          'dsh-waypoint: could not append backfilled remote %s (seq %s) of %s: %s',
          event.type,
          String(event.seq),
          remoteSessionId,
          error instanceof Error ? error.message : String(error),
        )
        // The fetch is all-or-nothing, but appending is not: the events already
        // appended are in the (append-only) local log, so account for them as a
        // proved prefix rather than leaving the record's watermark behind the
        // transcript. The failed seq and everything after it stay unproved, so
        // the checkpoint is dropped instead of placed over half a card.
        if (appended > 0) {
          this.#markPlaced(runtime.record, runtime.session)
          if (event.seq > span.startSeq) {
            this.#recordBackfilledSpan(runtime, { startSeq: span.startSeq, endSeq: event.seq - 1 })
          }
        }
        return false
      } finally {
        runtime.applyingRemote = false
      }
      appended += 1
      this.#recordProjectedEvent(runtime, event, before, mappedSeq)
    }
    // The transcript now holds remote nodes older than `lastSeq`; without this
    // the next mount would read them as content the record failed to account for.
    this.#markPlaced(runtime.record, runtime.session)
    this.#recordBackfilledSpan(runtime, span)
    return true
  }

  /**
   * Remember a remote range this mount proved by backfilling every event in it.
   *
   * Ranges are merged when they touch so `spanInsideWindow` answers over the
   * union without the list growing per compaction.
   *
   * @param runtime - the mirror that proved the range.
   * @param span - remote replace bounds whose every seq was fetched or held.
   */
  #recordBackfilledSpan(runtime: MirrorRuntime, span: { startSeq: number; endSeq: number }): void {
    const ranges = [...(runtime.replay.backfilledSpans ?? []), { first: span.startSeq, last: span.endSeq }]
      .sort((left, right) => left.first - right.first)
    const merged: { first: number; last: number }[] = []
    for (const range of ranges) {
      const last = merged.at(-1)
      if (last !== undefined && range.first <= last.last + 1) {
        last.last = Math.max(last.last, range.last)
      } else {
        merged.push({ ...range })
      }
    }
    runtime.replay.backfilledSpans = merged
  }

  /**
   * Whether this event's replace span is already inside a proved backfilled range.
   *
   * A checkpoint that was rebuilt once — or whose fetched events were appended
   * by a previous attempt — must not be fetched again on a later replay.
   *
   * @param runtime - the mirror that would place the event.
   * @param event - the checkpoint about to be replayed.
   * @returns true when the span already lies inside a proven backfilled range.
   */
  #spanAlreadyBackfilled(runtime: MirrorRuntime, event: RemoteSessionEvent): boolean {
    const span = replaceSpanOf(event)
    if (span === undefined) return false
    return (runtime.replay.backfilledSpans ?? []).some(
      range => span.startSeq >= range.first && span.endSeq <= range.last,
    )
  }

  #onLocalSessionEvent(session: Session, event: SessionEvent): void {
    const candidate = event as unknown as { type?: string; data?: unknown }
    const runtime = [...this.#runtimes.values()].find(item => item.session.id === session.id)
    if (runtime === undefined || runtime.stopped) return
    if (candidate.type === 'session/title' || candidate.type === 'session/title-llm-request') return
    if (candidate.type !== 'model/selection' && candidate.type !== 'sandbox/mode') return
    if (runtime.applyingRemote) return
    // Neither knob is forwarded from here, and the difference matters.
    //
    // A `sandbox/mode` needs nothing at all: the switch itself is forwarded as
    // the `/permission <preset>` command the host already owns
    // (`setPermissionPresetOnHost`), its answer carries all three events, and the
    // projection reads the replayed `sandbox/mode` directly. Forwarding a local
    // append as well would push a value this machine merely replayed, so a mode
    // another client had just switched would be put back.
    //
    // A `model/selection` keeps a *reused draft* honest — a Session materialized
    // with its own node carries it into the mirror, and the Agent's options are
    // what the selector reads until the remote's first replay lands.
    if (candidate.type === 'sandbox/mode') return
    const selection = toMirrorSelection(candidate.data)
    if (selection === undefined) return
    delete runtime.agent.options.reasoningEffort
    Object.assign(runtime.agent.options, selection)
  }

  #defaultSelection(): MirrorModelSelection | undefined {
    const defaults = this.#defaultModelService
    return toMirrorSelection(defaults?.currentSelection?.())
  }

  /**
   * The model selection a blank draft starts under.
   *
   * Two sources, in order, and the order is the point. The local
   * default-model service answers first because it is what the operator's own
   * profile is configured to use. It is not always there, though — a profile
   * that composes no default-model service (a throwaway acceptance home, for
   * one) leaves this side with no opinion about which route to run.
   *
   * The second source is the host's own catalog, whose `default` is the route
   * *it* would use. Asking was the fix: the previous fallback was a hardcoded
   * `deepseek-official`, which describes this repository's fleet rather than the
   * machine the Session runs on. On a host whose only credential is a different
   * route, the first prompt of every new conversation died with `no API key for
   * provider route "deepseek-official"` — and because the failure arrives from
   * the remote agent it read as a host problem, not as an invented default that
   * was never this machine's to pick.
   *
   * The last rung is a placeholder, not a choice. `MirrorAgent.options` is a
   * mutable object the selector reads until the remote's first replay lands, so
   * it cannot be undefined; but naming a route neither side offered would be the
   * same invention in a quieter place. Such a draft therefore starts under an
   * empty selection: the first prompt carries no model, the host runs its own
   * default, and the replayed `request/header` replaces this placeholder. What it
   * must not do is hand the host a provider nobody configured.
   *
   * @param hostId - the host the draft will materialize on.
   * @returns the route to start under; possibly the empty placeholder.
   */
  async #blankSelection(hostId: string): Promise<MirrorModelSelection> {
    const local = this.#defaultSelection()
    const catalog = await this.#hosts.modelCatalog(hostId)
    const catalogDefault = toMirrorSelection(catalog.default)
    const routable = catalog.routableProviders
    // The local default is a candidate, not an answer. It names the route *this*
    // profile would use, and a remote host need not serve it: `deepseek-official`
    // is this repository's fleet, and a host whose only credential is a
    // `tt-switch` route has never had it. Handing that to the host is what made
    // the first prompt of a new conversation die on `selectModel`, which never
    // answered — the draft's prompt was then swallowed with no error anywhere.
    //
    // So a locally-named provider is used only when the host can actually route it.
    if (local !== undefined && (routable.length === 0 || routable.includes(local.provider))) return local
    if (catalogDefault !== undefined) return catalogDefault
    return local !== undefined ? local : UNSTATED_SELECTION
  }

  /**
   * Close a local card whose decision a browser already made.
   *
   * `dualAnswer: both` means one pending decision has two cards: the mirror's,
   * and the remote Web UI's. When the browser's wins, the Host records the
   * decision in the Remote Session log and the replay brings it here, so this is
   * the only channel that closes the local card — there is no downward frame for
   * it, and inventing one would be a protocol change for a fact the log already
   * carries.
   *
   * Two event shapes settle the two bridges, and they differ because DSH records
   * them differently:
   *
   * - an approval writes a durable `approval/asked` / `approval/decided` audit
   *   pair, so the decision arrives as its own event keyed by the Host's request
   *   id — the same id this side opened its card with;
   * - a question has no such pair: the answer is the `tool/result` that closes
   *   the `tool/call`, so the tool call id is what names the card.
   *
   * The id is recorded on the runtime and the wait is aborted *marked*, for the
   * reason `expiredQuestions` exists: the abort path otherwise reports
   * `cancelled`/`delegated`, which would tell the model a human declined a
   * decision the Host has already settled.
   * @param runtime - the mirror receiving the replay.
   * @param event - one replayed remote event.
   */
  #noteRemoteAnswer(runtime: MirrorRuntime, event: RemoteSessionEvent): void {
    const data = event.data as
      | { id?: unknown; callId?: unknown; message?: { toolCallId?: unknown } }
      | undefined
    if (event.type === 'approval/asked') {
      // `approval/decided` names only the Host's own audit id, so the pair has to
      // be correlated here: this side knows a card by the tool call it belongs to.
      const id = typeof data?.id === 'string' ? data.id : undefined
      const callId = typeof data?.callId === 'string' ? data.callId : undefined
      if (id !== undefined && callId !== undefined) runtime.approvalCalls.set(id, callId)
      return
    }
    if (event.type === 'approval/decided') {
      const id = typeof data?.id === 'string' ? data.id : undefined
      if (id === undefined) return
      const callId = runtime.approvalCalls.get(id)
      runtime.approvalCalls.delete(id)
      if (callId !== undefined) this.#approvals.noteAnswered(runtime, callId)
      return
    }
    if (event.type !== 'tool/result') return
    // A question is settled by the tool result that closes its call, and the call
    // id is what the card was opened with — the wire request carries it as
    // `callId`, so no mapping table is needed on this side.
    const callId = typeof data?.message?.toolCallId === 'string' ? data.message.toolCallId : undefined
    if (callId !== undefined) this.#questions.noteAnswered(runtime, callId)
  }

  #flushAssistantEnd(runtime: MirrorRuntime, remoteSeq: number): void {
    const pending = runtime.replay.pendingAssistantEnds.get(remoteSeq)
    if (pending === undefined) return
    const localSeq = runtime.replay.remoteToLocalSeq.get(remoteSeq)
    if (localSeq === undefined) return
    runtime.replay.pendingAssistantEnds.delete(remoteSeq)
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
      this.#events.emit('agent/assistant-stream', { agent: runtime.agent, frame })
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: local assistant frame %s failed: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * Keep the assistant token stream aligned with what can actually consume it.
   *
   * Durable events arrive on the Session's own stream and drive history and
   * `running`; the assistant stream only carries transient token frames. A
   * hidden Session has no subscriber for them, so opening one per live mirror
   * bought nothing and held a tunnel connection plus remote listeners for the
   * life of the mount.
   */
  #syncAssistantStream(runtime: MirrorRuntime): void {
    const wanted = !runtime.stopped && !this.#disposed && runtime.remoteLive
      && this.#claims.isVisible(runtime.record.localSessionId)
    if (!wanted) {
      runtime.assistant?.abort()
      return
    }
    this.#startAssistantStream(runtime)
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
          this.#setRunning(runtime, true)
          const start = frame as RemoteAssistantFrame & { startedAfterSeq?: number }
          const startedAfterSeq = typeof start.startedAfterSeq === 'number'
            ? runtime.replay.remoteToLocalSeq.get(start.startedAfterSeq) ?? Math.max(0, runtime.session.seq - 1)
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
        const localSeq = runtime.replay.remoteToLocalSeq.get(outcome.seq)
        if (localSeq === undefined) {
          // Bounded, like `reportedTruncations` in `remote/fs.ts`: the table is
          // emptied by a mapping that may never arrive, and a stream that keeps
          // producing ends would otherwise grow it for the life of the mount.
          if (runtime.replay.pendingAssistantEnds.size >= PENDING_ASSISTANT_ENDS_LIMIT) {
            const oldest = runtime.replay.pendingAssistantEnds.keys().next()
            if (!oldest.done) runtime.replay.pendingAssistantEnds.delete(oldest.value)
          }
          runtime.replay.pendingAssistantEnds.set(outcome.seq, endFrame)
          continue
        }
        this.#emitAssistant(runtime, {
          ...endFrame,
          outcome: { ...outcome, seq: localSeq },
        })
      }
    } catch (error) {
      if (signal.aborted || runtime.stopped || this.#disposed) return
      // A stream that failed while we still wanted it is not evidence the remote
      // is live; stop visibility heartbeats reopening it until a poll reads a
      // live snapshot again.
      runtime.remoteLive = false
      this.#log.warn(
        'dsh-waypoint: assistant stream %s failed: %s',
        runtime.record.remoteSessionId,
        error instanceof Error ? error.message : String(error),
      )
      return
    }
    // Natural end means the remote stopped serving this Session's live frames.
    // Keep it closed until the next `snapshot.live === true`; an abort caused by
    // visibility loss is different and keeps `remoteLive` for an immediate
    // reopen when the client returns.
    if (!signal.aborted && !runtime.stopped && !this.#disposed) runtime.remoteLive = false
  }

  #setRunning(runtime: MirrorRuntime, running: boolean): void {
    if (runtime.running === running) return
    runtime.running = running
    if (!running) {
      for (const waiter of runtime.waiters.splice(0)) waiter()
    }
    try {
      this.#events.emit('agent/status', {
        agent: runtime.agent,
        status: running ? 'running' : 'idle',
      })
    } catch (error) {
      this.#log.warn(
        'dsh-waypoint: local agent status %s failed: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  /**
   * Put one mirror's Session in its workspace's sidebar group.
   *
   * Everything after a mount assumes this happened: the changed-files card is
   * rendered from the workspace's grouping, and an unattached Session lands in the
   * synthetic "ungrouped" bucket — the user sees a mirrored conversation in the
   * wrong place, which is why a failure here is a warn rather than a debug line.
   *
   * It stays non-fatal: a workspace whose attach keeps failing still owns a
   * Session worth reading, so throwing here would refuse a mirror the user can see.
   * Warned once per Session rather than once per attempt, because `#reattachExisting`
   * and every sync pass retry it — a repeating warning would bury the cause.
   *
   * @param workspace - the local workspace row, when this mirror has one.
   * @param sessionId - the mirror Session to group there.
   */
  async #attach(workspace: Workspace | undefined, sessionId: SessionId): Promise<void> {
    if (workspace === undefined) return
    try {
      await workspace.attachSession(sessionId)
      this.#attachWarned.delete(String(sessionId))
    } catch (error) {
      const key = String(sessionId)
      if (!this.#attachWarned.has(key)) {
        this.#attachWarned.add(key)
        this.#log.warn(
          'dsh-waypoint: could not attach mirror %s to its workspace; it will appear under ungrouped until a '
            + 'later pass succeeds (%s)',
          key,
          String(error),
        )
      }
    }
  }

  #anchorFor(workspace: Workspace): string {
    for (const record of Object.values(this.#workspaceRows)) {
      if (record.localWorkspaceId === String(workspace.id)) return record.anchor
    }
    return join(this.#config.stateDir, 'anchors', safe(String(workspace.id)))
  }

  // ==========================================================================
  // 7. Durable record
  //
  // Reading and writing `mirrors.json` and its replay-table sidecar. The owner
  // `MirrorReplayWindows` stores both files; this section decides what is loaded
  // into `#state`, when a record is refused, and which projections are retired.
  //
  // Entry points: #load, #saveCritical
  // ==========================================================================

  /**
   * Load the record file, telling "there is none" apart from "there is a bad one".
   *
   * A missing file, a damaged file and a file of another version need three
   * different outcomes. `ENOENT` is a first run. Malformed JSON, an unreadable
   * file, or a current-version document with the wrong shape leaves the file
   * alone and sets {@link #refuseRebuild} so nothing is written over the evidence.
   * A readable document whose numeric version differs from {@link MIRROR_VERSION}
   * is a disposable mapping of another build: its bytes and the replay sidecar
   * move into the archive, old local projections are retired locally, and this
   * service starts empty so the next sync seeds fresh local identities.
   */
  async #load(): Promise<void> {
    const loaded = await this.#replayWindows.loadRecord(parseMirrorState, MIRROR_VERSION)
    if (loaded.failure !== undefined) {
      // A record of another version is a cache of that build's routing table, not
      // data this build can carry forward. Keep its bytes in the archive, then
      // start from nothing and let the next sync seed fresh local identities.
      if (loaded.kind !== 'version') {
        this.#log.warn(
          'dsh-waypoint: could not read %s (%s); refusing to re-map every mirrored Session over it',
          this.#replayWindows.recordPath,
          String(loaded.failure),
        )
        this.#refuseRebuild = true
        return
      }
      let archiveDir: string
      try {
        archiveDir = await this.#replayWindows.discardRecord()
      } catch (error) {
        this.#log.warn(
          'dsh-waypoint: could not move the record of version %s at %s into the archive (%s); refusing to re-map '
            + 'every mirrored Session over it',
          this.#replayWindows.recordPath,
          String(loaded.version),
          String(error),
        )
        this.#refuseRebuild = true
        return
      }
      this.#log.warn(
        'dsh-waypoint: moved the mirror record of version %s from %s to %s; rebuilding mappings from the remote '
          + 'catalogue with new local Session ids',
        String(loaded.version),
        this.#replayWindows.recordPath,
        archiveDir,
      )
      await this.#retireDiscardedProjection()
    }
    if (loaded.records === undefined) return
    this.#document = {
      version: MIRROR_VERSION,
      workspaces: loaded.records.workspaces as MirrorState['workspaces'],
      testHidden: loaded.records.testHidden as MirrorState['testHidden'],
    }
  }

  /**
   * Delete the old local projections a discarded record used to own.
   *
   * Only rows and Sessions below this plugin's own `anchors` directory are
   * touched: real local workspaces are left alone and the remote keeps every
   * Session. Old shadow artifacts are removed from disk and local workspace rows
   * are deleted; nothing is added to DSH's local archive set. Every step is best
   * effort so a registry failure cannot stop new mirrors from being built.
   */
  async #retireDiscardedProjection(): Promise<void> {
    try {
      const anchorsRoot = canonicalPath(join(this.#config.stateDir, 'anchors'))
      const underOwnedAnchors = (path: unknown): boolean => {
        if (typeof path !== 'string' || path === '') return false
        const relative = relativeBelowAnchor(anchorsRoot, canonicalPath(path))
        return relative !== undefined && relative !== ''
      }
      const seen = new Set<string>()
      const remove = async (id: unknown): Promise<void> => {
        const localId = String(id)
        if (id === undefined || localId === '' || seen.has(localId)) return
        seen.add(localId)
        await this.#removeShadowArtifacts(localId)
      }
      const registry = this.#workspaceRegistry
      if (typeof registry.list === 'function') {
        for (const workspace of registry.list()) {
          try {
            if (!underOwnedAnchors(workspace.path)) continue
            const ids = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : []
            for (const id of ids) await remove(id)
            this.#internalWorkspaceDeletes.add(String(workspace.id))
            try {
              await registry.delete(workspace.id)
            } finally {
              this.#internalWorkspaceDeletes.delete(String(workspace.id))
            }
          } catch (error) {
            this.#log.warn('dsh-waypoint: could not retire discarded mirror workspace %s locally: %s', String(workspace.id), String(error))
          }
        }
      } else {
        this.#log.warn('dsh-waypoint: workspace registry cannot be listed; old mirror workspace rows may remain')
      }
      const persistence = this.#ctx.get('sessionPersistence' as never) as unknown as {
        list?: () => Promise<readonly { readonly header?: { readonly id?: unknown; readonly cwd?: unknown } }[]>
      } | undefined
      if (typeof persistence?.list === 'function') {
        try {
          for (const snapshot of await persistence.list()) {
            if (underOwnedAnchors(snapshot.header?.cwd)) await remove(snapshot.header?.id)
          }
        } catch (error) {
          this.#log.warn('dsh-waypoint: could not list persisted Sessions while retiring discarded mirrors: %s', String(error))
        }
      } else {
        this.#log.warn('dsh-waypoint: persisted Sessions cannot be listed; ungrouped discarded mirrors may remain visible as local Sessions')
      }
    } catch (error) {
      this.#log.warn('dsh-waypoint: could not retire discarded mirror projection: %s', String(error))
    }
  }

  /**
   * Persist the workspace-binding record file and let a failure reach the caller.
   *
   * `mirrors.json` holds workspace bindings and test visibility, not Session
   * progress: position, mapping and history live with a mounted runtime and are
   * rebuilt from the remote snapshot. Callers that change a binding — a mount, a
   * workspace reconciliation, a retirement — still need to know whether that
   * write landed, so its failure is rethrown here. The event path never writes
   * the record at all.
   */
  async #saveCritical(): Promise<void> {
    await this.#persistRecordFile()
  }

  /**
   * Write the current record document through its owner, unless this service
   * refused to rebuild over an unusable record.
   *
   * When a rebuild is refused the owner is not called at all; the write is a no-op
   * so callers keep their normal success bookkeeping.
   */
  async #persistRecordFile(): Promise<void> {
    if (this.#refuseRebuild) return
    await this.#replayWindows.write(this.#document)
  }

}
