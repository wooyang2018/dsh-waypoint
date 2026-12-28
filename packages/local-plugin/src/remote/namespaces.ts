/**
 * Host-side adapters for the Remote namespaces a mirrored Session can reach.
 *
 * Every service in this Host that is addressed by an `Agent` accepts the mirror's
 * façade: it is registered in the local `agents` registry, which is precisely why
 * the conversation renders. The service then reads and writes *this* machine's
 * state on behalf of a Session that runs somewhere else. `namespace-policy.ts`
 * holds the classification; this module is the enforcement.
 *
 * Three shapes of adapter appear here, and each is installed the same way every
 * other adapter in `remote/` is: read the live service through `ctx.get`, capture
 * the property descriptor, assign a replacement, and restore it on unload.
 *
 * - **Forward** — hand the operation to the host that owns the Session. A truthful
 *   answer requires a round trip, so the answer is a promise — but only on a path
 *   that can await it: DSH's gateway does `await Reflect.apply` on every Remote
 *   result, and the wire is the only caller that gets the forwarded promise. The
 *   in-process path stays on the stock method and the stock shape. That split is
 *   load-bearing, not stylistic: `dsh-tool-goal` reads the returned `GoalView`
 *   synchronously and relies on `GoalError` being thrown synchronously, so an
 *   `async` wrapper turns a reportable stale reference into a rejection nobody
 *   holds — which DSH's fail-loud bootstrap answers with `process.exit(1)`.
 * - **Refuse** — throw `LocalError('mirror/unsupported')` with a `ui` key, or, for
 *   a live-value stream, return an iterator that ends without a frame.
 * - **Leave alone** — no adapter is installed at all. Pin/unpin is a sidebar
 *   preference of this machine (`workspace/pinSession` is `local-view` in the
 *   policy table) and must never be forwarded; a test pins that.
 *
 * @module dsh-waypoint/remote/namespaces
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteAgentClient, RemoteFeedbackCategory } from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import type { ForwardingPort, PathAttributionPort, SessionLaunchPort, SessionRoutingPort } from '../mirror/contracts.ts'
import type { ForwardOutcome } from '../mirror/types.ts'
import { attributeRemotePath, mirroredPathWorld } from '../mirror/path-owner.ts'
import { replaceMethods } from './install.ts'
import { mirrorRefusal, remoteNamespaceInventory, unclassifiedNamespaces, uncoveredEndpoints } from './namespace-policy.ts'
import {
  checkPatchContract,
  checkReplacementShape,
  checkStockShape,
  DESKTOP_FILE_SIGNATURES,
  REQUIRED_DESKTOP_FILE_METHODS,
  SESSION_CONTROLLER_FORK_SIGNATURES,
  SESSION_CONTROLLER_MODEL_SIGNATURES,
  APPROVAL_POLICY_SIGNATURES,
  REQUIRED_APPROVAL_POLICY_METHODS,
  REQUIRED_PERMISSION_PRESET_METHODS,
  REQUIRED_SESSION_CONTROLLER_MODEL_METHODS,
  REQUIRED_USER_QUESTIONS_METHODS,
  USER_QUESTIONS_SIGNATURES,
  REQUIRED_AGENT_PRESET_METHODS,
  REQUIRED_AGENT_TEAM_METHODS,
  REQUIRED_GOAL_METHODS,
  REQUIRED_JOB_CONTROLLER_METHODS,
  REQUIRED_MESSAGE_FEEDBACK_METHODS,
  REQUIRED_SESSION_FEEDBACK_METHODS,
  REQUIRED_SESSION_FORK_METHODS,
  REQUIRED_SUBAGENT_METHODS,
  REQUIRED_TOOL_RESULT_METHODS,
  AGENT_PRESET_SIGNATURES,
  AGENT_TEAM_SIGNATURES,
  GOAL_SIGNATURES,
  JOB_CONTROLLER_SIGNATURES,
  MESSAGE_FEEDBACK_SIGNATURES,
  PERMISSION_PRESET_SIGNATURES,
  SESSION_FEEDBACK_SIGNATURES,
  SUBAGENT_SIGNATURES,
  TOOL_RESULT_SIGNATURES,
} from './patch-contract.ts'

/** One goal revision reference, as the service passes it around. */
interface GoalRefLike {
  readonly id: string
  readonly revision: number
}

/**
 * One goal service, as far as this adapter has to know it.
 *
 * `create` and its wire twin `remoteExportCreate` are both replaced: the local
 * `/goal` command calls the first, and the Remote endpoint `goals/create` resolves
 * the second, so naming only one would leave the other writing locally.
 */
interface GoalServiceLike {
  create(agent: unknown, request: { readonly objective: string; readonly maxGoalRounds?: number }): unknown
  remoteExportCreate(agent: unknown, request: { readonly objective: string; readonly maxGoalRounds?: number }): unknown
  edit(agent: unknown, ref: GoalRefLike, request: { readonly objective?: string; readonly maxGoalRounds?: number }): unknown
  pause(agent: unknown, ref: GoalRefLike): unknown
  resume(agent: unknown, ref: GoalRefLike): unknown
  complete(agent: unknown, ref: GoalRefLike): unknown
  clear(agent: unknown, ref: GoalRefLike): unknown
  block(agent: unknown, ref: GoalRefLike, reason: unknown): unknown
}

/** The Team service's one browser-reachable write. */
interface TeamServiceLike {
  setEnabled(agent: unknown, enabled: boolean, signal?: AbortSignal): Promise<void>
}

/** The Host's `job` Remote owner. */
interface JobControllerLike {
  list(request: { readonly sessionId: string }, signal: AbortSignal): AsyncIterable<unknown>
  follow(
    request: { readonly sessionId?: string; readonly jobId: string; readonly from?: number },
    signal: AbortSignal,
  ): AsyncIterable<unknown>
  kill(request: { readonly sessionId: string; readonly jobId: string }): unknown
}

/** The subagent runtime's two control writes. */
/**
 * The subagent runtime, as far as this plugin has to know it.
 *
 * `startActivation` is the one method that *creates* rather than controls: its
 * spec carries the live parent Agent and the caller's signal, which is exactly
 * what cannot cross a tunnel — so the header of the adopting adapter explains why
 * the parent is named by Session id instead.
 */
interface SubagentRuntimeLike {
  prompt(request: { readonly childSessionId: string }): unknown
  interruptByUser(childSessionId: string): unknown
  startActivation(spec: SubagentActivationSpecLike): Promise<SubagentActivationLike>
  /** Present on DSH releases that let a user choose a continuable child's model. */
  selectModelByUser?(request: SubagentSelectModelRequestLike, signal?: AbortSignal): unknown
}

