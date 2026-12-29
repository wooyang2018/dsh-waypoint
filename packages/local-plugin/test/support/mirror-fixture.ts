import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeaderMeta, SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { RemoteProtocolError } from '@dsh-waypoint/protocol'
import type {
  AcceptedResult,
  PromptContentPart,
  RemoteAgentClient,
  RemoteAssistantFrame,
  RemoteMessageFeedbackDeleteRequest,
  RemoteMessageFeedbackDeleteResult,
  RemoteMessageFeedbackPutRequest,
  RemoteMessageFeedbackPutResult,
  RemoteQueueMutationRequest,
  RemoteQuestionFrame,
  RemoteSessionEvent,
  RemoteSessionFeedbackRequest,
  RemoteSessionFeedbackResult,
  RemoteSessionPending,
  RemoteSessionSummary,
  RemoteWorkspace,
  SessionSnapshot,
  StartSubagentRequest,
  SubagentInterruptReceipt,
  SubagentObservation,
  SubagentPromptReceipt,
  SubagentPromptRequest,
  SelectedModelResult,
} from '@dsh-waypoint/protocol'
import type { ResolvedConfig } from '../../src/config.ts'
import { LocalError } from '../../src/errors.ts'
import type { HostView } from '../../src/hosts/types.ts'
import { RemoteMirrorService, type MirrorClock } from '../../src/mirror/service.ts'
import type { MirrorRecordWriter } from '../../src/mirror/events.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import type { ForgeAvailability } from '../../src/remote/forge.ts'
import { recordArchived, recordUnarchived } from './archive-bookkeeping.ts'

interface FixtureSelection { provider: string; model: string; reasoningEffort?: string }
interface FixtureAgent {
  id: string
  ctx: Context
  model: { current(): FixtureSelection; select(selection: FixtureSelection): void }
  /** The registered Agent is a real one, so a test may drive it the way the Host does. */
  send(message: unknown, target?: unknown, wakeup?: boolean): void
  cancel(): void
  steer(message: unknown): void
  running: boolean
}

/** One assistant-stream subscription the fake host handed to the mirror. */
interface AssistantStreamDouble {
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly queue: RemoteAssistantFrame[]
  open: boolean
  end?: { readonly error?: Error }
}

/**
 * One appended event as this double records it.
 *
 * The Host's own record, not a look-alike: `RemoteSessionEvent` is what a
 * `SessionSnapshot` and every follow frame carry, so a field the mirror reads
 * off a real event (its `time`, its placement) cannot go missing from the fake
 * one. The placement members are optional because most events append, but a
 * replacement's range is the whole subject of the compaction tests: without
 * them, `appendRemoteEvent` would look like it had discarded the range and
 * every assertion about it would pass vacuously.
 */
type RecordedEvent = RemoteSessionEvent

interface FakeSession {
  id: string
  header: Record<string, unknown>
  seq: number
  append(
    type: string,
    data: RecordedEvent['data'],
    opts?: {
      surfaceOp?: RecordedEvent['surfaceOp']
      sourceEventSeqs?: readonly number[]
    },
  ): number
  /**
   * Plugin-record append, mirroring the real `Session` contract.
   *
   * `appendPluginRecord` reaches a `#appendRecord` private and therefore requires
   * a real `Session` instance, which this fake is not. The mirror writes its own
   * local-only markers through that API and replays remote records through it, so
   * the fake has to honour the same shape — otherwise the only way to observe a
   * record in a test would be to stop writing one. A real record commit is the
   * only writer that sets `ignorable: true`, and a reader (`pluginRecordOf`)
   * refuses a record without it, so the field is part of the envelope this has to
   * reproduce rather than an optional extra.
   */
  appendRecord(type: string, data: RecordedEvent['data']): number
  snapshotEvents(): RecordedEvent[]
}

/** One remote Session as the fake host lists it: the Host's own summary record. */
export type Summary = RemoteSessionSummary

/**
 * What a case supplies for one snapshot, minus what the Host computes.
 *
 * `hostId`, `sessionId`, `workspaceId` and `cwd` are the *host's* answer about
 * its own world — which host it is, which Session, which workspace and
 * directory — and `snapshot()` fills them in exactly as the real route does, so
 * a case states only the log. The rest is `SessionSnapshot` itself, which is
 * why a seeded event has to carry the `time` a real remote event carries.
 */
type Snapshot = Omit<SessionSnapshot, 'hostId' | 'sessionId' | 'workspaceId' | 'cwd'>

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

function session(id: string, meta: Record<string, unknown>, seed: Snapshot['events'] = []): FakeSession {
  // Seed events carry their placement and their time: a replacement's range is
  // what a seeded checkpoint is placed by, and dropping either field here would
  // make the seed path look like it had appended something it actually replaced
  // — or, for `time`, like it had replayed an event the Host never stamped.
  //
  // `ignorable` travels too, because it is the envelope field DSH reads a plugin
  // record by: a seed that dropped it would make the fake reject as ordinary
  // events what the real `Session` accepts as records, and the seed path's own
  // record behaviour would be unobservable from a test.
  const events: RecordedEvent[] = seed.map((event, index) => ({
    seq: index,
    type: event.type,
    time: event.time,
    data: event.data,
    ...event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp },
    ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
    ...event.ignorable === undefined ? {} : { ignorable: event.ignorable },
  }))
  const record: FakeSession = {
    id,
    header: {
      version: 4,
      id,
      createdAt: meta.createdAt ?? Date.now(),
      cwd: meta.cwd,
      isSeeded: false,
      ...meta.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset },
      ...meta.parentSession === undefined ? {} : { parentSession: meta.parentSession },
      ...meta.origin === undefined ? {} : { origin: meta.origin },
    },
    seq: events.length,
    append(type, data, opts) {
      const seq = record.seq
      events.push({
        seq,
        type,
        // A real `Session.append` stamps the wall clock; an event without one
        // would be a record the Host cannot produce.
        time: Date.now(),
        data,
        ...opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp },
        ...opts?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: opts.sourceEventSeqs },
      })
      record.seq += 1
      return seq
    },
    /**
     * See {@link FakeSession.appendRecord}: this stands in for the real
     * private that `appendPluginRecord` reaches.
     */
    appendRecord(type, data) {
      const seq = record.seq
      // The marker is the point: `pluginRecordOf` reads a record only from an
      // event carrying it, so a fake that omitted it would let a broken replay
      // path pass here and fail in a real profile.
      events.push({ seq, type, time: Date.now(), data, ignorable: true })
      record.seq += 1
      return seq
    },
    snapshotEvents: () => events,
  }
  return record
}

export const pollMs = 40

/**
 * When the fake remote stamped the events its own helpers build.
 *
 * A remote log carries the instant the Host appended each event, and the
 * snapshot's record has no "unset" state for it. Nothing compares the value;
 * a fixed instant only keeps a failure reproducible.
 */
export const REMOTE_EVENT_TIME = Date.parse('2026-10-25T10:00:00.000Z')

/**
 * Supply a `sessionController` whose `rename` behaves like the Host's own.
 *
 * Kept out of {@link harness} so a suite opts in: the controller is the service
 * the rename interposer replaces, and providing one for every suite would make
 * the interposer installed by `apply()` patch a double nothing asked for.
 *
 * The body copies the shipped controller's contract — normalize, refuse an empty
 * title with a `session/title-invalid` Remote failure, append `session/title`,
 * return the accepted title and the event's seq — because the point of these
 * cases is that the rename reaches this seam and stops there when the Session is
 * a mirror. Matching the real failure by `code` and `isDSHRemoteError` rather
 * than by class mirrors how the Gateway identifies one across realms.
 *
 * @param ctx - context the fake controller is provided on.
 * @returns the controller the interposer patches, and the calls the *stock*
 * implementation received so a case can prove it did not fall through.
 */
export function provideSessionController(ctx: Context) {
  /** Renames that reached the stock implementation. */
  const calls: Array<{ readonly sessionId: string; readonly title: string }> = []
  const store = ctx.get('sessions') as unknown as {
    get(id: string): { seq: number; append(type: string, data: unknown): number } | undefined
  }
  const controller = {
    rename(request: { sessionId: string; title: string }): Promise<{ title: string; seq: number }> {
      calls.push({ sessionId: request.sessionId, title: request.title })
      const title = request.title.replace(/\s+/gu, ' ').trim()
      if (title === '') {
        return Promise.reject(Object.assign(new Error('session title must contain visible characters'), {
          name: 'RemoteError',
          isDSHRemoteError: true as const,
          code: 'session/title-invalid',
          details: { sessionId: request.sessionId },
        }))
      }
      const session = store.get(request.sessionId)
      if (session === undefined) {
        return Promise.reject(Object.assign(new Error(`session "${request.sessionId}" is not live in this store`), {
          name: 'RemoteError',
          isDSHRemoteError: true as const,
          code: 'session/not-found',
          details: { sessionId: request.sessionId },
        }))
      }
      const seq = session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      return Promise.resolve({ title, seq })
    },
  }
  ctx.provide('sessionController', controller as never)
  return { controller, calls }
}

/**
 * What the fake host advertises unless a case narrows it.
 *
 * Exported so a case can subtract exactly one capability — the "host without
 * shape — instead of restating the list and drifting from this one.
 */
export const DEFAULT_CAPABILITIES: readonly string[] = [
  'health', 'host.info', 'session.list', 'session.snapshot', 'session.event-page', 'session.follow',
  'session.create',
  'session.prompt', 'session.cancel', 'session.archive', 'session.rename', 'file.read',
  'llm.catalog', 'session.file-attachment', 'attachment.read',
  // Both stream bridges require their advertised capability; a fixture that
  // answered `false` would refuse every sync pass this suite depends on.
  'approval.follow', 'approval.answer', 'question.follow', 'question.answer',
  'session.catalog', 'session.command', 'session.fork', 'subagent.start', 'subagent.control', 'subagent.receipt-lifecycle', 'subagent.model-selection',
  // The start route admits a forwarded file's bytes. A fixture without it would
  // make every start carrying a file answer "the host predates this route"
  // instead of reaching the fake admission — and a case that subtracts exactly
  // this one is the mixed-version host the capability exists to describe.
  'subagent.files',
  // Images are admitted through a separate path on the host
  // (`attachments.admitPromptContent`), so a fixture without it would make
  // every start carrying an image answer "the host predates this route".
  'subagent.images',
  // The approval-policy route. A draft's approval choice is handed over at
  // materialization through this route, and its pre-flight refuses a host that does
  // not advertise it — a fixture without it would make every draft hand-off fail as
  // an outdated agent instead of reaching the host.
  'session.approval',
  // The queue is remote state now, so both halves are part of the shipped set: a
  // fixture that answered `false` would silently exercise the offline fallback
  // instead of the forwarding every queue case is about.
  'session.pending', 'session.snapshot-pending', 'session.queue',
  // The host records a prompt's caller-supplied identity as the durable message's
  // `source.rpcId`. A fixture that answered `false` would make every prompt with
  // an id refuse, which is what the capability's own case asserts — a case that
  // subtracts this one is the "host lacking a capability" shape.
  'session.prompt-identity',
  // Forwarded subagent control and feedback. A fixture without them would make
  // every forwarded write answer "the host predates this route" instead of
  // reaching the fake host, which is the exact confusion the capability keys
  // exist to avoid.
  'subagent.prompt', 'subagent.prompt-files', 'subagent.interrupt', 'session.message-feedback', 'session.feedback',
  // The agent-preset route. A fixture without it would make every forwarded
  // switch answer "the host predates this route" instead of reaching the fake
  // registry, which is the exact confusion the capability exists to avoid.
  'session.preset',
]

