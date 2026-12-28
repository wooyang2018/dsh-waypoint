const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * What one event type is *to the mirror*, as three answers at once.
 *
 * The mirror reads a remote log three ways: `isInjectedContext` decides what replay
 * drops, `SURFACE_TYPES` decides what is a transcript node, and
 * `MIRROR_LOCAL_APPENDS` (in `mirror/service.ts`) decides what the mirror might
 * itself have written. Three separate lists of one vocabulary drift, and the drift
 * is silent in the worst direction: a newly appended local type missing from
 * `MIRROR_LOCAL_APPENDS` reads as remote content that the record does not account
 * for, so
 * `#transcriptBeyondRecord` concludes the replay floor is behind the log and
 * raises `lastSeq` past events nobody has seen.
 *
 * - `remote-surface` — a surface-eligible message node, and exactly that set
 *   (`isSurfaceEligibleType` in `@deepseek-ai/dsh-session`). It is appended with
 *   its `surfaceOp`, and finding one in the local log is proof of remote content.
 * - `local-only` — a type whose local copy is the authority, so it is not seeded
 *   from a remote snapshot: `request/header`, which the mirror rewrites as its own
 *   anchor, and this plugin's own `plugin:dsh-waypoint/` records, which only this
 *   side writes.
 * - `bookkeeping` — remote transaction state. Appended, but not a transcript node,
 *   so it is neither surface evidence nor a reason to warn. Every *other* `plugin:`
 *   record is bookkeeping: it is the remote's record, replayed like any other
 *   remote fact (see {@link OWN_PLUGIN_RECORD_PREFIX}).
 *
 * The role is a *type-level* answer. One case depends on content and stays in
 * {@link isInjectedContext}: a `user/message` carrying a remote-injected source
 * (`developer` instructions, runtime context, the skill catalog) is dropped even
 * though the same type also carries real prompts and automatic turns. That
 * function names the injected producers explicitly and keeps everything else, so
 * this table never has to decide "is this source a human" from a type name.
 */
export type EventRole = 'remote-surface' | 'local-only' | 'bookkeeping'

/** Types that are remote transaction bookkeeping rather than conversation. */
const BOOKKEEPING_TYPES: readonly string[] = [
  /**
   * A decision recorded against an action card.
   *
   * Bookkeeping rather than a transcript node for the same reason
   * `approval/decided` is: the card itself is rendered from the tool call that
   * produced it, and this event records which way the person settled it. Dropping
   * it would leave a reopened mirror showing a card still awaiting an answer that
   * the host already has; rendering it would draw a second copy.
   */
  'action-cards/decision',
  'agent-preset/selected',
  /**
   * The queue's own durable history, replayed rather than dropped.
   *
   * It is bookkeeping and not a transcript node — the `inbox` projection folds it
   * and nothing renders it — but it is *remote fact*: the queue the Session holds
   * is exactly this fold. The mirror keeps no queue of its own any more, so this
   * is how a pending message survives a response, a restart and a re-attach.
   */
  'agent/inbox/spliced',
  'approval/asked',
  'approval/decided',
  'approval/policy',
  'assistant/attempt',
  'command/done',
  'command/run',
  /**
   * The compaction transaction's own bracket, replayed.
   *
   * Neither is surface-eligible, so replaying them adds no transcript node — but
   * the client's trajectory and stats folds need `start` as their start role to
   * render a compaction at all. The lock `start` carries is inert in a mirror,
   * which never compacts; the argument is at the top of this module.
   */
  'compaction/end',
  'compaction/prune',
  'compaction/start',
  'compaction/summary',
  'deliverables/presented',
  'feedback/message-delete',
  'feedback/message-put',
  'feedback/record',
  'goal/change',
  'hook/invoked',
  'hook/result',
  'image/offload',
  'job/registered',
  'job/settled',
  'llm/retry',
  'llm/retry-started',
  'model/selection',
  'permission/preset',
  'plan/mode',
  'request/context',
  'sandbox/mode',
  'schedule/change',
  'session-log-deepseek/delivery-accepted',
  'session/end-seed',
  'session/title',
  'session/title-llm-request',
  'step/end',
  'step/start',
  'subagent/catalog',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'team/member',
  'team/message/delivered',
  'team/message/queued',
  'team/mode',
  'team/task',
  'todo/write',
  'tool-workflow/agent-end',
  'tool-workflow/agent-start',
  'tool-workflow/run-end',
  'tool-workflow/run-start',
  'tool/call',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
  'turn/end',
  'turn/start',
  'web/deepseek-search-llm-request',
  // Retired in DSH 0.3: still part of this build's known event vocabulary, but
  // no reader treats it as the current directory. Kept only so the role table
  // stays exhaustive; attribution and projection use workspace-root/change.
  'working-directory/change',
  /**
   * A workspace root change.
   *
   * Bookkeeping the panel reads, not a transcript node: it names the Session's
   * committed directory, and the mirror's attribution records it, so dropping it
   * would leave a reopened mirror attributing files to the previous root.
   */
  'workspace-root/change',
  /**
   * A saved environment the Session follows (rc.1). Bookkeeping the remote
   * Host's own fold reads; it names no transcript node and stays remote fact.
   */
  'environment/change',
  'workspace/changes',
]

/*
 * `compaction/start` / `compaction/end` are replayed, and the drop filter above
 * must not reclaim them.
 *
 * They are not surface-eligible (`SURFACE_EVENT_TYPES` in `@deepseek-ai/dsh-session`
 * holds only the message types), so replaying them adds no transcript node and
 * cannot invent a conversation. `start` *is* a lock — DSH scans backwards for an
 * unmatched one and refuses `busy` — but the lock is inert here: the mirror never
 * compacts.
 * Automatic compaction rides `agent/pre-step`, which only `dsh-agent-loop`
 * dispatches and this façade is not a loop agent; `/compact` is forwarded through
 * `session.command` rather than run here (it is absent from
 * `MIRROR_REFUSED_COMMANDS`), and nothing in this package calls `compactNow` or
 * `compactIfNeeded`. Replaying the pair is also what the client needs: the
 * `trajectory-compaction` and `stats-compaction` folds both require `start` as
 * their `start` role, so without it a mirrored compaction is missing from the
 * trajectory and stats panels even though the chat card renders.
 *
 * The half-pair worry does not survive inspection of the writer either. A failed
 * compaction closes its own lock in the `catch` — every error path appends
 * `compaction/end`, and only that `end` append itself failing leaves an unmatched
 * `start`, which is a disk fault rather than a compaction fault. A snapshot is
 * also a contiguous slice of one log both ways, so a truncation cannot land
 * between the two.
 *
 * One real consequence, recorded because it is surprising: desktop profiles mount
 * `product-analytics`, which listens for `session/event` on `compaction/start` and
 * reports a `context_compression` telemetry event. A replayed `start` therefore
 * reports the *remote's* compaction as a local one. That is a duplicate count in
 * analytics, not a state error, and the alternative is two client panels that
 * silently omit every compaction.
 *
 * `agent/inbox/spliced` belongs on the replayable side for the same shape of
 * reason: it is not a lock and carries no forward-only semantics, so replaying it
 * is idempotent and builds the queue the Session actually holds.
 */

/**
 * Types whose local copy is authoritative, so a seed window does not replay them.
 *
 * `request/header` names the tool list the *remote* model sees. No local model
 * runs those calls, so the mirror writes its own anchor instead
 * (`localQuestionHeader`) and dropping the remote's is what stops a mirrored
 * Session from claiming tools it cannot call.
 */
