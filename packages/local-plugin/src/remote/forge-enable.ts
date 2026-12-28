/**
 * Compatibility façade for the Forge connection-time coordinator.
 *
 * The unified managed-bundle coordinator owns the per-host cycle and restart
 * budget. This file exists only so Forge-specific callers keep the old class
 * name; new code should import {@link ManagedBundleEnableCoordinator}.
 *
 * @module dsh-waypoint/remote/forge-enable
 */
export {
  ManagedBundleEnableCoordinator as ForgeEnableCoordinator,
  type BundleEnableContext as ForgeEnableContext,
  type BundleEnterResult as ForgeEnterResult,
  type BundleEnsureClient as ForgeEnsureClient,
} from './bundle-enable.ts'
