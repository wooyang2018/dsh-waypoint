/**
 * Managed optional DSH bundles that waypoint may silently enable remotely.
 *
 * The table is the whole authority: callers choose a managed key, never a
 * package name or a command. Every entry is an official optional bundle that
 * ships with the pinned DSH release and is enabled through the native plugin
 * manager. Installing, removing and row-level plugin switches are outside this
 * surface.
 *
 * @module @dsh-waypoint/protocol/bundles
 */

/** The official optional bundles this build knows how to reconcile. */
export const MANAGED_REMOTE_BUNDLES = {
  forge: '@deepseek-ai/dsh-experimental-forge-bundle',
  timeline: '@deepseek-ai/dsh-timeline',
} as const

/** Key of one managed bundle; the only identifier accepted by `/bundles/ensure`. */
export type ManagedBundleId = keyof typeof MANAGED_REMOTE_BUNDLES

/** Request body of `POST /bundles/ensure`. */
export interface ManagedBundleEnsureRequest {
  readonly bundle: ManagedBundleId
}

/** Why a managed bundle could not be enabled through the native manager. */
export type ManagedBundleUnavailableReason =
  | 'manager-unavailable'
  | 'bundle-missing'
  | 'bundle-incompatible'
  | 'native-failed'
  | 'runtime-missing'
  | 'preferences-unreadable'

/** Result of one remote managed-bundle reconciliation. */
export type ManagedBundleEnsureResult =
  | { readonly status: 'ready'; readonly changed: boolean }
  | { readonly status: 'restart-required'; readonly changed: boolean; readonly restartReason: string }
  | { readonly status: 'manually-disabled'; readonly changed: false; readonly site: 'bundle' | 'row'; readonly message: string }
  | {
    readonly status: 'unavailable'
    readonly changed: boolean
    readonly reason: ManagedBundleUnavailableReason
    readonly message: string
  }

const MANAGED_BUNDLE_IDS = Object.keys(MANAGED_REMOTE_BUNDLES) as ManagedBundleId[]

/** Validate a wire body carrying one managed bundle key. */
export function isManagedBundleEnsureRequest(value: unknown): value is ManagedBundleEnsureRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1
    && typeof record.bundle === 'string'
    && (MANAGED_BUNDLE_IDS as readonly string[]).includes(record.bundle)
}

/** Validate the request body, refusing arbitrary package names and extra fields. */
export function asManagedBundleEnsureRequest(value: unknown): ManagedBundleEnsureRequest {
  if (!isManagedBundleEnsureRequest(value)) {
    throw new Error('body must be { bundle } for a managed bundle key')
  }
  return value
}

const UNAVAILABLE_REASONS: readonly ManagedBundleUnavailableReason[] = [
  'manager-unavailable', 'bundle-missing', 'bundle-incompatible', 'native-failed', 'runtime-missing',
  'preferences-unreadable',
]

/** Guard for one remote managed-bundle answer. */
export function isManagedBundleEnsureResult(value: unknown): value is ManagedBundleEnsureResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.changed !== 'boolean') return false
  if (record.status === 'ready') return true
  if (record.status === 'restart-required') {
    return typeof record.restartReason === 'string' && record.restartReason !== ''
  }
  if (record.status === 'manually-disabled') {
    return record.changed === false
      && (record.site === 'bundle' || record.site === 'row')
      && typeof record.message === 'string'
  }
  return record.status === 'unavailable'
    && typeof record.reason === 'string'
    && (UNAVAILABLE_REASONS as readonly string[]).includes(record.reason)
    && typeof record.message === 'string'
}
