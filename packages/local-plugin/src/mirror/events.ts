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
 * The mirror reads a remote log three ways, and each reading used to own its own
 * list of type names: `isMirrorNoise` decided what replay drops, `SURFACE_TYPES`
 * decided what is a transcript node, and `MIRROR_LOCAL_APPENDS` (in
 * `mirror/service.ts`) decided what the mirror might itself have written. Three
 * lists of the same vocabulary drift, and the drift is silent in the worst
 * direction: a newly appended local type missing from `MIRROR_LOCAL_APPENDS` reads
 * as remote content that the record does not account for, so
 * `#transcriptBeyondRecord` concludes the replay floor is behind the log and
 * raises `lastSeq` past events nobody has seen.
 *
 * - `remote-surface` — a surface-eligible message node, and exactly that set
 *   (`isSurfaceEligibleType` in `@deepseek-ai/dsh-session`). It is appended with
 *   its `surfaceOp`, and finding one in the local log is proof of remote content.
 * - `noise` — the remote *context window* or remote transaction lock rather than
 *   the conversation. Never appended.
 * - `local-only` — a type whose local copy is the authority, so it is not seeded
 *   from a remote snapshot: `request/header`, which the mirror rewrites as its own
 *   anchor, and every `plugin:` record, which the mirror writes.
 * - `bookkeeping` — remote transaction state. Appended, but not a transcript node,
 *   so it is neither surface evidence nor a reason to warn.
 *
 * The role is a *type-level* answer. One case depends on content and stays in
 * {@link isMirrorNoise}: a `user/message` carrying a remote-injected source
 * (instructions, runtime context, the skill catalog) is noise even though the
 * same type also carries real prompts and automatic turns. That function names
 * the injected producers explicitly and keeps everything else, so this table
 * never has to decide "is this source a human" from a type name.
 */
export type EventRole = 'remote-surface' | 'local-only' | 'noise' | 'bookkeeping'

/** Types that are remote transaction bookkeeping rather than conversation. */
const BOOKKEEPING_TYPES: readonly string[] = [
  'agent-preset/selected',
  'approval/asked',
  'approval/decided',
  'approval/policy',
  'assistant/attempt',
  'command/done',
  'command/run',
  'compaction/prune',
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
  'working-directory/change',
  'workspace/changes',
]

/**
 * Types the mirror drops, because replaying them would invent a transaction.
 *
 * `agent/inbox/spliced` is a projection of remote pending input, and the
 * `compaction/start` / `compaction/end` pair is the *remote* compaction lock. A
 * local copy of the lock would imply a transaction this log cannot run, so only
 * the lock is dropped — its middle, `compaction/summary`, is conversation
 * evidence and survives as bookkeeping.
 */
const NOISE_TYPES: readonly string[] = ['agent/inbox/spliced', 'compaction/start', 'compaction/end']

/**
 * Types whose local copy is authoritative, so a seed window does not replay them.
 *
 * `request/header` names the tool list the *remote* model sees. No local model
 * runs those calls, so the mirror writes its own anchor instead
 * (`localQuestionHeader`) and dropping the remote's is what stops a mirrored
 * Session from claiming tools it cannot call.
 */
const LOCAL_ONLY_TYPES: readonly string[] = ['request/header']

/** Plugin records the mirror writes; the prefix is the whole class. */
const PLUGIN_RECORD_PREFIX = 'plugin:'

/** Every type this table names, for the exhaustiveness test. */
const CLASSIFIED_TYPES: ReadonlySet<string> = new Set<string>([
  ...SURFACE_TYPES,
  ...NOISE_TYPES,
  ...LOCAL_ONLY_TYPES,
  ...BOOKKEEPING_TYPES,
])

