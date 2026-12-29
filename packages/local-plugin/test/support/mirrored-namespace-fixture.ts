import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type {
  RemoteJobFollowFrame,
  RemoteJobListFrame,
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteSessionEvent,
} from '@dsh-waypoint/protocol'
import { harness, child, descriptorSnapshot, parent, parentSnapshot, REMOTE_EVENT_TIME } from './mirror-fixture.ts'
import { LocalError } from '../../src/errors.ts'
import {
  installMirroredGoals,
  installMirroredJobs,
  installMirroredMessageFeedback,
  installMirroredModelSelection,
  installMirroredSessionFeedback,
  installMirroredSessionFork,
  installMirroredSubagentControl,
  installMirroredTeamMode,
  installMirroredToolResultStream,
} from '../../src/remote/namespaces.ts'

/**
 * A mirrored Session plus the services the namespace adapters reach.
 *
 * Built on {@link harness} so the Session is a real mirror — the ordinary
 * `sync()` path creates it, its Agent façade is registered in the fixture's
 * `agents` registry, and its record answers `mirrorFor()`. That matters because
 * every adapter decides from that answer: a hand-built record would prove the
 * decision table and nothing about the path a user's click takes.
 *
 * The extra services are deliberately minimal doubles: each records that it was
 * called, so a test can tell "the adapters delegated" from "the adapters were
 * never installed".
 */

/** One recorded goal-service invocation. */
interface GoalCall {
  readonly op: string
  readonly request: RemoteGoalRequest
}

/** The goal service double. */
export interface FakeGoalService {
  calls: GoalCall[]
  create(agent: unknown, request: { objective: string; maxGoalRounds?: number }): unknown
  remoteExportCreate(agent: unknown, request: { objective: string; maxGoalRounds?: number }): unknown
  get(agent: unknown): unknown
  edit(agent: unknown, ref: unknown, request: { objective?: string; maxGoalRounds?: number }): unknown
  pause(agent: unknown, ref: unknown): unknown
  resume(agent: unknown, ref: unknown): unknown
  complete(agent: unknown, ref: unknown): unknown
  clear(agent: unknown, ref: unknown): unknown
  block(agent: unknown, ref: unknown, reason: unknown): unknown
}

/** The local value every delegated goal mutation answers. */
export const LOCAL_GOAL = {
  id: 'local-goal',
  revision: 1,
  objective: 'local',
  phase: 'active' as const,
  maxGoalRounds: 4,
  roundsStarted: 0,
  createdAt: 1,
  updatedAt: 1,
  activation: 'armed' as const,
}

/** The value a forwarded goal mutation answers. */
export const REMOTE_GOAL = { ...LOCAL_GOAL, id: 'remote-goal', objective: 'remote' }

/** One call the adapters made on the fake host. */
export interface HostCalls {
  readonly goals: Array<{ hostId: string; sessionId: string; request: RemoteGoalRequest }>
  readonly team: Array<{ hostId: string; sessionId: string; enabled: boolean }>
  readonly jobs: Array<{ hostId: string; sessionId: string }>
  readonly jobKills: Array<{ hostId: string; sessionId: string; jobId: string }>
  readonly jobOutput: Array<{ hostId: string; sessionId: string; jobId: string; from?: number }>
  /**
   * Forks forwarded to the host, with the boundary this side translated.
   *
   * The boundary is recorded because translation is the whole risk: the client
   * names a seq in its own projection, and the host cuts its own log.
   */
  readonly forks: Array<{ hostId: string; sessionId: string; atSeq?: number; allowMigration?: boolean }>
  /** Continuation prompts forwarded to the fake host. */
  readonly subagentPrompts: Array<{
    hostId: string
    sessionId: string
    childId: string
    request: { requestId: string; delivery: 'queue' | 'steer'; content: readonly unknown[]; clientTimeZone?: string }
  }>
  /** Interrupts forwarded to the fake host. */
  readonly subagentInterrupts: Array<{ hostId: string; sessionId: string; childId: string }>
  /** Message-feedback puts forwarded to the fake host. */
  readonly messageFeedbackPuts: Array<{ hostId: string; sessionId: string; request: Record<string, unknown> }>
  /** Message-feedback deletes forwarded to the fake host. */
  readonly messageFeedbackDeletes: Array<{ hostId: string; sessionId: string; request: Record<string, unknown> }>
  /** Session-feedback records forwarded to the fake host. */
  readonly sessionFeedbackRecords: Array<{ hostId: string; sessionId: string; request: Record<string, unknown> }>
}

