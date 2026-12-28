/**
 * Keep a mirrored workspace's title in the registry that owns it.
 *
 * The sidebar's rename action calls `workspaces.rename(workspaceId, title)` on the
 * Client face, which resolves to the Host's `workspaceController.rename`
 * (`@deepseek-ai/dsh-api-workspace-controller`). Left alone it writes the *local*
 * registry row, which for a mirror is a projection: the sidebar shows the new name
 * immediately and the remote registration — the one the remote Web UI shows, and
 * the one the next catalog read reports — keeps the old one.
 *
 * WHY THE DRIFT IS PERMANENT, unlike the archive case: `RemoteMirrorService`'s
 * retitle guard fires only when the *remote* title changed
 * (`existing.remoteTitle !== remote.title`), and a local-only rename never changes
 * it. So no later pass repairs the disagreement, and a rename performed here would
 * persist only until the next rebuild seeded the projection from the remote log.
 *
 * WHY THE ORDER IS REMOTE FIRST: a rename has no repair path, and the local title
 * is the copy that gets lost. Writing locally first would leave two registries
 * permanently disagreeing after a host refusal, and renaming is cheap to retry, so
 * an honest failure is worth more than local consistency. `remote/rename.ts` gives
 * the same argument for a Session's title; this module is its workspace counterpart.
 *
 * WHY THE ID HAS TO BE TRANSLATED BACKWARDS: every caller of the Host method — the
 * sidebar, the Settings context menu, any other Client — passes the id in *this*
 * machine's registry, because the stock implementation resolves it against
 * `ctx.workspaceRegistry` (`requireWorkspace`). The mirror therefore has to walk
 * from the local row to the remote registration it mirrors
 * (`remoteWorkspaceFor`), not forward from a remote id nothing on this side passes.
 *
 * WHY THIS LAYER IS ENOUGH: the Gateway resolves a Remote method per call
 * (`Reflect.get(receiver, method)`), the same interposition `remote/files.ts`,
 * `remote/archive.ts` and `remote/rename.ts` document. A browser-side proxy could
 * not observe that resolution.
 *
 * @module dsh-waypoint/remote/workspace-rename
 */

import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { WorkspaceMirrorPort } from '../mirror/contracts.ts'
import type { UiText } from '../messages.ts'
import { replaceMethods } from './install.ts'
import {
  checkPatchContract,
  checkStockShape,
  REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS,
  WORKSPACE_CONTROLLER_RENAME_SIGNATURES,
  type PatchContractReport,
} from './patch-contract.ts'

/** The slice of `WorkspaceRenameRequest` this interposer reads. */
interface WorkspaceRenameRequest {
  readonly workspaceId: WorkspaceId
  readonly title: string
}

