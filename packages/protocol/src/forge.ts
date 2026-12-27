/**
 * The narrow remote Forge surface for mirrored Sessions.
 *
 * The table is the wire authority for which native `forgePanel` methods a
 * mirrored Session delegates to its owning host, whether each is called once or
 * watched as a stream, and on which generated wire arguments the host gateway
 * resolves the Session. It is not a generic execution proxy: only these
 * endpoints are reachable, and a method added to DSH without a table entry is
 * never forwarded.
 *
 * Wire argument names are those of the pinned rc5 generated host descriptors,
 * not always the TypeScript parameter names. All listed calls take the Session
 * as their `sessionId` wire field; only worktreeCleanup has no cancellation
 * parameter.
 *
 * @module @dsh-waypoint/protocol/forge
 */

import type { JsonValue } from './types.ts'

/** Official bundle that supplies the remote worktree service and Forge panel. */
export const FORGE_BUNDLE = '@deepseek-ai/dsh-experimental-forge-bundle'

/** One native `forgePanel` method forwarded for a mirrored Session. */
export interface ForgePanelMethodSpec {
  /** Wire method name below namespace `forgePanel`. */
  readonly name: string
  /** `call` uses a unary route, `stream` uses the SSE route. */
  readonly mode: 'call' | 'stream'
  /** Generated wire fields besides `sessionId`, in declaration order. */
  readonly fields: readonly string[]
}

/**
 * Every native `forgePanel` method whose generated descriptor addresses one
 * Session in the `sessionId` wire field. Global and URL-addressed methods are
 * deliberately absent and stay on the local native implementation.
 */
export const FORGE_PANEL_METHODS = [
  { name: 'cancelWorktree', mode: 'call', fields: [] },
  { name: 'changeRequestChecks', mode: 'call', fields: ['url', 'headSha'] },
  { name: 'changeRequestCommits', mode: 'call', fields: ['url'] },
  { name: 'changeRequestDiff', mode: 'call', fields: ['url', 'commits'] },
  { name: 'changeRequestReview', mode: 'call', fields: ['url', 'headSha', 'fresh'] },
  { name: 'changeRequestReviewWrite', mode: 'call', fields: ['url', 'write'] },
  { name: 'changeRequestText', mode: 'call', fields: ['url', 'commit', 'path'] },
  { name: 'changeRequestViewed', mode: 'call', fields: ['url', 'headSha', 'fresh'] },
  { name: 'changesLens', mode: 'stream', fields: ['request'] },
  { name: 'continueInProject', mode: 'call', fields: [] },
  { name: 'diffBases', mode: 'call', fields: ['head', 'query'] },
  { name: 'dismiss', mode: 'call', fields: ['url'] },
  { name: 'follow', mode: 'stream', fields: [] },
  { name: 'localCommits', mode: 'call', fields: ['head', 'base'] },
  { name: 'localDiff', mode: 'call', fields: ['scope'] },
  { name: 'localText', mode: 'call', fields: ['scope', 'path'] },
  { name: 'localWrite', mode: 'call', fields: ['write'] },
  { name: 'markReady', mode: 'call', fields: ['url'] },
  { name: 'merge', mode: 'call', fields: ['url', 'method', 'headSha'] },
  { name: 'refresh', mode: 'call', fields: [] },
  { name: 'requestReviews', mode: 'call', fields: ['url', 'reviewers'] },
  { name: 'requestWorktree', mode: 'call', fields: ['from', 'name'] },
  { name: 'rerunChecks', mode: 'call', fields: ['url', 'request'] },
  { name: 'restoreWorktree', mode: 'call', fields: [] },
  { name: 'retryWorktree', mode: 'call', fields: ['fetch'] },
  { name: 'reviewStage', mode: 'call', fields: ['url'] },
  { name: 'reviewerCandidates', mode: 'call', fields: ['url', 'query'] },
  { name: 'revisit', mode: 'call', fields: [] },
  { name: 'setAutoMerge', mode: 'call', fields: ['url', 'request'] },
  { name: 'setFileViewed', mode: 'call', fields: ['url', 'request'] },
  { name: 'stopCreation', mode: 'call', fields: [] },
  { name: 'submitReview', mode: 'call', fields: ['url', 'request'] },
  { name: 'track', mode: 'call', fields: ['url'] },
  { name: 'updateBranch', mode: 'call', fields: ['url', 'method', 'headSha'] },
  { name: 'worktreeBases', mode: 'call', fields: ['query'] },
  { name: 'worktreeCleanup', mode: 'call', fields: ['revision'] },
] as const satisfies readonly ForgePanelMethodSpec[]

/** One allowed wire method name. */
export type ForgePanelMethod = (typeof FORGE_PANEL_METHODS)[number]['name']

/** Look up one allowed method by wire name. */
export function forgePanelMethod(name: string): ForgePanelMethodSpec | undefined {
  return FORGE_PANEL_METHODS.find(spec => spec.name === name) as ForgePanelMethodSpec | undefined
}