export interface MirroredNamespaceFixture {
  readonly ctx: Context
  readonly mirrors: ReturnType<typeof harness>['service']
  readonly localSessionId: string
  /** Local id of the mirrored subagent child. */
  readonly childSessionId: string
  readonly goals: FakeGoalService
  readonly calls: HostCalls
  /** Subagent model picks forwarded to the fake host. */
  readonly subagentSelections: Array<{ hostId: string; sessionId: string; childId: string; request: Record<string, unknown>; signal?: AbortSignal }>
  /** Frames the fake roster stream will yield. */
  setJobRoster(frames: readonly RemoteJobListFrame[]): void
  /** Frames the fake job-output stream will yield. */
  setJobOutput(frames: readonly RemoteJobFollowFrame[]): void
  /** Make the next forwarded goal operation reject, as a remote validation would. */
  setGoalFailure(error: Error | undefined): void
  /** Refuse the next forwarded job kill with this failure. */
  setJobKillFailure(error: Error | undefined): void
  /**
   * Make the next local goal mutation throw, as a stale reference does.
   *
   * The stock methods are synchronous and `dsh-tool-goal` depends on that: it
   * learns about `GOAL_STALE_REVISION` by catching the throw. This is the hook a
   * test uses to prove the adapter did not turn it into a rejection.
   */
  setLocalGoalFailure(error: Error | undefined): void
  /** Whether the fake host advertises the forwarding capabilities. */
  setForwardingEnabled(enabled: boolean): void
  /**
   * Answer the next fork with a child the fake catalog does not list.
   *
   * Models the host forking into a Session this side cannot then mirror (a
   * workspace the mirror hides, a catalog read that races the attach). The
   * caller must be told the branch exists rather than handed an id no local
   * Agent answers for.
   */
  setForkChildUnlisted(unlisted: boolean): void
  /** Take the owning host offline, as a dropped tunnel does. */
  setHostPhase(phase: 'connected' | 'disconnected'): void
  /** Make the next forwarded subagent prompt fail with this error. */
  setSubagentPromptFailure(error: Error | undefined): void
  setSubagentInterruptFailure(error: Error | undefined): void
  setFailSelectModel(error: Error | undefined): void
  setSelectModelAnswer(answer: ((selection: { provider: string; model: string; reasoningEffort?: string }) => { selected: { provider: string; model: string; reasoningEffort?: string } }) | undefined): void
  setSubagentSelectionFailure(error: Error | undefined): void
  setSubagentSelectionAnswer(answer: ((request: Record<string, unknown>) => unknown) | undefined): void
  gateSubagentSelection(gate: Promise<void> | undefined): void
  setMessageFeedbackFailure(error: Error | undefined): void
  setSessionFeedbackFailure(error: Error | undefined): void
  setMessageFeedbackAnswer(answer: unknown): void
  setSessionFeedbackAnswer(answer: unknown): void
  /** Register local attachment bytes under the object a prompt part carries. */
  setLocalAttachment(ref: unknown, value: { data: Uint8Array; mediaType?: string; name?: string }): void
  /** Hand one event to the mirror's live follower for the parent Session. */
  pushEvent(event: Omit<RemoteSessionEvent, 'time'>): void
  /** Run exactly one poll so the pushed event is projected. */
  poll(): Promise<void>
  /**
   * Make the next forwarded fork fail the way the host refuses one.
   *
   * The double throws the shape the host client's `#remoteFailure` produces: a
   * `LocalError` whose `details.remoteCode` names the wire code and whose `cause`
   * is the host's own sentence. That is what `forwardFork` actually catches in
   * production, so the test exercises the reader that matters.
   */
  setForkFailure(failure: { code: string; message: string } | undefined): void
  /** The local Session the mirror created for the parent. */
  localSession(): {
    snapshotEvents(): Array<{ seq: number; type: string; data: unknown }>
    /** Append one local-only event, which the remote never receives. */
    append(type: string, data: unknown): number
  }
  /**
   * The registered Agent façades of the parent and child mirrors, plus the
   * generic Session-controller recorders. A materialized mirror's prompt and
   * cancel must use dedicated subagent routes, never these generic methods.
   */
  façade(): {
    readonly parentAgent: {
      send(message: unknown, target?: unknown, wakeup?: boolean): void
      steer(message: unknown): void
      cancel(): void
      model: { current(): unknown; select(selection: unknown): void }
    }
    readonly childAgent: {
      send(message: unknown, target?: unknown, wakeup?: boolean): void
      steer(message: unknown): void
      cancel(): void
      model: { current(): unknown; select(selection: unknown): void }
    }
    readonly genericCancelCalls: readonly string[]
    readonly genericPromptCalls: readonly string[]
    readonly genericSelectCalls: readonly string[]
  }
  /** The raw harness: for staged attachment bytes, live events and recorded prompts. */
  readonly hostCalls: ReturnType<typeof harness>
  teardown(): Promise<void>
  readonly services: {
    readonly goals: FakeGoalService
    readonly teams: { calls: Array<{ enabled: boolean }>; setEnabled(agent: unknown, enabled: boolean, signal?: AbortSignal): Promise<void> }
    readonly jobs: {
      listCalls: number
      followCalls: number
      killCalls: number
      list(request: { sessionId: string }, signal: AbortSignal): AsyncIterable<unknown>
      follow(request: { sessionId?: string; jobId: string; from?: number }, signal: AbortSignal): AsyncIterable<unknown>
      kill(request: { sessionId: string; jobId: string }): unknown
    }
    readonly subagents: {
      calls: string[]
      prompt(request: {
        readonly childSessionId: string
        readonly requestId?: string
        readonly delivery?: 'queue' | 'steer'
        readonly content?: readonly { readonly type: string; readonly [key: string]: unknown }[]
        readonly clientTimeZone?: string
      }): unknown
      interruptByUser(childSessionId: string): unknown
      startActivation(spec: { parent?: { session?: { id?: string } } }): Promise<unknown>
      selectModelByUser?(request: {
        readonly childSessionId: string
        readonly provider: string
        readonly model: string
        readonly reasoningEffort?: string
      }, signal?: AbortSignal): unknown
    }
    readonly feedback: {
      calls: string[]
      put(request: { sessionId: string }): unknown
      delete(request: { sessionId: string }): unknown
    }
    readonly sessionFeedback: {
      calls: string[]
      record(request: { sessionId: string; text?: string }): unknown
    }
    readonly toolResults: {
      calls: number
      watch(request: { sessionId: string }, signal: AbortSignal): AsyncIterable<unknown>
    }
    readonly sessionController: {
      calls: string[]
      readonly genericSelectCalls: string[]
      selectModel(request: { sessionId: string; provider: string; model: string; reasoningEffort?: string }): unknown
      fork(request: { sessionId: string; atSeq?: number; allowMigration?: boolean }): unknown
    }
    readonly pins: {
      pinnedSessionIds: string[]
      pinSession(request: { sessionId: string }): Promise<{ pinnedSessionIds: string[] }>
      unpinSession(request: { sessionId: string }): Promise<{ pinnedSessionIds: string[] }>
    }
  }
  readonly restorers: Array<() => void>
}