const LOCAL_ONLY_TYPES: readonly string[] = ['request/header']

/**
 * The `plugin:` namespace itself.
 *
 * DSH keeps experimental records out of `SessionEventMap` and marks them
 * `ignorable: true`; the prefix is the whole grammar (`PluginRecordType` in
 * `@deepseek-ai/dsh-session`), and a remote host's own records live in it too.
 */
const PLUGIN_RECORD_PREFIX = 'plugin:'

/**
 * This plugin's own slice of that namespace, which is the only part this side wrote.
 *
 * The mirror writes `log-gap` and `routing-miss` under its own package name, and a
 * remote host cannot name one of ours. Everything else after `plugin:` belongs to
 * *another* owner — a remote DSH package, or a different plugin installed there — so
 * it is remote content and replays. The prefix alone answered the old question ("is
 * this a plugin record, which only this side writes?"); it cannot answer this one,
 * because there are now two owners of that namespace.
 */
const OWN_PLUGIN_RECORD_PREFIX = 'plugin:dsh-waypoint/'

/** Every type this table names, for the exhaustiveness test. */
const CLASSIFIED_TYPES: ReadonlySet<string> = new Set<string>([
  ...SURFACE_TYPES,
  ...LOCAL_ONLY_TYPES,
  ...BOOKKEEPING_TYPES,
])

/**
 * Types the mirror also appends itself, so their presence proves nothing.
 *
 * `request/header` is the mirror's own anchor: it names the tool list the *remote*
 * model sees, and no local model runs those calls, so this side writes its own.
 * It is a real remote type as well — membership here says "the mirror may have
 * written this", not "the remote did not".
 *
 * `session/title` and `session/title-llm-request` are deliberately **absent**.
 * The title is the `remoteTitle` of a conversation, not a local annotation: the
 * host's log is its only writer, and the mirror replays it through the protected
 * path. A local pin, fallback or provider request of either type above the
 * recorded floor is remote-looking content this process invented, exactly what
 * `#transcriptBeyondRecord` must surface rather than hide.
 *
 * Four other types moved out for the same reason: `user/message` (the old
 * optimistic prompt copy), `turn/end` (the old local cancel close),
 * `model/selection` (the old draft pick written on the blank log) and the title
 * pair (the removed pin and auxiliary title model request). Above the recorded
 * floor they are remote-looking content the record does not account for; the
 * draft's pick lives on `PendingBlankSession.selection`, and the Session's own
 * write boundary refuses local title appends to a mirror.
 */
/**
 * What one event type is to the mirror.
 *
 * Total by design: a remote newer than this build can send a type nobody here has
 * classified, and refusing it would stop a mirrored Session on the event rather
 * than replaying it. An unclassified type answers `bookkeeping` — replayed, not
 * treated as a surface node, and never assumed to be the mirror's own work —
 * which is exactly what the three separate lists did before they were one table.
 * {@link isClassifiedEventType} is how the test tells "classified" from
 * "defaulted", so drift is caught in CI rather than at a user's log.
 *
 * @param type - the event type to classify.
 * @returns its role, and `bookkeeping` when this build does not know it.
 */
export function eventRole(type: string): EventRole {
  if (SURFACE_TYPES.has(type)) return 'remote-surface'
  if (LOCAL_ONLY_TYPES.includes(type)) return 'local-only'
  // Only *our* records are local-only. A `plugin:` record written by another owner
  // is a remote fact and replays; see {@link OWN_PLUGIN_RECORD_PREFIX} for why the
  // bare prefix stopped being an answer.
  if (isOwnPluginRecord(type)) return 'local-only'
  return 'bookkeeping'
}

/**
 * Whether a type is one of this plugin's own `plugin:` records.
 *
 * @param type - the event type to test.
 * @returns whether this side is the only writer of that record.
 */
export function isOwnPluginRecord(type: string): boolean {
  return type.startsWith(OWN_PLUGIN_RECORD_PREFIX)
}

/**
 * Whether {@link eventRole} has an answer for a type that was written down.
 *
 * The difference between this and an unknown `bookkeeping` is the whole point of
 * the exhaustiveness test: a DSH release that adds an event type must add it here
 * too, or the fallback quietly hides the fact that nobody looked.
 *
 * A `plugin:` type needs no table entry either way — the namespace rule decides it,
 * and that rule covers both owners.
 *
 * @param type - the event type to test.
 * @returns whether the type appears in the role table itself.
 */
export function isClassifiedEventType(type: string): boolean {
  return CLASSIFIED_TYPES.has(type) || type.startsWith(PLUGIN_RECORD_PREFIX)
}

/**
 * Types the mirror may have appended itself, as a set for the backward read.
 *
 * Derived here so `mirror/service.ts` does not keep a second copy:
 * `#transcriptBeyondRecord` asks whether a local node above
 * `localSeqAtLastSeq` could be the mirror's own bookkeeping. Derived rather than
 * written out, so adding a type to the role table cannot leave this set behind.
 *
 * A node the mirror wrote is a *false* answer to "the transcript has remote
 * content past the record", and getting it wrong raises `lastSeq` on the normal
 * path — dropping events nobody has seen. Being generous here costs only a
 * missed detection.
 */
export const MIRROR_LOCAL_APPENDS: ReadonlySet<string> = new Set([
  ...MIRROR_WRITES_TOO,
  ...[...CLASSIFIED_TYPES].filter(type => {
    return eventRole(type) === 'local-only'
  }),
])

/**
 * Whether the mirror can have appended this type, this plugin's records included.
 *
 * The predicate form of {@link MIRROR_LOCAL_APPENDS}. Only *our* namespace is in
 * it: `plugin:dsh-waypoint/` records are written on this side by construction, so
 * they belong to the same class without being enumerable. A foreign `plugin:`
 * record is not ours — a remote host wrote it, so reading it as this side's own
 * bookkeeping would hide exactly the condition `#transcriptBeyondRecord` exists to
 * detect.
 *
 * @param type - the local event type to test.
 * @returns whether the mirror may have written the node itself.
 */
export function isMirrorLocalAppend(type: string): boolean {
  return MIRROR_LOCAL_APPENDS.has(type) || isOwnPluginRecord(type)
}

/**
 * The events to seed one local Session from, and the last remote seq they carry.
 *
 * A capped snapshot can begin mid-turn, and replaying a partial first turn gives a
 * local log whose opening turn cannot fold. Start at the first complete turn
 * instead — a `turn/start` followed by the last `turn/end` after it, or that start
 * alone when the tail ends mid-turn, because a visible partial turn beats an empty
 * mirror. An untruncated log, or one whose tail already starts at a turn boundary,
 * passes through untouched.
 *
 * @param snapshot - the host's snapshot, whose `events` may be a truncated tail.
 * @returns the window to seed from, and the seq of its last event.
 */
export function seedWindow(snapshot: {
  readonly truncated: boolean
  readonly events: readonly RemoteSessionEvent[]
}): { readonly events: readonly RemoteSessionEvent[], readonly endSeq: number | undefined } {
  const events = snapshot.events
  const whole = { events, endSeq: events.at(-1)?.seq }
  if (!snapshot.truncated || (events[0]?.seq ?? 0) === 0) return whole
  const firstTurn = events.findIndex(event => event.type === 'turn/start')
  if (firstTurn <= 0) return whole
  let lastEnd = -1
  for (let index = events.length - 1; index >= firstTurn; index -= 1) {
    if (events[index]?.type === 'turn/end') {
      lastEnd = index
      break
    }
  }
  const windowed = lastEnd >= firstTurn ? events.slice(firstTurn, lastEnd + 1) : events.slice(firstTurn)
  return { events: windowed, endSeq: windowed.at(-1)?.seq }
}