/**
 * Types the mirror also appends itself, so their presence proves nothing.
 *
 * An optimistic `user/message` is written before the remote echoes it, a
 * `turn/end` is written to close a turn the mirror cancelled or abandoned, and
 * `model/selection` records a local choice. Each is a real remote type as well —
 * membership here says "the mirror may have written this", not "the remote did
 * not".
 */
const MIRROR_WRITES_TOO: ReadonlySet<string> = new Set([
  'agent/inbox/spliced',
  'model/selection',
  'request/header',
  'turn/end',
  'user/message',
])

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
  if (NOISE_TYPES.includes(type)) return 'noise'
  if (LOCAL_ONLY_TYPES.includes(type) || type.startsWith(PLUGIN_RECORD_PREFIX)) return 'local-only'
  return 'bookkeeping'
}

/**
 * Whether {@link eventRole} has an answer for a type that was written down.
 *
 * The difference between this and an unknown `bookkeeping` is the whole point of
 * the exhaustiveness test: a DSH release that adds an event type must add it here
 * too, or the fallback quietly hides the fact that nobody looked.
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
 * The drop-in replacement for the constant that used to live in
 * `mirror/service.ts`: `#transcriptBeyondRecord` asks whether a local node above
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
    const role = eventRole(type)
    return role === 'noise' || role === 'local-only'
  }),
])

/**
 * Whether the mirror can have appended this type, plugin records included.
 *
 * The predicate form of {@link MIRROR_LOCAL_APPENDS}: a `plugin:` record is
 * written on this side by construction (the remote has no way to name one of
 * ours), so it belongs to the same class without being enumerable.
 *
 * @param type - the local event type to test.
 * @returns whether the mirror may have written the node itself.
 */
export function isMirrorLocalAppend(type: string): boolean {
  return MIRROR_LOCAL_APPENDS.has(type) || eventRole(type) === 'local-only'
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


import { randomUUID } from 'node:crypto'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isLocalAbsolutePath } from './anchor-path.ts'
import type { MirrorAgent, MirrorModelSelection, MirrorRuntime, PendingUser } from './types.ts'

/** Re-exported so a caller that already imports this module keeps its import path. */
export { canonicalPath, key, readAllBytes, safe } from './util.ts'
export { isLocalAbsolutePath }

/**
 * The `id` a queued message carries, whatever type it has.
 *
 * Returns `unknown` on purpose: `locate` has to match the value the caller passed
 * in, including a missing id (`undefined`). See {@link messageIdentityOf} for the
 * stricter form used where an identity must be a non-empty string.
 */
export function messageIdentity(message: unknown): unknown {
  return typeof message === 'object' && message !== null ? (message as { id?: unknown }).id : undefined
}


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

export function remapRemoteEvent(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
  skipped: ReadonlySet<number> = new Set(),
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

  const data = degraded === undefined
    ? event.type === 'compaction/summary' ? trimmedCompactionSummary(event.data) : event.data
    : mergeDegraded(
      event.type === 'compaction/summary' ? trimmedCompactionSummary(event.data) : event.data,
      degraded,
    )

  return {
    ...event,
    ...sourceEventSeqs === undefined || sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs },
    ...surfaceOp === undefined ? {} : { surfaceOp },
    ...data === event.data ? {} : { data },
    ...commandDoneData(event, remoteToLocal),
  } as RemoteSessionEvent
}

/**
 * Rewrite a `command/done` payload's `sourceEventSeq` into this log's numbering.
 *
 * `commands.execute` records the remote seq of the authoritative domain event a
 * successful command points at, and the chat command node adopts that value as
 * the node it should follow. In a mirror the numbers describe the *remote* log,
 * so passing one through unchanged makes the node cite whatever local event
 * happens to carry that seq — a silent, wrong correlation.
 *
 * An unmappable value is dropped rather than replaced: the command node's own
 * `seq`/`time` still place it correctly, and a missing `sourceEventSeq` only
 * means "no richer presentation". Guessing would be worse than omitting.
 *
 * @param event - event about to be appended locally.
 * @param remoteToLocal - the mirror's seq map for this Session.
 * @returns a `data` override, or nothing when this event is not a command settlement.
 */
