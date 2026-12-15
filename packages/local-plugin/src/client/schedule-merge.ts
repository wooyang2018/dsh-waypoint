/**
 * Merge every connected Host's Schedule registry into the stock DSH manager.
 *
 * The browser's Schedule UI calls one Remote namespace, `ctx.remote.schedule`.
 * That namespace answers from the Host the page is connected to, and this
 * plugin's page is also connected to one Host while other Hosts are reachable
 * only through tunnels. Each task still lives in exactly one Host's registry;
 * this wrapper only routes a call to that registry and merges the catalogs the
 * stock UI renders.
 *
 * The merged ids are synthetic for remote tasks (`waypoint-remote-schedule:`),
 * so view, history, edit and run decide their destination from the id alone.
 * A task with a plain id is local and takes the stock method unchanged.
 *
 * Nothing here adds a DSH Schedule dependency: the namespace service arrives
 * structurally, and every method is optional so a composition without the
 * Schedule UI never loads this wrapper at all.
 *
 * @module dsh-waypoint/client/schedule-merge
 */

import type {
  RemoteScheduleCreateRequest,
  RemoteScheduleEditRequest,
  RemoteScheduleEditResult,
  RemoteScheduleEntry,
  RemoteScheduleHistoryRequest,
  RemoteScheduleHistoryResult,
  RemoteScheduleRunResult,
  RemoteScheduleTargetRequest,
  RemoteScheduleViewResult,
} from '@dsh-waypoint/protocol'
import { parseRemoteScheduleId } from '@dsh-waypoint/protocol'
import { RemoteUiError, type HostsApi } from './api.ts'

/** The Remote failure shape the stock UI branches on. */
interface ScheduleFailure {
  readonly code: string
  readonly message: string
  readonly details: Record<string, unknown>
}

/** A `RemoteResult` as the stock namespace answers it. */
type ScheduleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ScheduleFailure }

/** A page of tasks, or the stock cursor miss, from `catalog`. */
type EntryList = readonly RemoteScheduleEntry[]

/** The slice of `ctx.remote.schedule` this wrapper replaces. */
export interface ScheduleRemoteLike {
  readonly [member: string]: unknown
  catalog?: () => Promise<ScheduleResult<EntryList>>
  view?: (request: { readonly id: string }) => Promise<ScheduleResult<RemoteScheduleViewResult>>
  history?: (request: RemoteScheduleHistoryRequest) => Promise<ScheduleResult<RemoteScheduleHistoryResult>>
  create?: (request: RemoteScheduleCreateRequest) => Promise<ScheduleResult<RemoteScheduleEntry>>
  edit?: (request: RemoteScheduleEditRequest) => Promise<ScheduleResult<RemoteScheduleEditResult>>
  run?: (request: { readonly id: string }) => Promise<ScheduleResult<RemoteScheduleRunResult>>
  deleteInactive?: () => Promise<ScheduleResult<{ readonly deleted: number }>>
  deliveryLimits?: () => Promise<ScheduleResult<{ readonly newSessionIntervalSeconds: number }>>
}

/** What a context that declared `remote.schedule` hands over to this module. */
export type RemoteScheduleCarrier = ScheduleRemoteLike

/**
 * The stock catalog ordering, repeated because this wrapper merges lists.
 *
 * Active tasks sort by their next scheduled instant; paused and ended tasks
 * sort most-recently-active first. The Host's comparator uses `scheduledAt`
 * directly for active tasks, while the management page reads
 * `deliveryFloorEndsAt` when it is later; using the same "next run" instant
 * here keeps a merged view in the order either surface would show.
 */
function compareEntries(left: RemoteScheduleEntry, right: RemoteScheduleEntry): number {
  const status = Number(left.status !== 'active') - Number(right.status !== 'active')
  if (status !== 0) return status
  if (left.status === 'active' && right.status === 'active') {
    return nextRunAt(left).localeCompare(nextRunAt(right)) || left.id.localeCompare(right.id)
  }
  const leftRecent = left.lastDelivery?.deliveredAt ?? left.updatedAt ?? left.createdAt ?? left.scheduledAt
  const rightRecent = right.lastDelivery?.deliveredAt ?? right.updatedAt ?? right.createdAt ?? right.scheduledAt
  return rightRecent.localeCompare(leftRecent) || left.id.localeCompare(right.id)
}