/**
 * Drop inbox splices that cannot apply to the queue state the seed starts with.
 *
 * A truncated seed begins at a complete turn, which can be after the splice that
 * inserted a queued message and before the splice that consumed it. DSH folds
 * `agent/inbox/spliced` against the log's starting empty queues, so replaying
 * that trailing removal rejects the whole seed instead of showing the history.
 * The live replay path already skips an event the projection refuses; the seed
 * has to make the same omission before constructing the Session, because a seed
 * is validated as one log with no per-event recovery.
 *
 * Fold the candidate splices in order and keep only those whose queue operation
 * is valid. Dropping an invalid splice is conservative: the later splices are
 * folded against the queue this local log can prove, not against state from a
 * prefix the window does not contain.
 *
 * @param events - the seed's events, in their final order.
 * @returns the events with unplaceable or malformed inbox splices removed.
 */
export function seedableInboxEvents(events: readonly RemoteSessionEvent[]): RemoteSessionEvent[] {
  const queues: Record<'next-turn' | 'next-step', unknown[]> = {
    'next-turn': [],
    'next-step': [],
  }
  const kept: RemoteSessionEvent[] = []
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') {
      kept.push(event)
      continue
    }
    const data = event.data
    if (typeof data !== 'object' || data === null || Array.isArray(data)) continue
    const splice = data as {
      target?: unknown
      start?: unknown
      removedCount?: unknown
      inserted?: unknown
    }
    if (splice.target !== 'next-turn' && splice.target !== 'next-step') continue
    if (!Number.isSafeInteger(splice.start) || (splice.start as number) < 0) continue
    const start = splice.start as number
    const removedCount = splice.removedCount === undefined ? 0 : splice.removedCount
    if (!Number.isSafeInteger(removedCount) || (removedCount as number) < 0) continue
    if (!Array.isArray(splice.inserted)) continue
    const queue = queues[splice.target]
    if (start + (removedCount as number) > queue.length) continue
    if (!splice.inserted.every(message =>
      typeof message === 'object' && message !== null && typeof (message as { id?: unknown }).id === 'string')) continue
    const next = [
      ...queue.slice(0, start),
      ...splice.inserted,
      ...queue.slice(start + (removedCount as number)),
    ]
    const other = queues[splice.target === 'next-turn' ? 'next-step' : 'next-turn']
    const ids = new Set<string>()
    let duplicate = false
    for (const message of [next, other]) {
      for (const item of message) {
        const id = (item as { id: string }).id
        if (ids.has(id)) {
          duplicate = true
          break
        }
        ids.add(id)
      }
      if (duplicate) break
    }
    if (duplicate) continue
    queues[splice.target] = next
    kept.push(event)
  }
  return kept
}

/**
 * Event projection and prompt matching for the native remote-session mirror.
 *
 * These are the pure parts of `mirror/service.ts`: they take their input as
 * arguments and never read the service's maps. Keeping them here is what makes
 * the class file readable — it is about the state machine, and these are about
 * turning one remote log into a local replay.
 *
 * The shapes they name come from `./types.ts`, not from the service: this module
 * imports nothing from it, so the runtime dependency runs in one direction only
 * (the service imports these functions).
 *
 * @module dsh-waypoint/mirror/events
 */

export const FALLBACK_MODEL: MirrorModelSelection = { provider: 'deepseek-official', model: 'deepseek-flash' }

/**
 * The selection a blank draft starts under when nothing has named a route.
 *
 * Distinct from {@link FALLBACK_MODEL}, which asserts `deepseek-official` — a
 * route only this repository's fleet is guaranteed to have. Sending that to a
 * host with different credentials fails the first prompt of every new
 * conversation with `no API key for provider route …`, which reads as a host
 * problem rather than as a default this machine invented.
 *
 * `unstated` is what makes the difference observable: forwarders skip it, so the
 * host runs its own default and its replayed `request/header` becomes the answer.
 */
export const UNSTATED_SELECTION: MirrorModelSelection = { provider: '', model: '', unstated: true }

/**
 * Marker placed on a remote event the mirror could not reproduce faithfully.
 *
 * A remote `surfaceOp: { op: 'replace', startSeq, endSeq }` names a range in the
 * *remote* log. The mirror omits events (prefix trimming, local-only optimistic
 * messages, non-surface events), so that range cannot always be resolved to
 * local seqs. Degrading to `append` keeps the projection valid at the cost of
 * leaving the replaced node on screen; recording why lets a reader tell a real
 * duplicate from a mirror artifact.
 */
interface MirrorDegradedEvent {
  readonly mirrorDegraded: 'replace-unmapped' | 'event-skipped'
}


import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { PluginRecordType, Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isLocalAbsolutePath } from './anchor-path.ts'
import { MIRROR_WRITES_TOO } from './replay/local-writes.ts'
import { isUnrepresentableEvent, remapEventData } from './replay-references.ts'
import { withRemoteTitleReplay } from './title-write-guard.ts'
import type { MirrorAgent, MirrorModelSelection, MirrorRuntime } from './types.ts'

/** The one write path for plugin records, injectable for test doubles. */
export interface MirrorRecordWriter {
  append(session: Session, type: PluginRecordType, data: unknown): void
}

/** Production record writer: DSH's own record API. */
export const SYSTEM_RECORD_WRITER: MirrorRecordWriter = {
  append: (session, type, data) => {
    appendPluginRecord(session, type, data)
  },
}

/** Re-exported so a caller that already imports this module keeps its import path. */
export { canonicalPath, key, readAllBytes, safe } from './util.ts'
export { isLocalAbsolutePath }

export function replacementResolves(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
): boolean {
  return localSpan(event, remoteToLocal) !== undefined
}

/**
 * Locate a replacement range in this log, as the part of it the mirror reproduced.
 *
 * A remote compaction range is a span of the remote *surface*, and its endpoints
 * are ordinary surface events — which includes the injected context messages a
 * mirror deliberately does not reproduce. Demanding that both endpoints be
 * mapped would therefore drop the card whenever a compaction happened to cut at
 * an injected message, which is a common boundary rather than a corner case.
 *
 * So the shadow is taken over the intersection: the smallest and largest local
 * seq among the mapped events inside the remote range. That is the part of the
 * span this log actually holds, and replacing it is the faithful local reading of
 * "the summary stands in for this history". An empty intersection means the
 * mirror reproduced none of the span, and only then is there nothing to place.
 *
 * @param event - a replacement event.
 * @param remoteToLocal - the mirror's seq map for this Session.
 * @returns the local span to replace, or nothing when the range is disjoint.
 */
export function localSpan(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
): { startSeq: number; endSeq: number } | undefined {
  if (typeof event.surfaceOp !== 'object') return undefined
  const { startSeq, endSeq } = event.surfaceOp
  return localRangeSpan(startSeq, endSeq, remoteToLocal)
}

/**
 * Locate a remote sequence range in this log, as the part of it the mirror reproduced.
 *
 * @param startSeq - first remote seq in the range.
 * @param endSeq - last remote seq in the range.
 * @param remoteToLocal - the mirror's seq map for this Session.
 * @returns the smallest and largest mapped local seq in the range, or nothing when disjoint.
 */