/** One child-model choice, as DSH's user-authority call takes it. */
interface SubagentSelectModelRequestLike {
  readonly childSessionId: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** The serializable half of DSH's activation spec, plus the parent it names. */
interface SubagentActivationSpecLike {
  readonly provider: string
  readonly label: string
  readonly prompt: readonly {
    readonly type: string
    readonly text?: string
    /** The staged attachment a non-text block names, forwarded as bytes. */
    readonly attachment?: unknown
    readonly name?: string
  }[]
  readonly delivery: 'parent' | 'caller'
  readonly name?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly maxDepth?: number
  readonly outputSchema?: unknown
  /** The caller's local cancellation signal; its lifetime ends at this adapter. */
  readonly signal?: AbortSignal
  readonly parent: { readonly session: { readonly id: string } }
}

/** What DSH's activation hands its caller back. */
interface SubagentActivationLike {
  readonly childId: string
  readonly name: string
  readonly messageId?: string
  readonly result: Promise<unknown>
  dispose(): Promise<void>
}

/** The Session-log feedback service. */
interface MessageFeedbackServiceLike {
  put(request: { readonly sessionId: string }): unknown
  delete(request: { readonly sessionId: string }): unknown
}

/**
 * The Session-level feedback surface (`/feedback` and the header dialog).
 *
 * It is Session-addressed rather than Agent-addressed, so it is not part of the
 * façade classification that motivates the other adapters — but it appends to
 * the same log, and for a mirror that log is a local projection.
 */
interface SessionFeedbackServiceLike {
  record(request: {
    readonly sessionId: string
    readonly text?: string
    readonly category?: string
  }): unknown
}

/** The trajectory inspector's live tool-value stream. */
interface ToolResultServiceLike {
  watch(request: { readonly sessionId: string }, signal: AbortSignal): AsyncIterable<unknown>
}

/** The Session controller method this adapter hands to the owning host. */
interface SessionControllerLike {
  fork(request: {
    readonly sessionId: string
    readonly atSeq?: number
    readonly allowMigration?: boolean
  }): unknown
}

/** The Session id an `Agent` argument names, when it names one. */
function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * The candidate-carrying Remote face of rc5's `sessionReferenceResolver`.
 *
 * Structural, because this plugin must not import `@deepseek-ai/dsh-session-reference`:
 * a profile that does not compose the resolver simply never calls this adapter.
 * The Gateway resolves `sessionReferenceResolver/candidates` to the decorated
 * implementation `remoteExportCandidates` on the service instance, so that is
 * the property replaced here — patching `listCandidates` alone would leave the
 * browser's generated Remote on the stock local answer.
 */
interface SessionReferenceResolverLike {
  remoteExportCandidates(agent: unknown, query: string, signal: AbortSignal): Promise<readonly unknown[]>
}

/**
 * The host-registry slice used to forward `@` session reference candidates.
 *
 * Structural, like every other host port here: a composition may mount this
 * adapter before the host registry is ready, and a test double needs only these
 * two members. `agentFor` returns the connected client's
 * `sessionReferenceCandidates`; `supportsAgent` is optional so an older double
 * can still call the installer — when omitted, the capability gate is skipped
 * and the connected client answers for itself (the route is POST-only and
 * answers empty on an old agent).
 */
export interface SessionReferenceHostPort {
  /** Connected agent client for one host; throws when the host is not connected. */
  agentFor(hostId: string): Pick<RemoteAgentClient, 'sessionReferenceCandidates'>
  /** Whether the connected agent advertises `session.references`. */
  supportsAgent?(hostId: string, capability: 'session.references'): boolean
}

/**
 * Keep a mirrored Session's `@` session mentions away from this Host's shadows.
 *
 * rc5's `sessionReferenceResolver.candidates` lists every Session in *this*
 * Host's session index. On a mirror that index contains local shadow Sessions
 * with local `session-<uuid>` ids, and a candidate the user picks is encoded
 * into `@[label](dsh-session:<base64url(local id)>)` and travels as ordinary
 * prompt text to the remote. The remote pre-step then tries to read a source
 * Session id that exists only here and fails the turn, so the local candidate
 * is both useless and harmful. The namespace policy therefore keeps the
 * default `delegate` for ordinary local Sessions, and this instance adapter
 * overrides the candidate read only when `mirrorFor` says the addressed Agent
 * belongs to a mirror.
 *
 * For a mirror the answer comes from the owning host's resolver over
 * `POST /session-reference-candidates` (capability `session.references`),
 * addressed with the **remote** Session id. Remote candidates and their
 * canonical mentions name remote ids already, so nothing is translated here.
 * A draft mirror (no remote Session yet), a host without `session.references`,
 * or a failed remote read all answer an empty candidate list: the local shadow
 * candidates are never returned for a mirror, so no local id can enter a
 * mention.
 *
 * @param ctx - Host context owning the `sessionReferenceResolver` service.
 * @param mirrors - mirror registry, the authority on whether a Session is remote.
 * @param hosts - host registry slice providing the connected agent client; when
 *   absent, mirrors fall back to the empty candidate list.
 * @returns a restorer that puts the decorated method back; safe to call twice.
 */
export function installMirroredSessionReferences(
  ctx: Context,
  mirrors: Pick<SessionRoutingPort, 'mirrorFor'>,
  hosts?: SessionReferenceHostPort,
): () => void {
  const resolver = ctx.get('sessionReferenceResolver') as unknown as SessionReferenceResolverLike | undefined
  if (resolver === undefined || typeof resolver.remoteExportCandidates !== 'function') return () => {}
  const original = resolver.remoteExportCandidates.bind(resolver)
  return replaceMethods(resolver as unknown as object, {
    remoteExportCandidates: async (
      agent: unknown,
      query: string,
      signal: AbortSignal,
    ): Promise<readonly unknown[]> => {
      const sessionId = sessionIdOf(agent)
      // Without a Session id there is no ownership to test; the stock method
      // sees the same argument it would have without this adapter.
      if (sessionId === undefined) return await original(agent, query, signal)
      const mirror = mirrors.mirrorFor(sessionId)
      // An ordinary local Session keeps this Host's real candidates: its
      // session index and mentions are the correct ones.
      if (mirror === undefined) return await original(agent, query, signal)
      // Mirror: never expose local shadows. A draft has no remote Session yet,
      // and a host that does not advertise `session.references` cannot answer.
      if (hosts === undefined || mirror.remoteSessionId === '' || hosts.supportsAgent?.(mirror.hostId, 'session.references') === false) {
        return []
      }
      try {
        const answer = await hosts.agentFor(mirror.hostId).sessionReferenceCandidates(
          mirror.remoteSessionId,
          query,
          signal,
        )
        // Remote candidates already carry remote ids and canonical mentions;
        // forward them untouched, and never fall back to this Host's index.
        return answer.candidates
      } catch (error) {
        // A failed remote read (resolver unavailable, timeout, disconnected
        // host) is not the same fact as an empty remote index, but the menu
        // must never list this Host's shadow ids, so it folds to an empty list.
        try {
          ctx.logger.debug(
            'dsh-waypoint: remote session reference candidates unavailable on %s: %s',
            mirror.hostId,
            String(error),
          )
        } catch {
          // Logging must not turn the fallback into a throw.
        }
        return []
      }
    },
  })
}

/**
 * Install goal forwarding over the Host's goal service.
 *
 * Reads are untouched: `get` folds the replayed `goal/change`, so it already
 * answers the remote's goal. Only the mutations move, because only they append.
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry, which resolves the owning host.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredGoals(ctx: Context, mirrors: ForwardingPort): () => void {
  const goals = ctx.get('goals') as unknown as GoalServiceLike | undefined
  if (goals === undefined) return () => {}
  const report = checkPatchContract(goals, REQUIRED_GOAL_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: goal forwarding is inactive (%s); a mirrored Session writes goals locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }

  const original = {
    create: goals.create.bind(goals),
    edit: goals.edit.bind(goals),
    pause: goals.pause.bind(goals),
    resume: goals.resume.bind(goals),
    complete: goals.complete.bind(goals),
    clear: goals.clear.bind(goals),
    block: goals.block.bind(goals),
    // The wire twin of `create` is replaced below like every other mutation, so
    // its delegate has to be captured here first. Reading `goals.remoteExportCreate`
    // from inside the replacement would read the replacement: an Agent with no id
    // recurses synchronously into a stack overflow, and a local Agent that is not
    // a mirror recurses across an `await` into a microtask loop that never settles.
    remoteExportCreate: goals.remoteExportCreate.bind(goals),
  }

  /**
   * Forward one mutation for a Session this registry already called a mirror.
   *
   * There is deliberately no "not a mirror" fallback: `isMirrored` answered yes a
   * moment ago, so an `undefined` answer means the record disappeared in between
   * and the write has no owner. Delegating would hand it to this machine's service
   * — the local banner that never leaves, which this adapter exists to remove.
   */
  const forwardMirror = async (
    sessionId: string,
    request: Parameters<ForwardingPort['forwardGoal']>[1],
  ): Promise<unknown> => {
    const result = await mirrors.forwardGoal(sessionId, request)
    if (result === undefined) {
      // Not a refusal to report to a user: `isMirrored` answered yes a moment ago,
      // so this is a record that disappeared mid-call. `internal` rather than
      // `mirror/unsupported`, because the mirror does support the operation — it
      // simply stopped existing, and the caller can retry against whatever state it
      // now has.
      throw new LocalError(
        'internal',
        `Session ${sessionId} stopped being mirrored during goal ${request.op}; nothing was written`,
        { details: { sessionId, op: request.op } },
      )
    }
    return result.op === 'clear' ? result.cleared : result.view
  }