function nextRunAt(entry: RemoteScheduleEntry): string {
  const floor = entry.deliveryFloorEndsAt
  return floor !== undefined && Date.parse(floor) > Date.parse(entry.scheduledAt) ? floor : entry.scheduledAt
}

/** Turn a host API rejection into the failure branch the stock UI understands. */
function failureFrom(error: unknown): ScheduleResult<never> {
  if (error instanceof RemoteUiError) {
    // A Schedule refusal crosses two hops: the remote agent carries
    // `schedule/input-invalid` or `schedule/target-archived` in the details of
    // the local `agent/error`. The stock UI decides how to phrase a correction
    // from the original code, so lift it back to the top.
    const nested = error.details.remoteCode
    const code = typeof nested === 'string' && nested !== '' ? nested : error.code
    return {
      ok: false,
      error: { code, message: error.message, details: error.details },
    }
  }
  return {
    ok: false,
    error: {
      code: 'internal',
      message: error instanceof Error ? error.message : String(error),
      details: {},
    },
  }
}

/** Run one Host API call and answer in the stock `RemoteResult` shape. */
async function hostCall<T>(call: () => Promise<T>): Promise<ScheduleResult<T>> {
  try {
    return { ok: true, value: await call() }
  } catch (error) {
    return failureFrom(error)
  }
}

/** Replace one method on the namespace service and give back its restore. */
function patchMethod(
  service: Record<string, unknown>,
  name: string,
  replacement: (...args: unknown[]) => Promise<unknown>,
): (() => void) | undefined {
  const current = service[name]
  if (typeof current !== 'function') return undefined
  const original = Object.getOwnPropertyDescriptor(service, name)
  Object.defineProperty(service, name, {
    configurable: true,
    enumerable: original?.enumerable ?? true,
    writable: true,
    value: replacement,
  })
  return () => {
    if (Object.getOwnPropertyDescriptor(service, name)?.value !== replacement) return
    if (original === undefined) Reflect.deleteProperty(service, name)
    else Object.defineProperty(service, name, original)
  }
}

/**
 * Install the merged Schedule routing once per browser mount.
 *
 * @param remoteSchedule - the `remote.schedule` namespace service, or undefined
 *   when this composition has none.
 * @param api - host API carrying the routing and remote Schedule calls.
 * @returns a disposer that puts every untouched method back, or undefined when
 *   the namespace is absent or carries none of the methods this wrapper owns.
 */