export function localRangeSpan(
  startSeq: number,
  endSeq: number,
  remoteToLocal: ReadonlyMap<number, number>,
): { startSeq: number; endSeq: number } | undefined {
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) return undefined
  if (startSeq > endSeq) return undefined
  let low: number | undefined
  let high: number | undefined
  for (const [remote, local] of remoteToLocal) {
    if (remote < startSeq || remote > endSeq) continue
    if (low === undefined || local < low) low = local
    if (high === undefined || local > high) high = local
  }
  if (low === undefined || high === undefined) return undefined
  return low <= high ? { startSeq: low, endSeq: high } : undefined
}

/**
 * Whether replaying this remote event would leave a payload DSH cannot accept.
 *
 * @param event - remote event about to be replayed.
 * @param remoteToLocal - the mirror's seq map for this Session.
 * @returns whether the event must be omitted rather than appended.
 */
export function unrepresentableRemoteEvent(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
): boolean {
  return isUnrepresentableEvent(event, remoteToLocal)
}

export function remapRemoteEvent(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
  skipped: ReadonlySet<number> = new Set(),
  localSessionId?: string,
): RemoteSessionEvent {
  // A replacement is reproducible only when some of its remote range is still in
  // this log and none of what it cites was skipped. Otherwise replaying it could
  // target a node that is not the current local surface, so it degrades to an
  // append and says so.
  const hadReplacement = typeof event.surfaceOp === 'object'
  const span = hadReplacement ? localSpan(event, remoteToLocal) : undefined
  const resolvable = span !== undefined
  const citesSkipped = (event.sourceEventSeqs ?? []).some(seq => skipped.has(seq))
  const degraded: MirrorDegradedEvent | undefined = hadReplacement && !resolvable
    ? { mirrorDegraded: 'replace-unmapped' }
    : citesSkipped
      ? { mirrorDegraded: 'event-skipped' }
      : undefined

  const sourceEventSeqs = event.sourceEventSeqs
    ?.map(seq => remoteToLocal.get(seq))
    .filter((seq): seq is number => seq !== undefined)

  // A replacement that cannot be placed degrades to an append, which is what
  // makes the event land as a visible node instead of deleting the wrong span.
  // When it can, the bounds are local: passing the remote numbers through would
  // delete whatever local events happen to carry them.
  const surfaceOp: RemoteSessionEvent['surfaceOp'] = event.surfaceOp === undefined
    ? undefined
    : span === undefined
      ? 'append'
      : { op: 'replace', startSeq: span.startSeq, endSeq: span.endSeq }

  const remappedData = feedbackEventData(event, localSessionId).data
    ?? timelineEventData(event, localSessionId).data
    ?? (event.type === 'compaction/summary' ? trimmedCompactionSummary(event.data) : event.data)
  const data = remapEventData(event.type, remappedData, remoteToLocal).data
  const finalData = degraded === undefined ? data : mergeDegraded(data, degraded)

  return {
    ...event,
    ...sourceEventSeqs === undefined || sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs },
    ...surfaceOp === undefined ? {} : { surfaceOp },
    ...finalData === event.data ? {} : { data: finalData },
  } as RemoteSessionEvent
}

/**
 * Rewrite a replayed feedback event's `sessionId` into this log's Session id.
 *
 * DSH's `MessageFeedbackService.currentItems` folds feedback only for events
 * whose `data.sessionId` equals the Session being read (`event.data.sessionId ===
 * sessionId`). A replayed remote event carries the *remote* Session id, which
 * is a different string from this mirror's local Session id, so leaving it
 * unchanged makes the local fold discard every replayed rating: the feedback
 * would be written on the host, replayed, and never visible in the mirror's own
 * fold. Only the two message-feedback events carry a `sessionId`; `feedback/record`
 * has none and travels unchanged.
 *
 * @param event - event about to be appended locally.
 * @param localSessionId - this mirror's local Session id, when the caller knows it.
 * @returns a `data` override, or nothing when this event needs no rewrite.
 */
export function feedbackEventData(
  event: RemoteSessionEvent,
  localSessionId: string | undefined,
): { data?: unknown } {
  if (localSessionId === undefined || localSessionId === '') return {}
  if (event.type !== 'feedback/message-put' && event.type !== 'feedback/message-delete') return {}
  if (typeof event.data !== 'object' || event.data === null || Array.isArray(event.data)) return {}
  const record = event.data as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId === localSessionId) return {}
  return { data: { ...record, sessionId: localSessionId } }
}

/**
 * Rewrite the Session id a replayed Timeline record names into this log's id.
 *
 * Every `plugin:timeline/*` record carries the owning Session's id in
 * `data.sessionId` (`dsh-timeline` writes `session.id` on the host), and its
 * projection folds a record only when that id equals the Session being read
 * (`foldRecord` in `dsh-timeline/src/projection.ts`). The mirror's local
 * Session has a different id from the remote one, so without this rewrite the
 * replayed tree, annotation, priority and report records are all discarded as
 * belonging to another Session. Only that one field is replaced; every other
 * field of the record travels unchanged. Other plugin records are not touched.
 *
 * @param event - event about to be appended or seeded locally.
 * @param localSessionId - this mirror's local Session id, when known.
 * @returns a `data` override, or nothing when this event needs no rewrite.
 */
export function timelineEventData(
  event: RemoteSessionEvent,
  localSessionId: string | undefined,
): { data?: unknown } {
  if (localSessionId === undefined || localSessionId === '') return {}
  if (!event.type.startsWith('plugin:timeline/')) return {}
  if (typeof event.data !== 'object' || event.data === null || Array.isArray(event.data)) return {}
  const record = event.data as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId === localSessionId) return {}
  return { data: { ...record, sessionId: localSessionId } }
}

/** Attach the degradation marker without discarding the payload. */
export function mergeDegraded(data: unknown, marker: MirrorDegradedEvent): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ...marker, value: data }
  return { ...(data as Record<string, unknown>), ...marker }
}

/**
 * Keep only the reasoning blocks of a provider's raw output.
 *
 * `summaryText` in the default backend projects `rawOutput` onto its `text`
 * blocks, so the summary the card renders already *is* that text; the blocks it
 * drops are the ones worth forwarding.
 *
 * `reasoning` is the only one with a reader: the trajectory panel draws the
 * compaction's thinking from `rawOutput` (`detailReasoning` in
 * `dsh-client-ui-trajectory`), and without it a mirrored card's thinking detail
 * is empty while a local one's is not. Attachments cannot ride here — a
 * `reasoning` block carries text and nothing else — so this filter also keeps
 * the export's reference walk (`collectAttachmentRefs` over `rawOutput`) from
 * ever missing something, because it never had anything to find.
 *
 * @param raw - the event's `rawOutput` value, of unknown shape.
 * @returns the reasoning blocks, empty when there are none.
 */
export function reasoningBlocks(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(block =>
    typeof block === 'object' && block !== null && !Array.isArray(block)
    && (block as { type?: unknown }).type === 'reasoning')
}

