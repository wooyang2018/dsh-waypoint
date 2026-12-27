/**
 * Host-level live goal activation edge stream.
 *
 * `goal/activation-changed` is a Host-process event, not a Session record: a
 * replayed `goal/change` folds to disarmed, and the armed state exists only in
 * the process running the conversation. rc5 forwards the event to its own
 * browser peers through the API allowlist; a client talking to this agent is
 * behind its own bearer-auth HTTP surface, so this module exposes the same
 * event to the owning Host plugin over the agent's authenticated SSE route.
 *
 * The stream is intentionally a thin relay of the remote Host event. It emits
 * `ready` first (the protocol frame the client validates), then one
 * `{type:'activation', change}` frame per remote edge. It does not replay
 * past state: the client already reads the authoritative goal view through
 * `sessionGoals` (`op: 'get'`) when it needs the current value.
 *
 * @module dsh-waypoint-agent/goal-activation-events
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteGoalActivationFrame } from '@dsh-waypoint/protocol'

/** Normalize one rc5 `goal/activation-changed` event into the wire frame shape. */
function toFrame(payload: unknown): RemoteGoalActivationFrame | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const event = payload as { sessionId?: unknown; goal?: unknown }
  if (typeof event.sessionId !== 'string' || event.sessionId === '') return undefined
  if (event.goal === undefined) return { type: 'activation', change: { sessionId: event.sessionId } }
  if (typeof event.goal !== 'object' || event.goal === null) return undefined
  const goal = event.goal as { id?: unknown; revision?: unknown; activation?: unknown }
  if (typeof goal.id !== 'string' || goal.id === '') return undefined
  if (typeof goal.revision !== 'number' || !Number.isSafeInteger(goal.revision)) return undefined
  if (goal.activation !== 'armed' && goal.activation !== 'disarmed') return undefined
  return {
    type: 'activation',
    change: {
      sessionId: event.sessionId,
      goal: { id: goal.id, revision: goal.revision, activation: goal.activation },
    },
  }
}

/**
 * Follow the remote Host's goal activation edges until `signal` aborts.
 *
 * @param ctx - the remote Host context; subscribers use `ctx.on` without
 *   requiring the optional goal service to be composed.
 * @param signal - cancellation; the HTTP stream closes the connection on abort.
 * @returns ready, then one normalized change per remote goal activation edge.
 */
export async function* followGoalActivationEvents(
  ctx: Context,
  signal: AbortSignal,
): AsyncGenerator<RemoteGoalActivationFrame> {
  const frames: RemoteGoalActivationFrame[] = []
  let wake: (() => void) | undefined
  const on = ctx.on as unknown as (name: string, callback: (payload: unknown) => void) => () => void
  const off = on.call(ctx, 'goal/activation-changed', (payload: unknown) => {
    const frame = toFrame(payload)
    if (frame === undefined) return
    frames.push(frame)
    wake?.()
    wake = undefined
  })
  const aborted = new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
  try {
    yield { type: 'ready' }
    for (;;) {
      if (signal.aborted) return
      if (frames.length > 0) {
        yield frames.shift() as RemoteGoalActivationFrame
        continue
      }
      await Promise.race([aborted, new Promise<void>(resolve => { wake = resolve })])
      wake = undefined
    }
  } finally {
    off()
  }
}