  /**
   * Make one forwarded write safe to ignore, without hiding it.
   *
   * Every stock goal caller reads the value synchronously — the tools wrap it in
   * `Promise.resolve(goalValue(goal))`, `/goal` renders it, the round driver drops
   * it — so a rejection on a promise they never hold has no handler at all, and
   * DSH's fail-loud bootstrap answers an unhandled rejection with
   * `process.exit(1)` for the whole Host. Attaching the handler here marks the
   * promise handled and returns the original one, so the Gateway (which awaits
   * every Remote result) still observes the rejection and reports it to the client
   * instead of the write reporting a success it never had.
   */
  const settle = (pending: Promise<unknown>, op: string, sessionId: string): Promise<unknown> => {
    void pending.catch((error: unknown) => {
      ctx.logger.warn(
        'dsh-waypoint: goal %s failed on mirrored Session %s: %s',
        op,
        sessionId,
        String(error),
      )
    })
    return pending
  }

  /** The Session this Agent names, when this Host mirrors it. */
  const mirroredSessionOf = (agent: unknown): string | undefined => {
    const sessionId = sessionIdOf(agent)
    return sessionId !== undefined && mirrors.isMirrored(sessionId) ? sessionId : undefined
  }

  /**
   * The replacements, in the shape DSH declares.
   *
   * Not one of these may be an `async` function: the stock methods are
   * synchronous, and the callers depend on that. A plain function that returns a
   * promise only on the mirrored branch keeps both contracts — a local caller gets
   * a `GoalView` or a synchronous `GoalError`, and the mirrored branch keeps its
   * round trip.
   */
  const replacements: Readonly<Record<string, unknown>> = {
    create: (agent: unknown, request: { readonly objective: string; readonly maxGoalRounds?: number }) => {
      const sessionId = mirroredSessionOf(agent)
      if (sessionId === undefined) return original.create(agent, request)
      return settle(forwardMirror(sessionId, {
        op: 'create',
        objective: request.objective,
        ...request.maxGoalRounds === undefined ? {} : { maxGoalRounds: request.maxGoalRounds },
      }), 'create', sessionId)
    },
    /**
     * The wire endpoint `goals/create`.
     *
     * It answers `{ ref }` rather than a view, so it cannot share the branch above
     * without changing the caller's contract; the forwarded view carries the same
     * identity.
     */
    remoteExportCreate: (agent: unknown, request: { readonly objective: string; readonly maxGoalRounds?: number }) => {
      const sessionId = mirroredSessionOf(agent)
      if (sessionId === undefined) return original.remoteExportCreate(agent, request)
      return settle(forwardMirror(sessionId, {
        op: 'create',
        objective: request.objective,
        ...request.maxGoalRounds === undefined ? {} : { maxGoalRounds: request.maxGoalRounds },
      }).then((view) => {
        const identity = view as { readonly id?: unknown; readonly revision?: unknown } | undefined
        return { ref: { id: identity?.id, revision: identity?.revision } }
      }), 'create', sessionId)
    },
    edit: (
      agent: unknown,
      ref: GoalRefLike,
      request: { readonly objective?: string; readonly maxGoalRounds?: number },
    ) => {
      const sessionId = mirroredSessionOf(agent)
      if (sessionId === undefined) return original.edit(agent, ref, request)
      return settle(forwardMirror(sessionId, {
        op: 'edit',
        ref,
        ...request.objective === undefined ? {} : { objective: request.objective },
        ...request.maxGoalRounds === undefined ? {} : { maxGoalRounds: request.maxGoalRounds },
      }), 'edit', sessionId)
    },
    pause: (agent: unknown, ref: GoalRefLike) => {
      const sessionId = mirroredSessionOf(agent)
      return sessionId === undefined
        ? original.pause(agent, ref)
        : settle(forwardMirror(sessionId, { op: 'pause', ref }), 'pause', sessionId)
    },
    resume: (agent: unknown, ref: GoalRefLike) => {
      const sessionId = mirroredSessionOf(agent)
      return sessionId === undefined
        ? original.resume(agent, ref)
        : settle(forwardMirror(sessionId, { op: 'resume', ref }), 'resume', sessionId)
    },
    complete: (agent: unknown, ref: GoalRefLike) => {
      const sessionId = mirroredSessionOf(agent)
      return sessionId === undefined
        ? original.complete(agent, ref)
        : settle(forwardMirror(sessionId, { op: 'complete', ref }), 'complete', sessionId)
    },
    clear: (agent: unknown, ref: GoalRefLike) => {
      const sessionId = mirroredSessionOf(agent)
      return sessionId === undefined
        ? original.clear(agent, ref)
        : settle(forwardMirror(sessionId, { op: 'clear', ref }), 'clear', sessionId)
    },
    /**
     * The blocker path.
     *
     * Not in the design's operation list, but it appends `goal/change` exactly like
     * the six that are, and the local round driver calls it on a mirrored Session
     * when the round budget runs out. Leaving it local would keep one silent write
     * alive while the others were fixed.
     */
    block: (agent: unknown, ref: GoalRefLike, reason: unknown) => {
      const sessionId = mirroredSessionOf(agent)
      return sessionId === undefined
        ? original.block(agent, ref, reason)
        : settle(forwardMirror(sessionId, {
          op: 'block',
          ref,
          reason: reason as { code: string; message: string },
        }), 'block', sessionId)
    },
  }

  const shapes = checkReplacementShape(goals as unknown as object, replacements)
  const stockShapes = checkStockShape(goals as unknown as object, GOAL_SIGNATURES)
  if (shapes.length > 0 || stockShapes.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: goal forwarding is inactive (a replaced method changed shape: %s); a mirrored Session writes goals locally',
      [...stockShapes.map(item => item.method), ...shapes.map(item => `${item.method} (stock ${item.stock}, replacement ${item.replacement})`)].join(', '),
    )
    return () => {}
  }

  return replaceMethods(goals as unknown as object, replacements)
}