/**
 * Trim a `compaction/summary` to what this transcript can show.
 *
 * `compaction/summary` is a discriminated union in DSH: `{ rawOutput,
 * llmStreamCall: true }` records that a call through `ctx.llm.stream()` produced
 * this summary, while the other branch is an unmarked template or remote
 * summarizer and carries no `llmStreamCall`. Removing `rawOutput` while leaving
 * `llmStreamCall: true` behind would describe a stream call whose output is
 * missing — the shape `dsh-session-format-v0-to-v1` refuses with "llmStreamCall
 * requires rawOutput". So when nothing is left to forward, both members go
 * together and the event lands in the second branch: still a valid summary, just
 * no longer one this host attributes to a call it did not make.
 *
 * When reasoning survives, `rawOutput` stays (now holding only reasoning) and
 * `llmStreamCall` stays with it; the union is still satisfied, and the event
 * honestly reports that a stream call produced what remains.
 *
 * `text` blocks are dropped rather than kept as a second copy of `summary`.
 * Everything else — `summary`, `shadowedSeqs`, `shadowedTokenCount`, `provider`,
 * `model`, `usage` — is untouched.
 *
 * @param data - the event payload about to be appended.
 * @returns the payload with its raw output reduced to the reasoning.
 */
export function trimmedCompactionSummary(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return data
  const record = data as Record<string, unknown>
  if (!Object.hasOwn(record, 'rawOutput')) return data
  const kept = reasoningBlocks(record.rawOutput)
  if (kept.length === 0) {
    const copy = { ...record }
    delete copy.rawOutput
    delete copy.llmStreamCall
    return copy
  }
  return { ...record, rawOutput: kept }
}

/**
 * Whether any header in this window declares the timed `ask_user_question` schema.
 *
 * Mirrors `isTimedAskUserQuestionSchema` in `@deepseek-ai/dsh-user-questions`
 * rather than importing it: this package must not take a runtime dependency on a
 * peer the host profile owns, and the rule is three lines of property checks.
 * A header that declares the schema without a `timeout` parameter is the
 * blocking legacy tool, which the projection deliberately ignores.
 * @param events - the raw snapshot window, before the drop filters.
 * @returns true when the remote asked questions under the timed schema.
 */
export function declaresTimedQuestions(events: readonly RemoteSessionEvent[]): boolean {
  for (const event of events) {
    if (event.type !== 'request/header') continue
    const tools = (event.data as { header?: { tools?: unknown } } | undefined)?.header?.tools
    if (!Array.isArray(tools)) continue
    for (const tool of tools) {
      if (typeof tool !== 'object' || tool === null) continue
      const candidate = tool as { name?: unknown; parameters?: { properties?: unknown } }
      if (candidate.name !== 'ask_user_question') continue
      const properties = candidate.parameters?.properties
      if (typeof properties === 'object' && properties !== null && 'timeout' in properties) return true
    }
  }
  return false
}

/**
 * Build the local `request/header` that lets the question projection fold.
 *
 * Only `ask_user_question` is listed. A local header normally describes every
 * tool this Session's model can call, but no local model runs the remote's tools
 * — they execute on the remote host — so listing them here would let other
 * projections treat remote capabilities as local ones. The question fold matches
 * by name and needs nothing else.
 *
 * `config` reuses the model this mirror already advertises so the header does not
 * claim a different one.
 * @param events - the filtered seed events, used to recover the model selection.
 * @returns a seed-shaped event, or undefined when no local event type fits.
 */
export function localQuestionHeader(events: readonly RemoteSessionEvent[]): SessionEvent | undefined {
  const selection = modelOptions(events) ?? FALLBACK_MODEL
  const event = {
    type: 'request/header',
    data: {
      header: {
        config: {
          provider: selection.provider,
          model: selection.model,
          ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
        },
        tools: [{
          name: 'ask_user_question',
          description: 'Ask the user a question; the human may answer after the window closes.',
          parameters: {
            type: 'object',
            properties: {
              questions: { type: 'array' },
              timeout: { type: 'number' },
            },
            required: ['questions'],
          },
        }],
      },
      reason: 'initial',
    },
  } as unknown as SessionEvent
  return event
}

/**
 * Whether a remote event is a compaction checkpoint: a surface replacement that
 * carries the summary into the visible transcript.
 *
 * @param event - remote event about to be replayed.
 * @returns whether the event is a checkpoint.
 */
export function isCompactionCheckpoint(event: RemoteSessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source = (event.data as { source?: { kind?: unknown } }).source
  return source?.kind === 'compact-checkpoint'
}

/**
 * Signal that nobody on this side can answer a bridged question.
 *
 * The shape matters more than the class: `dsh-user-questions` restores an error
 * carrying `name: 'UserQuestionError'` and a `code`, so a plain error in that
 * shape reaches the caller as a typed `NO_PROVIDER` failure. Building it here
 * keeps this package free of a value import on a peer the host profile owns.
 */
export function noLocalAnswerer(): Error {
  const error = new Error('no local answerer accepted the question')
  error.name = 'UserQuestionError'
  return Object.assign(error, { code: 'NO_PROVIDER' })
}

/**
 * Whether a rejected local question means "nothing here can show a card".
 *
 * The distinction decides what the remote is told, and the two facts must not be
 * confused: `NO_PROVIDER` is the answerer chain running out — no local card was
 * ever opened, so nobody declined anything — while a card that was opened and
 * then closed is a decision. Only the first may be reported as `delegated`,
 * which hands the question back to the remote UI. Read by `name` and `code`
 * rather than by class, for the same reason {@link noLocalAnswerer} writes them:
 * this package may not import the peer that owns the class.
 * @param error - the rejection the local waterfall produced.
 * @returns whether the local side reported that no answerer took the request.
 */
export function isNoLocalAnswerer(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === 'UserQuestionError' && candidate.code === 'NO_PROVIDER'
}

/**
 * Whether a remote event is context the remote injected for *its own* model.
 *
 * Remote DSH adds instructions, runtime context and the skill catalog as
 * `user/message` events with non-human sources. Replaying those corrupts the local
 * transcript's prompts and can stall the mirror on a large synthetic message, so
 * they are dropped.
 *
 * This is the only filter left on replay, and the name says why: it answers about
 * one event *source*, not about a class of types, so a type-level role cannot
 * answer it and the function reads the payload. The remote compaction lock is an
 * example of something a type-level filter would wrongly drop — why it is inert
 * here is argued at the top of this module.
 *
 * **The injection rule is an allowlist of what is *not* a prompt, never a
 * denylist keyed on "the source is not a human".** Those two readings agree on
 * every producer that existed when the rule was written and disagree on
 * everything added since, and one of the disagreements is unrecoverable. DSH's
 * goal continuation appends a `user/message` whose source is
 * `{ kind: 'goal', goalId, revision, round }` — not a human, and the single
 * event that carries the goal's round counter. Dropping it leaves the strict
 * goal fold (`@deepseek-ai/dsh-goal`) seeing `roundsStarted: 0` at a
 * `goal complete` that declares `1`, which latches its `failure` for the rest of
 * the Session's life: the banner stops following the host, every later mutation
 * is refused there as a stale revision, and the freeze survives a restart
 * because it is re-derived from the same log. A dropped event cannot be
 * re-appended — the replay floor has already passed it — so the cost of getting
 * this wrong is permanent, while the cost of keeping an event that did not
 * belong is one card the user can see.
 *
 * Hence: drop what this side *rebuilds itself* or *cannot render as a turn*, and
 * keep everything else including sources this build has never heard of. See
 * {@link INJECTED_CONTEXT_SOURCES} for the table and its provenance.
 *
 * A compaction checkpoint is a `user/message` too, but it is *not* injection: it
 * is a real surface replacement that belongs in the transcript. It shares the
 * shape and not the meaning, so it is excluded from the rule below — that is what
 * lets a mirrored `/compact` show its card. Whether a particular checkpoint can be
 * *placed* is a separate question, answered where the seq map is available (see
 * {@link unplaceableCheckpoint}).
 *
 * @param event - remote event about to be replayed.
 * @returns whether to drop it.
 */
