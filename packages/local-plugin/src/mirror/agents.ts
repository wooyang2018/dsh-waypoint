/**
 * The two Agent façades a mirrored Session is registered with.
 *
 * `RemoteMirrorAgent` wraps a mounted mirror: every method forwards to the
 * remote through `RemoteMirrorService`, and `model` reports no local route
 * because the Session executes on the host. `LazyRemoteMirrorAgent` stands in
 * for a blank local draft until its first prompt creates the remote Session,
 * then delegates to the materialized Agent above.
 *
 * Both call the service's public methods only. The back-reference is an
 * `import type`, so it is erased at runtime and the dependency stays one way:
 * `service.ts` imports these classes, and this module names the service as a
 * type.
 *
 * @module dsh-waypoint/mirror/agents
 */

import type { Context } from '@deepseek-ai/cordis'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createMirrorInbox } from './inbox.ts'
import type { RemoteMirrorService } from './service.ts'
import type { MirrorAgent, MirrorInbox, MirrorModelSelection, MirrorRuntime, PendingBlankSession } from './types.ts'

/**
 * The context a mirror façade's scope is minted from.
 *
 * DSH's native Agents are minted by AgentLoop from its own service context
 * (`createScope(loopCtx, this)`), which carries the dependency API every
 * built-in `agent/created` listener expects on `agent.ctx` (tools,
 * systemPrompt, llm, sessionProjections, sessionData, agents, sessions).
 * Minting the façade from this plugin's context instead inherited only this
 * plugin's inject list, so a listener reading `agent.ctx.tools` threw
 * `cannot get property "tools" without inject` and vetoed new Sessions.
 * Follow the AgentLoop context so the façade tracks DSH's agent runtime
 * instead of a hand-maintained service list.
 *
 * @param ctx - the plugin context that owns the mirror service.
 * @returns the AgentLoop service context when available, otherwise `ctx`.
 */
export function agentScopeContext(ctx: Context): Context {
  const agentLoop = ctx.get('agentLoop' as never) as { runtime?: { ctx?: Context } } | undefined
  return agentLoop?.runtime?.ctx ?? ctx
}

/** One custom Agent façade backed by the remote agent's session. */
export class RemoteMirrorAgent implements MirrorAgent {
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
    this.scope = createScope(agentScopeContext(ctx), this)
    this.ctx = this.scope.ctx
    this.options = options
    this.inbox = createMirrorInbox(
      () => mirror.pendingQueues(runtime),
      () => mirror.queuedInput(runtime.session),
    )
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
    /**
     * Hand the choice to the service, which forwards it to the host that owns it.
     *
     * Nothing is appended here. A local `model/selection` would make this log a
     * second writer of a fact the host records itself, and a prompt reading it on
     * its way out would re-impose it on every later send. A refusal is reported
     * rather than thrown: `AgentModel.select` is synchronous in DSH's contract, so
     * there is no caller left to hand a failure to.
     */
    select: (selection: MirrorModelSelection): void => {
      void this.#mirror.installSelection(this.id, selection).catch(error => {
        this.#mirror.reportSelectionFailure(this.#runtime, error)
      })
    },
  }

  get status(): 'idle' | 'running' {
    return this.#runtime.running ? 'running' : 'idle'
  }

  /**
   * Cancel the remote turn.
   *
   * The queue is deliberately left alone: the remote's own cancel preserves it
   * (`keepInbox`), so the messages the user typed are still waiting where they will
   * actually run. Clearing here deleted the only visible copy of input nobody had
   * sent yet.
   */
  cancel(): void {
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

  /**
   * Queue one message for the remote.
   *
   * A running turn does not make this a local append: the remote Agent owns the
   * queue, and its own `followup` is what puts the message there. Writing a splice
   * here instead is what left the dock showing input the remote had never received.
   */
  followup(message: unknown): void {
    this.#mirror.prompt(this.#runtime, message, 'queue')
  }

  steer(message: unknown): void {
    this.#mirror.prompt(this.#runtime, message, 'steer')
  }

  /**
   * rc.1 `Agent.wake()`: consume already-pending inbox work without inserting a
   * message. The pending inbox belongs to the owning host, so hand the wake to
   * that host instead of starting any local work.
   */
  wake(): void {
    this.#mirror.resumeQueued(this.#runtime)
  }

  inject(): void {
    // Remote context injection is not part of the mirror protocol yet.
  }

}

/** A blank local Agent that creates its remote Session on the first prompt. */
export class LazyRemoteMirrorAgent implements MirrorAgent {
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

  /**
   * Bind the delegate materialized by a remote-first rename, before any prompt.
   * Both fields are updated: the pending draft already existed when the rename
   * started, and a prompt arriving during that await must not start creation.
   */
  attachDelegate(delegate: RemoteMirrorAgent): void {
    this.#pending.delegate = delegate
    this.#delegate = delegate
  }

  constructor(mirror: RemoteMirrorService, pending: PendingBlankSession, ctx: Context, options: MirrorModelSelection) {
    this.#mirror = mirror
    this.#pending = pending
    this.id = pending.session.id
    this.session = pending.session
    this.options = options
    this.scope = createScope(agentScopeContext(ctx), this)
    this.ctx = this.scope.ctx
    // A draft has no remote Session, so there is no pending answer to prefer: the
    // projection is the only reader, and it is empty until the first prompt lands.
    this.inbox = createMirrorInbox(() => undefined, () => mirror.queuedInput(pending.session))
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
    /**
     * Record the pick on the draft record, which is where materialization reads it.
     *
     * Nothing is appended to this Session's log. Materialization reuses that log as
     * the mirror's transcript, so a local `model/selection` would replay into it as
     * a fact the host never recorded — and `#transcriptBeyondRecord` would then
     * read it as remote content past the record, raising the replay floor past
     * events nobody has seen. The pick is handed to the host before the first
     * prompt instead (`#applyDraftSelection`), which is the only place it can be a
     * remote fact.
     *
     * An unchanged pick writes nothing: `selectionForBlank` answers with the
     * default until the user chooses, and a redundant record would make the
     * service forward a model the host was already on.
     */
    select: (selection: MirrorModelSelection): void => {
      const previous = this.#mirror.selectionForBlank(this.session)
      if (previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return
      this.#mirror.selectForBlank(String(this.id), selection)
    },
  }

  get status(): 'idle' | 'running' {
    return this.#delegate?.status ?? 'idle'
  }

  cancel(): void {
    // A draft has no remote turn to cancel and no local queue to clear: the
    // queued messages belong to the remote as soon as the first prompt lands.
    this.#delegate?.cancel()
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
   * rc.1 `Agent.wake()`: a draft has no remote Session to wake; once a delegate
   * exists the wake is that delegate's to forward.
   */
  wake(): void {
    this.#delegate?.wake()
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
    if (this.#pending.delegate !== undefined) {
      this.#delegate = this.#pending.delegate
      return this.#delegate
    }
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
