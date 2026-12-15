/**
 * Schedule management wire surface.
 *
 * A Schedule belongs to the Host process that owns its registry. The browser
 * sees one merged manager, but every task crosses this link addressed to the
 * host that stores it. The shapes mirror the Host's public management contract
 * without importing it: a profile may compose no Schedule service, and this
 * package must load either way. Rule payloads stay opaque here - the remote
 * Host's Schedule service is their only validator.
 *
 * @module @dsh-waypoint/protocol/schedule
 */

/** One delivery destination as the Host stores it. */
export type RemoteScheduleTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
    readonly kind: 'new_once'
    readonly sessionId: string
    readonly create: RemoteScheduleSessionCreate
  }
  | { readonly kind: 'new'; readonly create: RemoteScheduleSessionCreate }

/** Values used when a delivery creates a Session. */
export interface RemoteScheduleSessionCreate {
  readonly cwd?: string
  readonly agentPreset?: string
}

/** One delivery destination a caller asks for. */
export type RemoteScheduleTargetRequest =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'new_once'; readonly create?: RemoteScheduleSessionCreate }
  | { readonly kind: 'new'; readonly create?: RemoteScheduleSessionCreate }

/** One task as the Host's management surface reports it. */
export interface RemoteScheduleEntry {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly scheduledAt: string
  readonly target: RemoteScheduleTarget
  readonly involvedSessionIds: readonly string[]
  readonly status: 'active' | 'paused' | 'ended'
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly executionActive?: true
  readonly deliveryFloorEndsAt?: string
  readonly lastDelivery?: RemoteScheduleReceipt
  /** Rule fields not consumed by the manager pass through untouched. */
  readonly [field: string]: unknown
}

/** Most recent durably acknowledged delivery. */
export interface RemoteScheduleReceipt {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId: string
}

/** One saved delivery, with its stored instruction snapshot when present. */
export interface RemoteScheduleDeliveryRecord extends RemoteScheduleReceipt {
  readonly prompt?: string
}

/** Creation request with the values the manager edits. */
export interface RemoteScheduleCreateRequest {
  readonly title: string
  readonly prompt: string
  readonly timing: unknown
  readonly target?: RemoteScheduleTargetRequest
}

/** Update fields; omitted fields keep their stored values. */
export interface RemoteSchedulePatch {
  readonly title?: string
  readonly prompt?: string
  readonly timing?: unknown
  readonly target?: RemoteScheduleTargetRequest
  readonly active?: boolean
}

/** One atomic edit: update with fields, delete without. */
export type RemoteScheduleEditRequest =
  | {
    readonly id: string
    readonly action: 'update'
    readonly patch: RemoteSchedulePatch
    readonly expectedUpdatedAt?: string | null
  }
  | {
    readonly id: string
    readonly action: 'delete'
    readonly expectedUpdatedAt?: string | null
  }

/** Host-wide task list page request. */
export interface RemoteScheduleListRequest {
  readonly active?: boolean
  readonly limit?: number
  readonly offset?: number
}

/** One page of the Host-wide list. */
export interface RemoteScheduleListResult {
  readonly items: readonly RemoteScheduleEntry[]
  readonly shown: number
  readonly total: number
  readonly limit: number
  readonly offset: number
}

/** Lookup by task identity. */
export interface RemoteScheduleViewRequest {
  readonly id: string
}

/** Page of saved deliveries. */
export interface RemoteScheduleHistoryRequest {
  readonly id: string
  readonly limit: number
  readonly before?: string
}

/** Retention bounds as the Host reports them. */
export interface RemoteScheduleRetention {
  readonly [field: string]: unknown
}

/** One newest-first delivery page. */
export interface RemoteScheduleHistoryPage {
  readonly id: string
  readonly records: readonly RemoteScheduleDeliveryRecord[]
  readonly earlierRecordsUnavailable: boolean
  readonly earlierRecordsPruned: boolean
  readonly retention: RemoteScheduleRetention
  readonly nextBefore?: string
  readonly [field: string]: unknown
}

/** Non-mutating lookup miss for a task or a history cursor. */
export interface RemoteScheduleMiss {
  readonly id: string
  readonly code: 'schedule_not_found' | 'delivery_cursor_not_found'
  readonly [field: string]: unknown
}

/** A viewed task, or its miss. */
export type RemoteScheduleViewResult = RemoteScheduleEntry | RemoteScheduleMiss

/** One delivery page, or a miss. */
export type RemoteScheduleHistoryResult = RemoteScheduleHistoryPage | RemoteScheduleMiss

/** A completed update or deletion, or a miss or conflict. */
export type RemoteScheduleEditResult =
  | RemoteScheduleEntry
  | { readonly id: string; readonly deleted: true }
  | { readonly id: string; readonly code: 'schedule_not_found' | 'schedule_conflict' }

/** A task queued for immediate delivery, or a miss or pending execution. */
export type RemoteScheduleRunResult =
  | RemoteScheduleEntry
  | { readonly id: string; readonly code: 'schedule_not_found' | 'schedule_execution_pending' }

/** Count of ended tasks removed by a clear. */
export interface RemoteScheduleDeleteInactiveResult {
  readonly deleted: number
}

/** Minimum spacing between new-Session deliveries. */
export interface RemoteScheduleDeliveryLimits {
  readonly newSessionIntervalSeconds: number
}

/** One frame on the Schedule invalidation stream. */
export type RemoteScheduleEventFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'changed' }

/** Prefix of a Schedule task id this client minted for a task on one remote Host. */
const REMOTE_SCHEDULE_ID_PREFIX = 'waypoint-remote-schedule:'

/** Encode one Host's task id into the id a merged manager shows. */
export function remoteScheduleId(hostId: string, taskId: string): string {
  return `${REMOTE_SCHEDULE_ID_PREFIX}${encodeURIComponent(hostId)}:${encodeURIComponent(taskId)}`
}

/**
 * Decode a merged-manager task id.
 *
 * @param id - task id shown by the manager.
 * @returns the host and the task id in that host's registry, or undefined for
 *   a task this machine owns.
 */
export function parseRemoteScheduleId(id: string): { readonly hostId: string; readonly taskId: string } | undefined {
  if (!id.startsWith(REMOTE_SCHEDULE_ID_PREFIX)) return undefined
  const rest = id.slice(REMOTE_SCHEDULE_ID_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return undefined
  try {
    const hostId = decodeURIComponent(rest.slice(0, separator))
    const taskId = decodeURIComponent(rest.slice(separator + 1))
    return hostId === '' || taskId === '' ? undefined : { hostId, taskId }
  } catch {
    return undefined
  }
}