export function installScheduleMerge(
  remoteSchedule: RemoteScheduleCarrier | undefined,
  api: HostsApi,
): (() => void) | undefined {
  if (remoteSchedule === undefined) return undefined
  // The Cordis service is exposed through a traceable proxy. Its methods are
  // getter properties installed by the remote gateway, so an assignment through
  // the proxy fails; the underlying object is the one whose descriptors can be
  // replaced and later restored. The symbol is the one Cordis itself uses to
  // expose that object through the proxy; a plain object (a test double or a
  // future non-Cordis composition) is already the target.
  const rawValue = (remoteSchedule as Record<symbol, unknown>)[Symbol.for('cordis.original')] ?? remoteSchedule
  const raw = rawValue as Record<string, unknown>
  // Captured before any patch replaces a property. The namespace service defines
  // each method as a fresh getter value, so reading after patching would capture
  // this wrapper instead of the stock implementation.
  const originals = new Map<string, (...args: unknown[]) => unknown>()
  for (const name of ['catalog', 'view', 'history', 'create', 'edit', 'run', 'deleteInactive', 'deliveryLimits']) {
    const fn = raw[name]
    if (typeof fn === 'function') originals.set(name, (fn as (...args: unknown[]) => unknown).bind(raw))
  }
  const restores: Array<() => void> = []

  const original = (name: string): ((...args: unknown[]) => Promise<ScheduleResult<unknown>>) => {
    const bound = originals.get(name)
    if (bound === undefined) return () => Promise.resolve(failureFrom(new Error(`schedule.${name} is not available`)))
    return (...args: unknown[]) => Promise.resolve(bound(...args) as ScheduleResult<unknown>)
  }

  // catalog merges local and remote entries. Both sides are read together so a
  // slow Host does not serialize behind a fast local read, and the merged list
  // keeps the Host's own ordering across the two registries.
  const catalog = patchMethod(raw, 'catalog', async () => {
    const local = original('catalog')()
    const remote = hostCall(() => api.scheduleCatalog())
    const [localResult, remoteResult] = await Promise.all([local, remote])
    if (!localResult.ok) return localResult
    if (!remoteResult.ok) return remoteResult
    const merged = [...(localResult.value as EntryList), ...remoteResult.value]
    return { ok: true, value: merged.sort(compareEntries) }
  })
  if (catalog !== undefined) restores.push(catalog)

  const view = patchMethod(raw, 'view', (request: unknown) => {
    const id = (request as { readonly id?: unknown } | undefined)?.id
    if (typeof id === 'string' && parseRemoteScheduleId(id) !== undefined) {
      return hostCall(() => api.scheduleView(id))
    }
    return original('view')(request)
  })
  if (view !== undefined) restores.push(view)

  const history = patchMethod(raw, 'history', (request: unknown) => {
    const id = (request as { readonly id?: unknown } | undefined)?.id
    if (typeof id === 'string' && parseRemoteScheduleId(id) !== undefined) {
      const body = request as RemoteScheduleHistoryRequest
      return hostCall(() => api.scheduleHistory({ id: body.id, limit: body.limit, ...body.before === undefined ? {} : { before: body.before } }))
    }
    return original('history')(request)
  })
  if (history !== undefined) restores.push(history)

  const edit = patchMethod(raw, 'edit', (request: unknown) => {
    const id = (request as { readonly id?: unknown } | undefined)?.id
    if (typeof id === 'string' && parseRemoteScheduleId(id) !== undefined) {
      return hostCall(() => api.scheduleEdit(request as RemoteScheduleEditRequest))
    }
    return original('edit')(request)
  })
  if (edit !== undefined) restores.push(edit)

  const run = patchMethod(raw, 'run', (request: unknown) => {
    const id = (request as { readonly id?: unknown } | undefined)?.id
    if (typeof id === 'string' && parseRemoteScheduleId(id) !== undefined) {
      return hostCall(() => api.scheduleRun(id))
    }
    return original('run')(request)
  })
  if (run !== undefined) restores.push(run)

  const create = patchMethod(raw, 'create', async (request: unknown) => {
    const body = request as RemoteScheduleCreateRequest
    const route = await hostCall(() => api.scheduleRoute({
      ...body.target === undefined ? {} : { target: body.target as RemoteScheduleTargetRequest },
    }))
    if (!route.ok) return route
    if (route.value.kind === 'host') {
      const hostId = route.value.hostId
      return hostCall(() => api.scheduleCreate(hostId, body))
    }
    return original('create')(request)
  })
  if (create !== undefined) restores.push(create)

  // The remote side goes first. A remote refusal must leave local ended tasks
  // alone rather than half-clearing the merged list; only a remote success lets
  // the local registry act, and the count is the sum of both.
  const deleteInactive = patchMethod(raw, 'deleteInactive', async () => {
    const remote = await hostCall(() => api.scheduleDeleteInactive())
    if (!remote.ok) return remote
    const local = await original('deleteInactive')()
    if (!local.ok) return local
    const localCount = (local.value as { readonly deleted?: unknown }).deleted
    return {
      ok: true,
      value: { deleted: remote.value.deleted + (typeof localCount === 'number' ? localCount : 0) },
    }
  })
  if (deleteInactive !== undefined) restores.push(deleteInactive)

  const deliveryLimits = patchMethod(raw, 'deliveryLimits', async () => {
    const [local, remote] = await Promise.all([
      original('deliveryLimits')(),
      hostCall(() => api.scheduleDeliveryLimits()),
    ])
    if (!local.ok) return local
    if (!remote.ok) return remote
    const localValue = (local.value as { readonly newSessionIntervalSeconds?: unknown }).newSessionIntervalSeconds
    const remoteValue = remote.value.newSessionIntervalSeconds
    const seconds = typeof localValue === 'number' && typeof remoteValue === 'number'
      ? Math.max(localValue, remoteValue)
      : typeof localValue === 'number'
        ? localValue
        : remoteValue
    return { ok: true, value: { newSessionIntervalSeconds: seconds } }
  })
  if (deliveryLimits !== undefined) restores.push(deliveryLimits)

  if (restores.length === 0) return undefined
  return () => {
    for (const restore of restores.reverse()) restore()
  }
}