export function isInjectedContext(event: RemoteSessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source = (event.data as { source?: { kind?: unknown; form?: unknown } }).source
  // A message with no source at all is a prompt: `user/message` is the real
  // prompt type, and treating a shapeless one as injected context is the same
  // mistake as treating an unknown producer as one.
  if (source === undefined) return false
  if (source.kind === 'compact-checkpoint') return false
  if (source.kind === 'user') return false
  if (typeof source.kind !== 'string') return false
  if (INJECTED_CONTEXT_SOURCES.has(source.kind)) return true
  // The structural half, so a producer this table has never heard of is still
  // filtered when it *declares* what it is. `ContextForm` is the model-facing
  // contract `@deepseek-ai/dsh-llm` grows one value at a time; `notice`,
  // `relay`, `recall` and an undeclared form are all conversation, so only the
  // three that describe standing context are dropped.
  return source.form === 'instructions' || source.form === 'catalog' || source.form === 'snapshot'
}

/**
 * Injected `user/message` sources that describe standing model context.
 *
 * Every entry is a producer that republishes or re-injects the same text the
 * model already sees — instructions read from workspace files, the runtime
 * snapshot, the skill catalog, the clock, a reminder, or a resolved skill body
 * or `@`-reference. Replaying them would show the user statements they never
 * wrote and, for the larger ones, stall the mirror on a message it does not need.
 *
 * The list is deliberately **exhaustive-by-decision**: a source missing from it
 * is kept, so the only way to break replay is to add a name here. Two
 * measurements keep it honest — `mirror-event-roles.test.ts` pins every entry
 * and pins the trigger sources that must survive, and DSH's own
 * `RELEASED_SAME_NAME_PRODUCERS` in `dsh-session-format-v3-to-v4` enumerates the
 * producer vocabulary each release, which is what a new release should be
 * diffed against.
 *
 * Local-view sources are here for a second reason: this side writes its own copy
 * from a projection (`model-selection`) or replaces it with a live card
 * (`user-approval`), so a replayed one would duplicate state the Host
 * already tracks.
 *
 * Two sources that once looked like local-view copies are deliberately NOT
 * listed, because rc5 made them durable conversation facts the remote host
 * wrote for this very transcript:
 *
 * - `session-reference` is the `recall` message that follows a
 *   `[label](dsh-session:…)` mention. It carries the cited labels the chat's
 *   `ReferenceLabelProjector` reads from the following context node; dropping
 *   it blanked the bubble's reference summary. Keeping it does not inject
 *   anything into a local model (a mirror has no local model loop), and it is
 *   not standing context: `form: 'recall'`.
 * - `plan-mode` is rc5's `form: 'notice'` narration ("The user switched this
 *   session to plan mode."). It is the user-visible confirmation of a
 *   committed mode change, not duplicated state: a mirror replays the
 *   remote's switch rather than running a local pre-step that would write its
 *   own copy. Dropping it made the plan-mode switch vanish from the
 *   transcript.
 */
export const INJECTED_CONTEXT_SOURCES: ReadonlySet<string> = new Set([
  // Standing model context, republished as it changes.
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tmux-context',
  'repeat-tool-reminder',
  // One-off injections whose local equivalent is the surface that already shows
  // them: an invoked skill body is in the skill's own card.
  'skill-invocation',
  // A committed directory change, announced into model history beside it. The
  // change is the fact and replays as a projection; the sentence is context the
  // local working-directory projection already states.
  'working-directory',
  // Local-view state this side projects or bridges itself.
  'model-selection',
  'user-approval',
])

/**
 * Whether a checkpoint cannot be placed in this log.
 *
 * A checkpoint is meaningful only as a replacement over a range that exists
 * locally. Unplaceable ones are dropped rather than degraded to `append`: an
 * appended checkpoint is *not* a replacement, so the client's `compactSource`
 * would stop recognising it while the message node would start rendering the
 * summary as an ordinary user bubble — strictly worse than the command row alone.
 *
 * @param event - remote event about to be replayed.
 * @param remoteToLocal - the mirror's seq map for this Session.
 * @returns whether to drop the checkpoint.
 */
export function unplaceableCheckpoint(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
): boolean {
  if (!isCompactionCheckpoint(event)) return false
  if (!replacementResolves(event, remoteToLocal)) return true
  if (event.sourceEventSeqs !== undefined && event.sourceEventSeqs.length > 0
    && event.sourceEventSeqs.some(seq => !remoteToLocal.has(seq))) return true
  if (typeof event.surfaceOp === 'object') {
    const { startSeq, endSeq } = event.surfaceOp
    if (!remoteToLocal.has(startSeq) || !remoteToLocal.has(endSeq)) return true
  }
  return false
}

export function appendRemoteEvent(
  session: Session,
  event: RemoteSessionEvent,
  runtime: MirrorRuntime,
  recordWriter: MirrorRecordWriter = SYSTEM_RECORD_WRITER,
): number | undefined {
  // Pairing, and why it now only removes an entry.
  //
  // The mirror appends no prompt of its own: the replayed `user/message` *is* the
  // message, so a matched entry has nothing local to reuse and is simply retired.
  // What the entry still bought was a way to tell a forwarded prompt from a
  // cancelled one, and that answer lives in `#sendPrompt`, not here — this side
  // only has to record that the echo arrived before the send's RPC answered, so
  // the sender does not conclude from an emptied array that the user cancelled.
  //
  // The match is the id the prompt already carried and the host wrote back as
  // `source.rpcId`. Resemblance — text, then an attachment signature, then a looser
  // attachment shape — is what a local copy would force, and every tier of it would
  // be a guess about what the remote may legitimately change: a wrong guess claims a
  // message another client sent. An id is not a guess: an echo that does not carry
  // this prompt's id is not this prompt's echo, and it is appended as the history
  // it is.
  if (event.type === 'user/message' && runtime.pendingUsers.length > 0) {
    const rpcId = messageRpcId(event.data)
    if (rpcId !== undefined) {
      const index = runtime.pendingUsers.findIndex(pending => pending.rpcId === rpcId)
      if (index >= 0) {
        const [pending] = runtime.pendingUsers.splice(index, 1)
        if (pending !== undefined) pending.echoed = true
      }
    }
  }
  const append = session.append.bind(session) as (...args: unknown[]) => unknown
  if (eventRole(event.type) === 'remote-surface') {
    const opts = {
      surfaceOp: event.surfaceOp ?? 'append',
      ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
    }
    return appendedSeq(append(event.type, event.data, opts))
  } else if (event.ignorable === true) {
    // A remote plugin record has to arrive as a *record*, not as an ordinary event
    // carrying a `plugin:` type. `pluginRecordOf` refuses anything without
    // `ignorable: true`, so a bare `append` produces a log that reads as replayed
    // while every projection folded from those records stays permanently empty —
    // the `worktree` projection is one, and nothing reports the difference.
    const before = session.seq
    commitPluginRecord(session, event.type, event.data, recordWriter)
    return session.seq > before ? session.seq - 1 : undefined
  } else {
    // A title is the single remote fact that DSH's own services also try to
    // write locally. Admit it through the runtime's private replay grant only
    // for this one append, then the Session's guard refuses every other writer.
    if (event.type === 'session/title' || event.type === 'session/title-llm-request') {
      return withRemoteTitleReplay(session, [event.type], () => appendedSeq(append(event.type, event.data)))
    }
    return appendedSeq(append(event.type, event.data))
  }
}

