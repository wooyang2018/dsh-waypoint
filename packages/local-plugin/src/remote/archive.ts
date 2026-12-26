/**
 * Make archiving a shadow Session mean "archive on the remote, then delete the
 * shadow".
 *
 * The sidebar archives a Session through the Host's `workspaceRegistry`. For an
 * ordinary local Session the stock method still runs. For a mirrored Session the
 * remote is asked first; only when it accepted the archive does the mirror
 * service delete the local shadow. Nothing is ever added to DSH's local archive
 * set for a shadow: archive state is owned by the remote, and a shadow exists
 * exactly while its remote Session is active and listed.
 *
 * `unarchiveSession` is deliberately not replaced. Shadows never appear in the
 * local archive set, so there is nothing local to unarchive; unarchiving happens
 * on the remote (its own UI), and the next sync seeds a fresh shadow from the
 * remote snapshot.
 *
 * The sidebar's archive action resolves `uiWorkspace.archiveSession` to the Host
 * registry's own method, so this module replaces that method on the live service
 * instance. A browser-side proxy could not see that resolution.
 *
 * @module dsh-waypoint/remote/archive
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { LocalError } from '../errors.ts'
import type { ArchivePort, SessionRoutingPort } from '../mirror/contracts.ts'
import { checkPatchContract, checkReplacementShape, checkStockShape, REQUIRED_WORKSPACE_REGISTRY_METHODS, WORKSPACE_REGISTRY_METHOD_SIGNATURES, type PatchContractReport, type ReplacementShapeMismatch } from './patch-contract.ts'
import { checkReplacementSurface } from './install.ts'

interface ArchiveOptions {
  readonly stopActivity?: boolean
}

interface WorkspaceRegistryLike {
  archiveSession(sessionId: SessionId, options?: ArchiveOptions): Promise<void>
}

/**
 * Check whether the Host's registry still exposes `archiveSession`.
 * @param registry - the live workspace registry about to be patched.
 * @returns whether the method is present and callable.
 */
export function checkArchiveContract(registry: object): PatchContractReport {
  const report = checkPatchContract(registry, REQUIRED_WORKSPACE_REGISTRY_METHODS)
  if (!report.active) return report
  const moved = checkStockShape(registry, WORKSPACE_REGISTRY_METHOD_SIGNATURES)
  if (moved.length === 0) return report
  return {
    active: false,
    missing: moved.map(item => ({ method: item.method, reason: 'shape' as const })),
  }
}

/**
 * Whether the archive replacement keeps the stock callable shape.
 *
 * The stock method is synchronous and the replacement is async because it waits
 * for a remote round trip. The sidebar awaits it, which is what makes the async
 * replacement safe; this reports the difference for the patch contract.
 */
export function archiveShapeMismatches(
  registry: object,
): readonly ReplacementShapeMismatch[] {
  return checkReplacementShape(registry, {
    archiveSession: async () => {},
  })
}

/**
 * Install the archive interposer over the Host's workspace registry.
 *
 * @param ctx - host context carrying `workspaceRegistry`.
 * @param mirrors - the mirror service that resolves a local Session's remote.
 * @returns a restorer that puts the method back the way it was found.
 */
export function installRemoteSessionArchive(ctx: Context, mirrors: ArchivePort & SessionRoutingPort): () => void {
  const registry = ctx.get('workspaceRegistry') as unknown as WorkspaceRegistryLike | undefined
  if (registry === undefined) return () => {}
  if (!checkArchiveContract(registry).active) return () => {}

  const originalArchive = registry.archiveSession.bind(registry)

  const replacementArchive = async (sessionId: SessionId, options?: ArchiveOptions): Promise<void> => {
    const id = String(sessionId)
    const target = mirrors.mirrorFor(id)
    if (target === undefined) {
      await originalArchive(sessionId, options)
      return
    }
    if (target.remoteSessionId !== '') {
      const support = mirrors.archiveSupport(target.hostId)
      if (support === 'unsupported') {
        // Only an agent that can also restore an archive may be asked to create
        // one; otherwise the remote Session would be stranded behind its gate.
        throw new LocalError(
          'mirror/unsupported',
          `the remote host cannot archive or restore a Session, so "${id}" was not archived`,
          {
            retryable: false,
            ui: { key: 'error.remoteArchiveUnsupported' },
            details: { localSessionId: id, hostId: target.hostId },
          },
        )
      }
    }
    // Remote first. A failure leaves the shadow mounted and visible so the user
    // can retry. On success the service deletes the shadow itself; calling the
    // stock archive here would put the Session into DSH's local archive set and
    // create a second, local archive state.
    const outcome = await mirrors.archiveRemoteFor(id)
    if (outcome.kind === 'failed') {
      throw new LocalError(
        'agent/error',
        `the remote Session for "${id}" could not be archived, so it was not archived here either`,
        {
          retryable: true,
          ui: { key: 'error.remoteArchiveFailed' },
          details: { localSessionId: id },
        },
      )
    }
  }

  const replacements = { archiveSession: replacementArchive }
  if (!checkReplacementSurface(
    registry as unknown as object,
    replacements,
    WORKSPACE_REGISTRY_METHOD_SIGNATURES,
    REQUIRED_WORKSPACE_REGISTRY_METHODS,
    { allowAsyncOverSync: ['archiveSession'] },
  ).active) return () => {}

  registry.archiveSession = replacementArchive

  let restored = false
  return () => {
    if (restored) return
    restored = true
    const target = registry as unknown as Record<string, unknown>
    if (target.archiveSession === replacementArchive) target.archiveSession = originalArchive
  }
}