/**
 * Compose the fixture.
 * @param options - forwarding capabilities, and the local-file seam an `@`
 *   reference resolves against.
 * @returns the mirrored Session, the doubles it reaches, and every restorer.
 */
export async function mirroredNamespaceFixture(
  options: {
    forwarding?: boolean
    localFiles?: import('../../src/mirror/service.ts').MirrorLocalFiles
    platform?: NodeJS.Platform
  } = {},
): Promise<MirroredNamespaceFixture> {
  const f = harness(undefined, options.localFiles, options.platform)
  // The child is part of the fixture because subagent control is addressed by a
  // child Session id, and the refusal has to recognise a *mirrored* child rather
  // than any child at all.
  //
  // The list is held here rather than read back from the harness because a fork
  // appends to it: the fake host has to publish the child it just cut, the way
  // the real one has already attached it to the source's workspace before it
  // answers.
  let remote = [parent, child]
  f.setRemote(remote)
  f.setSnapshot('session-parent', parentSnapshot(['child-1']))
  f.setSnapshot('child-1', descriptorSnapshot())
  f.setCapabilities([
    'health', 'host.info', 'session.list', 'session.snapshot', 'session.follow',
    'session.prompt', 'session.cancel', 'llm.catalog',
    'session.file-attachment', 'attachment.read', 'subagent.files', 'subagent.images',
    'approval.follow', 'approval.answer', 'question.follow', 'question.answer',
    ...options.forwarding === false
      ? []
      : ['session.goals', 'session.goal-read', 'session.jobs', 'session.job-kill', 'session.team', 'session.fork',
          'subagent.prompt', 'subagent.prompt-files', 'subagent.interrupt', 'subagent.receipt-lifecycle', 'subagent.model-selection', 'session.message-feedback', 'session.feedback'],
  ])
  await f.service.sync()

  const record = Object.values((await f.state()).sessions)
    .find(entry => entry.remoteSessionId === 'session-parent')
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const localSessionId = record.localSessionId
  const childRecord = Object.values((await f.state()).sessions)
    .find(entry => entry.remoteSessionId === 'child-1')
  assert.ok(childRecord !== undefined, 'the fixture must mirror the subagent child')
  const childSessionId: string = childRecord.localSessionId
  /** Highest seq pushed through the live follower; `poll` waits for it to land. */
  let highestPushedSeq = 0

  const goalCalls: GoalCall[] = []
  // The fake's stock methods are synchronous on purpose: `@deepseek-ai/dsh-goal`
  // declares all of them that way (including the `remoteExportCreate` wire twin),
  // and the adapter's whole contract rests on that shape being preserved.
  const checkLocalGoal = (): void => {
    if (localGoalFailure !== undefined) throw localGoalFailure
  }
  const goals: FakeGoalService = {
    calls: goalCalls,
    create: (_agent, request) => { checkLocalGoal(); goalCalls.push({ op: 'create', request: { op: 'create', ...request } }); return LOCAL_GOAL },
    remoteExportCreate: (_agent, request) => {
      checkLocalGoal()
      goalCalls.push({ op: 'remoteExportCreate', request: { op: 'create', ...request } })
      return { ref: { id: LOCAL_GOAL.id, revision: LOCAL_GOAL.revision } }
    },
    get: () => LOCAL_GOAL,
    edit: (_agent, _ref, request) => { checkLocalGoal(); goalCalls.push({ op: 'edit', request: { op: 'edit', ...request } }); return LOCAL_GOAL },
    pause: (_agent, _ref) => { checkLocalGoal(); goalCalls.push({ op: 'pause', request: { op: 'pause' } }); return LOCAL_GOAL },
    resume: (_agent, _ref) => { checkLocalGoal(); goalCalls.push({ op: 'resume', request: { op: 'resume' } }); return LOCAL_GOAL },
    complete: (_agent, _ref) => { checkLocalGoal(); goalCalls.push({ op: 'complete', request: { op: 'complete' } }); return LOCAL_GOAL },
    clear: (_agent, _ref) => { checkLocalGoal(); goalCalls.push({ op: 'clear', request: { op: 'clear' } }); return { id: LOCAL_GOAL.id, revision: 2 } },
    block: (_agent, _ref, _reason) => { checkLocalGoal(); goalCalls.push({ op: 'block', request: { op: 'block' } }); return LOCAL_GOAL },
  }

  const teamCalls: Array<{ enabled: boolean }> = []
  const teams = {
    calls: teamCalls,
    async setEnabled(_agent: unknown, enabled: boolean, _signal?: AbortSignal): Promise<void> { teamCalls.push({ enabled }) },
  }

  const jobCalls = { list: 0, follow: 0, kill: 0 }
  let roster: readonly RemoteJobListFrame[] = []
  let output: readonly RemoteJobFollowFrame[] = []
  const jobs = {
    get listCalls() { return jobCalls.list },
    get followCalls() { return jobCalls.follow },
    get killCalls() { return jobCalls.kill },
    list: (_request: { sessionId: string }, _signal: AbortSignal) => {
      jobCalls.list += 1
      return (async function * localRoster() {
        yield { type: 'rows', jobs: [{ ...REMOTE_JOB_VIEW, id: 'bash-local' }] } as unknown
      })()
    },
    follow: (_request: { sessionId?: string; jobId: string; from?: number }, _signal: AbortSignal) => {
      jobCalls.follow += 1
      return (async function * localOutput() {
        yield { type: 'status', job: { ...REMOTE_JOB_VIEW, id: 'bash-local', status: 'completed' } } as unknown
      })()
    },
    kill: (request: { sessionId: string; jobId: string }) => {
      jobCalls.kill += 1
      return { outcome: 'requested', jobId: request.jobId }
    },
  }

  const subagentCalls: string[] = []
  const subagents = {
    calls: subagentCalls,
    // The stock method is `async selectModelByUser(request, signal)`: two declared
    // parameters and a promise, which is what the contract guard compares.
    selectModelByUser: async (request: { childSessionId: string }, _signal?: AbortSignal) => {
      subagentCalls.push('selectModelByUser')
      return { selected: request }
    },
    prompt: async (request: { childSessionId: string; requestId?: string; delivery?: 'queue' | 'steer'; content?: readonly unknown[]; clientTimeZone?: string }, _signal?: AbortSignal) => {
      subagentCalls.push('prompt')
      return { accepted: true, child: request.childSessionId }
    },
    interruptByUser: (childSessionId: string) => { subagentCalls.push('interrupt'); return { accepted: true, child: childSessionId } },
    startActivation: async (spec: { parent?: { session?: { id?: string } } }) => {
      subagentCalls.push(`start:${spec.parent?.session?.id}`)
      return {
        childId: 'local-subagent-child',
        name: 'agent-local',
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  }

  const feedbackCalls: string[] = []
  const feedback = {
    calls: feedbackCalls,
    put: (request: { sessionId: string }) => { feedbackCalls.push('put'); return { ok: true, session: request.sessionId } },
    delete: (request: { sessionId: string }) => { feedbackCalls.push('delete'); return { ok: true, session: request.sessionId } },
  }

  // The Session-level feedback surface (`/feedback`, the header dialog) is
  // Session-addressed rather than Agent-addressed, so it has its own recorder.
  const sessionFeedbackCalls: string[] = []
  const sessionFeedback = {
    calls: sessionFeedbackCalls,
    record: (_request: { sessionId: string }) => {
      sessionFeedbackCalls.push('record')
      return { ok: true, value: { recorded: true } }
    },
  }

  const toolResultCalls = { count: 0 }
  const toolResults = {
    get calls() { return toolResultCalls.count },
    watch: (_request: { sessionId: string }, _signal: AbortSignal) => {
      toolResultCalls.count += 1
      return (async function * local() { yield { available: false } })()
    },
  }

  const forkCalls: string[] = []
  const genericCancelCalls: string[] = []
  const genericPromptCalls: string[] = []
  const genericSelectCalls: string[] = []
  const sessionController = {
    calls: forkCalls,
    genericCancelCalls,
    genericPromptCalls,
    genericSelectCalls,
    // The rc.5 controller refuses a subagent-owned Session on generic routes;
    // recording a call is enough to prove the façade never reaches them.
    cancel: (request: { sessionId: string }) => { genericCancelCalls.push(request.sessionId); return { accepted: true } },
    // Synchronous with one parameter, the stock `SessionController.selectModel`
    // shape `installMirroredModelSelection` checks before replacing it.
    selectModel(request: { sessionId: string }) { genericSelectCalls.push(request.sessionId); return { accepted: true } },
    // `async` with one parameter, which is the stock `SessionController.fork` shape:
    // `installMirroredSessionFork` compares the live method against the pinned shape
    // before installing, so a synchronous double would leave the forwarder out and
    // every fork case would assert against this fake instead.
    fork: async (request: { sessionId: string; atSeq?: number; allowMigration?: boolean }) => {
      forkCalls.push('fork')
      return { sessionId: `${request.sessionId}-fork` }
    },
  }

  const pinned: string[] = []
  const pinnedSessions = {
    pinnedSessionIds: pinned,
    async pinSession(request: { sessionId: string }) {
      pinned.unshift(request.sessionId)
      return { pinnedSessionIds: [...pinned] }
    },
    async unpinSession(request: { sessionId: string }) {
      const at = pinned.indexOf(request.sessionId)
      if (at >= 0) pinned.splice(at, 1)
      return { pinnedSessionIds: [...pinned] }
    },
  }

  f.ctx.provide('goals', goals as never)
  f.ctx.provide('agentTeams', teams as never)
  f.ctx.provide('jobController', jobs as never)
  f.ctx.provide('subagents', subagents as never)
  f.ctx.provide('messageFeedback', feedback as never)
  f.ctx.provide('sessionFeedback', sessionFeedback as never)
  f.ctx.provide('sessionToolResults', toolResults as never)
  f.ctx.provide('sessionController', sessionController as never)
  f.ctx.provide('workspaceController', pinnedSessions as never)

  const calls: HostCalls = {
    goals: [], team: [], jobs: [], jobOutput: [], jobKills: [], forks: [],
    subagentPrompts: [], subagentInterrupts: [],
    messageFeedbackPuts: [], messageFeedbackDeletes: [], sessionFeedbackRecords: [],
  }
  let goalFailure: Error | undefined
  let jobKillFailure: Error | undefined
  let localGoalFailure: Error | undefined
  let forkChildUnlisted = false
  let forkFailure: { code: string; message: string } | undefined
  let forkSeq = 0
  let subagentPromptFailure: Error | undefined
  let failSelectModel: Error | undefined
  let selectModelAnswer: ((selection: { provider: string; model: string; reasoningEffort?: string }) => { selected: { provider: string; model: string; reasoningEffort?: string } }) | undefined
  let subagentInterruptFailure: Error | undefined
  let subagentSelectionFailure: Error | undefined
  let subagentSelectionAnswer: ((request: Record<string, unknown>) => unknown) | undefined
  let subagentSelectionGate: Promise<void> | undefined
  const subagentSelections: MirroredNamespaceFixture['subagentSelections'] = []
  let messageFeedbackFailure: Error | undefined
  let sessionFeedbackFailure: Error | undefined
  let messageFeedbackAnswer: unknown
  let sessionFeedbackAnswer: unknown
  const baseSelectModel = f.hosts.selectModel.bind(f.hosts)
  Object.assign(f.hosts as unknown as object, {
    async selectModel(
      hostId: string,
      sessionId: string,
      selection: { provider: string; model: string; reasoningEffort?: string },
    ): Promise<{ selected: { provider: string; model: string; reasoningEffort?: string } }> {
      // Reuse the base double's recording and failure hook, then layer this
      // fixture's configurable normalized receipt on top.
      if (failSelectModel !== undefined) throw failSelectModel
      const base = await baseSelectModel(hostId, sessionId, selection)
      return selectModelAnswer?.(selection) ?? base
    },
    /**
     * Cut a child the way the owning host does, then publish it.
     *
     * The order matters and is the real one: `sessionController.fork` returns
     * after the child is attached to the source's workspace, so a catalog read
     * taken next already lists it. Registering it *after* answering would make
     * the mirror's own lookup race and could not be distinguished from a host
     * that forked into nowhere.
     */
    async forkSession(
      hostId: string,
      sessionId: string,
      request: { readonly atSeq?: number; readonly allowMigration?: boolean },
    ) {
      calls.forks.push({
        hostId,
        sessionId,
        ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
        ...request.allowMigration === undefined ? {} : { allowMigration: request.allowMigration },
      })
      if (forkFailure !== undefined) {
        throw new LocalError(
          'agent/error',
          `remote agent: ${forkFailure.message}`,
          {
            details: { remoteCode: forkFailure.code },
            retryable: false,
            ui: { key: 'error.agentError' },
            cause: new Error(forkFailure.message),
          },
        )
      }
      forkSeq += 1
      const childId = `session-forked-${forkSeq}`
      if (forkChildUnlisted) return { sessionId: childId }
      remote = [...remote, {
        sessionId: childId,
        workspaceId: 'remote-workspace',
        cwd: '/srv/project',
        createdAt: new Date().toISOString(),
        live: true,
        eventCount: 4,
      }]
      f.setRemote(remote)
      // The child's log is the source prefix plus DSH's fork closers. One turn is
      // enough: the mirror's job here is to bind the id, not to re-verify the cut.
      f.setSnapshot(childId, {
        cursor: 4,
        live: true,
        truncated: false,
        events: [
          { seq: 0, time: REMOTE_EVENT_TIME, type: 'turn/start', data: { turn: 1 } },
          { seq: 1, time: REMOTE_EVENT_TIME, type: 'user/message', data: { id: 'm1', role: 'user', content: [], source: { kind: 'user' } } },
          { seq: 2, time: REMOTE_EVENT_TIME, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
          { seq: 3, time: REMOTE_EVENT_TIME, type: 'session/end-seed', data: { inherited: true } },
        ],
      })
      return { sessionId: childId }
    },
    async goalOperation(hostId: string, sessionId: string, request: RemoteGoalRequest): Promise<RemoteGoalResult> {
      calls.goals.push({ hostId, sessionId, request })
      if (goalFailure !== undefined) throw goalFailure
      return request.op === 'clear'
        ? { op: 'clear', cleared: { id: REMOTE_GOAL.id, revision: 2 } }
        : { op: request.op, view: REMOTE_GOAL }
    },
    async setTeamMode(hostId: string, sessionId: string, enabled: boolean) {
      calls.team.push({ hostId, sessionId, enabled })
      return { enabled }
    },
    async *followJobs(hostId: string, sessionId: string, _signal: AbortSignal) {
      calls.jobs.push({ hostId, sessionId })
      for (const frame of roster) yield frame
      // A roster stream never ends on its own; ending here keeps a test from
      // hanging while still proving which frames arrived.
    },
    async *followJobOutput(
      hostId: string,
      sessionId: string,
      jobId: string,
      from: number | undefined,
      _signal: AbortSignal,
    ) {
      calls.jobOutput.push({ hostId, sessionId, jobId, ...from === undefined ? {} : { from } })
      for (const frame of output) yield frame
    },
    /**
     * One job kill forwarded to the fake host.
     *
     * Recorded rather than answered as a no-op so a case can prove the adapter
     * *asked*: the local half of this feature is entirely about not signalling an
     * id this process does not own.
     */
    async killJob(hostId: string, sessionId: string, jobId: string) {
      calls.jobKills.push({ hostId, sessionId, jobId })
      if (jobKillFailure !== undefined) throw jobKillFailure
    },
    /** One continuation prompt forwarded to the fake child. */
    async promptRemoteSubagent(
      hostId: string,
      sessionId: string,
      childId: string,
      request: { requestId: string; delivery: 'queue' | 'steer'; content: readonly unknown[]; clientTimeZone?: string },
    ) {
      calls.subagentPrompts.push({ hostId, sessionId, childId, request })
      if (subagentPromptFailure !== undefined) throw subagentPromptFailure
      return { messageId: `child-message-${String(calls.subagentPrompts.length)}` }
    },
    async selectRemoteSubagentModel(hostId: string, sessionId: string, childId: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<{ selected: { provider: string; model: string; reasoningEffort?: string } }> {
      subagentSelections.push({ hostId, sessionId, childId, request, ...signal === undefined ? {} : { signal } })
      if (subagentSelectionGate !== undefined) await subagentSelectionGate
      if (subagentSelectionFailure !== undefined) throw subagentSelectionFailure
      const answer = subagentSelectionAnswer?.(request)
      if (answer !== undefined) return answer as { selected: { provider: string; model: string } }
      return { selected: request as { provider: string; model: string; reasoningEffort?: string } }
    },
    async interruptRemoteSubagent(hostId: string, sessionId: string, childId: string) {
      calls.subagentInterrupts.push({ hostId, sessionId, childId })
      if (subagentInterruptFailure !== undefined) throw subagentInterruptFailure
      return { accepted: true }
    },
    async putMessageFeedback(hostId: string, sessionId: string, request: Record<string, unknown>) {
      calls.messageFeedbackPuts.push({ hostId, sessionId, request })
      if (messageFeedbackFailure !== undefined) throw messageFeedbackFailure
      if (messageFeedbackAnswer !== undefined) return messageFeedbackAnswer
      return {
        ok: true,
        value: {
          messageId: String(request.messageId),
          rating: request.rating,
          version: 'forwarded-version',
          createdAt: 1,
          updatedAt: 2,
        },
      }
    },
    async deleteMessageFeedback(hostId: string, sessionId: string, request: Record<string, unknown>) {
      calls.messageFeedbackDeletes.push({ hostId, sessionId, request })
      if (messageFeedbackFailure !== undefined) throw messageFeedbackFailure
      if (messageFeedbackAnswer !== undefined) return messageFeedbackAnswer
      return { ok: true, value: { absent: true } }
    },
    async recordSessionFeedback(hostId: string, sessionId: string, request: Record<string, unknown>) {
      calls.sessionFeedbackRecords.push({ hostId, sessionId, request })
      if (sessionFeedbackFailure !== undefined) throw sessionFeedbackFailure
      if (sessionFeedbackAnswer !== undefined) return sessionFeedbackAnswer
      return { ok: true, value: { recorded: true } }
    },
  })

  const restorers = [
    installMirroredGoals(f.ctx, f.service),
    installMirroredTeamMode(f.ctx, f.service),
    installMirroredJobs(f.ctx, f.service),
    installMirroredSubagentControl(f.ctx, f.service),
    installMirroredModelSelection(f.ctx, f.service),
    installMirroredMessageFeedback(f.ctx, f.service),
    installMirroredSessionFeedback(f.ctx, f.service),
    installMirroredToolResultStream(f.ctx, f.service),
    installMirroredSessionFork(f.ctx, f.service),
  ]

  return {
    ctx: f.ctx,
    mirrors: f.service,
    localSessionId,
    childSessionId,
    goals,
    calls,
    subagentSelections,
    services: {
      goals,
      teams,
      jobs,
      subagents,
      feedback,
      sessionFeedback,
      toolResults,
      sessionController,
      pins: pinnedSessions,
    },
    restorers,
    setJobRoster(frames) { roster = frames },
    setJobKillFailure(error) { jobKillFailure = error },
    setJobOutput(frames) { output = frames },
    setGoalFailure(error) { goalFailure = error },
    setLocalGoalFailure(error) { localGoalFailure = error },
    setForkChildUnlisted(unlisted) { forkChildUnlisted = unlisted },
    setForkFailure(failure) { forkFailure = failure },
    setSubagentPromptFailure(error: Error | undefined) { subagentPromptFailure = error },
    setSubagentInterruptFailure(error: Error | undefined) { subagentInterruptFailure = error },
    setSubagentSelectionFailure(error: Error | undefined) { subagentSelectionFailure = error },
    setSubagentSelectionAnswer(answer: ((request: Record<string, unknown>) => unknown) | undefined) { subagentSelectionAnswer = answer },
    gateSubagentSelection(gate: Promise<void> | undefined) { subagentSelectionGate = gate },
    setFailSelectModel(error: Error | undefined) { failSelectModel = error },
    setSelectModelAnswer(answer: ((selection: { provider: string; model: string; reasoningEffort?: string }) => { selected: { provider: string; model: string; reasoningEffort?: string } }) | undefined) { selectModelAnswer = answer },
    setMessageFeedbackFailure(error: Error | undefined) { messageFeedbackFailure = error },
    setSessionFeedbackFailure(error: Error | undefined) { sessionFeedbackFailure = error },
    setMessageFeedbackAnswer(answer: unknown) { messageFeedbackAnswer = answer },
    setSessionFeedbackAnswer(answer: unknown) { sessionFeedbackAnswer = answer },
    setLocalAttachment(ref: unknown, value: { data: Uint8Array; mediaType?: string; name?: string }) {
      f.setLocalAttachment(ref, value)
    },
    setHostPhase(phase) { f.setHostPhase(phase) },
    pushEvent(event) {
      highestPushedSeq = Math.max(highestPushedSeq, event.seq)
      f.pushEvent('session-parent', event)
    },
    async poll() {
      await f.poll('session-parent')
      // Pushed events arrive through the live follower, not the snapshot. The
      // early-exit replay path returns sooner than it used to, so wait until the
      // follower has actually advanced past everything this case pushed.
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        const record = f.service.mirrorRecords()
          .find(candidate => candidate.remoteSessionId === 'session-parent')
        if ((record?.lastSeq ?? 0) > highestPushedSeq) return
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    },
    localSession() {
      const session = f.sessions.get(localSessionId)
      assert.ok(session !== undefined, 'the mirror must have created a local Session')
      return session
    },
    setForwardingEnabled(enabled) {
      f.setCapabilities([
        'health', 'host.info', 'session.list', 'session.snapshot', 'session.follow',
        'session.prompt', 'session.cancel', 'llm.catalog',
        'session.file-attachment', 'attachment.read', 'subagent.files', 'subagent.images',
        ...enabled
          ? ['session.goals', 'session.goal-read', 'session.jobs', 'session.job-kill', 'session.team', 'session.fork',
            'subagent.prompt', 'subagent.prompt-files', 'subagent.interrupt', 'subagent.receipt-lifecycle', 'subagent.model-selection', 'session.message-feedback', 'session.feedback']
          : [],
      ])
    },
    /** Façade calls on a materialized mirror: dedicated routes only. */
    façade() {
      const agents = f.liveAgents
      const parentAgent = agents.get(localSessionId)
      const childAgent = agents.get(childSessionId)
      assert.ok(parentAgent !== undefined, 'parent façade must be registered')
      assert.ok(childAgent !== undefined, 'child façade must be registered')
      return { parentAgent, childAgent, genericCancelCalls, genericPromptCalls, genericSelectCalls }
    },
    /** The raw harness: for staged attachment bytes, live events, and prompts. */
    hostCalls: f,
    async teardown() {
      for (const restore of restorers) restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    },
  }
}

/** One job projection the fake roster and output streams report. */
export const REMOTE_JOB_VIEW = {
  id: 'bash-remote',
  kind: 'bash',
  label: 'pnpm build',
  status: 'running' as const,
  startedAt: 1,
  output: { total: 0, earliest: 0 },
}