/**
 * Install Team-mode forwarding over the Host's Team service.
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredTeamMode(ctx: Context, mirrors: ForwardingPort): () => void {
  const teams = ctx.get('agentTeams') as unknown as TeamServiceLike | undefined
  if (teams === undefined) return () => {}
  const report = checkPatchContract(teams, REQUIRED_AGENT_TEAM_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: Team-mode forwarding is inactive (%s); a mirrored Session toggles Team locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = teams.setEnabled.bind(teams)
  if (checkStockShape(teams as unknown as object, AGENT_TEAM_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: Team-mode forwarding is inactive (agentTeams.setEnabled changed shape); a mirrored Session toggles Team locally')
    return () => {}
  }
  return replaceMethods(teams as unknown as object, {
    setEnabled: async (agent: unknown, enabled: boolean, signal?: AbortSignal) => {
      const sessionId = sessionIdOf(agent)
      if (sessionId === undefined) {
        await original(agent, enabled, signal)
        return
      }
      const applied = await mirrors.forwardTeamMode(sessionId, enabled)
      if (applied === undefined) await original(agent, enabled, signal)
    },
  })
}

/**
 * Install job forwarding over the Host's `job` Remote owner.
 *
 * The roster and output streams are the two reads where a local answer would be a
 * lie, and `kill` is the one write: it is refused, because stopping a job needs the
 * registry that owns it and this adapter has no remote-id route yet.
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredJobs(ctx: Context, mirrors: ForwardingPort & SessionRoutingPort): () => void {
  const controller = ctx.get('jobController') as unknown as JobControllerLike | undefined
  if (controller === undefined) return () => {}
  const report = checkPatchContract(controller, REQUIRED_JOB_CONTROLLER_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: job forwarding is inactive (%s); a mirrored Session shows an empty roster',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = {
    list: controller.list.bind(controller),
    follow: controller.follow.bind(controller),
    kill: controller.kill.bind(controller),
  }
  if (checkStockShape(controller as unknown as object, JOB_CONTROLLER_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: job forwarding is inactive (jobController changed shape); a mirrored Session shows an empty roster')
    return () => {}
  }
  return replaceMethods(controller as unknown as object, {
    list: (request: { readonly sessionId: string }, signal: AbortSignal) =>
      mirrors.forwardJobs(String(request.sessionId), signal) ?? original.list(request, signal),
    follow: (
      request: { readonly sessionId?: string; readonly jobId: string; readonly from?: number },
      signal: AbortSignal,
    ) => request.sessionId === undefined
      ? original.follow(request, signal)
      : mirrors.forwardJobOutput(String(request.sessionId), String(request.jobId), request.from, signal)
        ?? original.follow(request, signal),
    kill: async (request: { readonly sessionId: string; readonly jobId: string }) => {
      // A job id names a child the *remote* process started, so only that
      // registry can signal it. This used to refuse, which read to the user as
      // "this job cannot be stopped" about one the host could stop perfectly
      // well; the host now answers, including when its own roster has no killable
      // child — that refusal is its `request/invalid`, not a local guess.
      const answer = await mirrors.forwardJobKill(String(request.sessionId), String(request.jobId))
      if (answer === 'not-mirror') return await original.kill(request)
      return undefined
    },
  })
}

/**
 * Forward child-Session control on a mirrored child, and start children on the
 * host that owns the parent.
 *
 * A local prompt delivers into the mirrored child's inbox, which is this
 * process's queue for a conversation the remote drives; the child's queue and
 * its live turn live in the process that owns the parent Session, so `prompt`
 * and `interruptByUser` travel there. A draft child belongs to this machine and
 * keeps the stock implementation, as does any Session that is not a mirror.
 *
 * A *start* is the opposite problem: the child has to exist, and creating it here
 * binds it to this machine — its directory is the empty anchor and its tools are
 * the local ones. The parent Agent and the caller's signal cannot cross the wire,
 * so the parent is named by Session id and the host resolves it itself.
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredSubagentControl(
  ctx: Context,
  mirrors: ForwardingPort & SessionRoutingPort,
): () => void {
  const subagents = ctx.get('subagents') as unknown as SubagentRuntimeLike | undefined
  if (subagents === undefined) return () => {}
  const report = checkPatchContract(subagents, REQUIRED_SUBAGENT_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: subagent control and start forwarding are inactive (%s); a mirrored child Session accepts '
        + 'local control and a mirrored parent starts its children locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = {
    prompt: subagents.prompt.bind(subagents),
    interruptByUser: subagents.interruptByUser.bind(subagents),
    startActivation: subagents.startActivation.bind(subagents),
    ...subagents.selectModelByUser === undefined
      ? {}
      : { selectModelByUser: subagents.selectModelByUser.bind(subagents) },
  }
  // `selectModelByUser` is optional: only compare it when the release exposes
  // it, so an older runtime without the method still installs prompt/interrupt.
  const selectModelShape = original.selectModelByUser === undefined
    ? []
    : checkStockShape(subagents as unknown as object, { selectModelByUser: { arity: 2, returnsPromise: true } })
  if (checkStockShape(subagents as unknown as object, SUBAGENT_SIGNATURES).length > 0 || selectModelShape.length > 0) {
    ctx.logger.warn('dsh-waypoint: subagent control is inactive (subagents changed shape); a mirrored Session accepts local control')
    return () => {}
  }
  /**
   * Whether a child Session belongs to a mirror.
   *
   * Checked on the child and on its parent: a child of a mirrored Session is
   * itself mirrored, but the mirror record is the durable statement, so both are
   * consulted and an unknown child falls through to the stock implementation.
   */
  const mirrored = (childSessionId: string): boolean => {
    if (mirrors.mirrorFor(childSessionId) !== undefined) return true
    const parent = ctx.get('sessions')?.get(childSessionId as never)?.header.parentSession
    return parent !== undefined && mirrors.mirrorFor(String(parent)) !== undefined
  }
  return replaceMethods(subagents as unknown as object, {
    prompt: (
      request: {
        readonly childSessionId: string
        readonly requestId: string
        readonly delivery: 'queue' | 'steer'
        readonly content: readonly { readonly type: string; readonly [key: string]: unknown }[]
        readonly clientTimeZone?: string
      },
    ) => {
      const childId = String(request.childSessionId)
      if (!mirrored(childId)) return original.prompt(request)
      // The mirrored branch returns a promise; a materialized child forwards and
      // a draft keeps the stock local prompt. A request that names no requestId
      // still declares one here — DSH's client mints it before the call.
      return mirrors.forwardSubagentPrompt(childId, {
        requestId: request.requestId,
        delivery: request.delivery,
        content: request.content.map(part => ({
          ...part,
          ...part.type === 'text' ? { text: typeof part.text === 'string' ? part.text : '' } : {},
        })),
        ...request.clientTimeZone === undefined ? {} : { clientTimeZone: request.clientTimeZone },
      }).then(receipt => {
        if (receipt === undefined) return original.prompt(request)
        return receipt
      })
    },
    interruptByUser: (childSessionId: string) => {
      if (!mirrored(String(childSessionId))) return original.interruptByUser(childSessionId)
      // A mirrored branch returns a promise; the stock interrupt stays
      // synchronous for everything else, so the adapter's return type is the
      // union DSH callers already accept (the gateway awaits either).
      return mirrors.forwardSubagentInterrupt(String(childSessionId)).then(receipt =>
        receipt ?? original.interruptByUser(childSessionId))
    },
    /**
     * Start a child on the host that owns the parent Session.
     *
     * The returned activation is built here rather than relayed: its `childId` is
     * the *local* mirror the client can open, its result settles from the child's
     * mirrored `turn/end`, and its dispose cancels the remote child. Nothing DSH
     * checks about a local activation survives the tunnel, so none of it is
     * pretended to.
     */
    startActivation: async (spec: SubagentActivationSpecLike): Promise<SubagentActivationLike> => {
      const parentSessionId = spec.parent?.session?.id
      // A caller that names no parent is not one this adapter can forward.
      if (parentSessionId === undefined) return original.startActivation(spec)
      const forwarded = await mirrors.forwardSubagentStart(String(parentSessionId), {
        provider: spec.provider,
        label: spec.label,
        prompt: spec.prompt.map(part => ({
          type: part.type,
          ...part.type === 'text' ? { text: part.text } : {},
          // A non-text block is an attachment: the mirror reads its reference out
          // of the local store rather than anything DSH put on the wire, so the
          // reference itself is what has to reach the forwarder.
          ...part.type !== 'text' ? { attachment: part.attachment, name: part.name } : {},
        })),
        delivery: spec.delivery,
        ...spec.name === undefined ? {} : { name: spec.name },
        ...spec.cwd === undefined ? {} : { cwd: spec.cwd },
        ...spec.agentPreset === undefined ? {} : { agentPreset: spec.agentPreset },
        ...spec.maxDepth === undefined ? {} : { maxDepth: spec.maxDepth },
        ...spec.outputSchema === undefined ? {} : { outputSchema: spec.outputSchema },
      }, spec.signal)
      if (forwarded === undefined) return original.startActivation(spec)
      return {
        childId: forwarded.localSessionId,
        name: forwarded.name,
        // The host's own inbox id, when it has one. The child's queue lives there,
        // so the id is truthful; a fork child on a backend without an inbox simply
        // has none, and the caller falls back to the result promise.
        ...forwarded.messageId === undefined ? {} : { messageId: forwarded.messageId },
        result: mirrors.awaitForwardedSubagent(forwarded),
        dispose: () => mirrors.stopForwardedSubagent(forwarded),
      }
    },
    // DSH's own user-authority control for a child's model is a different
    // surface from the Session-level controller. Not forwarding it means a
    // mirrored child must refuse it explicitly; otherwise the stock method
    // would pick against this machine's catalog and write to a projection.
    ...original.selectModelByUser === undefined ? {} : {
      selectModelByUser: (request: SubagentSelectModelRequestLike, signal?: AbortSignal) => {
        if (!mirrored(String(request.childSessionId))) {
          return (original.selectModelByUser as NonNullable<typeof original.selectModelByUser>)(request, signal)
        }
        if (mirrors.forwardSubagentModel === undefined) {
          throw mirrorRefusal('subagents/selectModelByUser', {
            namespace: 'subagents',
            method: 'selectModelByUser',
            localSessionId: String(request.childSessionId),
          })
        }
        const result = mirrors.forwardSubagentModel(String(request.childSessionId), {
          provider: String(request.provider),
          model: String(request.model),
          ...typeof request.reasoningEffort === 'string' ? { reasoningEffort: request.reasoningEffort } : {},
        }, signal)
        return result.then(receipt => {
          if (receipt === undefined) {
            // A draft child or an ordinary local Session is not an owned remote
            // subagent: keep DSH's stock user-authority path rather than fabricate
            // a forward result this machine cannot confirm.
            return (original.selectModelByUser as NonNullable<typeof original.selectModelByUser>)(request, signal)
          }
          return receipt
        })
      },
    },
  })
}