export function commandDoneData(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
): { data?: unknown } {
  if (event.type !== 'command/done') return {}
  const data = event.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {}
  const record = data as { sourceEventSeq?: unknown }
  if (typeof record.sourceEventSeq !== 'number') return {}
  const mapped = remoteToLocal.get(record.sourceEventSeq)
  const rest = { ...record }
  delete rest.sourceEventSeq
  return { data: mapped === undefined ? rest : { ...rest, sourceEventSeq: mapped } }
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
 * @param events - the raw snapshot window, before noise filtering.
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
 * Whether an object answers the members a real `Session` exposes.
 *
 * `appendPluginRecord` is the correct way to write a plugin record, but it
 * reaches a `Session` private, so it only works on a real instance. The mirror
 * also runs against doubles in its own tests, which implement the public
 * surface and nothing else; this tells the two apart without an `instanceof`
 * that a duplicated module instance would defeat.
 *
 * @param value the candidate Session.
 * @returns true when the object looks like a full `Session`.
 */
export function isSessionLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as {
    append?: unknown
    snapshotEvents?: unknown
    requestHeader?: unknown
    readonly seq?: unknown
  }
  return typeof candidate.append === 'function'
    && typeof candidate.snapshotEvents === 'function'
    && typeof candidate.requestHeader === 'function'
    && typeof candidate.seq === 'number'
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
 * Whether a remote event describes the remote *context window* rather than the
 * conversation, and therefore has no local counterpart.
 *
 * Two families are filtered, and the reasons are deliberately separate:
 *
 * - **Remote transaction bookkeeping.** `agent/inbox/spliced` is a projection of
 *   remote pending input, and the `compaction/start` / `compaction/end` pair is
 *   the *remote* compaction lock. A local copy of the lock would imply a
 *   transaction this log cannot run, so only the lock is dropped — its middle,
 *   `compaction/summary`, is conversation evidence and survives.
 * - **Injected model context.** Remote DSH adds instructions, runtime context
 *   and the skill catalog as `user/message` events with non-human sources.
 *   Replaying those corrupts the local transcript's prompts and can stall the
 *   mirror on a large synthetic message.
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
 * shape and not the meaning, so it is excluded from the injection rule below —
 * that is what lets a mirrored `/compact` show its card. Whether a particular
 * checkpoint can be *placed* is a separate question, answered where the seq map
 * is available (see {@link unplaceableCheckpoint}).
 *
 * @param event - remote event about to be replayed.
 * @returns whether to drop it.
 */
export function isMirrorNoise(event: RemoteSessionEvent): boolean {
  if (eventRole(event.type) === 'noise') return true
  if (event.type !== 'user/message') return false
  const source = (event.data as { source?: { kind?: unknown; form?: unknown } }).source
  // A message with no source at all is a prompt: `user/message` is the real
  // prompt type, and treating a shapeless one as noise is the same mistake as
  // treating an unknown producer as noise.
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
 * from a projection (`plan-mode`, `model-selection`) or replaces it with a live
 * card (`user-approval`), so a replayed one would duplicate state the Host
 * already tracks.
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
  // them: an invoked skill body is in the skill's own card, and a `@` reference
  // resolves to this side's file tree rather than the remote's.
  'skill-invocation',
  'session-reference',
  // A committed `working-directory/change`, announced into model history beside
  // it. The change is the fact and replays as a projection; the sentence is
  // context the local working-directory projection already states.
  'working-directory',
  // `instructions` is the pre-`agent-instructions` spelling still present in
  // older logs and fixtures. Keeping it costs nothing — no current producer
  // writes it — and dropping it would replay a block of project rules as a user
  // prompt.
  'instructions',
  // Local-view state this side projects or bridges itself.
  'plan-mode',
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
  return isCompactionCheckpoint(event) && !replacementResolves(event, remoteToLocal)
}

export function appendRemoteEvent(
  session: Session,
  event: RemoteSessionEvent,
  runtime: MirrorRuntime,
  onReplaceFailure?: (error: unknown) => void,
): number | undefined {
  // The remote user message carries the remote request id. Reuse the local
  // optimistic message instead so the client settles its pending submission,
  // and keep the remote event's position in the turn.
  //
  // Match by text and attachment identity, never by position: a cancelled or
  // rejected prompt leaves an entry behind, and shifting the queue would make
  // that entry claim a message another client sent — silently replacing real
  // remote content.
  if (event.type === 'user/message' && runtime.pendingUsers.length > 0) {
    const source = (event.data as { source?: { kind?: unknown } }).source
    if (source?.kind === 'user') {
      const text = promptTextFromRemote(event.data)
      const signature = promptSignatureFromRemote(event.data)
      const shape = promptShapeFromRemote(event.data)
      const index = pendingUserIndex(runtime.pendingUsers, text, signature, shape)
      if (index >= 0) {
        const [pending] = runtime.pendingUsers.splice(index, 1)
        if (pending !== undefined && pending.localSeq >= 0) {
          // The bubble is already on this side's surface — but where? `#sendPrompt`
          // writes it *after* awaiting the forward, so it lands wherever the log
          // was when that await returned. The remote wrote its prompt inside the
          // turn it had just opened, and the stream may have delivered that
          // `turn/start` while the await was in flight, leaving the local order
          // as prompt-then-turn-start. The order is not cosmetic: `turnOutline`
          // attaches a prompt preview only to a `user/message` that arrives *after*
          // its turn's `turn/start`, so a prompt placed the other way round lists
          // every such turn with an empty preview — which is what a mirrored
          // Session showed for every prompt it ever sent.
          //
          // Re-appending the message as a surface replacement over its own node
          // fixes the position without adding a second bubble, but it does add a
          // log event, so it happens only when the order is actually wrong: an
          // echo that already follows its turn's start is left exactly as it is.
          // `mappedSeq` stays `undefined` for a replacement, so the caller records
          // the new node's seq as this remote event's placement — the map must
          // point at the live node, not the shadowed one.
          if (promptPrecedesItsTurn(session, pending.localSeq)
            && replaceSurfaceNode(session, event, pending.localSeq)) {
            pending.echoed = true
            return undefined
          }
          if (promptPrecedesItsTurn(session, pending.localSeq)) {
            // The node is no longer replaceable (a local compaction swallowed it,
            // or the log rejected the span). Keeping the original placement is the
            // previous behaviour and still the user's own bubble; duplicating it
            // would not be.
            onReplaceFailure?.(new Error(`prompt node ${pending.localSeq} is not replaceable in place`))
          }
          return pending.localSeq
        }
        // The echo won the race. There is no local seq to reuse yet, so the event
        // is appended below as the only local node; record that it happened so
        // `#sendPrompt` recognises its own success once its RPC answers, instead
        // of concluding from an emptied array that the user cancelled.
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
    append(event.type, event.data, opts)
  } else {
    append(event.type, event.data)
  }
  return undefined
}

/**
 * Whether the local prompt node is trailing a `turn/start` it should precede.
 *
 * The one condition under which an echo has to be re-placed. `#sendPrompt`
 * appends its optimistic bubble after awaiting the forward, and the remote's
 * `turn/start` can be replayed during that await — so the log can read
 * `user/message` then `turn/start`, which is not an order the remote ever
 * produces and not one `turnOutline` can read a prompt out of.
 *
 * The scan runs **forwards**, and that direction is the whole predicate: what
 * matters is whether the bubble is followed by a turn boundary before anything
 * else on the surface. Scanning backwards would stop at the *previous* turn's
 * prompt and answer "fine" for exactly the case this exists to catch — the
 * bubble sits after its predecessor's prompt, with its own `turn/start` behind
 * it.
 *
 * @param session - the local Session holding the optimistic node.
 * @param localSeq - the seq of that node.
 * @returns whether a `turn/start` follows the node with nothing in between.
 */
function promptPrecedesItsTurn(session: Session, localSeq: number): boolean {
  const events = session.snapshotEvents()
  for (let index = localSeq + 1; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'turn/start') return true
    if (type === 'user/message' || type === 'turn/end') return false
  }
  return false
}

/**
 * Re-append one remote message as a replacement of a single local surface node.
 *
 * The append is what moves the node: the replacement lands at the end of the
 * log, so every projection that folds positionally — `turnOutline` above all —
 * sees the message where the remote actually wrote it. `sourceEventSeqs` has to
 * name the shadowed node, and DSH validates that it names *every* shadowed node
 * and that each is earlier than the new event, so the remote's own citations are
 * unioned in rather than replaced.
 *
 * @param session - the local Session whose surface is being corrected.
 * @param event - the remote message that is being placed.
 * @param localSeq - the local surface node it replaces, which the mirror wrote.
 * @returns whether the replacement was accepted.
 */
function replaceSurfaceNode(session: Session, event: RemoteSessionEvent, localSeq: number): boolean {
  const cited = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
  const sourceEventSeqs = [...new Set([...cited, localSeq])]
    .filter(seq => Number.isSafeInteger(seq) && seq >= 0)
    .sort((left, right) => left - right)
  try {
    const append = session.append.bind(session) as (...args: unknown[]) => unknown
    append(event.type, event.data, {
      surfaceOp: { op: 'replace', startSeq: localSeq, endSeq: localSeq },
      sourceEventSeqs,
    })
    return true
  } catch {
    // A replacement the log refuses is not an error the caller may act on: the
    // prompt is already visible, and the only question left is whether it moved.
    return false
  }
}

export function messageData(message: unknown): unknown {
  if (typeof message !== 'object' || message === null) return message
  const record = message as { id?: unknown; role?: unknown; content?: unknown; source?: unknown }
  return {
    ...typeof record.id === 'string' ? { id: record.id } : { id: `msg-${randomUUID()}` },
    role: 'user',
    content: Array.isArray(record.content) ? record.content : [],
    source: record.source ?? { kind: 'user' },
  }
}

export function toSeedEvent(
  event: RemoteSessionEvent,
  seq: number,
  map: ReadonlyMap<number, number>,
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
  return {
    seq,
    type: event.type,
    time: event.time,
    data: event.type === 'compaction/summary' ? trimmedCompactionSummary(event.data) : event.data,
    ...surfaceOp === undefined ? {} : { surfaceOp },
    ...sourceEventSeqs === undefined || sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs },
  } as unknown as SessionEvent
}

/**
 * Read the model the remote Session actually used from its own log.
 *
 * The `request/header` event carries an `EpochHeader` under `data.header`:
 * `{ header: { config: { provider, model, reasoningEffort } }, reason }`. An
 * earlier version read `data.config`, which never matched, so every mirror
 * advertised the fallback model no matter what the remote ran.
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
      /** Pre-`header` shape, still accepted so an older log tail is readable. */
      config?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    }
    const config = data.header?.config ?? data.config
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
 * The log is the source of truth: DSH's title service folds exactly this event,
 * so scanning it answers the same question without a service lookup the plugin
 * might not be composed with. Used for a draft, whose rename was written locally
 * before any remote Session existed.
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