/** Read the local seq a `Session.append` call reports, when the implementation returns one. */
function appendedSeq(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/**
 * Commit one replayed plugin record through DSH's own record writer.
 *
 * `appendPluginRecord` produces the envelope a record has to have: a frozen event
 * marked `ignorable: true`, its type checked against the `plugin:` grammar. It is
 * also the only API that does, which is why replaying a remote record through
 * {@link Session.append} could never work.
 *
 * The single cast is the type, and it is unavoidable: the record name is a runtime
 * string from the remote, and `PluginRecordMap` admits the whole namespace through
 * the augmentation in `mirror/service.ts`. The payload stays `unknown`, so nothing
 * about a named record's own shape is loosened for that path.
 *
 * It reaches a `Session` private, so a Session that is not a real instance (the
 * mirror's own test doubles) cannot take it. Falling back to the double's
 * `appendRecord` keeps the marker observable there; a real Session that fails is
 * rethrown, because the remote's record passed the same grammar when the host
 * committed it and a failure here is a real one.
 *
 * @param session - the local Session receiving the record.
 * @param type - the remote record's `plugin:` name.
 * @param data - the remote record's payload.
 */
function commitPluginRecord(
  session: Session,
  type: string,
  data: unknown,
  recordWriter: MirrorRecordWriter,
): void {
  recordWriter.append(session, type as PluginRecordType, data)
}


export function toSeedEvent(
  event: RemoteSessionEvent,
  seq: number,
  map: ReadonlyMap<number, number>,
  localSessionId?: string,
): SessionEvent {
  // A seeded tail may start in the middle of a replacement chain. Replaying a
  // remote replacement can then target a node that was dropped with the prefix
  // and poison the whole local surface projection, so every replacement is
  // seeded as its own surface append.
  //
  // The one exception is a compaction checkpoint: appended, it would stop being
  // a replacement, so `compactSource` would no longer recognise it and the
  // summary would render as an ordinary user bubble instead of the card. A
  // checkpoint whose span this window still holds is therefore placed over the
  // local intersection; one whose span it does not is dropped (see
  // `isCompactionCheckpoint` in the seed filter).
  const hadReplacement = typeof event.surfaceOp === 'object'
  const span = isCompactionCheckpoint(event) && hadReplacement ? localSpan(event, map) : undefined
  const surfaceOp = span !== undefined
    ? { op: 'replace' as const, startSeq: span.startSeq, endSeq: span.endSeq }
    : event.surfaceOp === undefined || hadReplacement ? (hadReplacement ? 'append' : undefined) : event.surfaceOp
  const sourceEventSeqs = event.sourceEventSeqs
    ?.map(source => map.get(source))
    .filter((source): source is number => source !== undefined)
  const remappedData = feedbackEventData(event, localSessionId).data
    ?? timelineEventData(event, localSessionId).data
    ?? (event.type === 'compaction/summary' ? trimmedCompactionSummary(event.data) : event.data)
  return {
    seq,
    type: event.type,
    time: event.time,
    data: remapEventData(event.type, remappedData, map).data,
    ...surfaceOp === undefined ? {} : { surfaceOp },
    ...sourceEventSeqs === undefined || sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs },
    // A seeded remote plugin record is still a record, and the envelope field is
    // what makes it one: a seed is created with the whole log at once, so nothing
    // here can go through `appendPluginRecord`. DSH's own seed validation accepts
    // exactly this — `assertSessionEventEnvelope` in `dsh-session`'s `lib/index.js`
    // lists `ignorable` among the allowed envelope keys and requires it to be
    // `true` or absent — so carrying it through is what lets a seeded projection
    // fold (`worktree`, and any other) see a remote record.
    ...event.ignorable === true ? { ignorable: true as const } : {},
  } as unknown as SessionEvent
}

/**
 * Read the model the remote Session actually used from its own log.
 *
 * The `request/header` event carries an `EpochHeader` under `data.header`:
 * `{ header: { config: { provider, model, reasoningEffort } }, reason }`, which
 * is the only shape DSH writes.
 *
 * The newest header wins: a session that switched models mid-flight should show
 * the one in force at the end. `reason` needs no filtering — every variant
 * (`initial`/`resume`/`change`/`series`) carries the header in force at that
 * point, and the newest one is still the answer.
 *
 * @returns the selection, or `undefined` when the log has no usable header.
 */
export function modelOptions(events: readonly RemoteSessionEvent[]): MirrorAgent['options'] | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/header') continue
    const data = event.data as {
      header?: { config?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } }
    }
    const config = data.header?.config
    if (typeof config?.provider === 'string' && typeof config.model === 'string') {
      return {
        provider: config.provider,
        model: config.model,
        ...typeof config.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {},
      }
    }
  }
  return undefined
}

/**
 * Read one model selection out of a value this release does not type.
 *
 * Three sources hand the mirror a selection it must treat identically — the
 * `modelSelection` projection, a runtime's Agent options and
 * `agentDefaultModel.currentSelection()` — and each arrives either as untyped
 * projection data or as a shape declared structurally elsewhere. The fields are
 * the same three in every case, so the narrowing is one function.
 *
 * `reasoningEffort` is carried only when it is a string. "No effort" and "an
 * effort of undefined" are different keys to whatever forwards this onwards, and
 * always emitting the key would clear the remote's own default.
 *
 * @param value - candidate, typically a projection state or a service answer.
 * @returns the selection, or undefined when the value does not describe one.
 */
export function toMirrorSelection(value: unknown): MirrorModelSelection | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
  return {
    provider: record.provider,
    model: record.model,
    ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
  }
}

export function latestSelection(session: Session): { provider: string; model: string; reasoningEffort?: string } | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    const record = event as unknown as { type?: string; data?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } }
    if (record.type !== 'model/selection') continue
    const data = record.data ?? {}
    if (typeof data.provider === 'string' && typeof data.model === 'string') {
      return {
        provider: data.provider,
        model: data.model,
        ...typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {},
      }
    }
  }
  return undefined
}

/**
 * Read the newest title from a Session log.
 *
 * The log is the source of truth: DSH's title service folds exactly this event.
 * A title is not stored on a draft's local log; rename materializes the remote
 * Session first, so this helper is no longer used for local title handoff.
 *
 * @param session - Session whose log to scan.
 * @returns the newest accepted title, or undefined when the Session has none.
 */
export function latestTitle(session: Session): string | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as unknown as { type?: string; data?: { title?: unknown } }
    if (event.type !== 'session/title') continue
    const title = event.data?.title
    if (typeof title === 'string' && title !== '') return title
  }
  return undefined
}

/**
 * The permission preset a Session log was last switched to, if it names one.
 *
 * Read only for a *native* draft, whose Session is an ordinary local one at the
 * time the switch happens: `installMirroredPermissionPreset` answers `not-mirror`
 * for it, so the stock picker keeps its behaviour and appends
 * `permission/preset` here. Promotion then hands that value to the remote Session
 * and archives this log, so nothing local survives to become a mirror fact.
 *
 * A blank draft is the other case and never reaches this function: its pick is on
 * `PendingBlankSession.permissionPreset`, because that log *is* reused as the
 * mirror's transcript.
 *
 * @param session - Session whose log to scan.
 * @returns the newest preset name, or undefined when the log names none.
 */