/**
 * Forward message-feedback writes for a materialized mirror.
 *
 * The service writes through Session persistence rather than through a live Agent,
 * so a local write would land in this machine's projection of a log whose owner
 * is elsewhere. The host owns that log, so a materialized mirror forwards the
 * write and passes the host's strict result back; a draft has no remote Session
 * yet and keeps the stock local write.
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredMessageFeedback(
  ctx: Context,
  mirrors: ForwardingPort & SessionRoutingPort,
): () => void {
  const feedback = ctx.get('messageFeedback') as unknown as MessageFeedbackServiceLike | undefined
  if (feedback === undefined) return () => {}
  const report = checkPatchContract(feedback, REQUIRED_MESSAGE_FEEDBACK_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: feedback forwarding is inactive (%s); a mirrored Session writes feedback into the local log',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = {
    put: feedback.put.bind(feedback),
    delete: feedback.delete.bind(feedback),
  }
  if (checkStockShape(feedback as unknown as object, MESSAGE_FEEDBACK_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: feedback forwarding is inactive (messageFeedback changed shape); a mirrored Session writes feedback into the local log')
    return () => {}
  }
  return replaceMethods(feedback as unknown as object, {
    put: (request: {
      readonly sessionId: string
      readonly messageId: string
      readonly rating: 'positive' | 'negative'
      readonly note?: string
      readonly category?: RemoteFeedbackCategory
      readonly ifVersion: string | null
      readonly [key: string]: unknown
    }) => {
      const target = mirrors.mirrorFor(String(request.sessionId))
      if (target === undefined || target.remoteSessionId === '') return original.put(request)
      return mirrors.forwardMessageFeedbackPut(String(request.sessionId), request)
        .then(result => result ?? original.put(request))
    },
    delete: (request: {
      readonly sessionId: string
      readonly messageId: string
      readonly ifVersion: string
      readonly [key: string]: unknown
    }) => {
      const target = mirrors.mirrorFor(String(request.sessionId))
      if (target === undefined || target.remoteSessionId === '') return original.delete(request)
      return mirrors.forwardMessageFeedbackDelete(String(request.sessionId), request)
        .then(result => result ?? original.delete(request))
    },
  })
}

/**
 * Forward Session-level feedback on a materialized mirror.
 *
 * `sessionFeedback.record` appends a `feedback/record` event through the live
 * Session store, so a local write would land in this machine's projection of a
 * log whose owner is elsewhere and vanish on the next rebuild. A materialized
 * mirror forwards to the host and returns its result union verbatim — including
 * `session-not-found` when the host has no live Session — because the Web
 * feedback dialog renders a business failure as its failure toast while keeping
 * the draft. A draft has no remote Session yet and its log is this machine's, so
 * it keeps the local record.
 *
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredSessionFeedback(
  ctx: Context,
  mirrors: ForwardingPort & SessionRoutingPort,
): () => void {
  const feedback = ctx.get('sessionFeedback') as unknown as SessionFeedbackServiceLike | undefined
  if (feedback === undefined) return () => {}
  const report = checkPatchContract(feedback, REQUIRED_SESSION_FEEDBACK_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: session-feedback forwarding is inactive (%s); a mirrored Session writes feedback into the local log',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = feedback.record.bind(feedback)
  if (checkStockShape(feedback as unknown as object, SESSION_FEEDBACK_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: session-feedback forwarding is inactive (sessionFeedback.record changed shape); a mirrored Session writes feedback into the local log')
    return () => {}
  }
  return replaceMethods(feedback as unknown as object, {
    record: (request: {
      readonly sessionId: string
      readonly text?: string
      readonly category?: RemoteFeedbackCategory
      readonly [key: string]: unknown
    }) => {
      const sessionId = String(request.sessionId)
      const target = mirrors.mirrorFor(sessionId)
      if (target === undefined || target.remoteSessionId === '') return original(request)
      return mirrors.forwardSessionFeedback(sessionId, request)
        .then(result => result ?? original(request))
    },
  })
}

/**
 * Answer the live tool-value stream for a mirrored Session with an empty stream.
 *
 * Live values are held in the memory of the process that ran the tool. The
 * inspector reads a settled stream as "no more live frames", which is exactly the
 * fact; waiting forever on a stream that can never produce one is what makes the
 * view look broken rather than unavailable.
 * @param ctx - host context owning the service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredToolResultStream(ctx: Context, mirrors: SessionRoutingPort): () => void {
  const results = ctx.get('sessionToolResults') as unknown as ToolResultServiceLike | undefined
  if (results === undefined) return () => {}
  const report = checkPatchContract(results, REQUIRED_TOOL_RESULT_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: live tool-result refusal is inactive (%s); a mirrored Session waits on a stream it cannot fill',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = results.watch.bind(results)
  if (checkStockShape(results as unknown as object, TOOL_RESULT_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: live tool-result refusal is inactive (sessionToolResults.watch changed shape); a mirrored Session waits on a stream it cannot fill')
    return () => {}
  }
  /** A stream the gateway can open and find already finished. */
  const ended = (): AsyncIterable<never> => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ value: undefined, done: true as const }),
    }),
  })
  return replaceMethods(results as unknown as object, {
    watch: (request: { readonly sessionId: string }, signal: AbortSignal) =>
      mirrors.mirrorFor(String(request.sessionId)) === undefined ? original(request, signal) : ended(),
  })
}

/** The `agentPresets` service slice this adapter replaces. */
interface AgentPresetsLike {
  select(agent: unknown, preset: string): unknown
}