/**
 * Apply one queue action to a pending document, as the owning host would.
 *
 * The fake host has no Agent, so this stands in for the splice its `updateQueue`
 * performs: an edit replaces the message in place, a removal takes it out, and a
 * steer is a removal here — the message leaves the queue because it is being
 * handed to the running turn, and this double has no turn to hand it to.
 *
 * @param current - the pending document before the action.
 * @param request - the item and the action.
 * @returns the pending document after it.
 */
function applyQueueAction(
  current: RemoteSessionPending,
  request: RemoteQueueMutationRequest,
): RemoteSessionPending {
  const nextTurn = [...current.queue['next-turn']]
  const nextStep = [...current.queue['next-step']]
  const locate = (): { list: unknown[]; index: number } | undefined => {
    for (const list of [nextTurn, nextStep]) {
      const index = list.findIndex(message =>
        typeof message === 'object' && message !== null && (message as { id?: unknown }).id === request.itemId)
      if (index >= 0) return { list, index }
    }
    return undefined
  }
  const found = locate()
  if (found !== undefined) {
    if (request.action.kind === 'edit') {
      const message = found.list[found.index]
      found.list[found.index] = {
        ...typeof message === 'object' && message !== null ? message : {},
        content: [...request.action.content],
      }
    } else {
      found.list.splice(found.index, 1)
    }
  }
  return { ...current, queue: { 'next-turn': nextTurn, 'next-step': nextStep } }
}

/**
 * The part of a host a case chooses.
 *
 * The routing questions these cases ask are about a host's identity — which id
 * owns which workspace — so a case names those three fields and `list()` answers
 * the Host's own {@link HostView} for it. The identity is a `Pick` of that view
 * rather than a record of its own: a renamed or dropped field fails here.
 */
type HostChoice = Pick<HostView, 'id' | 'label' | 'phase'>

/** The chosen host itself, mutable because `setHostPhase` moves it. */
type ChosenHost = { -readonly [K in keyof HostChoice]: HostChoice[K] }

/** What {@link hostView} fills in: a host that connected and published nothing. */
const CONNECTED_HOST: Omit<HostView, keyof HostChoice> = {
  sshTarget: 'test@example.invalid',
  sshPort: null,
  remoteAgentPort: null,
  autoConnect: true,
  createdAt: '2026-10-25T09:00:00.000Z',
  updatedAt: '2026-10-25T09:00:00.000Z',
  hasToken: false,
  // The local model answers every request, so no credential proxy is composed.
  modelSource: 'direct',
  autoProvision: false,
  localPort: null,
  localUrl: null,
  hostInfo: null,
  workspaceCount: null,
  error: null,
  errorCode: null,
  connectedAt: '2026-10-25T09:00:01.000Z',
  detail: null,
  errorUi: null,
  agentOutdated: false,
  modelProxy: false,
  dshUpdate: null,
  retry: null,
  forwards: [],
  node: null,
  installBlocked: null,
}

/**
 * Project one chosen host the way `RemoteHostsService.list` answers it.
 *
 * @param choice - the identity a case picked.
 * @returns the full host projection, with that identity in it.
 */
function hostView(choice: HostChoice): HostView {
  return { ...CONNECTED_HOST, ...choice }
}

/**
 * The part of a remote workspace a case chooses.
 *
 * A case cares about the path its Sessions are attributed by and the title it
 * shows; the host's own record also accounts for the Sessions it holds and its
 * timestamps, which `workspaces()` completes so a routing case does not have to
 * spell three fields it never reads.
 */
type WorkspaceChoice = Pick<RemoteWorkspace, 'workspaceId' | 'path' | 'title'>

/** What {@link workspaceRecord} fills in for a workspace no case asked about. */
const WORKSPACE_RECORD: Omit<RemoteWorkspace, keyof WorkspaceChoice> = {
  sessionIds: [],
  archivedSessionCount: 0,
  createdAt: '2026-10-25T09:00:00.000Z',
  updatedAt: '2026-10-25T09:00:00.000Z',
}

/**
 * Project one chosen workspace the way `RemoteHostsService.workspaces` answers it.
 *
 * @param choice - the path and title a case picked.
 * @returns the full workspace record, with that path and title in it.
 */
function workspaceRecord(choice: WorkspaceChoice): RemoteWorkspace {
  return { ...WORKSPACE_RECORD, ...choice }
}

/**
 * Build one mirror service over an isolated state directory.
 *
 * @param clock - time source for cooldowns and TTLs; defaults to the system
 *   clock. Persisted record stamps keep the real clock either way.
 * @param localFiles - where an `@` reference's local bytes come from; defaults
 *   to this machine's filesystem. A case passes one to name a path this machine
 *   cannot hold — the drive letter of a Windows client, on a POSIX host.
 */