export function latestRemoteSandboxMode(events: readonly RemoteSessionEvent[]): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'sandbox/mode') continue
    const mode = (event.data as { mode?: unknown }).mode
    if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') return mode
  }
  return undefined
}

/**
 * The `id` of a message, or `undefined` when it has none usable.
 *
 * Stricter than {@link messageIdentity} by design: a prompt is paired with the
 * remote message it replays, and pairing on an empty or non-string id would
 * match unrelated messages. Callers that only need to find the same object they
 * queued want `messageIdentity`.
 */
export function messageIdentityOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function isUserPromptMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { role?: unknown; source?: unknown }
  if (record.role !== 'user') return false
  if (record.source === undefined) return true
  return typeof record.source === 'object' && record.source !== null
    && (record.source as { kind?: unknown }).kind === 'user'
}

/**
 * Flatten a prompt's text parts into one comparable string.
 *
 * Only text is compared here. A part that carries an attachment has no id the
 * remote echoes back — the id it echoes names bytes in *its* store — so
 * {@link attachmentSignature} describes such a part by its kind, media type and
 * display name instead, and {@link pendingUserIndex} combines the two.
 */
export function promptTextFromRemote(data: unknown): string {
  const content = typeof data === 'object' && data !== null
    ? (data as { content?: unknown }).content
    : undefined
  if (Array.isArray(content)) {
    return content
      .map(part => typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '')
      .filter(text => text.trim() !== '')
      .map(text => text.trim())
      .join('\n')
  }
  const text = typeof data === 'object' && data !== null ? (data as { text?: unknown }).text : undefined
  return typeof text === 'string' ? text.trim() : ''
}