/**
 * Forward an Agent-preset switch on a Session that exists on its host.
 *
 * `agent-preset/selected` is a Session-log fact, and a materialized mirror's log
 * belongs to the host. The stock method appends it *here*, which is two mistakes
 * at once: the host never wrote that node, and `#transcriptBeyondRecord` then
 * reads it as remote content the record lags behind.
 *
 * This adapter used to refuse instead, on the argument that a mirrored Session's
 * preset was fixed at creation so switching it could only ever be a local lie.
 * That argument was wrong in one direction and lazy in the other: the host's own
 * registry *does* switch a preset (`select` recomposes the Agent and appends the
 * node), and when it declines it does so with a reason worth showing — a Session
 * that has already run a turn answers `agent-preset/locked`, which is the
 * sentence the user needs. Refusing here replaced that sentence with "this mirror
 * does not support it", which is both less true and less useful.
 *
 * The one thing this side must not do is decide *for* the host. `forwardPreset`
 * therefore forwards and carries the host's refusal back, rather than deciding
 * from this machine's replay whether a switch is legal.
 *
 * A **draft** keeps the stock method. Its preset is chosen before any remote
 * Session exists, it is carried in the local header, and `createSession` consumes
 * it — the one place where picking a preset still decides something locally.
 *
 * @param ctx - host context owning the preset registry.
 * @param mirrors - mirror registry, which decides whether a Session is remote.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredAgentPreset(
  ctx: Context,
  mirrors: SessionRoutingPort & Pick<ForwardingPort, 'forwardPreset'>,
): () => void {
  const presets = ctx.get('agentPresets') as unknown as AgentPresetsLike | undefined
  if (presets === undefined) return () => {}
  const report = checkPatchContract(presets, REQUIRED_AGENT_PRESET_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: agent-preset refusal is inactive (%s); a mirrored Session records its preset locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = presets.select.bind(presets)
  if (checkStockShape(presets as unknown as object, AGENT_PRESET_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: agent-preset forwarding is inactive (agentPresets.select changed shape); a mirrored Session records its preset locally')
    return () => {}
  }
  return replaceMethods(presets as unknown as object, {
    select: async (agent: unknown, preset: string) => {
      const sessionId = sessionIdOf(agent)
      if (sessionId === undefined) return await original(agent, preset)
      const answer = await mirrors.forwardPreset(sessionId, preset)
      if (answer.kind === 'switched') {
        // The host owns the node and will replay it; this side writes nothing, for
        // the same reason a rename does not: a local copy would be a second writer
        // of a fact another process already recorded.
        return answer.preset
      }
      // `not-mirror` covers both an ordinary local Session and a draft, and the
      // stock method is correct for each — a draft's preset is consumed by
      // `createSession`, which is the one place it still decides something.
      if (answer.kind === 'not-mirror') return await original(agent, preset)
      // The host refused. Its sentence says why (usually "this Session has already
      // started"), so it travels out as itself instead of being turned into a
      // generic mirror refusal that would hide the real reason.
      throw new LocalError('mirror/unsupported', answer.message, {
        retryable: false,
        ui: { key: 'error.mirrorAgentPresetRefused' },
        details: { hostId: answer.hostId, preset },
      })
    },
  })
}

/**
 * Forward forking a mirrored Session to the host that owns it.
 *
 * The stock implementation cuts a child out of `buildForkSeed(source.events,
 * boundary)` — the *local* replay's sequence numbers — which would produce a
 * Session with no remote counterpart, no remote preset composition, and this
 * machine's anchor as its working directory: a Session that looks like a
 * successful fork and cannot run. Forwarding makes the owning host perform the
 * cut, and {@link ForwardingPort.forwardFork} binds the returned remote child
 * to a local mirror before answering, so the id this method returns is the one
 * the client opens.
 *
 * The replacement is async because the original is — both answer a promise —
 * and the round trip simply happens before that promise settles. A Session that
 * is not mirrored still runs the stock method: forking a *draft* mirror is
 * exactly that case, because its log really is this machine's and holds nothing
 * remote to cut.
 *
 * @param ctx - host context owning the session controller.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredSessionFork(ctx: Context, mirrors: ForwardingPort): () => void {
  const controller = ctx.get('sessionController') as unknown as SessionControllerLike | undefined
  if (controller === undefined) return () => {}
  const report = checkPatchContract(controller, REQUIRED_SESSION_FORK_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: fork forwarding is inactive (%s); a mirrored Session forks into a local-only child',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  // `fork` returns a promise, and the replacement must keep that. A release that
  // made it synchronous would leave this adapter returning a promise where the
  // caller reads a value, which is silent in every direction.
  const forkShape = checkStockShape(controller as unknown as object, SESSION_CONTROLLER_FORK_SIGNATURES)
  if (forkShape.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: fork forwarding is inactive (the stock fork changed shape: %s)',
      forkShape.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = controller.fork.bind(controller)
  return replaceMethods(controller as unknown as object, {
    fork: async (request: {
      readonly sessionId: string
      readonly atSeq?: number
      readonly allowMigration?: boolean
    }) => {
      const forwarded = await mirrors.forwardFork(String(request.sessionId), {
        ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
        ...request.allowMigration === undefined ? {} : { allowMigration: request.allowMigration },
      })
      return forwarded === undefined ? original(request) : forwarded
    },
  })
}

/**
 * Forward a mirrored Session's model selection to the host that runs it.
 *
 * The stock method validates the pick against *this* Host's model registry and
 * then writes this Host's default model, so a model only the remote serves is
 * refused before it leaves and a remote pick silently becomes the local default.
 * The remote validates and commits; the replayed `model/selection` updates this
 * side. The client's model picker reaches the same route through its own directory
 * merge, so this adapter is what makes the service face agree with it.
 *
 * @param ctx - host context owning the session controller.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredModelSelection(ctx: Context, mirrors: SessionLaunchPort): () => void {
  const controller = ctx.get('sessionController') as unknown as SessionControllerModelLike | undefined
  if (controller === undefined) return () => {}
  const report = checkPatchContract(controller, REQUIRED_SESSION_CONTROLLER_MODEL_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: model forwarding is inactive (%s); a mirrored Session validates its pick against this Host',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  // The stock method is synchronous, which is why a wrong shape here is the
  // historical host-crash: an `async` replacement over it turns its throws into
  // rejections nothing awaits.
  const modelShape = checkStockShape(controller as unknown as object, SESSION_CONTROLLER_MODEL_SIGNATURES)
  if (modelShape.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: model forwarding is inactive (the stock selectModel changed shape: %s)',
      modelShape.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = controller.selectModel.bind(controller)
  return replaceMethods(controller as unknown as object, {
    selectModel: async (request: SessionSelectModelLike) => {
      const forwarded = await mirrors.installSelection(String(request.sessionId), {
        provider: String(request.provider),
        model: String(request.model),
        ...typeof request.reasoningEffort === 'string' ? { reasoningEffort: request.reasoningEffort } : {},
      })
      return forwarded === false ? await original(request) : forwarded
    },
  })
}

/**
 * Forward a mirrored Session's approval policy to the host that runs it.
 *
 * The stock method appends `approval/policy` to this machine's copy of the log and
 * then injects the notice that explains the change — an injection the façade
 * performs as a no-op. The user is left looking at a policy the host never adopted,
 * told nothing about the change. Forwarding records it where the agent loop reads
 * it, and the replayed event carries both the policy and its notice back.
 *
 * Three outcomes, and the middle one was the live bug: `not-mirror` keeps the
 * stock method, `draft` means the policy was recorded on the draft and will travel
 * with its first prompt, and `forwarded` means there is nothing left to do. Reading
 * a draft as "not a mirror" wrote the policy locally for a Session whose remote
 * side had never heard of it, and the user was shown a state the host would not
 * enforce.
 *
 * `setPolicy` is synchronous in DSH, so a failed forward is logged rather than
 * thrown: what matters is that nothing local is written on that path.
 *
 * @param ctx - host context owning the approval service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredApprovalPolicy(
  ctx: Context,
  mirrors: ForwardingPort & SessionRoutingPort,
): () => void {
  // The capability's name, not the package's: `dsh-user-approval` registers
  // `approval` on the Context. Looking up `userApproval` answers `undefined`, which
  // this function reads as "no approval service composed" and returns an empty
  // disposer for — so the adapter installs nothing and says nothing.
  const approvals = ctx.get('approval') as unknown as UserApprovalLike | undefined
  if (approvals === undefined) return () => {}
  const report = checkPatchContract(approvals, REQUIRED_APPROVAL_POLICY_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: approval forwarding is inactive (%s); a mirrored Session records its policy locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const approvalShape = checkStockShape(approvals as unknown as object, APPROVAL_POLICY_SIGNATURES)
  if (approvalShape.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: approval forwarding is inactive (the stock setPolicy changed shape: %s)',
      approvalShape.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = approvals.setPolicy.bind(approvals)
  return replaceMethods(approvals as unknown as object, {
    setPolicy: (agent: unknown, policy: 'ask' | 'never') => {
      const sessionId = sessionIdOf(agent)
      // The stock path is taken *synchronously* for a Session this Host does not
      // mirror: DSH's own callers read the policy back as soon as `setPolicy`
      // returns, and the forwarded path answers a promise. A draft is a mirror —
      // its record names an empty remote id — so it takes the forward below and
      // the outcome is what says not to write anything here.
      if (sessionId === undefined || mirrors.mirrorFor(sessionId) === undefined) {
        return original(agent, policy)
      }
      void mirrors.forwardApprovalPolicy(sessionId, policy).then(
        outcome => {
          // `draft`: the policy is recorded on the draft and travels with its
          // first prompt; `forwarded`: the host owns the record. Neither may fall
          // through to the stock method, whose append would write a policy into a
          // log that becomes the mirror's transcript. `not-mirror` means the
          // record went away while the forward was in flight — the Session is then
          // an ordinary local one again, and the stock method is its owner.
          if (outcome === 'not-mirror') original(agent, policy)
        },
        (error: unknown) => {
          ctx.logger.warn('dsh-waypoint: approval policy forward failed: %s', String(error))
        },
      )
      return undefined
    },
  })
}

/** The approval service slice this adapter replaces. */
interface UserApprovalLike {
  setPolicy(agent: unknown, policy: 'ask' | 'never'): unknown
}

/** The permission-preset service slice this adapter replaces. */
interface PermissionPresetsLike {
  set(session: unknown, name: string): void
}