export function latestPermissionPreset(session: Session): string | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as unknown as { type?: string; data?: { preset?: unknown } }
    if (event.type !== 'permission/preset') continue
    const preset = event.data?.preset
    if (typeof preset === 'string' && preset !== '') return preset
  }
  return undefined
}

/**
 * The approval policy a Session log was last set to, if it names one.
 *
 * The companion read to {@link latestPermissionPreset}, and for the same Session:
 * a native draft's `setPolicy` falls through to the stock implementation, which
 * appends `approval/policy`, and promotion is the one place that value can still
 * reach the host.
 *
 * @param session - Session whose log to scan.
 * @returns the newest policy, or undefined when the log names none.
 */
export function latestApprovalPolicy(session: Session): 'ask' | 'never' | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as unknown as { type?: string; data?: { policy?: unknown } }
    if (event.type !== 'approval/policy') continue
    const policy = event.data?.policy
    if (policy === 'ask' || policy === 'never') return policy
  }
  return undefined
}

/**
 * The `id` of a message, or `undefined` when it has none usable.
 *
 * A message id names one object: a promotion has to find the same message it
 * already sent, and matching on an empty or non-string id would bind an
 * unrelated one. This is the message's *own* identity — what {@link messageRpcId}
 * carries is the caller's identity for the prompt it is, and the two are not the
 * same thing.
 */
export function messageIdentityOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * The caller identity one message carries, or `undefined` when it has none.
 *
 * DSH records the id a prompt was submitted under as `source.rpcId`, and only on
 * a source that can have one: a human prompt and a retry. Injected model context,
 * a goal's automatic round, a schedule, a relay from another agent — none of them
 * carries an id, which is precisely what lets the echo be recognised: an event
 * with this prompt's id is this prompt's echo, and anything else is history.
 *
 * Read on both sides of the tunnel. The local message carries the id the client
 * minted when it submitted, and the replayed remote message carries the same id
 * back because it was forwarded rather than re-minted.
 *
 * @param message - a local user message, or a replayed event's `data`.
 * @returns the non-empty id, or undefined.
 */
export function messageRpcId(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const source = (message as { source?: unknown }).source
  if (typeof source !== 'object' || source === null) return undefined
  const record = source as { kind?: unknown; rpcId?: unknown }
  if (record.kind !== 'user' && record.kind !== 'retry') return undefined
  return typeof record.rpcId === 'string' && record.rpcId !== '' ? record.rpcId : undefined
}

export function isUserPromptMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { role?: unknown; source?: unknown }
  if (record.role !== 'user') return false
  if (record.source === undefined) return true
  return typeof record.source === 'object' && record.source !== null
    && (record.source as { kind?: unknown }).kind === 'user'
}



/** One prompt part this mirror knows how to forward, in message order. */
type MirrorPromptPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: unknown; readonly name?: string }
  | { readonly type: 'file'; readonly attachment: unknown; readonly name?: string }

/**
 * Stable identity for one staged attachment, so the same file is carried once.
 * @param attachment - attachment object a prompt part carries.
 * @returns the object id when it has one.
 */
export function attachmentIdentity(attachment: unknown): string | undefined {
  if (typeof attachment !== 'object' || attachment === null) return undefined
  const id = (attachment as { attachmentId?: unknown }).attachmentId
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** One `@`-prefixed local absolute path found in a text part. */
interface LocalPathReference {
  /** Exact substring to replace once the file travels as bytes. */
  readonly token: string
  /** Absolute path, with any surrounding quotes removed. */
  readonly path: string
}

/**
 * Find `@`-prefixed absolute local paths in one text part.
 *
 * Deliberately narrow. A candidate must be introduced by `@` *and* be absolute
 * in a spelling this machine can hold ({@link isLocalAbsolutePath}), because the
 * false positives that matter are ordinary prose: a bare `a/b`, a drive letter in
 * a sentence, an `@mention`. Requiring the prefix keeps this from reading any of
 * those as a file request, and the caller still confirms each hit with `stat`
 * before anything is forwarded.
 *
 * The quoted form `@"…"` is recognized because that is how the composer itself
 * spells a path containing spaces — which is also how the remote menu spells one,
 * so quoting says nothing about which machine owns the path and the same
 * absolute-path test decides. A bare UNC path `@\\server\share\file` is matched
 * unquoted too: rc5's Desktop composer leaves a UNC path without spaces
 * unquoted (`formatFileMention`), and without this arm it would reach the remote
 * as literal text naming a share on this network, rather than crossing as bytes.
 *
 * @param text - one text content part.
 * @param platform - the machine whose spellings count; defaults to the one this
 *   process runs on, which is what the mirror wants.
 * @returns distinct references in the order they appear.
 */
export function localPathReferences(text: string, platform: string = process.platform): LocalPathReference[] {
  const found: LocalPathReference[] = []
  const seen = new Set<string>()
  // Quoted first so a path with spaces is taken whole rather than up to the
  // first space by the unquoted pattern.
  const patterns: readonly RegExp[] = [
    /@"([^"\r\n]+)"/gu,
    /@([A-Za-z]:[\\/][^\s"'<>|]*)/gu,
    // A UNC path: two leading backslashes, then a server and share. The
    // quoted form above catches one with spaces; this arm is the unquoted
    // spelling the Desktop composer emits when the path has none.
    /@(\\\\[^\s"'<>|]+)/gu,
    /@(\/{1}[^\s"'<>|]*)/gu,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const token = match[0]
      const raw = match[1]
      if (token === undefined || raw === undefined) continue
      if (seen.has(token)) continue
      const path = raw.trim()
      // A lone separator or a bare drive root is not a file request.
      if (path === '' || /^[A-Za-z]:[\\/]?$/u.test(path) || /^\/{1,2}$/u.test(path) || /^\\\\$/u.test(path)) continue
      if (!isLocalAbsolutePath(path, platform)) continue
      seen.add(token)
      found.push({ token, path })
    }
  }
  return found
}

/**
 * Split a local prompt message into the parts worth forwarding.
 *
 * Every attachment kind must appear here. A kind missing from this function is
 * dropped silently, which is worse than a refusal: the local transcript already
 * shows the accepted message (prompt admission records it before the mirror is
 * consulted), so an omission surfaces as "my file is in the session but the
 * remote never saw it". `file` was that omission for every upload — see
 * {@link RemoteMirrorService.#promptContent}.
 *
 * @param message - local user message handed to the Agent façade.
 * @returns forwardable parts; empty when the message carries nothing to send.
 */
export function promptParts(message: unknown): MirrorPromptPart[] {
  if (typeof message !== 'object' || message === null) return []
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return []
  const parts: MirrorPromptPart[] = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const type = (part as { type?: unknown }).type
    if (type === 'text') {
      const text = (part as { text?: unknown }).text
      if (typeof text === 'string' && text.trim() !== '') parts.push({ type: 'text', text })
      continue
    }
    if (type !== 'image' && type !== 'file') continue
    const attachment = (part as { attachment?: unknown }).attachment
    if (attachment === undefined) continue
    const name = (attachment as { name?: unknown }).name
    const named = { attachment, ...typeof name === 'string' ? { name } : {} }
    parts.push(type === 'image' ? { type: 'image', ...named } : { type: 'file', ...named })
  }
  return parts
}