export function promptText(message: unknown): string {
  return promptParts(message)
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map(part => part.text.trim())
    .join('\n')
}

/**
 * Ordered kinds of one prompt's non-text parts, without media type or name.
 *
 * The tier below {@link attachmentSignature}, and the reason it exists: the
 * remote re-normalizes an image on admission, so the media type it echoes can
 * differ from the one that was forwarded (alpha routing picks JPEG or WebP) and
 * a display name may be sanitized. A prompt that also carries text does not care,
 * because the text identifies it. One that carries *only* an attachment does,
 * and this is what survives the drift: a re-encode changes a media type, not the
 * fact that the prompt carried one image.
 *
 * A content part counts by its `type` alone; anything unrecognised is skipped, so
 * an added text part cannot shift the shape.
 *
 * @param content - ordered content parts, forwarded or echoed.
 * @returns the shape; empty when the prompt carries no attachment part.
 */
export function attachmentShape(content: readonly unknown[]): string {
  const kinds: string[] = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const type = (part as { type?: unknown }).type
    if (type === 'image' || type === 'file') kinds.push(type)
  }
  return kinds.join('\n')
}

/**
 * Stable signature of one prompt's non-text parts, in order.
 *
 * Each part is described as `type:mediaType:name` with empty fields when the
 * part has none, so the description carries what the remote echoes back — the
 * kind, the media type of an image, and the display name — and nothing that
 * would differ between the two sides, such as a local attachment id or the
 * bytes themselves. Parts are joined in order, because a prompt may carry
 * several and "an image and a file" must not read the same as "a file and an
 * image".
 *
 * Computed by the same function on both sides: the forward side passes what
 * `#promptContent` returned, the echo side passes the replayed `user/message`
 * content, so the two agree by construction. Both spellings of a part are read
 * because they differ: a forwarded image carries `mediaType` and `name` on the
 * part, while a persisted one keeps them inside its `attachment` reference.
 *
 * @param content - ordered content parts, forwarded or echoed.
 * @returns the signature; empty when the prompt carries no attachment part.
 */