/**
 * Forward a mirrored Session's permission-preset switch to the host that runs it.
 *
 * `set` applies a preset by appending three durable keys through the bare log
 * appenders — `permission/preset`, `sandbox/mode`, `approval/policy` — none of
 * which asks anyone. On a mirror that produced a local permission state the host
 * never adopted: the picker showed one preset while the host enforced another, and
 * because `sandbox/mode` is what decides whether a tool may write, the visible lie
 * had consequences. `installMirroredApprovalPolicy` did not save it either: `set`
 * calls `setApprovalPolicy` directly rather than `approval.setPolicy`, so the
 * approval half never reached that adapter at all.
 *
 * The host owns the switch already — `/permission <preset>` is the command its own
 * picker submits — so the forward is that line, executed in the process holding
 * the Session log. A refusal or an unparsed line throws instead of settling.
 *
 * A **draft** is a third answer, not a refusal: it has no remote Session yet, so
 * the choice is recorded on the draft and travels with the first prompt. The three
 * answers are why this is not a boolean — `not-mirror` keeps the stock method, and
 * `draft` must not, or the picker appends its three events to a log that becomes
 * the mirror's transcript.
 *
 * `set` is synchronous, so a refusal is handed to `reportPermissionFailure` rather
 * than thrown: the picker has already returned to whoever clicked it, and a notice
 * on the claim heartbeat is the only channel left that explains the revert.
 *
 * @param ctx - host context owning the permission service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredPermissionPreset(
  ctx: Context,
  mirrors: {
    setPermissionPresetOnHost(localSessionId: string, name: string): Promise<ForwardOutcome>
    reportPermissionFailure(localSessionId: string, name: string, error: unknown): void
  },
): () => void {
  const presets = ctx.get('permissionPresets') as unknown as PermissionPresetsLike | undefined
  if (presets === undefined) return () => {}
  const report = checkPatchContract(presets, REQUIRED_PERMISSION_PRESET_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: permission-preset forwarding is inactive (%s); a mirrored Session records its preset locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = presets.set.bind(presets)
  if (checkStockShape(presets as unknown as object, PERMISSION_PRESET_SIGNATURES).length > 0) {
    ctx.logger.warn('dsh-waypoint: permission-preset forwarding is inactive (permissionPresets.set changed shape); a mirrored Session records its preset locally')
    return () => {}
  }
  return replaceMethods(presets as unknown as object, {
    set: (session: unknown, name: string) => {
      const sessionId = sessionIdOf(session)
      if (sessionId === undefined) return original(session, name)
      // `installSelection`'s shape one layer up: the service decides whether the
      // host must hear this, and answers `not-mirror` for an ordinary local
      // Session — the one case where the stock method still owns the switch. A
      // draft answers `draft`, because the choice was recorded and forwarding the
      // stock append would write it into a log that becomes the mirror.
      //
      // `set` is synchronous in DSH's contract, so the forward cannot be awaited
      // and a failure cannot be thrown at the caller that already returned.
      // Re-throwing it as an unhandled rejection would kill the process, which is
      // worse than the divergence — so the service queues a notice instead, which
      // the page renders as the explanation for a picker that just reverted.
      void mirrors.setPermissionPresetOnHost(sessionId, name).then(
        outcome => { if (outcome === 'not-mirror') original(session, name) },
        (error: unknown) => { mirrors.reportPermissionFailure(sessionId, name, error) },
      )
      return undefined
    },
  })
}

/**
 * Refuse this machine's desktop for a path that belongs to a host.
 *
 * The pinned DSH exposes the native open / reveal / file-association actions on the
 * host-level `desktopFiles` service (`dsh-api-workspace-files`, mounted beside
 * `workspaceFiles`). `open` verifies the path through this Host's filesystem and
 * hands it to the native opener; `applications` asks the native desktop which
 * programs can open it. Neither action is addressed to a Session: the caller may
 * hand us a remote absolute path, a path below one of this side's empty mirror
 * anchors, or a genuinely local path. A path owned by a mirror either fails the
 * Host's verification (`gateway/bad-request` naming a file this machine does not
 * have) or, worse, happens to exist here and opens a different machine's file
 * under the same spelling. A refusal that names the host is the only honest answer,
 * and `applications` answers with that same refusal rather than an empty list —
 * "no associated programs" would explain the wrong thing.
 *
 * Ownership is decided by the same `mirror/path-owner.ts` rules every other
 * adapter uses. This is a path-addressed, host-level boundary adapter, so it is
 * not part of `MIRRORED_NAMESPACE_POLICY`'s Agent/Session table.
 *
 * @param ctx - host context owning the desktop-files service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredPathOpening(ctx: Context, mirrors: PathAttributionPort): () => void {
  const service = ctx.get('desktopFiles') as unknown as DesktopFilesLike | undefined
  if (service === undefined) return () => {}
  const report = checkPatchContract(service as unknown as object, REQUIRED_DESKTOP_FILE_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: mirrored desktop path-opening refusal is inactive (%s); a mirrored path may be opened on this machine',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const pathShape = checkStockShape(service as unknown as object, DESKTOP_FILE_SIGNATURES)
  if (pathShape.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: mirrored desktop path-opening refusal is inactive (the desktopFiles methods changed shape: %s)',
      pathShape.map(item => item.method).join(', '),
    )
    return () => {}
  }
  // Read the stock implementations without binding them: Gateway invokes the
  // replacement on a per-call receiver, and a bound copy would drop it.
  const originalOpen = service.open
  const originalApplications = service.applications
  return replaceMethods(service as unknown as object, {
    open: async function (this: unknown, request: { readonly path: string }, signal: AbortSignal) {
      const owner = pathOwnerOf(mirrors, request.path)
      if (owner !== undefined) {
        throw remoteRefusal(
          'gateway/bad-request',
          `"${request.path}" lives on ${owner}; open it there`,
        )
      }
      return await Reflect.apply(originalOpen, this, [request, signal])
    },
    applications: async function (this: unknown, request: { readonly path: string }, signal: AbortSignal) {
      const owner = pathOwnerOf(mirrors, request.path)
      if (owner !== undefined) {
        throw remoteRefusal(
          'gateway/bad-request',
          `"${request.path}" lives on ${owner}; open it there`,
        )
      }
      return await Reflect.apply(originalApplications, this, [request, signal])
    },
  })
}

/**
 * Refuse a local answer to a question a host is holding.
 *
 * The mirror bridges questions over its own route (`hosts.answerQuestion` against
 * the host's `/questions/answer`). The stock `answer` cannot: it validates the batch
 * against this side's replayed copy of the question, then steers its reply message
 * into the façade — and a reply is an ordinary text prompt as far as the transport
 * is concerned, so the host receives the answer JSON as a *user message* while its
 * own question stays open. The caller is told it succeeded, and the remote model
 * reads a turn nobody asked for.
 *
 * @param ctx - host context owning the question service.
 * @param mirrors - mirror registry.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirroredUserQuestionAnswer(ctx: Context, mirrors: SessionRoutingPort): () => void {
  const questions = ctx.get('userQuestions') as unknown as {
    answer(agent: unknown, callId: unknown, answer: unknown): unknown
  } | undefined
  if (questions === undefined) return () => {}
  const report = checkPatchContract(questions, REQUIRED_USER_QUESTIONS_METHODS)
  if (!report.active) {
    ctx.logger.warn(
      'dsh-waypoint: question-answer refusal is inactive (%s); a mirrored Session may write its answer locally',
      report.missing.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const questionShape = checkStockShape(questions as unknown as object, USER_QUESTIONS_SIGNATURES)
  if (questionShape.length > 0) {
    // The runtime method is `answer(agent, callId, answer)`. A shape change must
    // leave the stock method in place rather than install a mis-addressed refusal.
    ctx.logger.warn(
      'dsh-waypoint: question-answer refusal is inactive (the stock answer changed shape: %s)',
      questionShape.map(item => item.method).join(', '),
    )
    return () => {}
  }
  const original = questions.answer.bind(questions)
  return replaceMethods(questions as unknown as object, {
    answer: (agent: unknown, callId: unknown, answer: unknown) => {
      const sessionId = sessionIdOf(agent)
      if (sessionId === undefined || mirrors.mirrorFor(sessionId) === undefined) {
        return original(agent, callId, answer)
      }
      throw new LocalError(
        'mirror/unsupported',
        'userQuestions/answer: a mirrored Session answers its questions through the bridge that forwarded them',
        { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
      )
    },
  })
}

/** The session-controller slice that records a model selection. */
interface SessionControllerModelLike {
  selectModel(request: SessionSelectModelLike): Promise<unknown>
}

/** One model selection as the service receives it. */
interface SessionSelectModelLike {
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** The host-level desktop-files slice that opens paths on this machine. */
interface DesktopFilesLike {
  open(request: { readonly path: string }, signal: AbortSignal): Promise<unknown>
  applications(request: { readonly path: string }, signal: AbortSignal): Promise<unknown>
}

/** One refusal in the shape the Host Gateway recognizes as a Remote error. */
function remoteRefusal(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    isDSHRemoteError: true,
    code,
    details: {},
  })
}