export function harness(
  clock?: MirrorClock,
  localFiles?: import('../../src/mirror/service.ts').MirrorLocalFiles,
  initialPlatform?: NodeJS.Platform,
) {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-waypoint-mirror-subagents-'))
  tempDirs.push(stateDir)
  /** Isolated DSH home: pruning reads persisted Session directories here, never the developer's own. */
  const dshHome = join(stateDir, 'dsh-home')

  const ctx = new Context()
  // The plugin requires the gateway's live-client probe at startup; mirror
  // fixtures represent a fully composed Host with an attached owner Client.
  ctx.provide('typertGateway' as never, { hasLiveClient: () => true } as never)
  const sessions = new Map<string, FakeSession>()
  const liveAgents = new Map<string, FixtureAgent>()
  /**
   * A `sessionProjections` double, so the goal projection is readable here.
   *
   * The real service folds DSH's projection units over the Session log; this
   * double folds the goal itself and answers `{ current, failure }` in the shape
   * `goalProjectionState` reads. Two behaviours have to match the real thing for
   * a test to mean anything:
   *
   * - the fold is **strict and latches**: the first event it cannot place is kept
   *   as `failure` forever, and later events return the same state. That latch is
   *   what the rebuild exists for, so a double that recovered would prove nothing.
   * - `current: null` with `failure: null` means "no goal", which is different
   *   from "this side stopped listening".
   *
   * Installed only when a test asks (`foldGoals()`), because most fixtures would
   * otherwise need every other projection key this double does not answer.
   */
  const goalFold = (session: FakeSession): { current: unknown, failure: string | null } => {
    let current: Record<string, unknown> | null = null
    let roundsStarted = 0
    let revision = 0
    let createdAt: number | undefined
    let updatedAt: number | undefined
    for (const event of session.snapshotEvents()) {
      try {
        if (event.type === 'goal/change') {
          const change = event.data as {
            operation: string
            goal: { id: string, revision: number, objective: string, phase: string, maxGoalRounds: number }
            roundsStarted: number
            createdAt: number
            updatedAt: number
            cleared?: { id: string, revision: number }
            clearedAt?: number
          }
          if (change.operation === 'clear') {
            if (change.cleared === undefined || change.cleared.revision !== revision + 1) {
              throw new Error('goal clear requires the next revision')
            }
            current = null
            revision = 0
            roundsStarted = 0
            createdAt = undefined
            updatedAt = undefined
            continue
          }
          if (change.operation === 'create') {
            if (change.goal.revision !== 1 || change.roundsStarted !== 0) {
              throw new Error('goal create requires a fresh active revision-one goal with zero rounds')
            }
          } else {
            if (current === null) throw new Error(`goal ${change.operation} requires a current goal`)
            if (change.goal.revision !== revision + 1) {
              throw new Error(`goal ${change.operation} must advance the current goal by one revision`)
            }
            if (change.createdAt !== createdAt || change.updatedAt < (updatedAt ?? 0)
              || change.roundsStarted !== roundsStarted) {
              throw new Error(`goal ${change.operation} does not preserve the current counters and timestamps`)
            }
          }
          current = { goal: change.goal, roundsStarted: change.roundsStarted, createdAt: change.createdAt, updatedAt: change.updatedAt }
          revision = change.goal.revision
          roundsStarted = change.roundsStarted
          createdAt = change.createdAt
          updatedAt = change.updatedAt
          continue
        }
        if (event.type !== 'user/message') continue
        const source = (event.data as { source?: { kind?: string, round?: number, revision?: number } }).source
        if (source?.kind !== 'goal') continue
        if (current === null || source.round !== roundsStarted + 1 || source.revision !== revision) {
          throw new Error('goal round is not the next admitted round of the active goal')
        }
        roundsStarted = source.round
        current = { ...current, roundsStarted }
      } catch (error) {
        // Latched: the same failure is returned for the life of the log.
        return { current, failure: error instanceof Error ? error.message : String(error) }
      }
    }
    return { current, failure: null }
  }
  /**
   * Install the goal half of `sessionProjections`.
   *
   * Off by default: every fixture that never asks a goal question would otherwise
   * be reading a composition that answers one projection key and nothing else,
   * which is a different environment from the one they mean to test.
   */
  const foldGoalProjections = (): void => {
    ctx.provide('sessionProjections', {
      stateOf: (session: FakeSession, key: string) => key === 'goal' ? goalFold(session) : undefined,
    })
  }
  const selections: unknown[] = []
  const remoteCreates: Array<{ workspaceId?: string; cwd?: string; agentPreset?: string }> = []
  const prompts: Array<{
    sessionId: string
    text: string
    /**
     * Delivery mode the mirror asked for.
     *
     * Recorded because "sent" is not enough to tell the two paths apart: a queued
     * item flushed at `turn/end` and an item promoted to `steer` both arrive as one
     * prompt with the same text, and only this field says which one happened.
     */
    mode?: 'queue' | 'steer'
    /**
     * Ordered content the mirror forwarded.
     *
     * Captured because an attachment is not observable from `text`: a forwarded
     * file travels as its own content part, and a prompt admission that dropped
     * one would still look identical by text alone.
     */
    content?: readonly PromptContentPart[]
    /**
     * The identity the prompt already had when it reached the mirror.
     *
     * Recorded because it is the only thing that lets the echo be recognised now
     * that no local copy exists: the fake host echoes it back as `source.rpcId`,
     * exactly as the real one records the id it was given.
     */
    requestId?: string
  }> = []
  /**
   * Capabilities the fixture host advertises.
   *
   * Starts at the shipped agent's own set so an ordinary test never trips the
   * negotiation guards by accident; `setCapabilities` narrows it to exercise an
   * a host that does not advertise it.
   */
  let capabilities: string[] = [...DEFAULT_CAPABILITIES]
  /** Durable objects the fake remote can serve for reverse synchronization. */
  const remoteAttachments = new Map<string, Buffer>()
  /** When set, `readAttachment` waits on this before answering. */
  let attachmentReadGate: Promise<void> | undefined
  /** Called once the fake host is inside a gated attachment read. */
  let attachmentReadEntered: (() => void) | undefined
  /** Per-request hook a concurrency case uses to hold several reads at once. */
  let attachmentReadProbe: ((attachmentId: string) => Promise<void>) | undefined
  /** Bytes served without the store's reference check, for a store that skips it. */
  const unverifiedRemoteAttachments = new Map<string, Buffer>()
  /** Requests the mirror made to read a remote attachment. */
  const attachmentReads: Array<{ kind: string; ref: Record<string, unknown> }> = []
  /** Refuse every `selectModel` with this failure until it is cleared. */
  let failSelectModel: Error | undefined
  let failSubagentSelectModel: Error | undefined
  let selectModelAnswer: ((selection: { provider: string; model: string; reasoningEffort?: string }) => SelectedModelResult) | undefined
  let subagentSelectModelAnswer: ((selection: { provider: string; model: string; reasoningEffort?: string }) => SelectedModelResult) | undefined
  const subagentSelections: Array<{ hostId: string; sessionId: string; childId: string; selection: { provider: string; model: string; reasoningEffort?: string }; signal?: AbortSignal }> = []
  /** Catalog the fixture advertises; undefined serves a single-provider default. */
  let catalog: {
    default: { provider: string; model: string }
    routableProviders: readonly string[]
    groups: readonly { id: string; name: string; models: readonly { id: string; name: string }[] }[]
    failures: readonly { id: string; name: string; message: string }[]
  } | undefined
  let catalogCalls = 0
  /** When true the fixture reports no routable models, like an unreachable host. */
  let catalogDisabled = false
  let blankRemoteSeq = 0
  /** Hold `createSession` open so a case can act while a draft is being promoted. */
  let createSessionGate: Promise<void> | undefined
  /** Called once the fake host is inside a gated `createSession`. */
  let createSessionEntered: (() => void) | undefined
  /** Hold `promptSession` open so a case can act while a prompt is in flight. */
  let promptSessionGate: Promise<void> | undefined
  /** Called once the fake host is inside a gated `promptSession`. */
  let promptSessionEntered: (() => void) | undefined
  let failPrompt = false
  /**
   * The pending input the fake host reports, keyed by remote Session id.
   *
   * The real host answers from its own Agent's inbox; a case seeds this to model
   * "the remote has these queued". Absent means an empty queue and an inactive
   * plan, which is what a Session nobody queued anything on answers.
   */
  const pendingBySession = new Map<string, RemoteSessionPending>()
  /** Queue mutations the mirror forwarded, in order. */
  const queueMutations: Array<{ hostId: string; sessionId: string; request: RemoteQueueMutationRequest }> = []
  /** Failure the fake host answers `updateQueue` with, while one is set. */
  let failUpdateQueue: Error | undefined
  /** Failure the fake host answers `snapshot` with, while one is set. */
  let failSnapshot: Error | undefined
  /** Failure the fake host answers `eventPage` with, while one is set. */
  let failEventPage: Error | undefined
  let failEnter = false
  let createdPreset: string | undefined
  const attached: string[] = []
  const archived: string[] = []
  /** Sessions the fixture was asked to unarchive. */
  const unarchived: string[] = []
  /** Durable archive set, as the real registry keeps it. */
  const archivedSessionIds: string[] = []
/** Remote Sessions whose active turn was cancelled. */
const cancelled: string[] = []
/** Remote Sessions whose pending queue was resumed (rc.1 `session/resumeQueue`). */
const resumedQueues: string[] = []
  /** Generation continuations forwarded to the fake host. */
  const continuations: Array<{ hostId: string; sessionId: string; requestId?: string }> = []
  /** Approval policies forwarded to the fake host. */
  const approvalPolicies: Array<{ hostId: string; sessionId: string; policy: string }> = []
  /** Preset switches forwarded to the fake host. */
  const presetSelections: Array<{ hostId: string; sessionId: string; preset: string }> = []
  /** Refuse every `selectPreset` with this failure until it is cleared. */
  let failSelectPreset: Error | undefined
  /** Slash commands the mirror forwarded to the fake host, in order. */
  const commands: Array<{ hostId: string; sessionId: string; line: string }> = []
  /** Lines the fake registry answers as unparsed, which is not a failure. */
  const unknownCommands = new Set<string>()
  /** Refuse every command with this failure until it is cleared. */
  let failCommand: Error | undefined
  /** Titles this side pinned on the local title service, in order. */
  const pinnedTitles: Array<{ sessionId: string; title: string }> = []
  /** Forks forwarded to the fake host, in order, with the boundary this side chose. */
  const forks: Array<{ hostId: string; sessionId: string; atSeq?: number }> = []
  /** Subagent starts forwarded to the fake host, with the request this side sent. */
  const subagentStarts: Array<{ hostId: string; sessionId: string; request: StartSubagentRequest }> = []
  /** Continuation prompts forwarded to a fake host, with the request this side sent. */
  const subagentPrompts: Array<{
    hostId: string
    sessionId: string
    childId: string
    request: SubagentPromptRequest
  }> = []
  /** Interrupts forwarded to a fake host, in order. */
  const subagentInterrupts: Array<{ hostId: string; sessionId: string; childId: string }> = []
  /** When set, a forwarded continuation prompt fails with this error. */
  let failSubagentPrompt: Error | undefined
  /** When set, a forwarded interrupt fails with this error. */
  let failSubagentInterrupt: Error | undefined
  /** Message-feedback puts forwarded to a fake host, in order. */
  const messageFeedbackPuts: Array<{
    hostId: string
    sessionId: string
    request: RemoteMessageFeedbackPutRequest
  }> = []
  /** Message-feedback deletes forwarded to a fake host, in order. */
  const messageFeedbackDeletes: Array<{
    hostId: string
    sessionId: string
    request: RemoteMessageFeedbackDeleteRequest
  }> = []
  /** Session-feedback records forwarded to a fake host, in order. */
  const sessionFeedbackRecords: Array<{
    hostId: string
    sessionId: string
    request: RemoteSessionFeedbackRequest
  }> = []
  /** When set, a forwarded message-feedback write fails with this error. */
  let failMessageFeedback: Error | undefined
  /** When set, a forwarded Session-feedback record fails with this error. */
  let failSessionFeedback: Error | undefined
  /** What a forwarded message-feedback write answers; undefined returns a synthetic item. */
  let messageFeedbackAnswer: RemoteMessageFeedbackPutResult | RemoteMessageFeedbackDeleteResult | undefined
  /** What a forwarded Session-feedback record answers; undefined records it as success. */
  let sessionFeedbackAnswer: RemoteSessionFeedbackResult | undefined
  /** When set, a forwarded subagent start fails with this error instead of a child. */
  let failSubagentStart: Error | undefined
  let subagentStartGate: Promise<void> | undefined
  let subagentStartEntered: (() => void) | undefined
  /** Optional gate on one Session's snapshot, for cancellation during mirror creation. */
  let snapshotGate: { sessionId: string; gate: Promise<void>; entered: () => void } | undefined
  /** When set, cancelling a remote Session fails, as DSH refuses an idle one. */
  let cancelFailure: Error | undefined
  /** Answer a start with a child the fake catalog never lists, as a lost listing would. */
  let startSubagentUnlisted = false
  /** What the fake host reports for a forwarded child's activation. */
  let subagentObservation: SubagentObservation = { state: 'running' }
  /** Observations the mirror asked for, in order. */
  const subagentObservations: Array<{ hostId: string; sessionId: string; childId: string }> = []
  /** Activations the mirror closed, in order — the route, not a Session cancel. */
  const subagentDisposals: Array<{ hostId: string; sessionId: string; childId: string }> = []
  /** When set, an observation fails with this error instead of answering. */
  let failSubagentObserve: Error | undefined
  /** When set, a dispose fails with this error. */
  let failSubagentDispose: Error | undefined
  /** Answer both activation routes as a restarted host would: no receipt. */
  let subagentUnknown = false
  const remoteArchived: string[] = []
  const warnings: string[] = []
  /**
   * Remote renames the plugin forwarded, in order.
   *
   * Recorded separately from `capabilities` so a case can prove both that a
   * rename reached the host and that the text it carried is the text the user
   * typed rather than one this side normalized.
   */
  const renames: Array<{ hostId: string; sessionId: string; title: string }> = []
  /**
   * Interleaved plugin activity, so ordering between calls is observable.
   *
   * The draft case depends on the title being applied after the remote Session
   * exists and before the first prompt is forwarded; two independent recorders
   * could not tell that order.
   */
  const order: string[] = []
  /**
   * Sessions this store was asked to announce, in order.
   *
   * `enter` alone does not publish a Session — DSH's `SessionStore` requires a
   * separate `announce`, and only that emits `session/created`, which is what makes a
   * new blank appear in a client's Session list and what lifts the read-only state
   * `enter` installs. The double therefore has both halves, and this records the
   * second one so a case can tell "entered and published" from "entered and stuck".
   */
  const announced: string[] = []
  /** When set, a forwarded rename fails so the remote-first path is observable. */
  let failRename: Error | undefined
  /** Per-draft remote rename override, for concurrency probes. */
  let renameGate: Promise<void> | undefined
  let renameEntered: (() => void) | undefined
  let renameResult: ((title: string) => string) | undefined
  let workspaceSeq = 0

  const store = {
    get: (id: string) => sessions.get(id),
    /**
     * Construction is split in two: `sessionData.create` owns the storage handle,
     * and `sessions.prepare` builds the store-owned Session over it. The mirror
     * calls both, so this double answers both — `prepare` builds from the handle
     * `create` returned, which is what makes the pairing observable rather than
     * each half passing on its own.
     */
    prepare(data: { id: string; meta: Record<string, unknown>; seed?: Snapshot['events'] }) {
      assert.equal(sessions.has(data.id), false, `session ${data.id} created twice`)
      const created = session(data.id, data.meta, data.seed)
      const append = created.append
      // The wrapper must forward `opts`: a replacement's `surfaceOp` travels
      // there, and dropping it made every placement assertion read an appended
      // event while the mirror had actually replaced a span.
      created.append = (type, data_, opts) => {
        const seq = append(type, data_, opts)
        ctx.emit('session/event' as never, created as never, { type, data: data_, ...opts ?? {}, seq } as never)
        return seq
      }
      sessions.set(data.id, created)
      return created
    },
    /**
     * Publish one entered Session, the second half of DSH's construction pair.
     *
     * The real store refuses a second announcement and emits `session/created`, which
     * is the event a client's Session list is built from. Both halves are reproduced
     * here: a case that asserted only `prepare` would pass against a mirror that never
     * published, which is the defect this double now has to be able to see.
     */
    announce(session: { id: string }) {
      const id = String(session.id)
      assert.equal(announced.includes(id), false, `session ${id} announced twice`)
      assert.equal(sessions.get(id), session, `session ${id} must be entered before it is announced`)
      announced.push(id)
      ctx.emit('session/created' as never, session as never)
    },
    flush: async () => {},
  }
  /** `sessionData.create`, answering a handle `prepare` can consume. */
  ctx.provide('sessionData', {
    async create(id: string, meta: Record<string, unknown> = {}, options: { seed?: Snapshot['events'] } = {}) {
      return { id, meta, ...options.seed === undefined ? {} : { seed: options.seed } }
    },
  } as never)

  interface FixtureWorkspace {
    readonly id: string
    readonly defaultEnvironmentId: string
    readonly path: string
    readonly title: string
    readonly sessionIds: string[]
    attachSession(id: string): Promise<void>
    detachSession(id: string): Promise<void>
  }
  /** Rejection returned for one archiveSession call, or undefined to let it succeed. */
  let archiveFailure: ((id: string) => Error | undefined) | undefined
  const workspaces = new Map<string, FixtureWorkspace>()
  /** rc.1 models a workspace's directory through its default environment. */
  const environmentDirectories = new Map<string, string>()
  const environmentOf = (id: string): string => `environment-${id}`
  const registry = {
    get: (id: string) => workspaces.get(id),
    list: () => [...workspaces.values()],
    environments: {
      mainDirectory: (id: string) => environmentDirectories.get(id) ?? '',
    },
    async create(anchor: string, title: string) {
      const existing = [...workspaces.values()].find(workspace => workspace.path === anchor)
      if (existing !== undefined) return existing
      workspaceSeq += 1
      const environmentId = environmentOf(`workspace-${workspaceSeq}`)
      environmentDirectories.set(environmentId, anchor)
      const workspace: FixtureWorkspace = {
        id: `workspace-${workspaceSeq}`,
        defaultEnvironmentId: environmentId,
        path: anchor,
        title,
        sessionIds: [],
        attachSession: async (id: string) => {
          attached.push(id)
          if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
        },
        detachSession: async (id: string) => {
          const at = workspace.sessionIds.indexOf(id)
          if (at >= 0) workspace.sessionIds.splice(at, 1)
        },
      }
      workspaces.set(workspace.id, workspace)
      return workspace
    },
    async delete(id: string) {
      return workspaces.delete(id)
    },
    async archiveSession(id: string) {
      const failure = archiveFailure?.(id)
      if (failure !== undefined) throw failure
      archived.push(id)
      recordArchived(archivedSessionIds, id)
    },
    async unarchiveSession(id: string) {
      unarchived.push(id)
      recordUnarchived(archivedSessionIds, id)
    },
    /** Registry-global archive set; a sync pass reads it to skip archived mirrors. */
    archivedSessionIds: archivedSessionIds as readonly string[],
  }

  /**
   * Register a local workspace row under an exact id.
   *
   * `#workspaceRemoved` treats a record whose `localWorkspaceId` is absent from
   * the registry as deleted, so a test that seeds `mirrors.json` directly must
   * also present the workspace the record points at. Seeding through `sync()`
   * would instead derive the ids from the remote catalog, which is exactly the
   * state a resolution test needs to control.
   * @param id - local workspace id the seeded record names.
   * @param anchor - local anchor directory for that workspace.
   */
  function adoptWorkspace(id: string, anchor: string): void {
    const environmentId = environmentOf(`adopt-${id}`)
    environmentDirectories.set(environmentId, anchor)
    workspaces.set(id, {
      id,
      defaultEnvironmentId: environmentId,
      path: anchor,
      title: id,
      sessionIds: [],
      attachSession: async () => {},
      detachSession: async () => {},
    })
  }

  const agents = {
    enter(agent: FixtureAgent) {
      if (failEnter) throw new Error('agent registration failed')
      // The wording is DSH's own, and it is load-bearing: the mirror recognises a
      // stale registration by matching `is already registered` on the message
      // (`isAlreadyRegisteredError`). DSH throws
      // `agent "${id}" is already registered`; this double used to say "agent
      // already registered", which the predicate does not match, so the recovery
      // branch in `#mountRuntime` was unreachable from every test.
      if (liveAgents.has(agent.id)) throw new Error(`agent "${agent.id}" is already registered`)
      liveAgents.set(agent.id, agent)
      return () => { liveAgents.delete(agent.id) }
    },
  }
  /**
   * The `sessions` store, widened to the Host's own service type.
   *
   * `SessionStore` is a `Service` over real `Session` objects and this double holds
   * `FakeSession` records instead — the two cannot be structurally reconciled — so
   * the injection has to widen once. It names the real service rather than passing
   * the double as `never`: `never` accepted any shape at all, so a renamed member
   * here was invisible to the compiler and the mirror simply found nothing.
   */
  ctx.provide('sessions', store as unknown as SessionStore)
  // The local title service is provided so the mirror's pinning path is exercised
  // against the behaviour it has to match. DSH's own service folds the log, stands
  // down on a user-sourced title, and pins by *appending* one — so this double
  // does all three. A double that only recorded the call left the pin out of the
  // transcript, which is the only place the pin has a consequence: it is an append
  // above the position the mirror record accounts for.
  ctx.provide('sessionTitle', {
    get: (session: FakeSession) => {
      const events = session.snapshotEvents()
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type !== 'session/title') continue
        const data = event.data as { title?: unknown; messageSeqs?: unknown; source?: unknown }
        return {
          title: data.title,
          messageSeqs: data.messageSeqs,
          source: data.source,
          eventSeq: event.seq,
          updatedAt: event.time,
        }
      }
      return undefined
    },
    rename: (session: FakeSession, title: string) => {
      pinnedTitles.push({ sessionId: String(session.id), title })
      const seq = session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      return { title, messageSeqs: [], source: { kind: 'user' }, eventSeq: seq, updatedAt: Date.now() }
    },
  } as never)
  ctx.provide('workspaceRegistry', registry as never)
  ctx.provide('agents', agents as never)
  /**
   * Local attachment store the forward path reads bytes from.
   *
   * Keyed by the object a prompt part carries, exactly as the real store is
   * keyed by its reference: the mirror only passes the reference through, so a
   * fixture that keyed by anything else would not prove the reference survived.
   *
   * `root` is the one member reverse synchronization writes through, and it
   * lives inside the fixture's own temporary directory. Without it, a test that
   * replays an image would publish into the developer's real `DSH_HOME` store —
   * and a presence short-circuit would read that store instead of the fixture's.
   */
  const attachmentRoot = join(stateDir, 'attachments', 'v1')
  const localAttachments = new Map<unknown, { data: Uint8Array; mediaType?: string; name?: string }>()
  const attachmentCounts = { file: 0, image: 0 }
  ctx.provide('attachments', {
    root: attachmentRoot,
    imageLimits: {
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      maxImageBytes: 5 * 1024 * 1024,
      maxMessageImageBytes: 10 * 1024 * 1024,
      maxImagesPerMessage: 10,
    },
    async readImage(ref: unknown) {
      const stored = localAttachments.get(ref)
      if (stored === undefined) throw new Error('attachment not found')
      return { data: stored.data, mediaType: stored.mediaType, ref: { mediaType: stored.mediaType, name: stored.name } }
    },
    async *readFileStream(ref: unknown) {
      const stored = localAttachments.get(ref)
      if (stored === undefined) throw new Error('attachment not found')
      // Two chunks, so a caller that only reads the first is observable.
      const half = Math.ceil(stored.data.byteLength / 2)
      yield stored.data.subarray(0, half)
      if (stored.data.byteLength > half) yield stored.data.subarray(half)
    },
    async admitEncodedFile(input: { data: string; name?: string }) {
      const data = new Uint8Array(Buffer.from(input.data, 'base64'))
      attachmentCounts.file += 1
      const ref = {
        attachmentId: `sha256:file-${String(attachmentCounts.file)}`,
        name: input.name ?? 'attachment.txt',
        bytes: data.byteLength,
      }
      localAttachments.set(ref, { data, ...input.name === undefined ? {} : { name: input.name } })
      return ref
    },
    async saveImages(inputs: readonly { data: Uint8Array; mediaType: string; name?: string }[]) {
      return inputs.map(input => {
        attachmentCounts.image += 1
        const ref = {
          attachmentId: `sha256:image-${String(attachmentCounts.image)}`,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 1,
          height: 1,
          ...input.name === undefined ? {} : { name: input.name },
        }
        localAttachments.set(ref, {
          data: input.data,
          mediaType: input.mediaType,
          ...input.name === undefined ? {} : { name: input.name },
        })
        return ref
      })
    },
    async saveFile(input: { data: Uint8Array; name?: string }) {
      const { createHash } = await import('node:crypto')
      return { attachmentId: `sha256:${createHash('sha256').update(input.data).digest('hex')}` }
    },
  } as never)
  ctx.logger.warn = (message: unknown, ...args: unknown[]) => { warnings.push([message, ...args].map(String).join(' ')) }
  // Debug is captured separately: the mirror filters some events by design and
  // logs that at debug, so a test must be able to tell a routine filter from a
  // real loss rather than treating both as silence.
  const debugLines: string[] = []
  ctx.logger.debug = (message: unknown, ...args: unknown[]) => { debugLines.push([message, ...args].map(String).join(' ')) }

  const host: ChosenHost = { id: 'host-test', label: 'Test host', phase: 'connected' }
  const workspace: WorkspaceChoice = { workspaceId: 'remote-workspace', path: '/srv/project', title: 'project' }
  let remote: Summary[] = []
  const snapshots = new Map<string, Snapshot>()
  /** Every snapshot the mirror asked for, including its incremental cursor. */
  const snapshotCalls: Array<{ sessionId: string; limit: number | undefined; from: number | undefined }> = []
  /** Emulate an older agent that ignores `from` and answers with the full stored snapshot. */
  let ignoreSnapshotFrom = false
  /** Events pushed to a live follower, keyed by remote Session id. */
  const liveEvents = new Map<string, RemoteSessionEvent[]>()
  /** One entry per stream this fake host was asked to open, per remote Session. */
  const streamOpens: string[] = []
  /** Pending wake-ups for `followSessionEvents` generators, per remote Session. */
  const eventPageCalls: Array<{ sessionId: string; from: number; count: number }> = []
  /** Pre-staged answers, consumed in order. */
  const eventPages = new Map<string, Array<readonly { seq: number; time: string; type: string; data: unknown }[]>>()
  /** Add one pre-staged page answer for a remote Session. */
  const liveWaiters = new Map<string, Set<() => void>>()
  /** Open assistant token streams, one entry per subscription the mirror asked for. */
  const assistantStreams: AssistantStreamDouble[] = []
  /** Pending wake-ups for `followAssistantFrames` generators, per remote Session. */
  const assistantWaiters = new Map<string, Set<() => void>>()
  const wakeAssistant = (sessionId: string): void => {
    const waiters = assistantWaiters.get(sessionId)
    if (waiters === undefined) return
    for (const resolve of [...waiters]) resolve()
    waiters.clear()
  }
  /**
   * Question frames pushed to the open bridge stream.
   *
   * The real agent delivers `request` and `expired` on one SSE route; this stands in
   * for that route so a case can drive the mirror's expiry handling without a host.
   */
  const questionFrames: RemoteQuestionFrame[] = []
  /** Goal activation edges a test can push to an open host stream. */
  const goalActivationFrames: import('@dsh-waypoint/protocol').RemoteGoalActivationFrame[] = []
  /** Wake-ups for the open `followQuestions` generator. */
  const questionWaiters = new Set<() => void>()
  /**
   * Extra hosts and remote workspaces for a test that needs more than one.
   *
   * Path resolution is a question about several hosts at once — one host's
   * `ungrouped` root can enclose another host's checkout — so a single-host
   * fixture cannot express the case. `undefined` keeps the original
   * one-host, one-workspace behaviour every other suite relies on.
   */
  let catalogExtra: {
    hosts?: readonly HostChoice[]
    workspaces?: readonly WorkspaceChoice[]
    /** Workspaces each host serves, keyed by host id; overrides `workspaces`. */
    perHost?: Readonly<Record<string, readonly WorkspaceChoice[]>>
  } = {}

  /** Per-host Forge availability and capability overrides; no host view owns them. */
  const hostAdapters = new Map<string, {
    readonly availability: ForgeAvailability
    readonly capabilities?: readonly string[]
  }>()
  const projectHost = (choice: HostChoice): HostView => {
    const adapter = hostAdapters.get(choice.id)
    const advertised = adapter?.capabilities ?? (adapter === undefined ? undefined : capabilities)
    return hostView({
      ...choice,
      ...(advertised === undefined ? {} : {
        hostInfo: {
          hostId: choice.id,
          hostname: 'fixture-host',
          platform: 'linux',
          arch: 'x64',
          dshVersion: '0.3.0-rc.5',
          agentVersion: '2.2.3',
          home: '/home/fixture',
          loginShell: '/bin/sh',
          startedAt: '2026-01-01T00:00:00.000Z',
          protocolVersion: 1,
          capabilities: advertised,
          workspaceCount: 1,
          modelRouteIds: [],
        },
      }),
    })
  }
  const hosts = {
    list: (): HostView[] => (catalogExtra.hosts ?? [host]).map(projectHost),
    hostView: (id: string): HostView | undefined => {
      const choice = (catalogExtra.hosts ?? [host]).find(item => item.id === id)
      return choice === undefined ? undefined : projectHost(choice)
    },
    workspaces: async (hostId: string): Promise<readonly RemoteWorkspace[]> => {
      const scoped = catalogExtra.perHost?.[hostId]
      if (scoped !== undefined) return scoped.map(workspaceRecord)
      return (catalogExtra.workspaces ?? [workspace]).map(workspaceRecord)
    },
    // Faithful to the agent: the per-workspace route filters by ownership, which
    // is what `#ensureMirrorFor` relies on to tell a workspace Session from an
    // unattributed one. Unfiltered, every Session would look attributable.
    sessions: async (_hostId: string, workspaceId?: string) => ({
      sessions: workspaceId === undefined ? remote : remote.filter(summary => summary.workspaceId === workspaceId),
      archivedSessionIds: [],
    }),
    snapshot: async (
      _hostId: string,
      sessionId: string,
      limit?: number,
      from?: number,
      includePending = false,
    ): Promise<SessionSnapshot> => {
      if (failSnapshot !== undefined) throw failSnapshot
      if (snapshotGate !== undefined && snapshotGate.sessionId === sessionId) {
        snapshotGate.entered()
        await snapshotGate.gate
      }
      const snapshot = snapshots.get(sessionId)
      if (snapshot === undefined) throw new Error(`missing snapshot for ${sessionId}`)
      snapshotCalls.push({ sessionId, limit, from })
      let base: SessionSnapshot = {
        hostId: host.id,
        sessionId,
        workspaceId: null,
        cwd: '/srv/project',
        ...snapshot,
      }
      if (from !== undefined && !ignoreSnapshotFrom) {
        const events = snapshot.events.filter(event => event.seq >= from).slice(0, limit ?? 500)
        base = {
          ...base,
          events,
          truncated: events.length > 0 && events[0]!.seq > from,
        }
      }
      if (!includePending) return base
      return {
        ...base,
        pending: pendingBySession.get(sessionId)
          ?? { queue: { 'next-turn': [], 'next-step': [] }, plan: { active: false } },
      }
    },
    async *followApprovals() {},
    /**
     * The goal activation stream stays open like the real one, so a sync pass
     * that starts it does not spin. Tests push frames through the returned
     * iterator's injected list (goalActivationFrames).
     */
    async *followGoalActivationEvents(_host: string, signal: AbortSignal) {
      const aborted = new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield { type: 'ready' as const }
      while (!signal.aborted) {
        for (const frame of goalActivationFrames) {
          if (signal.aborted) return
          yield frame
        }
        if (signal.aborted) return
        await aborted
        return
      }
    },
    /**
     * The question stream stays open like the real one, so a sync pass that
     * starts it does not spin: an immediately-ending generator would be pulled
     * again on every poll. Frames arrive through `pushQuestionFrame`.
     */
    async *followQuestions(_host: string, signal: AbortSignal) {
      let next = 0
      const aborted = new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      while (!signal.aborted) {
        for (const frame of questionFrames.slice(next)) {
          next += 1
          yield frame
        }
        if (signal.aborted) return
        await Promise.race([aborted, new Promise<void>(resolve => { questionWaiters.add(resolve) })])
      }
    },
    async answerQuestion(): Promise<AcceptedResult> { return { accepted: true } },
    async *followSessionEvents(_hostId: string, sessionId: string, cursor: number, signal: AbortSignal) {
      streamOpens.push(sessionId)
      // The live path is not the replay path: `#followStream` projects events
      // above `cursor` and advances `lastSeq` itself, so anything it skips is
      // skipped for good. A generator that ended immediately, as this one used
      // to, left that path with no coverage at all — including the attachment
      // prefetch it must perform before the event becomes visible.
      let next = cursor
      // Registered once: one listener per `await` would trip the abort-signal
      // limit on a Session that receives a dozen pushed events.
      const aborted = new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
      while (!signal.aborted) {
        for (const event of liveEvents.get(sessionId) ?? []) {
          if (event.seq < next) continue
          next = event.seq + 1
          yield { type: 'event' as const, cursor: next, event }
        }
        if (signal.aborted) return
        await Promise.race([
          aborted,
          new Promise<void>(resolve => {
            const waiters = liveWaiters.get(sessionId) ?? new Set<() => void>()
            waiters.add(resolve)
            liveWaiters.set(sessionId, waiters)
          }),
        ])
      }
    },
    async *followAssistantFrames(_hostId: string, sessionId: string, signal: AbortSignal) {
      const sub: AssistantStreamDouble = {
        sessionId,
        signal,
        queue: [],
        open: true,
      }
      assistantStreams.push(sub)
      let next = 0
      const aborted = new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      try {
        while (!signal.aborted) {
          while (next < sub.queue.length) {
            const frame = sub.queue[next]
            next += 1
            if (frame !== undefined) yield frame
            if (signal.aborted) return
          }
          if (sub.end !== undefined) {
            if (sub.end.error !== undefined) throw sub.end.error
            return
          }
          await Promise.race([
            aborted,
            new Promise<void>(resolve => {
              const waiters = assistantWaiters.get(sessionId) ?? new Set<() => void>()
              waiters.add(resolve)
              assistantWaiters.set(sessionId, waiters)
            }),
          ])
        }
      } finally {
        sub.open = false
      }
    },
    /**
     * Report one capability set for every host.
     *
     * Defaults to the full set the shipped agent advertises, so a test that does
     * not care about negotiation is not accidentally exercising the
     * "unsupported" path. `setCapabilities` narrows it.
     */
    supportsAgent: (hostId: string, capability: string) => {
      const adapter = hostAdapters.get(hostId)
      return (adapter === undefined ? capabilities : adapter.capabilities ?? capabilities).includes(capability)
    },
    /** The current connection's Forge observation, as the real host service reports it. */
    forgeAvailability: (hostId: string): ForgeAvailability => hostAdapters.get(hostId)?.availability ?? { status: 'not-connected' },
    /**
     * The raw client a best-effort read reaches.
     *
     * `readAttachment` checks the reference the way the host's own store does:
     * an image's `mediaType`, `bytes`, `width` and `height` are compared
     * against the object, and a file needs its display `name`. That check is
     * the point — a fixture that answered from the id alone let a mirrored
     * reference lose fields for a whole release without one test noticing, so
     * the fake has to reject what the real one rejects. A partial reference is
     * a client bug and answers `request/invalid`; a reference that cannot be
     * verified against the stored object answers `attachment/not-found`.
     */
    agentFor: (_hostId: string) => ({
      async readAttachment(request: { kind: string; ref: Record<string, unknown> }) {
        if (attachmentReadProbe !== undefined) await attachmentReadProbe(String(request.ref.attachmentId ?? ''))
        if (attachmentReadGate !== undefined) {
          attachmentReadEntered?.()
          await attachmentReadGate
        }
        attachmentReads.push(request)
        const ref = request.ref
        if (request.kind === 'image') {
          // Same rule as the agent's `asAttachmentReadRequest`: the store
          // compares all four fields, so a wrong type fails like a missing one.
          for (const field of ['mediaType', 'bytes', 'width', 'height'] as const) {
            const valid = field === 'mediaType'
              ? typeof ref[field] === 'string' && ref[field] !== ''
              : typeof ref[field] === 'number' && Number.isInteger(ref[field])
            if (!valid) {
              throw new RemoteProtocolError({
                code: 'request/invalid',
                message: `image reference is missing ${field}`,
              })
            }
          }
        } else if (typeof ref.name !== 'string' || ref.name === '') {
          throw new RemoteProtocolError({ code: 'request/invalid', message: 'file reference is missing name' })
        }
        const id = String(ref.attachmentId)
        const unverified = unverifiedRemoteAttachments.get(id)
        const stored = unverified ?? remoteAttachments.get(id)
        if (stored === undefined) {
          throw new RemoteProtocolError({
            code: 'attachment/not-found',
            message: 'attachment is not readable on this host: Attachment object is missing.',
          })
        }
        if (unverified === undefined && ref.bytes !== stored.byteLength) {
          throw new RemoteProtocolError({
            code: 'attachment/not-found',
            message: 'attachment is not readable on this host: Stored attachment metadata does not match its reference.',
          })
        }
        return { data: stored.toString('base64'), bytes: stored.byteLength }
      },
    }),
    /** Cancel the active turn; the fixture records it so tests can assert it. */
    async cancelSession(_host: string, sessionId: string): Promise<AcceptedResult> {
      if (cancelFailure !== undefined) throw cancelFailure
      cancelled.push(sessionId)
      return { accepted: true }
    },
    /** Wake an idle Session to consume its already-pending inbox (rc.1). */
    async resumeQueueSession(_host: string, sessionId: string): Promise<AcceptedResult> {
      resumedQueues.push(sessionId)
      return { accepted: true }
    },
    async selectModel(_host: string, sessionId: string, selection: { provider: string; model: string; reasoningEffort?: string }, signal?: AbortSignal): Promise<SelectedModelResult> {
      if (failSelectModel !== undefined) throw failSelectModel
      await Promise.resolve(); if (signal?.aborted === true) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      selections.push(selection)
      // Interleaved with `prompt:` entries so a case can prove a draft's pick
      // reaches the host *before* the prompt that first uses it.
      order.push(`selection:${sessionId}`)
      return selectModelAnswer?.(selection) ?? { selected: { ...selection } }
    },
    async selectRemoteSubagentModel(hostId: string, sessionId: string, childId: string, selection: { provider: string; model: string; reasoningEffort?: string }, signal?: AbortSignal): Promise<SelectedModelResult> {
      subagentSelections.push({ hostId, sessionId, childId, selection, ...signal === undefined ? {} : { signal } })
      await Promise.resolve(); if (signal?.aborted === true) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      if (failSubagentSelectModel !== undefined) throw failSubagentSelectModel
      return subagentSelectModelAnswer?.(selection) ?? { selected: { ...selection } }
    },
    /** One generation continuation forwarded to the fake host. */
    async promptContinuation(hostId: string, sessionId: string, requestId?: string): Promise<AcceptedResult> {
      continuations.push({ hostId, sessionId, ...requestId === undefined ? {} : { requestId } })
      return { accepted: true }
    },
    /**
     * One agent-preset switch forwarded to the fake host.
     *
     * Recorded rather than answered as a no-op so a case can prove the adapter
     * *asked* — the local half of this feature is entirely about not deciding from
     * this machine's replay whether the switch is legal.
     */
    async selectPreset(hostId: string, sessionId: string, preset: string): Promise<{ preset: string }> {
      if (failSelectPreset !== undefined) throw failSelectPreset
      presetSelections.push({ hostId, sessionId, preset })
      return { preset }
    },
    /** One approval policy forwarded to the fake host. */
    async setApprovalPolicy(hostId: string, sessionId: string, policy: string): Promise<AcceptedResult> {
      approvalPolicies.push({ hostId, sessionId, policy })
      // Interleaved with `prompt:` entries like the two above, so a case can prove
      // a draft's policy lands before the turn that would run under it.
      order.push(`approval:${sessionId}`)
      return { accepted: true }
    },
    /**
     * One slash command forwarded to the fake host.
     *
     * The permission picker writes through this bridge rather than through its own
     * knobs, so a case that asserts "the preset reached the host" watches here.
     * `undefined` for the answer models the registry's admission miss, which the
     * mirror must treat differently from a settled outcome.
     */
    /** One explicit page of a fake durable log. */
    async eventPage(_hostId: string, sessionId: string, from: number, count: number) {
      eventPageCalls.push({ sessionId, from, count })
      if (failEventPage !== undefined) throw failEventPage
      const next = (eventPages.get(sessionId) ?? []).shift()
      if (next === undefined) return { events: [], nextSeq: from, more: false }
      // The staged rows are the raw shape a fake log carries; the mirror reads them
      // through the same accessors a real page uses, so the cast belongs here at
      // the double's boundary rather than in every case that stages a page.
      const events = next as unknown as readonly RemoteSessionEvent[]
      return { events, nextSeq: (events.at(-1)?.seq ?? from) + 1, more: true }
    },
    async executeCommand(hostId: string, sessionId: string, line: string): Promise<{ kind: 'settled'; commandId: string; result: { kind: 'success' } } | { kind: 'unknown' }> {
      commands.push({ hostId, sessionId, line })
      if (failCommand !== undefined) throw failCommand
      if (unknownCommands.has(line)) return { kind: 'unknown' }
      // Recorded only once the line is admitted, so the ordering a case reads says
      // "the host accepted this", not "this side tried it".
      order.push(`command:${sessionId}:${line}`)
      return { kind: 'settled', commandId: `command-${String(commands.length)}`, result: { kind: 'success' as const } }
    },
    async createSession(_host: string, request: { workspaceId?: string; cwd?: string; agentPreset?: string }) {
      remoteCreates.push(request)
      createSessionEntered?.()
      if (createSessionGate !== undefined) await createSessionGate
      blankRemoteSeq += 1
      const id = `session-local-blank-${blankRemoteSeq}`
      remote = [...remote, {
        sessionId: id, workspaceId: request.workspaceId ?? 'remote-workspace',
        cwd: request.cwd ?? '/srv/project', createdAt: new Date().toISOString(),
        live: true, eventCount: 0,
      }]
      snapshots.set(id, { cursor: 0, live: true, truncated: false, events: [] })
      const preset = createdPreset ?? request.agentPreset
      return { sessionId: id, ...preset === undefined ? {} : { agentPreset: preset } }
    },
    async archiveSession(_host: string, sessionId: string) { remoteArchived.push(sessionId) },
    /**
     * Cut a branch out of the fake remote Session's own log.
     *
     * Recorded rather than executed: what a fork test has to observe is the
     * *boundary* this side forwards, which is a translation between two numbering
     * spaces — the cut itself belongs to the host. The child it answers with is a
     * fixed id so a caller can list it in the remote catalog and mirror it like any
     * other Session.
     */
    async forkSession(hostId: string, sessionId: string, options: { atSeq?: number } = {}) {
      forks.push({
        hostId,
        sessionId,
        ...options.atSeq === undefined ? {} : { atSeq: options.atSeq },
      })
      return { sessionId: FORKED_SESSION_ID }
    },
    /**
     * Start one child under the fake remote Session.
     *
     * The request is recorded as this side forwarded it, then answered with a
     * child the fake catalog lists and a descriptor snapshot carries — so the
     * caller's own mirroring step runs exactly as it does against a real host.
     *
     * Named after the hosts-service method the mirror calls, not the client's:
     * this literal stands in for `RemoteHostsService`.
     */
    async startRemoteSubagent(hostId: string, sessionId: string, request: StartSubagentRequest) {
      subagentStarts.push({ hostId, sessionId, request })
      subagentStartEntered?.()
      if (subagentStartGate !== undefined) await subagentStartGate
      if (failSubagentStart !== undefined) throw failSubagentStart
      if (startSubagentUnlisted) return { childId: 'session-subagent-unlisted', name: 'agent-1' }
      const childId = `session-subagent-${subagentStarts.length}`
      remote = [...remote, {
        sessionId: childId,
        workspaceId: null,
        cwd: '/srv/project',
        createdAt: '2026-10-25T10:03:00.000Z',
        live: true,
        eventCount: 2,
        origin: 'subagent' as const,
        parentSession: sessionId,
      }]
      snapshots.set(childId, descriptorSnapshot())
      return { childId, name: 'agent-1', messageId: 'message-1' }
    },
    /**
     * Deliver one continuation prompt to a fake child.
     *
     * Recorded whole, so a case can prove the identity, delivery, zone and image
     * bytes this side forwarded, rather than only that some route was called.
     */
    async promptRemoteSubagent(
      hostId: string,
      sessionId: string,
      childId: string,
      request: SubagentPromptRequest,
    ): Promise<SubagentPromptReceipt> {
      subagentPrompts.push({ hostId, sessionId, childId, request })
      if (failSubagentPrompt !== undefined) throw failSubagentPrompt
      return { messageId: `prompt-${String(subagentPrompts.length)}` }
    },
    /** Interrupt a fake child; recorded so the parent address is observable. */
    async interruptRemoteSubagent(
      hostId: string,
      sessionId: string,
      childId: string,
    ): Promise<SubagentInterruptReceipt> {
      subagentInterrupts.push({ hostId, sessionId, childId })
      if (failSubagentInterrupt !== undefined) throw failSubagentInterrupt
      return { accepted: true }
    },
    /** Record one forwarded message-feedback write. */
    async putMessageFeedback(
      hostId: string,
      sessionId: string,
      request: RemoteMessageFeedbackPutRequest,
    ): Promise<RemoteMessageFeedbackPutResult> {
      messageFeedbackPuts.push({ hostId, sessionId, request })
      if (failMessageFeedback !== undefined) throw failMessageFeedback
      if (messageFeedbackAnswer !== undefined && 'value' in messageFeedbackAnswer) {
        return messageFeedbackAnswer as RemoteMessageFeedbackPutResult
      }
      return {
        ok: true,
        value: {
          messageId: request.messageId,
          rating: request.rating,
          ...request.note === undefined ? {} : { note: request.note },
          ...request.category === undefined ? {} : { category: request.category },
          version: 'forwarded-version',
          createdAt: 1,
          updatedAt: 2,
        },
      }
    },
    /** Record one forwarded message-feedback delete. */
    async deleteMessageFeedback(
      hostId: string,
      sessionId: string,
      request: RemoteMessageFeedbackDeleteRequest,
    ): Promise<RemoteMessageFeedbackDeleteResult> {
      messageFeedbackDeletes.push({ hostId, sessionId, request })
      if (failMessageFeedback !== undefined) throw failMessageFeedback
      if (messageFeedbackAnswer !== undefined) {
        return messageFeedbackAnswer as RemoteMessageFeedbackDeleteResult
      }
      return { ok: true, value: { absent: true } }
    },
    /** Record one forwarded Session-feedback record. */
    async recordSessionFeedback(
      hostId: string,
      sessionId: string,
      request: RemoteSessionFeedbackRequest,
    ): Promise<RemoteSessionFeedbackResult> {
      sessionFeedbackRecords.push({ hostId, sessionId, request })
      if (failSessionFeedback !== undefined) throw failSessionFeedback
      return sessionFeedbackAnswer ?? { ok: true, value: { recorded: true } }
    },
    /**
     * Report one activation the fake host holds.
     *
     * A real host keeps the handle a start created, so the answer is a state and
     * not a reconstruction: `running` until its own result settled, then DSH's
     * value. `subagentObservation` is what the case set, and `subagentUnknown`
     * models the receipt a restart took with it.
     */
    async observeRemoteSubagent(hostId: string, sessionId: string, childId: string) {
      subagentObservations.push({ hostId, sessionId, childId })
      if (failSubagentObserve !== undefined) throw failSubagentObserve
      if (subagentUnknown) {
        throw new LocalError('agent/error', 'remote agent: this host holds no activation', {
          details: { remoteCode: 'subagent/unknown-child', sessionId, childId },
        })
      }
      return subagentObservation
    },
    /** Close one activation; recorded so a case can assert the route, not a cancel. */
    async disposeRemoteSubagent(hostId: string, sessionId: string, childId: string) {
      subagentDisposals.push({ hostId, sessionId, childId })
      if (failSubagentDispose !== undefined) throw failSubagentDispose
      if (subagentUnknown) {
        throw new LocalError('agent/error', 'remote agent: this host holds no activation', {
          details: { remoteCode: 'subagent/unknown-child', sessionId, childId },
        })
      }
    },
    /**
     * Forward one rename to the fake remote Session.
     *
     * Returns the text with its surrounding whitespace trimmed, standing in for
     * the remote title service's normalization: a caller that echoed its own
     * request instead of this value would be observable as a mismatch.
     */
    async renameSession(_host: string, sessionId: string, title: string) {
      if (failRename !== undefined) throw failRename
      renameEntered?.()
      if (renameGate !== undefined) await renameGate
      renames.push({ hostId: host.id, sessionId, title })
      order.push(`rename:${sessionId}`)
      return { title: renameResult?.(title) ?? title.trim() }
    },
    async modelCatalog(_host: string) {
      catalogCalls += 1
      if (catalogDisabled) return { default: { provider: 'remote-provider', model: 'remote-model' }, routableProviders: [], groups: [], failures: [] }
      if (catalog !== undefined) return catalog
      // Default catalog: one provider, model-agnostic so tests that select any
      // model id are still forwarded. Suites that care about rejection set an
      // explicit catalog or disable it.
      return {
        default: { provider: 'deepseek-official', model: 'deepseek-flash' },
        routableProviders: ['deepseek-official'],
        groups: [{
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: ['deepseek-flash', 'deepseek-reasoner', 'remote-model'].map(id => ({ id, name: id })),
        }],
        failures: [],
      }
    },
    async promptSession(
      _host: string,
      sessionId: string,
      text: string,
      mode?: unknown,
      content?: readonly PromptContentPart[],
      requestId?: string,
    ): Promise<AcceptedResult> {
      promptSessionEntered?.()
      if (promptSessionGate !== undefined) await promptSessionGate
      if (failPrompt) throw new Error('remote prompt failed')
      prompts.push({
        sessionId,
        text,
        ...mode === 'queue' || mode === 'steer' ? { mode } : {},
        ...content === undefined ? {} : { content },
        ...requestId === undefined ? {} : { requestId },
      })
      order.push(`prompt:${sessionId}`)
      return { accepted: true }
    },
    /**
     * Report one remote Session's pending input.
     *
     * A real host resumes a cold Session first and reads its Agent's inbox; the
     * fixture answers from the table a case seeded, which is the same fact without
     * a running Agent. The default is the honest empty answer, not a failure.
     */
    async pendingState(_host: string, sessionId: string): Promise<RemoteSessionPending> {
      return pendingBySession.get(sessionId)
        ?? { queue: { 'next-turn': [], 'next-step': [] }, plan: { active: false } }
    },
    /** Record one forwarded queue mutation, or fail as the host would. */
    async updateQueue(
      hostId: string,
      sessionId: string,
      request: RemoteQueueMutationRequest,
    ): Promise<{ accepted: true }> {
      if (failUpdateQueue !== undefined) throw failUpdateQueue
      queueMutations.push({ hostId, sessionId, request })
      const current = pendingBySession.get(sessionId)
      if (current !== undefined) pendingBySession.set(sessionId, applyQueueAction(current, request))
      order.push(`queue:${sessionId}`)
      return { accepted: true }
    },
  }

  /**
   * The fake host, held to the Host's own declaration twice over.
   *
   * This double is not a `RemoteHostsService` and cannot be made one: the class
   * carries private state (tunnels, the host store, the agent-client map), and one
   * of its methods answers a class instance no object literal can stand in for.
   * Every member below still stands in for a method of that service, so a rename
   * in `src/service.ts` has to land here too: {@link UnknownHostMembers} catches a
   * name the real service does not have, and the signature check below catches a
   * member whose answer no longer matches what the real one returns.
   */
  type UnknownHostMembers = Exclude<keyof typeof hosts, keyof RemoteHostsService>
  // `Record<never, never>` is `{}`, so an empty object type-checks only while no
  // member above is unknown to the real service.
  const hostMembersAreReal: Record<UnknownHostMembers, never> = {}
  void hostMembersAreReal

  /**
   * Members whose Host declaration no object literal can satisfy.
   *
   * `agentFor` answers a `RemoteAgentClient`, and that class carries private
   * state, so it is nominal: a double cannot be assignable to it whatever shape
   * it has. Its one member the mirror reads is checked instead, by name and by
   * signature, in `agentMembersAreReal` below — a rename there still fails the
   * build.
   */
  type NominalHostMember = 'agentFor'
  type CheckableHostMembers = Exclude<Extract<keyof typeof hosts, keyof RemoteHostsService>, NominalHostMember>
  /**
   * Every remaining member, checked against the declaration the mirror calls.
   *
   * Each fake member must be assignable to the Host's own: a renamed method, a
   * missing field on an answered record, or a `time` that is a string where the
   * wire carries epoch milliseconds all fail here. Parameters keep the
   * declaration's bivariance, so a *wider* fake parameter still passes — what
   * this pins is what the mirror receives.
   */
  const hostSignaturesAreReal: Partial<Pick<RemoteHostsService, CheckableHostMembers>> = hosts
  void hostSignaturesAreReal

  /** The one `RemoteAgentClient` member the mirror calls, named and typed. */
  const agentMembersAreReal: Pick<RemoteAgentClient, 'readAttachment'> = hosts.agentFor('host-test')
  void agentMembersAreReal

  /** The Host's own service type, which is what `RemoteMirrorService` takes. */
  const hostsService = hosts as unknown as RemoteHostsService

  const config = {
    stateDir,
    mirrorMaxEvents: 2_000,
    mirrorPollMs: 60_000,
    mirrorRemote: true,
  } as unknown as ResolvedConfig

  // The platform is a seam on the service, so a case can ask for the POSIX arm of
  // every path decision from a Windows development machine — the platform this
  // repository is developed on, and the one where a POSIX-only defect is otherwise
  // unprovable. It defaults to this process's platform.
  // Mutable and read at construction, so a case must call `setPlatform` before the
  // service it exercises is built: `service` is built here, `newService()` at call
  // time. A case that flips the platform afterwards keeps the platform it started
  // with — the seam is a constructor argument, not a runtime switch.
  let platform: NodeJS.Platform = initialPlatform ?? process.platform
  /**
   * Build a local Session the way the real chain does, over this fixture's store.
   *
   * The `ctx.sessionData.create` + `Session.fromData` + `sessions.enter` chain
   * needs two Host services and a concrete class the double cannot satisfy, so
   * the mirror takes a factory and the double supplies one that ends in the
   * store's own `create` — the same call that already forwards `session/event` to
   * the mirror.
   */
  let failSessionGuard = false
  const sessionFactory = {
    async create(id: SessionId, meta: SessionHeaderMeta, seed?: readonly SessionEvent[]) {
      // Make the returned append non-writable so title protection fails closed.
      const guardCreation = (session: FakeSession): FakeSession => {
        if (failSessionGuard) {
          Object.defineProperty(session, 'append', { value: session.append, writable: false, configurable: false })
        }
        return session
      }
      // The mirror hands a real `SessionEvent[]` (the folded remote log); this store
      // seeds from the wire shape instead. Both name the same fields, so the boundary
      // is where the two vocabularies meet and the cast is confined to this one line
      // rather than spreading through the double.
      const created = store.prepare({
        id: String(id),
        meta: meta as unknown as Record<string, unknown>,
        ...seed === undefined ? {} : { seed: seed as unknown as Snapshot['events'] },
      })
      return {
        session: guardCreation(created),
        detach: () => {
          sessions.delete(id)
          // DSH's store removes the detached entry, so a same-id replacement
          // is a fresh publication and can be announced again.
          const published = announced.indexOf(id)
          if (published >= 0) announced.splice(published, 1)
        },
      }
    },
  }

  const recordWriter: MirrorRecordWriter = {
    append(session, type, data) {
      (session as unknown as FakeSession).appendRecord(type, data as RecordedEvent['data'])
    },
  }
  let service = new RemoteMirrorService(ctx, hostsService, config, clock, localFiles, sessionFactory, platform, recordWriter, dshHome)
  const newService = (): RemoteMirrorService => {
    service = new RemoteMirrorService(ctx, hostsService, config, clock, localFiles, sessionFactory, platform, recordWriter, dshHome)
    return service
  }

  return {
    service,
    newService,
    ctx,
    // The widened view, because callers pass it back into the plugin's own
    // `RemoteHostsService` parameters.
    hosts: hostsService,
    liveAgents,
    selections,
    remoteCreates,
    prompts,
    stateDir,
    dshHome,
    sessions,
    workspaces,
    /** Reject archiveSession for ids selected by this predicate until cleared. */
    setArchiveFailure(predicate: ((id: string) => Error | undefined) | undefined) { archiveFailure = predicate },
    /** Sessions the mirror announced, in order — the half `enter` alone does not do. */
    announced,
    attached,
    archived,
    unarchived,
    archivedSessionIds,
    cancelled,
    resumedQueues,
    remoteArchived,
    forks,
    continuations,
    approvalPolicies,
    presetSelections,
    /** Refuse `selectPreset` with this failure until it is cleared. */
    setFailSelectPreset(value: Error | undefined) { failSelectPreset = value },
    commands,
    /** Answer these command lines as unparsed, as a host without that command would. */
    setUnknownCommands(lines: readonly string[]) {
      unknownCommands.clear()
      for (const line of lines) unknownCommands.add(line)
    },
    /** Refuse every forwarded command with this failure until it is cleared. */
    setFailCommand(value: Error | undefined) { failCommand = value },
    pinnedTitles,
    streamOpens,
    eventPageCalls,
    setEventPages(sessionId: string, pages: Array<readonly { seq: number; time: string; type: string; data: unknown }[]>) {
      eventPages.set(sessionId, [ ...pages ])
    },
    /** Refuse every `eventPage` with this failure until it is cleared. */
    setEventPageFailure(value: Error | undefined) { failEventPage = value },
    /** Change the configured history window for the next call. */
    setMirrorMaxEvents(value: number) { (config as { mirrorMaxEvents: number }).mirrorMaxEvents = value },
    subagentStarts,
    subagentPrompts,
    subagentInterrupts,
    messageFeedbackPuts,
    messageFeedbackDeletes,
    sessionFeedbackRecords,
    setFailSubagentPrompt(value: Error | undefined) { failSubagentPrompt = value },
    setFailSubagentInterrupt(value: Error | undefined) { failSubagentInterrupt = value },
    setFailMessageFeedback(value: Error | undefined) { failMessageFeedback = value },
    setFailSessionFeedback(value: Error | undefined) { failSessionFeedback = value },
    setMessageFeedbackAnswer(value: RemoteMessageFeedbackPutResult | RemoteMessageFeedbackDeleteResult | undefined) {
      messageFeedbackAnswer = value
    },
    setSessionFeedbackAnswer(value: RemoteSessionFeedbackResult | undefined) { sessionFeedbackAnswer = value },
    subagentObservations,
    subagentDisposals,
    setFailSubagentStart(value: Error | undefined) { failSubagentStart = value },
    setCancelFailure(value: Error | undefined) { cancelFailure = value },
    setSubagentObservation(value: typeof subagentObservation) { subagentObservation = value },
    setFailSubagentObserve(value: Error | undefined) { failSubagentObserve = value },
    setFailSubagentDispose(value: Error | undefined) { failSubagentDispose = value },
    setSubagentUnknown(value: boolean) { subagentUnknown = value },
    /** Answer one forwarded start only after the test releases this gate; `entered` fires once the host is inside it. */
    setSubagentStartGate(gate: Promise<void> | undefined, entered?: () => void) {
      subagentStartGate = gate
      subagentStartEntered = entered
    },
    /** Hold one Session's snapshot open, with a callback once the mirror asks for it. */
    setSnapshotGate(sessionId: string, gate: Promise<void>, entered: () => void) {
      snapshotGate = { sessionId, gate, entered }
    },
    setStartSubagentUnlisted(value: boolean) { startSubagentUnlisted = value },
    renames,
    order,
    warnings,
    debugLines,
    setFailRename(value: Error | undefined) { failRename = value },
    gateRename(gate: Promise<void>, entered: () => void) {
      renameGate = gate
      renameEntered = entered
    },
    releaseRename() { renameGate = undefined; renameEntered = undefined },
    setRenameResult(value: ((title: string) => string) | undefined) { renameResult = value },
    setRemote(next: Summary[]) { remote = next },
    /** Current fake remote summaries, including children a forwarded start added. */
    remoteSummaries(): readonly Summary[] { return remote },
    setFailPrompt(value: boolean) { failPrompt = value },
    /** Seed what the fake host reports as pending, or clear it with `undefined`. */
    setPending(sessionId: string, value: RemoteSessionPending | undefined) {
      if (value === undefined) pendingBySession.delete(sessionId)
      else pendingBySession.set(sessionId, value)
    },
    /** Queue mutations the mirror forwarded, in order. */
    queueMutations,
    /** Refuse `updateQueue` with this failure until it is cleared. */
    setUpdateQueueFailure(value: Error | undefined) { failUpdateQueue = value },
    /** Answer `snapshot` with this failure until it is cleared, as a dead host does. */
    setSnapshotFailure(value: Error | undefined) { failSnapshot = value },
    /** Refuse `selectModel` with this failure until it is cleared. */
    setFailSelectModel(value: Error | undefined) { failSelectModel = value },
    setSelectModelAnswer(value: typeof selectModelAnswer) { selectModelAnswer = value },
    setFailSubagentSelectModel(value: Error | undefined) { failSubagentSelectModel = value },
    subagentSelections,
    setSubagentSelectModelAnswer(value: ((selection: { provider: string; model: string; reasoningEffort?: string }) => SelectedModelResult) | undefined) { subagentSelectModelAnswer = value },
    setCatalog(value: typeof catalog) { catalog = value; catalogCalls = 0 },
    /** Report an empty catalog so the prompt path cannot pre-check. */
    disableCatalog() { catalogDisabled = true; catalog = undefined },
    get catalogCalls() { return catalogCalls },
    /** Narrow what the fake host advertises, to exercise a host missing a capability. */
    setCapabilities(next: string[]) { capabilities = next },
    /** Forge availability/capabilities this connection would expose to the adapter. */
    setForgeHost(hostId: string, availability: ForgeAvailability, advertised?: readonly string[]) {
      hostAdapters.set(hostId, { availability, ...(advertised === undefined ? {} : { capabilities: advertised }) })
    },
    foldGoalProjections,
    /**
     * Pretend this process runs on `next` for every path decision.
     *
     * Distinct from `process.platform` on purpose: the paths a case feeds stay as
     * written, so a POSIX spelling is classified by the POSIX rules regardless of
     * where the test runs.
     *
     * @param next - platform whose spellings the mirror should recognise.
     */
    setPlatform(next: NodeJS.Platform) { platform = next },
    /** Publish bytes the fake remote will serve for one attachment id. */
    setRemoteAttachment(attachmentId: string, data: Buffer) { remoteAttachments.set(attachmentId, data) },
    /**
     * Serve bytes for one id without the store's reference verification.
     *
     * Models a host attachment store that does not compare the reference with
     * the object — the case the caller's own length check exists for, and the
     * only way to reach it now that the fake verifies like the shipped store.
     * @param attachmentId - id the fake will answer for.
     * @param data - bytes it will hand back, whatever the reference claims.
     */
    setUnverifiedRemoteAttachment(attachmentId: string, data: Buffer) {
      unverifiedRemoteAttachments.set(attachmentId, data)
    },
    /** Root of the fixture's local attachment store, for object assertions. */
    attachmentRoot,
    /** Register local attachment bytes under the object a prompt part carries. */
    setLocalAttachment(ref: unknown, value: { data: Uint8Array; mediaType?: string; name?: string }) {
      localAttachments.set(ref, value)
    },
    attachmentReads,
    setFailEnter(value: boolean) { failEnter = value },
    /** Make the next created Session's append non-writable, so title protection fails closed. */
    setFailSessionGuard(value: boolean) { failSessionGuard = value },
    setHostPhase(value: 'connected' | 'disconnected') { host.phase = value },
    setCreatedPreset(value: string | undefined) { createdPreset = value },
    /**
     * Delay every `createSession` until the gate resolves.
     *
     * A promotion's remote Session is created before anything local exists, so
     * this is the only window in which a case can archive the draft mid-flight.
     * @param gate - promise the fake host waits on.
     * @param entered - called once the host is inside the gated call.
     */
    gateCreateSession(gate: Promise<void>, entered: () => void) {
      createSessionGate = gate
      createSessionEntered = entered
    },
    /** Stop delaying `createSession`. */
    releaseCreateSession() { createSessionGate = undefined; createSessionEntered = undefined },
    /**
     * Delay every `promptSession` until the gate resolves.
     *
     * The window a cancel needs: the host has been asked for a prompt and has not
     * answered yet, which is when "was this prompt cancelled?" is still open. No
     * amount of sleeping makes that ordering certain — the two are independent
     * chains of microtasks — so the case holds the forward open instead.
     * @param gate - promise the fake host waits on.
     * @param entered - called once the host is inside the gated call.
     */
    gatePromptSession(gate: Promise<void>, entered: () => void) {
      promptSessionGate = gate
      promptSessionEntered = entered
    },
    /** Stop delaying `promptSession`. */
    releasePromptSession() { promptSessionGate = undefined; promptSessionEntered = undefined },
    /**
     * Delay every remote attachment read until the gate resolves.
     *
     * A projection holds its mirror's lock across this await, so a case can
     * observe whether a second step waits for the lock or returns early.
     * @param gate - promise the fake host waits on.
     * @param entered - called once the fake host is inside the gated read.
     */
    gateAttachmentRead(gate: Promise<void>, entered: () => void) {
      attachmentReadGate = gate
      attachmentReadEntered = entered
    },
    /** Install or clear a per-read async hook, for observing concurrent attachment reads. */
    setAttachmentReadProbe(probe: ((attachmentId: string) => Promise<void>) | undefined) {
      attachmentReadProbe = probe
    },
    /** Stop delaying remote attachment reads. */
    releaseAttachmentRead() { attachmentReadGate = undefined; attachmentReadEntered = undefined },
    adoptWorkspace,
    registry,
    /** Put a workspace row straight into the local registry, as a pre-existing DSH row would be. */
    seedWorkspace(id: string, path: string, sessionIds: string[] = []): void {
      const environmentId = environmentOf(id)
      environmentDirectories.set(environmentId, path)
      const workspace = {
        id, defaultEnvironmentId: environmentId, path, title: id, sessionIds: [...sessionIds], attachSession: async () => {},
        detachSession: async (sessionId: string) => {
          const at = workspace.sessionIds.indexOf(sessionId)
          if (at >= 0) workspace.sessionIds.splice(at, 1)
        },
      }
      workspaces.set(id, workspace)
    },
    /**
     * Replace the fake remote host/workspace catalog with several of each.
     *
     * Named distinctly from `setCatalog`, which sets the *model* catalog.
     * @param next - hosts and workspaces `list`/`workspaces` should serve.
     */
    setRemoteCatalog(next: NonNullable<typeof catalogExtra>) { catalogExtra = next },
    setSnapshot(id: string, snapshot: Snapshot) { snapshots.set(id, snapshot) },
    snapshotCalls,
    /** Make the fake host behave like an agent that does not know `from`. */
    setSnapshotIgnoresFrom(value: boolean) { ignoreSnapshotFrom = value },
    /**
     * Hand one event to a follower connected to that Session's live stream.
     *
     * The snapshot is untouched on purpose: a live event must reach the mirror
     * through `#followStream`, which is the path under test here, and putting it
     * in the snapshot would let the replay path answer for it instead.
     * @param sessionId - remote Session the event belongs to.
     * @param event - event the mirror has not seen yet.
     */
    pushEvent(sessionId: string, event: Omit<RemoteSessionEvent, 'time'>): void {
      const log = liveEvents.get(sessionId) ?? []
      // The instant the fake remote stamped it: a live frame carries the same
      // event record a snapshot does, `time` included.
      log.push({ ...event, time: Date.parse('2026-11-27T00:00:00.000Z') })
      liveEvents.set(sessionId, log)
      const waiters = liveWaiters.get(sessionId)
      if (waiters === undefined) return
      for (const resolve of [...waiters]) resolve()
      waiters.clear()
    },
    /** Every assistant-stream subscription the mirror opened so far. */
    assistantStreams,
    /** Hand one transient assistant frame to every open subscription for that Session. */
    pushAssistantFrame(sessionId: string, frame: RemoteAssistantFrame): void {
      for (const sub of assistantStreams) {
        if (sub.sessionId !== sessionId || !sub.open || sub.signal.aborted) continue
        sub.queue.push(frame)
      }
      wakeAssistant(sessionId)
    },
    /** Let the assistant stream for that Session end naturally, or fail with `error`. */
    endAssistantStream(sessionId: string, error?: Error): void {
      for (const sub of assistantStreams) {
        if (sub.sessionId !== sessionId || !sub.open || sub.signal.aborted) continue
        sub.end = error === undefined ? {} : { error }
      }
      wakeAssistant(sessionId)
    },
    /**
     * Deliver one question frame to the open bridge stream.
     *
     * The real agent sends both kinds on the same route, so a case can queue a
     * question and then close its window before any client shows the Session.
     * @param frame - a `request` to dispatch or queue, or a window's `expired`.
     */
    pushQuestionFrame(frame: (typeof questionFrames)[number]): void {
      questionFrames.push(frame)
      for (const resolve of [...questionWaiters]) resolve()
      questionWaiters.clear()
    },
    /**
     * Run exactly one poll for a mirrored Session and wait for it to settle.
     *
     * `#ensureMirrorOnce` returns early while a runtime is live, so the poll
     * timer is the mirror's only incremental path. Driving one tick explicitly
     * (rather than waiting on a timer) keeps these cases deterministic and free
     * of real-time flake.
     *
     * @param remoteSessionId the remote Session to advance.
     */
    async poll(remoteSessionId: string): Promise<void> {
      const advanced = await this.service.advance(remoteSessionId)
      if (!advanced) throw new Error(`session ${remoteSessionId} is not mirrored or has no runtime`)
    },
    async state(): Promise<{
      sessions: Record<string, { remoteSessionId: string; localSessionId: string; parentSessionId?: string; anchor: string; lastSeq: number }>
      workspaces: Record<string, { anchor: string; removed?: boolean }>
    }> {
      const durable = JSON.parse(await readFile(join(stateDir, 'mirrors.json'), 'utf8')) as {
        workspaces: Record<string, { anchor: string }>
      }
      // Shadow Sessions are in-memory projections: `mirrors.json` carries only
      // workspace bindings, so surface the live records under the key tests read.
      const sessions = Object.fromEntries(service.mirrorRecords().map(record =>
        [`${record.hostId}:${record.remoteSessionId}`, record]))
      return { ...durable, sessions }
    },
  }
}