/** The slice of `WorkspaceView` the caller receives back. */
interface WorkspaceViewLike {
  readonly workspaceId: WorkspaceId
  readonly defaultEnvironmentId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** The slice of `WorkspaceValue` a caller consumes. */
interface WorkspaceValueLike {
  readonly workspace: WorkspaceViewLike
}

/** The workspace entity the accepted title has to be read back from. */
interface WorkspaceLike {
  readonly id: WorkspaceId
  readonly defaultEnvironmentId: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** rc.1 registry's environment store, as the stock `workspaceView` reads it. */
interface WorkspaceEnvironmentsLike {
  mainDirectory(environmentId: string): string
  require(environmentId: string): { readonly updatedAt: string }
}

interface WorkspaceControllerLike {
  rename(request: WorkspaceRenameRequest): Promise<WorkspaceValueLike>
}

/**
 * The host operations a forwarded workspace rename needs.
 *
 * Narrow on purpose: `RemoteHostsService` is 60-odd members, and this adapter asks
 * three questions of it. `renameWorkspace` is the remote-first write (it refuses
 * when the host is disconnected or its agent predates `workspace.rename`),
 * `supportsAgent` distinguishes "the agent is too old" from "the host said no", and
 * `hostInfoFor` answers whether the host is reachable at all — because
 * `supportsAgent` reads the cached health document, which a disconnect clears, so it
 * answers `false` for a host that is merely down. Asking it alone is what routed a
 * disconnected rename into "reinstall the agent".
 */
interface WorkspaceRenameHosts {
  renameWorkspace(hostId: string, remoteWorkspaceId: string, title: string): Promise<{ readonly title: string }>
  supportsAgent(hostId: string, capability: 'workspace.rename'): boolean
  hostInfoFor(hostId: string): unknown
}

/**
 * Check whether the Host's controller still exposes `rename`.
 *
 * A rename would leave the replacement silently inert and bring the reported bug
 * back — a workspace row that renames here and nowhere else — so the result is
 * reported rather than assumed. It never throws: a Host this module cannot patch
 * keeps renaming locally, which is the pre-fix behaviour.
 * @param controller - the live workspace controller about to be patched.
 * @returns whether `rename` is present and callable.
 */
export function checkWorkspaceRenameContract(controller: object): PatchContractReport {
  const report = checkPatchContract(controller, REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS)
  if (!report.active) return report
  const moved = checkStockShape(controller, WORKSPACE_CONTROLLER_RENAME_SIGNATURES)
  if (moved.length === 0) return report
  return { active: false, missing: moved.map(item => ({ method: item.method, reason: 'shape' as const })) }
}

/**
 * Install the workspace-rename interposer over the Host's workspace controller.
 *
 * @param ctx - host context carrying `workspaceController` and `workspaceRegistry`.
 * @param mirrors - the mirror service that resolves a local row to its host.
 * @param hosts - the host service whose `renameWorkspace` performs the write.
 * @returns a restorer that puts the method back the way it was found. Calling it
 * twice is safe: `replaceMethods` owns that idempotence.
 */
export function installRemoteWorkspaceRename(
  ctx: Context,
  mirrors: WorkspaceMirrorPort,
  hosts: WorkspaceRenameHosts,
): () => void {
  const controller = ctx.get('workspaceController') as unknown as WorkspaceControllerLike | undefined
  if (controller === undefined) return () => {}
  if (!checkWorkspaceRenameContract(controller).active) return () => {}

  const originalRename = controller.rename.bind(controller)

  return replaceMethods(controller as unknown as object, {
    rename: async (request: WorkspaceRenameRequest): Promise<WorkspaceValueLike> => {
      const localWorkspaceId = String(request.workspaceId)
      const target = mirrors.remoteWorkspaceFor(localWorkspaceId)
      // Not a mirror: an ordinary local workspace renames exactly as it always
      // did, through the stock method and nothing else.
      if (target === undefined) return originalRename(request)
      // Remote first, and the only write. `renameWorkspace` refuses when the host
      // is disconnected or its agent cannot rename a workspace; both leave the old
      // title on both sides, which is the honest outcome. One additional
      // capability check before the call so the two failures stay distinct: the
      // service's own refusal is `agent/unavailable` and already carries
      // `error.workspaceRenameUnsupported`, and rethrowing it unchanged keeps that
      // key rather than flattening every failure into the general one.
      // Only claim "the agent is too old" when the host is actually there to ask.
      // `supportsAgent` reads a health document that a disconnect clears, so it
      // answered `false` for an unreachable host too — and the user was told to
      // reinstall an agent whose only problem was a closed tunnel. Without a health
      // document there is nothing to do but try: `renameWorkspace` then refuses with
      // `host/not-connected`, and the catch below keeps that answer distinct.
      if (hosts.hostInfoFor(target.hostId) !== undefined
        && !hosts.supportsAgent(target.hostId, 'workspace.rename')) {
        throw unsupportedError(target.hostId, localWorkspaceId)
      }
      let accepted: { readonly title: string }
      try {
        accepted = await hosts.renameWorkspace(target.hostId, target.remoteWorkspaceId, request.title)
      } catch (error) {
        throw renameFailedError(error, target.hostId, localWorkspaceId)
      }
      // The host accepted the title; the mirror row is named after it, and this is
      // the first moment anything is written on this side.
      await mirrors.applyRemoteTitle(target.hostId, target.remoteWorkspaceId, accepted.title)
      return { workspace: workspaceView(ctx, request.workspaceId) }
    },
  }, name => {
    ctx.logger.warn('dsh-waypoint: workspaceController.%s is not patchable; workspace renames stay local', name)
  })
}

/**
 * Project one local workspace row the way the stock controller does.
 *
 * The caller is a Client that renders `WorkspaceValue`, so the row has to be
 * returned in the same shape `workspaceView` in
 * `@deepseek-ai/dsh-api-workspace-controller` produces. It is rebuilt here rather
 * than imported because that helper is module-private, and the fields are read off
 * the entity *after* `applyRemoteTitle` so the answer already carries the accepted
 * title instead of the one the caller replaced.
 * @param ctx - host context owning the registry.
 * @param workspaceId - the renamed workspace.
 * @returns the detached projection.
 * @throws the failure the stock controller raises for an unknown workspace.
 */
function workspaceView(ctx: Context, workspaceId: WorkspaceId): WorkspaceViewLike {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw notFoundError(workspaceId)
  const workspace = registry.get(workspaceId) as WorkspaceLike | undefined
  // Unreachable through the mirrored branch — the mirror row it just renamed holds
  // this id — but a registry deletion racing the accepted title would leave nothing
  // to project, and a made-up row would be worse than the stock method's refusal.
  if (workspace === undefined) throw notFoundError(workspaceId)
  // rc.1: the directory and its last change live on the workspace's default
  // environment, and a WorkspaceView carries both. Project them like the stock
  // `workspaceView(workspace, environments)` in dsh-api-workspace-controller.
  const environments = (registry as { readonly environments?: WorkspaceEnvironmentsLike }).environments
  if (environments === undefined) throw notFoundError(workspaceId)
  const environment = environments.require(workspace.defaultEnvironmentId)
  const updatedAt = Date.parse(environment.updatedAt) > Date.parse(workspace.updatedAt)
    ? environment.updatedAt
    : workspace.updatedAt
  return {
    workspaceId: workspace.id,
    defaultEnvironmentId: workspace.defaultEnvironmentId,
    path: environments.mainDirectory(workspace.defaultEnvironmentId),
    title: workspace.title,
    sessionIds: [...workspace.sessionIds],
    createdAt: workspace.createdAt,
    updatedAt,
  }
}

/**
 * The failure a rename raises when the agent on the owning host predates the route.
 *
 * Structurally the refusal `RemoteHostsService.renameWorkspace` raises for the same
 * condition, so a caller sees one answer whichever layer noticed, and the `ui` key
 * is the existing "reinstall the agent" copy rather than a new sentence for the
 * same deployment fact.
 * @param hostId - host whose agent cannot rename a workspace.
 * @param workspaceId - the workspace the rename addressed.
 * @returns the error to throw; nothing is written on either side.
 */
function unsupportedError(hostId: string, workspaceId: string): Error {
  return structuralError('agent/unavailable', hostId, workspaceId, {
    retryable: false,
    ui: { key: 'error.workspaceRenameUnsupported' },
  }, 'remote agent does not advertise workspace.rename; reinstall it')
}

/**
 * The failure a rename raises when the host refused it or could not be reached.
 *
 * Not wrapped in a compatibility fallback: an agent that cannot rename, a host that
 * is disconnected and a registry that rejected the title all end here, and the
 * local title is left as it was. What keeps the *codes* apart is upstream: an
 * unreachable host never reaches the capability refusal, so the sentence a user
 * reads is "could not be renamed on <host>" rather than "reinstall the agent". The code is deliberately the taxonomy's generic
 * mirrored-operation one — the same choice `outdatedAgent` makes — so a client that
 * loses the specific `ui` key still renders "not available for a mirrored Session"
 * rather than "operation failed".
 * @param cause - whatever the forwarded call rejected with.
 * @param hostId - host that owns the registration.
 * @param workspaceId - the workspace the rename addressed.
 * @returns the error to throw; nothing is written on either side.
 */
function renameFailedError(cause: unknown, hostId: string, workspaceId: string): Error {
  const message = cause instanceof Error && cause.message !== ''
    ? cause.message
    : `workspace "${workspaceId}" could not be renamed on ${hostId}`
  return structuralError('mirror/unsupported', hostId, workspaceId, {
    retryable: false,
    ui: { key: 'error.workspaceRenameFailed' },
  }, message, cause)
}

/**
 * Build one failure in the shape the Gateway preserves a code and details in.
 *
 * Constructed structurally, exactly like `remote/rename.ts` does for
 * `session/title-invalid`: the Host Gateway identifies a Remote failure by its
 * `isDSHRemoteError` marker and its `code` rather than by class identity (a real
 * `RemoteError` from another module copy would fail `instanceof` anyway), and this
 * package deliberately carries no *value* dependency on `dsh-typert-protocol`,
 * which belongs to whatever profile composes the controller.
 *
 * `ui` is set twice on purpose. Top-level is what an in-process caller reads — the
 * Settings page and `localizedError` both read `failure.ui` — while `details` is
 * the object that survives JSON, and a Gateway-rebuilt `RemoteError` carries only
 * `code`, `details` and the marker.
 * @param code - the stable failure code.
 * @param hostId - host that owns the registration.
 * @param workspaceId - the workspace the rename addressed.
 * @param options - `retryable` and the localizable message key.
 * @param message - the operator-facing sentence.
 * @param cause - the underlying failure, when there is one.
 * @returns an error the Gateway hands to the browser with its code intact.
 */
function structuralError(
  code: string,
  hostId: string,
  workspaceId: string,
  options: { readonly retryable: boolean; readonly ui: UiText },
  message: string,
  cause?: unknown,
): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.name = 'RemoteError'
  return Object.assign(error, {
    isDSHRemoteError: true as const,
    code,
    retryable: options.retryable,
    ui: options.ui,
    details: { operation: 'workspaceController.rename', hostId, workspaceId, ui: options.ui },
  })
}

/**
 * The failure the stock controller raises for a workspace it cannot find.
 * @param workspaceId - the id it was addressed by.
 * @returns the error to throw.
 */
function notFoundError(workspaceId: WorkspaceId): Error {
  const error = new Error(`workspace "${String(workspaceId)}" is not registered on this host`)
  error.name = 'RemoteError'
  return Object.assign(error, {
    isDSHRemoteError: true as const,
    code: 'workspace/not-found',
    details: { workspaceId },
  })
}