export function attachmentSignature(content: readonly unknown[]): string {
  const described: string[] = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const record = part as { type?: unknown; mediaType?: unknown; name?: unknown; attachment?: unknown }
    if (record.type !== 'image' && record.type !== 'file') continue
    const attachment = typeof record.attachment === 'object' && record.attachment !== null
      ? record.attachment as { mediaType?: unknown; name?: unknown }
      : undefined
    const mediaType = typeof record.mediaType === 'string'
      ? record.mediaType
      : typeof attachment?.mediaType === 'string' ? attachment.mediaType : ''
    const name = typeof record.name === 'string'
      ? record.name
      : typeof attachment?.name === 'string' ? attachment.name : ''
    described.push(`${record.type}:${mediaType}:${name}`)
  }
  return described.join('\n')
}

/** Signature of the attachment parts a replayed `user/message` echoes. */
export function promptSignatureFromRemote(data: unknown): string {
  const content = typeof data === 'object' && data !== null
    ? (data as { content?: unknown }).content
    : undefined
  return Array.isArray(content) ? attachmentSignature(content) : ''
}

/** Attachment shape of the parts a replayed `user/message` echoes. */
export function promptShapeFromRemote(data: unknown): string {
  const content = typeof data === 'object' && data !== null
    ? (data as { content?: unknown }).content
    : undefined
  return Array.isArray(content) ? attachmentShape(content) : ''
}