/**
 * One native invocation. `args` are that method's wire fields without
 * `sessionId`, which the route supplies from the owning remote Session.
 */
export interface ForgePanelRequest {
  readonly method: ForgePanelMethod
  readonly args: { readonly [key: string]: JsonValue }
}

/** Native failure carried unchanged inside the call envelope. */
export interface ForgePanelFailure {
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
export type ForgePanelOutcome =
  | { readonly ok: true; readonly value?: JsonValue }
  | { readonly ok: false; readonly error: ForgePanelFailure }

/** JSON body of a successful pre-first-frame watch refusal. */
export interface ForgePanelWatchRefusal {
  readonly ok: false
  readonly error: ForgePanelFailure
}

/**
 * A native refusal before the first frame of a watch stream. The browser client
 * raises it as itself, not as a waypoint protocol failure, so the local adapter
 * can rebuild the RemoteError the native UI expects.
 */
export class ForgePanelNativeFailure extends Error {
  readonly code: string
  readonly details: JsonValue | undefined

  constructor(failure: ForgePanelFailure) {
    super(failure.message)
    this.name = 'ForgePanelNativeFailure'
    this.code = failure.code
    this.details = failure.details
  }
}

/** Why the remote could not offer or enable its native Forge bundle. */
export type ForgeUnavailableReason =
  | 'manager-unavailable'
  | 'bundle-missing'
  | 'bundle-incompatible'
  | 'native-failed'
  | 'runtime-missing'

/** Result of one remote `ensureForgeBundle` request. */
export type ForgeEnsureResult =
  | { readonly status: 'ready'; readonly changed: boolean }
  | { readonly status: 'restart-required'; readonly changed: boolean; readonly restartReason: string }
  | {
    readonly status: 'unavailable'
    readonly changed: boolean
    readonly reason: ForgeUnavailableReason
    readonly message: string
  }

/** Every JSON value that can cross the wire unchanged. */
export function isForgeJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index) || !isForgeJsonValue(value[index])) return false
    }
    return Object.keys(value).length === value.length
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value) as unknown
    if (prototype !== Object.prototype && prototype !== null) return false
    return Object.values(value as Record<string, unknown>).every(isForgeJsonValue)
  }
  return false
}

function isForgeArgs(value: unknown): value is { readonly [key: string]: JsonValue } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  if (prototype !== Object.prototype && prototype !== null) return false
  return Object.entries(value as Record<string, unknown>).every(([key, item]) => key !== 'sessionId' && isForgeJsonValue(item))
}

/**
 * Validate the syntactic shape of a Forge request. It does not reimplement
 * native argument rules: unknown fields and types are left for the remote native
 * gateway, which knows the current generated descriptor.
 */
export function isForgePanelRequest(value: unknown): value is ForgePanelRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.method === 'string'
    && forgePanelMethod(record.method) !== undefined
    && isForgeArgs(record.args)
}

/** Guard for one successful or refused native call outcome. */
export function isForgePanelOutcome(value: unknown): value is ForgePanelOutcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.ok === true) return record.value === undefined || isForgeJsonValue(record.value)
  return record.ok === false && isForgePanelFailure(record.error)
}

/** Guard for one native failure object. */
export function isForgePanelFailure(value: unknown): value is ForgePanelFailure {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.code === 'string' && record.code !== ''
    && typeof record.message === 'string'
    && (record.details === undefined || isForgeJsonValue(record.details))
}

/** Guard for the JSON answer of a watch whose native call refused before its first frame. */
export function isForgePanelWatchRefusal(value: unknown): value is ForgePanelWatchRefusal {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { ok?: unknown }).ok === false
    && isForgePanelFailure((value as { error?: unknown }).error)
}

const FORGE_UNAVAILABLE_REASONS: readonly ForgeUnavailableReason[] = [
  'manager-unavailable', 'bundle-missing', 'bundle-incompatible', 'native-failed', 'runtime-missing',
]

/** Guard for the remote native bundle reconciliation answer. */
export function isForgeEnsureResult(value: unknown): value is ForgeEnsureResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.changed !== 'boolean') return false
  if (record.status === 'ready') return record.changed === true || record.changed === false
  if (record.status === 'restart-required') {
    return typeof record.restartReason === 'string' && record.restartReason !== ''
  }
  return record.status === 'unavailable'
    && typeof record.reason === 'string'
    && (FORGE_UNAVAILABLE_REASONS as readonly string[]).includes(record.reason)
    && typeof record.message === 'string'
}

/** Why a waypoint capability check refused a Forge panel operation. */
export type ForgeWaypointUnavailableReason =
  | 'not-connected'
  | 'capability-missing'
  | 'ensure-not-ready'
  | 'transport-failed'
  | 'materialize-failed'
