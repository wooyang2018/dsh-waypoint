/**
 * The narrow remote worktree UI surface for mirrored Sessions.
 *
 * rc.1 moved the worktree lifecycle out of `forgePanel` into the Session-addressed
 * `worktreeUi` Remote namespace. The table below is the wire authority for which
 * native `worktreeUi` methods a mirrored Session delegates to its owning host,
 * whether each is called once or watched as a stream, and which generated wire
 * fields follow the Session. A method added to DSH without a table entry is never
 * forwarded.
 *
 * Wire argument names are those of the pinned rc.1 generated host descriptor
 * (`@deepseek-ai/dsh-client-ui-worktree` `lib/typert.host.js`): every method takes
 * the Session as its `sessionId` wire field; `worktreeCleanup(sessionId,
 * revision)` is the one method whose native first parameter is already the
 * Session id, and the route supplies it from the path just like the others.
 *
 * @module @dsh-waypoint/protocol/worktree
 */

import type { JsonValue } from './types.ts'

/** Capability an owning agent advertises when its native `worktreeUi` gateway is available. */
export const WORKTREE_UI_CAPABILITY = 'session.worktree' as const

/** One native `worktreeUi` method forwarded for a mirrored Session. */
export interface WorktreeUiMethodSpec {
  /** Wire method name below namespace `worktreeUi`. */
  readonly name: string
  /** `call` uses a unary route, `stream` uses the SSE route. */
  readonly mode: 'call' | 'stream'
  /** Generated wire fields besides `sessionId`, in declaration order. */
  readonly fields: readonly string[]
}

/**
 * Every native `worktreeUi` method of the pinned rc.1 installation.
 *
 * `follow` is the only stream. `worktreeCleanup` takes `(sessionId, revision)`
 * natively, so its wire fields after the Session are just `revision`. All seven
 * other methods take the Session first and, according to the descriptor, carry
 * the fields listed here.
 */
export const WORKTREE_UI_METHODS = [
  { name: 'follow', mode: 'stream', fields: [] },
  { name: 'revisit', mode: 'call', fields: [] },
  { name: 'worktreeBases', mode: 'call', fields: ['query'] },
  { name: 'requestWorktree', mode: 'call', fields: ['from', 'name'] },
  { name: 'cancelWorktree', mode: 'call', fields: [] },
  { name: 'stopCreation', mode: 'call', fields: [] },
  { name: 'retryWorktree', mode: 'call', fields: ['fetch'] },
  { name: 'restoreWorktree', mode: 'call', fields: [] },
  { name: 'continueInProject', mode: 'call', fields: [] },
  { name: 'worktreeCleanup', mode: 'call', fields: ['revision'] },
] as const satisfies readonly WorktreeUiMethodSpec[]

/** One allowed wire method name. */
export type WorktreeUiMethod = (typeof WORKTREE_UI_METHODS)[number]['name']

/** Look up one allowed method by wire name. */
export function worktreeUiMethod(name: string): WorktreeUiMethodSpec | undefined {
  return WORKTREE_UI_METHODS.find(spec => spec.name === name) as WorktreeUiMethodSpec | undefined
}

/**
 * One native invocation. `args` are that method's wire fields without
 * `sessionId`, which the route supplies from the owning remote Session.
 */
export interface WorktreeUiRequest {
  readonly method: WorktreeUiMethod
  readonly args: { readonly [key: string]: JsonValue }
}

/** Native failure carried unchanged inside the call envelope. */
export interface WorktreeUiFailure {
  readonly code: string
  readonly message: string
  readonly details?: JsonValue
}

/**
 * Outcome of one native call. A native void result is `{ ok: true }`; a native
 * `null` is `{ ok: true, value: null }`. A native refusal keeps its code,
 * message and details here instead of becoming a transport failure, because the
 * browser branches on the code.
 */
export type WorktreeUiOutcome =
  | { readonly ok: true; readonly value?: JsonValue }
  | { readonly ok: false; readonly error: WorktreeUiFailure }

/** JSON body of a successful pre-first-frame watch refusal. */
export interface WorktreeUiWatchRefusal {
  readonly ok: false
  readonly error: WorktreeUiFailure
}

/**
 * A native refusal before the first frame of a watch stream. The browser client
 * raises it as itself, not as a waypoint protocol failure, so the local adapter
 * can rebuild the RemoteError the native UI expects.
 */
export class WorktreeUiNativeFailure extends Error {
  readonly code: string
  readonly details: JsonValue | undefined

  constructor(failure: WorktreeUiFailure) {
    super(failure.message)
    this.name = 'WorktreeUiNativeFailure'
    this.code = failure.code
    this.details = failure.details
  }
}

/** Every JSON value that can cross the wire unchanged. */
export function isWorktreeUiJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index) || !isWorktreeUiJsonValue(value[index])) return false
    }
    return Object.keys(value).length === value.length
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value) as unknown
    if (prototype !== Object.prototype && prototype !== null) return false
    return Object.values(value as Record<string, unknown>).every(isWorktreeUiJsonValue)
  }
  return false
}

function isWorktreeUiArgs(value: unknown): value is { readonly [key: string]: JsonValue } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  if (prototype !== Object.prototype && prototype !== null) return false
  return Object.entries(value as Record<string, unknown>).every(([key, item]) => key !== 'sessionId' && isWorktreeUiJsonValue(item))
}

/**
 * Validate the syntactic shape of a worktree request. It does not reimplement
 * native argument rules: unknown fields and types are left for the remote native
 * gateway, which knows the current generated descriptor. The envelope's `method`
 * must name a listed worktreeUi method; the carrier (`call` or `stream`) is
 * checked by the route.
 */
export function isWorktreeUiRequest(value: unknown): value is WorktreeUiRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.method === 'string'
    && worktreeUiMethod(record.method) !== undefined
    && isWorktreeUiArgs(record.args)
}

/** Guard for one successful or refused native call outcome. */
export function isWorktreeUiOutcome(value: unknown): value is WorktreeUiOutcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.ok === true) return record.value === undefined || isWorktreeUiJsonValue(record.value)
  return record.ok === false && isWorktreeUiFailure(record.error)
}

/** Guard for one native failure object. */
export function isWorktreeUiFailure(value: unknown): value is WorktreeUiFailure {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.code === 'string' && record.code !== ''
    && typeof record.message === 'string'
    && (record.details === undefined || isWorktreeUiJsonValue(record.details))
}

/** Guard for the JSON answer of a watch whose native call refused before its first frame. */
export function isWorktreeUiWatchRefusal(value: unknown): value is WorktreeUiWatchRefusal {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { ok?: unknown }).ok === false
    && isWorktreeUiFailure((value as { error?: unknown }).error)
}

/** Why a waypoint capability check refused one worktreeUi operation. */
export type WorktreeUiUnavailableReason =
  | 'not-connected'
  | 'capability-missing'
  | 'transport-failed'
  | 'materialize-failed'
