/**
 * Keep a mirrored Session's title on the Session that owns it.
 *
 * The sidebar's rename action resolves through the Host's `sessionController`,
 * which writes `session/title` into whatever Session it holds. For a mirror that
 * is the *local projection*: the sidebar shows the new name immediately, and the
 * remote Session — the one the remote Web UI shows, and the one whose log a
 * rebuilt mirror replays — keeps the old one. The rename therefore survives
 * exactly until the local log is rebuilt, which is the opposite of persisting.
 *
 * WHY THE ORDER IS THE REVERSE OF ARCHIVE: `archive.ts` writes locally first and
 * forwards second, because hiding a row is fail-open and a stale remote archive
 * is repaired by the sync pass. A rename has no such repair. A local write is
 * the thing that makes the sidebar change, so writing first would leave two logs
 * permanently disagreeing after a remote refusal — and the local title is the
 * copy that gets lost. Renaming is also cheap to retry and hides nothing, so
 * there is no reason to prefer local consistency over an honest failure.
 *
 * WHY THIS LAYER IS ENOUGH: the rename action calls `sessionController.rename`
 * on the live service instance, and the Typert Gateway resolves a Remote method
 * per call (`Reflect.get(receiver, method)`), the same interposition
 * `remote/files.ts` and `remote/archive.ts` document. A browser-side proxy could
 * not observe that resolution.
 *
 * @module dsh-waypoint/remote/rename
 */

import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ArchivePort, SessionRoutingPort } from '../mirror/contracts.ts'
import { replaceMethods } from './install.ts'
import {
  checkPatchContract,
  checkStockShape,
  REQUIRED_SESSION_CONTROLLER_RENAME_METHODS,
  SESSION_CONTROLLER_RENAME_SIGNATURES,
  type PatchContractReport,
} from './patch-contract.ts'

/** The slice of `SessionRenameRequest` this interposer reads. */
interface RenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** The slice of `SessionRenameValue` a caller consumes. */
interface RenameValue {
  readonly title: string
  readonly seq: number
}

interface SessionControllerLike {
  rename(request: RenameRequest): Promise<RenameValue>
}

/**
 * Check whether the Host's controller still exposes `rename`.
 *
 * A rename would leave the replacement silently inert and bring the reported bug
 * back — a rename that only ever reaches the local log — so the result is
 * reported rather than assumed. It never throws: a Host this module cannot patch
 * keeps whatever its own controller does, which is the stock behaviour.
 * @param controller - the live session controller about to be patched.
 * @returns whether `rename` is present and callable.
 */
export function checkRenameContract(controller: object): PatchContractReport {
  const report = checkPatchContract(controller, REQUIRED_SESSION_CONTROLLER_RENAME_METHODS)
  if (!report.active) return report
  const moved = checkStockShape(controller, SESSION_CONTROLLER_RENAME_SIGNATURES)
  if (moved.length === 0) return report
  return { active: false, missing: moved.map(item => ({ method: item.method, reason: 'shape' as const })) }
}

/**
 * Install the rename interposer over the Host's session controller.
 *
 * @param ctx - host context carrying `sessionController`.
 * @param mirrors - the mirror service that resolves a local Session's remote.
 * @returns a restorer that puts the method back the way it was found. Calling it
 * twice is safe: `replaceMethods` owns that idempotence.
 */
export function installRemoteSessionRename(ctx: Context, mirrors: ArchivePort & SessionRoutingPort): () => void {
  const controller = ctx.get('sessionController') as unknown as SessionControllerLike | undefined
  if (controller === undefined) return () => {}
  if (!checkRenameContract(controller).active) return () => {}

  const originalRename = controller.rename.bind(controller)

  return replaceMethods(controller, {
    rename: async (request: RenameRequest): Promise<RenameValue> => {
      const localSessionId = String(request.sessionId)
      const target = mirrors.mirrorFor(localSessionId)
      // Ordinary Sessions and native drafts in mirrored workspaces keep DSH's own
      // behavior: blank rows have no rename entry. A pending plugin draft is not a
      // remote mirror; the service refuses direct title requests for it without
      // writing locally or materializing a remote Session. A materialized mirror
      // keeps remote-first behavior; validation never normalizes the title sent.
      if (target === undefined) return originalRename(request)
      return mirrors.renameRemoteFor(localSessionId, assertForwardableTitle(request.title, localSessionId))
    },
  }, name => {
    ctx.logger.warn('dsh-waypoint: sessionController.%s is not patchable; renames stay local', name)
  })
}

/**
 * Refuse a title the remote would refuse, before the tunnel.
 *
 * The upstream normalizer decides emptiness with an effectively unbounded
 * budget, so truncation cannot decide it. The accepted title is returned
 * unchanged: the host normalizes and truncates it; a tiny host byte cap may
 * still reject it there.
 *
 * @param title - raw user input.
 * @param sessionId - Session being renamed, for the failure details.
 * @returns the raw title, unchanged: normalization stays with its owner.
 * @throws the failure DSH's own rename raises for an unusable title.
 */
function assertForwardableTitle(title: string, sessionId: string): string {
  if (normalizeSessionTitle(title, Number.MAX_SAFE_INTEGER) !== '') return title
  throw titleInvalidError('session title must contain visible characters', sessionId)
}

/**
 * Build the failure DSH's rename raises for a rejected title.
 *
 * Constructed structurally, exactly like the agent's `questionError`: the Host
 * Gateway identifies a Remote failure by its `isDSHRemoteError` marker and its
 * `code` rather than by class identity (a real `RemoteError` from another module
 * copy would fail `instanceof` anyway), and this package deliberately carries no
 * *value* dependency on `dsh-typert-protocol`, which belongs to whatever profile
 * composes the controller.
 *
 * @param message - diagnostic text, the same one the title service would use.
 * @param sessionId - Session the refused rename addressed.
 * @returns an error the browser rebuilds as `session/title-invalid`.
 */
function titleInvalidError(message: string, sessionId: string): Error {
  const error = new Error(message)
  error.name = 'RemoteError'
  return Object.assign(error, {
    isDSHRemoteError: true as const,
    code: 'session/title-invalid',
    details: { sessionId },
  })
}