/**
 * Where in the pending queue a replayed `user/message` belongs.
 *
 * Text and attachment signature together, in that order of emphasis, with a
 * shallow third tier for the prompts that have neither:
 *
 * - An entry with text is identified by that text. The signature is tried first
 *   and is the better answer when it matches, but the remote is allowed to
 *   re-encode an image (normalization picks the media type) or sanitize a
 *   display name, and one drifted part must not turn an ordinary `text + image`
 *   prompt into the duplicate bubble this matching exists to remove. Falling
 *   back to text keeps that case where it has always been.
 * - A prompt with no text — one image, one file — has no text fallback, so it
 *   matches on the exact signature and then on {@link attachmentShape}. The
 *   second tier is what closes the re-encode case: the remote's normalization
 *   changes a media type, not the ordered kinds, so the echo still binds.
 * - An entry with neither text nor a matching shape is left alone: the remote
 *   message is appended as history. That is the safe direction, and it is what
 *   keeps an empty queue from claiming the first attachment the remote sends
 *   whatever it carries — the shape tier still requires the same ordered kinds,
 *   so an image never claims a file.
 *
 * @param pending - the queue, oldest first.
 * @param text - flattened text of the replayed message.
 * @param signature - attachment signature of the replayed message.
 * @param shape - attachment kinds of the replayed message.
 * @returns the index to consume, or -1 when nothing matches.
 */
export function pendingUserIndex(
  pending: readonly PendingUser[],
  text: string,
  signature: string,
  shape: string,
): number {
  const exact = pending.findIndex(entry => entry.text === text && entry.signature === signature)
  if (exact >= 0) return exact
  if (text === '') {
    return shape === '' ? -1 : pending.findIndex(entry => entry.text === '' && entry.shape === shape)
  }
  return pending.findIndex(entry => entry.text === text)
}

/** One recorded Session event, as {@link deliveredQueuedInput} reads it. */
export interface QueuedInputEvent {
  readonly seq?: number
  readonly type?: string
  readonly data?: unknown
}

/**
 * Queued prompts a Session's own log already delivered.
 *
 * The mirror's queue used to live only in a private array, so a row that
 * outlived the process that queued it was unusable: the live queue was empty,
 * `updateQueue` answered `session/queue-item-not-found` ("this message may
 * already have started sending"), and no `turn/end` flush ever read it. The row
 * itself was still in the log — that is what the dock rendered — because the
 * delivery was recorded without the removal splice that should have cleared it.
 *
 * This answers "which of those rows are leftovers" from the log alone, so a
 * mount can drop them instead of delivering the same prompt twice:
 *
 * - A `user/message` carrying the queued item's own id is its delivery. The
 *   forward path appends the accepted message with the queued message's id.
 * - One whose text and attachment signature match, appended *after* the item
 *   was inserted, is the echo-won race: the remote's `user/message` arrived
 *   before the send resolved, so the local node carries the remote's id. The
 *   insertion seq keeps an identical earlier prompt from claiming a newer row.
 *
 * @param events - the Session's own log, oldest first.
 * @returns ids of queued messages that are no longer waiting.
 */
