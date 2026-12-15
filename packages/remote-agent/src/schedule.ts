/**
 * Forward the Host's Schedule management surface to its owning client.
 *
 * A Schedule registry belongs to the process that stores it. The browser shows
 * one merged manager, but routing is per task: every call here lands on the
 * remote Host's own service and returns its answer unchanged. Nothing is kept
 * in this process between calls.
 *
 * The service is read through `ctx.get` on every request: a profile may not
 * compose Schedule at all, and one that unloads it must stop answering. The
 * members are reached structurally because this package may not depend on the
 * Schedule package, which a profile without it must still be able to omit.
 *
 * @module dsh-waypoint-agent/schedule
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  type RemoteScheduleCreateRequest,
  type RemoteScheduleDeleteInactiveResult,
  type RemoteScheduleDeliveryLimits,
  type RemoteScheduleEditRequest,
  type RemoteScheduleEditResult,
  type RemoteScheduleEntry,
  type RemoteScheduleHistoryRequest,
  type RemoteScheduleHistoryResult,
  type RemoteScheduleListRequest,
  type RemoteScheduleListResult,
  type RemoteScheduleRunResult,
  type RemoteScheduleViewRequest,
  type RemoteScheduleViewResult,
} from '@dsh-waypoint/protocol'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Schedule mutation or failed mutation happened on this Host.
     *
     * Declared here structurally because this package may not depend on the
     * Schedule package: a profile without Schedule simply never emits it.
     * @mode sync
     */
    'schedule/changed'(): void
  }
}

/** The slice of the Host's Schedule service the management routes call. */
export interface ForwardedScheduleService {
  catalog(): Promise<RemoteScheduleEntry[]>
  view(request: RemoteScheduleViewRequest): Promise<RemoteScheduleViewResult>
  remoteList(request: RemoteScheduleListRequest): Promise<RemoteScheduleListResult>
  remoteHistory(request: RemoteScheduleHistoryRequest): Promise<RemoteScheduleHistoryResult>
  remoteCreate(request: RemoteScheduleCreateRequest): Promise<RemoteScheduleEntry>
  remoteEdit(request: RemoteScheduleEditRequest): Promise<RemoteScheduleEditResult>
  run(request: RemoteScheduleViewRequest): Promise<RemoteScheduleRunResult>
  deleteInactive(): Promise<RemoteScheduleDeleteInactiveResult>
  deliveryLimits(): RemoteScheduleDeliveryLimits
}

/** The live Schedule service this profile composes, when it has one. */
export function scheduleService(ctx: Context): ForwardedScheduleService | undefined {
  // Tests hand this surface a plain context object without get; absence is
  // the same answer as a composition with no Schedule service.
  const service = typeof ctx.get === 'function'
    ? ctx.get('schedule') as ForwardedScheduleService | undefined
    : undefined
  return service === undefined || typeof service.catalog !== 'function' ? undefined : service
}

/** The error code a Schedule refusal raised on this Host, when it is one. */
function scheduleFailureCode(error: unknown): 'schedule/input-invalid' | 'schedule/target-archived' | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { code?: unknown; details?: unknown }
  if (candidate.code === 'schedule/input-invalid' || candidate.code === 'schedule/target-archived') {
    return candidate.code
  }
  const details = candidate.details
  if (typeof details !== 'object' || details === null) return undefined
  const code = (details as { remoteCode?: unknown }).remoteCode
  if (code === 'schedule/input-invalid' || code === 'schedule/target-archived') return code
  return undefined
}

/**
 * Run one Schedule call and carry its refusal across the tunnel.
 *
 * DSH's Schedule service raises its validation and archived-target refusals as
 * its own error class. Other errors keep their real message; only these two
 * carry a wire code the manager branches on, with the same details it raised.
 */
export async function scheduleCall<T>(ctx: Context, call: (service: ForwardedScheduleService) => Promise<T> | T): Promise<T> {
  const service = scheduleService(ctx)
  if (service === undefined) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host has no Schedule service',
    })
  }
  try {
    return await call(service)
  } catch (error: unknown) {
    const code = scheduleFailureCode(error)
    if (code === undefined) throw error
    throw new RemoteProtocolError({
      code,
      message: error instanceof Error ? error.message : String(error),
      details: (error as { details?: Record<string, unknown> }).details,
    })
  }
}

/**
 * Follow this Host's Schedule changes as invalidation frames.
 *
 * The frame never carries task data; a listener only refetches. Subscribing
 * reads the currently composed service, so an unloaded service ends the stream
 * rather than leaving an old listener behind.
 */
export async function *followSchedule(ctx: Context, signal: AbortSignal): AsyncGenerator<{ readonly type: 'ready' | 'changed' }> {
  if (scheduleService(ctx) === undefined) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'this host has no Schedule service',
    })
  }
  const queue: Array<'changed'> = []
  let wake: (() => void) | undefined
  const listener = (): void => {
    queue.push('changed')
    wake?.()
  }
  const off = ctx.on('schedule/changed', listener)
  const aborted = new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
  try {
    // Subscribe before announcing readiness: a change committed while the
    // client is still receiving `ready` must not be lost.
    yield { type: 'ready' }
    for (;;) {
      while (queue.length > 0) {
        queue.shift()
        yield { type: 'changed' }
      }
      if (signal.aborted) return
      await Promise.race([aborted, new Promise<void>(resolve => { wake = resolve })])
      wake = undefined
    }
  } finally {
    off()
  }
}
