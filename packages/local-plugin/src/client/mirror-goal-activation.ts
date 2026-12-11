/**
 * Route one mirrored Session's goal activation read to the host that owns it.
 *
 * The goal banner needs two different facts, and they come from two different
 * places:
 *
 * - **the goal itself** (`phase`, `revision`, the objective) is a durable
 *   projection the browser already folds from the replayed log, so it needs no
 *   request;
 * - **`activation`** — whether the owning process will keep sending automatic
 *   rounds — exists only in that process. It is deliberately process-local:
 *   `@deepseek-ai/dsh-goal` sets it from the same `commit()` that appended the
 *   change, and a *replayed* `goal/change` always folds to `disarmed`. That is
 *   exactly right for this plugin's own round driver, which must never treat a
 *   mirror as drivable — and exactly wrong for the banner, whose Resume/Pause
 *   button reads this value: every mirrored goal looked permanently disarmed, so
 *   Resume was offered for goals whose automation was already running on the
 *   host.
 *
 * The fix belongs in the browser, not in the process. Patching the *service's*
 * `goals.get` would have to answer asynchronously for mirrors, and its three
 * in-process callers are synchronous (`dsh-tool-goal`'s completion authority,
 * the `/goal` command, and the round driver's own `drivable()` check) — a promise
 * in that position once took the whole Host down with `process.exit(1)`. The
 * browser's read, by contrast, is already a promise: `useGoalActivation` awaits
 * `RemoteResult<GoalView>` and ignores a rejected read, keeping its previous
 * snapshot. So only the browser half is changed.
 *
 * @module dsh-waypoint/client/mirror-goal-activation
 */

import type { HostsApi } from './api.ts'

/**
 * The `goals` Remote face this module patches.
 *
 * Structural, and deliberately narrow: this package may not import
 * `@deepseek-ai/dsh-goal` (a profile that composes no goal service must still be
 * able to install it), and the only method here is the one being routed.
 */
interface GoalsRemoteLike {
  get(agent: unknown): Promise<unknown>
}

/**
 * What a context that declared `remote` hands over to this module.
 *
 * Exported so the one place that has to narrow a Cordis scope — `client/index.tsx`
 * — names this contract instead of restating a literal type. A second copy of the
 * shape there is exactly what drifted: the inline assertion and this interface
 * described the same thing and stopped agreeing with `ClientRemote`.
 */
export interface RemoteGoalsCarrier {
  readonly goals?: GoalsRemoteLike
}

/** One `get` argument, as far as the routing decision needs it. */
interface AgentLike {
  readonly session?: { readonly id?: unknown }
  readonly sessionId?: unknown
}

/** What a hosted read answers, before it is unwrapped into the stock result. */
interface HostedGoalRead {
  readonly ok: boolean
  readonly value?: { readonly activation?: unknown }
  readonly error?: unknown
}

/**
 * The Session id one `get` argument names.
 *
 * `goals.get` is addressed by Agent, and DSH's own call sites pass the façade
 * Agent. The two spellings are both read because the Remote layer may hand over
 * either: the live Agent, or an id-branded handle.
 *
 * @param agent - the argument the caller passed.
 * @returns the Session id, or undefined when the argument names none.
 */
function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent === 'string') return agent === '' ? undefined : agent
  if (typeof agent !== 'object' || agent === null) return undefined
  const candidate = agent as AgentLike
  const sessionId = candidate.session?.id
  if (typeof sessionId === 'string' && sessionId !== '') return sessionId
  const direct = candidate.sessionId
  return typeof direct === 'string' && direct !== '' ? direct : undefined
}

/**
 * Wrap a hosted goal view in the shape the stock `get` already answers with.
 *
 * `RemoteResult` is `{ ok: true, value }` or `{ ok: false, error }`; the banner
 * only reads `ok` and `value.activation`, and its failure path keeps the last
 * snapshot, so forwarding a refusal as a refusal is the whole contract.
 *
 * @param answer - the host's answer, or null for a Session that is not a mirror.
 * @returns the wrapped result, or undefined when this call is not this module's.
 */
function asRemoteResult(answer: HostedGoalRead | null): unknown {
  if (answer === null) return undefined
  return answer
}

/**
 * Install the activation routing once per client mount.
 *
 * A Session that is not a mirror, an unreachable Host, and a Host without the route all
 * fall back to the stock read — which answers from this process's fold, exactly
 * as before. That fallback is the pre-change behaviour, not a new failure mode:
 * the banner shows Resume for a mirrored goal whose automation is armed
 * elsewhere, which is what it did for every mirrored goal until now.
 *
 * @param ctx - browser context carrying the Remote client faces.
 * @param api - host API, whose `sessionGoal` is the routed read.
 * @returns a disposer, or undefined when the composed DSH exposes no goal face.
 */
export function installMirrorGoalActivation(
  remote: RemoteGoalsCarrier | undefined,
  api: HostsApi,
): (() => void) | undefined {
  // The caller supplies the Remote faces from a context that *declared* `remote`,
  // or `undefined` when this composition has none. It is a parameter rather than a
  // `ctx` read because Cordis resolves a service through the context it is read
  // from and throws on a name that context did not inject — a property read here
  // was a hard failure during `apply`, not a nullable peek.
  const goals = remote?.goals
  if (goals === undefined || typeof goals.get !== 'function') return undefined
  const original = goals.get.bind(goals)
  goals.get = (agent: unknown) => {
    const sessionId = sessionIdOf(agent)
    // Nothing to route: the caller named no Session, so the stock read is the
    // only thing that can answer.
    if (sessionId === undefined) return original(agent)
    return api.sessionGoal(sessionId).then(
      answer => asRemoteResult(answer as HostedGoalRead | null) ?? original(agent),
      // A Host that cannot answer proves nothing about the Session, so the
      // local fold stays authoritative rather than the banner going blank.
      () => original(agent),
    )
  }
  return () => { goals.get = original }
}