/**
 * The host a path belongs to, when one owns it.
 *
 * An anchor path names its workspace outright. A remote absolute path names a host
 * only through its claimants, so a genuine tie answers the generic phrase instead
 * of a guess — the same rule every other adapter applies to a path string.
 *
 * @param mirrors - mirror registry.
 * @param path - the path a caller asked to open.
 * @returns the host id, a generic phrase for a claimed-but-ambiguous path, or
 *   undefined when the path belongs to this machine.
 */
function pathOwnerOf(mirrors: PathAttributionPort, path: string): string | undefined {
  // A local anchor (or a path below it) is this machine's spelling of a remote
  // workspace: `remoteFileContext` resolves it to the owning host.
  const workspace = mirrors.remoteFileContext(path)
  if (workspace !== undefined) return workspace.hostId
  // Across hosts a remote absolute path can only be attributed by claims or by
  // provenance (no Session is in hand here): the shared rules in path-owner.ts.
  const outcome = attributeRemotePath(path, mirroredPathWorld(mirrors), { order: ['claims', 'provenance'] })
  if (outcome.kind === 'owned') return outcome.workspace.hostId
  if (outcome.kind === 'tie') return 'a mirrored host'
  return mirrors.ownsMirroredRemotePath(path) ? 'a mirrored host' : undefined
}

/**
 * Warn about any Agent-addressed Remote namespace this Host exposes that the policy
 * table misses.
 *
 * The table is data precisely so a new namespace is a decision; this is the runtime
 * half of that, and `namespace-policy.test.ts` is the other. It warns instead of
 * throwing: an unclassified namespace behaves exactly as it did before this
 * feature, and a plugin that refused to start over one would be worse than the
 * omission.
 *
 * The filter is the design's own criterion — a descriptor whose receiver is an
 * Agent — so a plugin that publishes an Agent-addressed surface is reported (that
 * is the dangerous shape) while the many session-addressed and Client-only
 * namespaces a profile composes are not. Warning about those would bury the one
 * line that matters.
 * @param ctx - host context, read for its Typert registry.
 */
export function reportUnclassifiedNamespaces(ctx: Context): void {
  const typert = ctx.get('typert') as unknown as
    | {
      local?: {
        list?: () => readonly {
          readonly namespace: string
          readonly method: string
          readonly scope?: { readonly context: string }
        }[]
      }
    }
    | undefined
  const descriptors = typert?.local?.list?.()
  if (descriptors === undefined) return
  const names = unclassifiedNamespaces(remoteNamespaceInventory(descriptors, { agentAddressed: true }))
  if (names.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: these Agent-addressed Remote namespaces have no mirrored-Session policy, so a '
        + 'mirrored Session keeps using the local implementation for them: %s',
      names.join(', '),
    )
  }
  // The second half of the coverage check, and the one a namespace-level default
  // could not express: an operation added to a namespace this plugin *adapts* has
  // no policy at all. It is reported rather than guessed, because inheriting the
  // namespace's forward is exactly how a future `job/restart` would start acting
  // on another machine's processes.
  const uncovered = uncoveredEndpoints(remoteNamespaceInventory(descriptors))
  if (uncovered.length > 0) {
    ctx.logger.warn(
      'dsh-waypoint: these Remote operations on namespaces this plugin adapts have no '
        + 'mirrored-Session policy; a mirrored Session falls through to the local implementation for '
        + 'them: %s',
      uncovered.join(', '),
    )
  }
}

/**
 * Refuse an Agent-addressed operation this plugin has not classified.
 *
 * The policy table has always been a transcription of what the adapters do, not an
 * input to it: `policyFor()` had no production caller, and an operation nobody
 * classified fell through to the stock local implementation. For a mirrored Session
 * that is the third outcome `namespace-policy.ts` opens with — the write succeeds
 * here, is never seen by the host, and drives local behaviour in the meantime. The
 * startup warning named it and changed nothing.
 *
 * This installer is the missing half. After every adapter has taken its methods, the
 * ones still unclaimed on an Agent-addressed namespace are replaced with a named
 * refusal, so the failure becomes loud, immediate and explainable instead of silent
 * and later.
 *
 * What it deliberately does not touch:
 *
 * - **Methods already replaced.** The tables are read from the live prototype, so a
 *   patched slot is no longer the stock function and is skipped.
 * - **Namespaces with a policy.** `delegate`, `forward`, `refuse` and `local-view`
 *   are decisions somebody made; a refusal over them would override a working
 *   adapter.
 * - **Namespaces absent from the table entirely.** Those are the ones
 *   `reportUnclassifiedNamespaces` warns about, and refusing every method of a
 *   namespace this plugin has never heard of would break surfaces that have nothing
 *   to do with mirrors. The two are reported by the same startup line, which is what
 *   keeps "we know about this namespace but not this method" separable from "we have
 *   never seen this namespace".
 *
 * @param ctx - Host context carrying the Typert registry and the services.
 * @returns a restorer; calling it twice is safe.
 */
export function installUnclassifiedRefusals(ctx: Context): () => void {
  const typert = ctx.get('typert') as unknown as
    | {
      local?: {
        list?: () => readonly {
          readonly namespace: string
          readonly method: string
          readonly scope?: { readonly context: string }
        }[]
      }
    }
    | undefined
  const descriptors = typert?.local?.list?.()
  if (descriptors === undefined) return () => {}

  const restorers: Array<() => void> = []
  const refused: string[] = []
  for (const endpoint of uncoveredEndpoints(remoteNamespaceInventory(descriptors, { agentAddressed: true }))) {
    const [namespace, method] = endpoint.split('/')
    if (namespace === undefined || method === undefined) continue
    const service = ctx.get(namespace) as unknown as Record<string, unknown> | undefined
    if (service === undefined) continue
    // Read the live slot and compare it with the prototype's. An adapter that took
    // this method left its own function on the *instance* while the prototype still
    // holds the stock one, so the two differ — and replacing the adapter's would undo
    // its work. A method still pointing at its own prototype is one nobody claimed.
    const current = Reflect.get(service, method)
    if (typeof current !== 'function') continue
    if (isUnclassifiedRefusal(current)) continue
    const prototype = Object.getPrototypeOf(service) as Record<string, unknown> | null
    const stock = prototype === null ? undefined : Reflect.get(prototype, method)
    if (typeof stock === 'function' && current !== stock) continue
    refused.push(endpoint)
    const refusal = (): never => {
      throw new LocalError(
        'mirror/unsupported',
        `${endpoint}: no mirrored-Session policy; this operation writes state owned by the host that runs the conversation`,
        {
          retryable: false,
          ui: { key: 'error.mirrorUnclassifiedOperation' },
          details: { operation: endpoint, namespace, method },
        },
      )
    }
    // Marked so a second install can tell this wrapper from a stock method: the
    // restorer alone makes a reinstall harmless, but without the mark a second pass
    // would wrap the wrapper and log the same refusals twice.
    Object.defineProperty(refusal, UNCLASSIFIED_MARKER, { value: true })
    restorers.push(replaceMethods(service, { [method]: refusal as unknown }))
  }
  if (refused.length > 0) {
    // One line for the whole set: a reader needs the list, and each entry already
    // names its namespace, so per-endpoint lines would be the same sentence N times.
    ctx.logger.warn(
      'dsh-waypoint: refusing %d unclassified Agent-addressed operation(s) on a mirrored Session: %s',
      refused.length,
      refused.join(', '),
    )
  }
  return () => {
    for (const restore of restorers.splice(0)) restore()
  }
}

/**
 * Marker so a method this installer already refuses is not wrapped twice.
 *
 * The restorer makes a second install harmless, but a second install would still
 * build a second wrapper and log the same refusal again. A symbol rather than a
 * string property: this is bookkeeping between two calls in one process, not
 * something a DSH release could collide with.
 */
const UNCLASSIFIED_MARKER: unique symbol = Symbol('dsh-waypoint/unclassified-refusal')

/**
 * Whether a live slot is already this installer's own refusal.
 *
 * A type predicate rather than an index read at the call site: a `unique symbol` is
 * not an index into `Function`, and widening the type there would make every method
 * look like it might carry arbitrary properties, which is exactly the kind of
 * looseness this file spends its length avoiding.
 *
 * @param value the live method, already known to be a function.
 * @returns true when this module installed it.
 */
function isUnclassifiedRefusal(value: unknown): boolean {
  if (typeof value !== 'function') return false
  return Reflect.get(value as object, UNCLASSIFIED_MARKER) === true
}