export function deliveredQueuedInput(events: readonly QueuedInputEvent[]): ReadonlySet<string> {
  const queues: Record<'next-turn' | 'next-step', unknown[]> = { 'next-turn': [], 'next-step': [] }
  const insertedAt = new Map<string, number>()
  const delivered = new Set<string>()
  for (const event of events) {
    const seq = typeof event.seq === 'number' ? event.seq : 0
    if (event.type === 'agent/inbox/spliced') {
      const data = (event.data ?? {}) as { target?: unknown; start?: unknown; removedCount?: unknown; inserted?: unknown }
      const target = data.target === 'next-step' ? 'next-step' : 'next-turn'
      const list = queues[target]
      const inserted = Array.isArray(data.inserted) ? data.inserted : []
      // `splice` clamps an out-of-range start or count itself, so a malformed
      // splice shifts nothing; the fold only needs the shape the projection reads.
      list.splice(
        typeof data.start === 'number' ? data.start : list.length,
        typeof data.removedCount === 'number' ? data.removedCount : 0,
        ...inserted,
      )
      for (const message of inserted) {
        const id = messageIdentityOf(message)
        if (id !== undefined && !insertedAt.has(id)) insertedAt.set(id, seq)
      }
      continue
    }
    if (event.type !== 'user/message') continue
    const data = event.data
    if (!isUserPromptMessage(data)) continue
    const id = messageIdentityOf(data)
    const text = promptTextFromRemote(data)
    const signature = promptSignatureFromRemote(data)
    // One delivery settles exactly one queued row. Consuming the match keeps a
    // user who queued the same text twice from losing both rows to one prompt.
    for (const target of ['next-turn', 'next-step'] as const) {
      const list = queues[target]
      const index = list.findIndex((pending) => {
        const pendingId = messageIdentityOf(pending)
        if (pendingId === undefined) return false
        if (seq <= (insertedAt.get(pendingId) ?? Number.POSITIVE_INFINITY)) return false
        if (pendingId === id) return true
        // No text and no attachment is not an identity; a continuation or an
        // injected notice with neither must not claim a queued row.
        if (text === '' && signature === '') return false
        if (promptText(pending) !== text) return false
        const content = (pending as { content?: unknown }).content
        return attachmentSignature(Array.isArray(content) ? content : []) === signature
      })
      if (index < 0) continue
      const [consumed] = list.splice(index, 1)
      const consumedId = messageIdentityOf(consumed)
      if (consumedId !== undefined) delivered.add(consumedId)
      break
    }
  }
  return delivered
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
 * absolute-path test decides.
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
      if (path === '' || /^[A-Za-z]:[\\/]?$/u.test(path) || /^\/{1,2}$/u.test(path)) continue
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

export function selectionKey(selection: MirrorModelSelection): string {
  return `${selection.provider}/${selection.model}`
}

/**
 * Recognize the remote's "this host cannot serve that model" rejection.
 *
 * `RemoteHostsService.promptSession` normalizes every remote failure into a
 * `LocalError` whose `details.remoteCode` carries the protocol code, so that is
 * the authoritative signal.
 *
 * Only `session/model-unavailable` qualifies. A generic `internal` code is the
 * remote HTTP layer's catch-all for *any* unexpected throw, so treating it as a
 * model problem would discard the user's selection on an unrelated fault — and
 * resending could deliver the same prompt twice if the remote had already
 * queued it. Older agents collapsed the rejection into `internal`, but this
 * plugin ships its own agent, and that agent translates the code, so no
 * compatibility window remains.
 */
export function isSelectionRejection(error: unknown): boolean {
  const candidate = error as { details?: { remoteCode?: unknown } } | null | undefined
  return candidate?.details?.remoteCode === 'session/model-unavailable'
}