/** The Session id a fake fork answers with, so a test can list and mirror it. */
export const FORKED_SESSION_ID = 'session-forked-1'

export const parent: Summary = {
  sessionId: 'session-parent',
  workspaceId: 'remote-workspace',
  cwd: '/srv/project',
  createdAt: '2026-10-25T10:00:00.000Z',
  live: true,
  eventCount: 4,
}

export const child: Summary = {
  sessionId: 'child-1',
  workspaceId: null,
  cwd: '/srv/project',
  createdAt: '2026-10-25T10:01:00.000Z',
  live: true,
  eventCount: 3,
  origin: 'subagent',
  parentSession: 'session-parent',
}

export const grandchild: Summary = {
  sessionId: 'child-1-1',
  workspaceId: null,
  cwd: '/srv/project',
  createdAt: '2026-10-25T10:02:00.000Z',
  live: true,
  eventCount: 3,
  origin: 'subagent',
  parentSession: 'child-1',
}

export function parentSnapshot(childIds: string[]): Snapshot {
  return {
    cursor: childIds.length + 4,
    live: true,
    truncated: false,
    events: [
      { seq: 0, time: REMOTE_EVENT_TIME, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: REMOTE_EVENT_TIME, type: 'user/message', data: { id: 'm1', role: 'user', content: [] } },
      // One event the mirror drops by design, so the two numberings disagree from
      // here on. It carries a real injected source: a `user/message` with *no*
      // source is now kept (see `isMirrorNoise`), and a fixture that relied on a
      // shapeless message being dropped would be testing a log DSH never writes.
      {
        seq: 2,
        time: REMOTE_EVENT_TIME,
        type: 'user/message',
        data: {
          id: 'm2',
          role: 'user',
          content: [{ type: 'text', text: 'Current runtime context: none.' }],
          source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
        },
      },
      ...childIds.map((childId, index) => ({
        seq: 3 + index,
        time: REMOTE_EVENT_TIME,
        type: 'subagent/catalog',
        data: { version: 0, childId, childCreatedAt: 1, mode: 'continuable', label: `child ${childId}` },
      })),
      {
        seq: childIds.length + 3,
        time: REMOTE_EVENT_TIME,
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    ],
  }
}

export function descriptorSnapshot(): Snapshot {
  return {
    cursor: 2,
    live: true,
    truncated: false,
    events: [
      {
        seq: 0,
        time: REMOTE_EVENT_TIME,
        type: 'subagent/descriptor',
        data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'child', agentProvider: 'deepseek-official', agentModel: 'deepseek-flash' },
      },
      { seq: 1, time: REMOTE_EVENT_TIME, type: 'turn/start', data: { turn: 1 } },
    ],
  }
}
