/**
 * Route queue mutations for mirrored Sessions to the host that owns the queue.
 *
 * The browser's queue dock offers three actions on an item still waiting to be
 * sent — edit, remove, and (while a turn runs) steer — and all three travel as
 * one Remote call, `sessionController.updateQueue`. For a mirrored Session the item
 * lives in the *remote* Agent's inbox: that host minted its id, decides whether a
 * steer is still allowed, and owns the splice that removes it once delivered. So
 * the call is forwarded, and the queue this side shows is re-read afterwards.
 *
 * Answering this call from the mirror's own inbox would rest on the argument that
 * "the remote has no such item to find", which is circular: the remote has no such
 * item only because this side minted the id and kept the queue. The host is the
 * writer, so the host can find it.
 *
 * It is the same mechanism `remote/files.ts` and `remote/terminal-controller.ts`
 * use, and for the same reason: the Gateway resolves a Remote method *per call*
 * (`Reflect.get(receiver, method)`), so an own property assigned on the live
 * instance shadows the prototype for the browser's generated Remote and for any
 * in-process caller alike.
 *
 * @module dsh-waypoint/remote/session-queue
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  MirrorQueueMutationRequest,
  MirrorQueueMutationValue,
} from '../mirror/types.ts'
import type { SessionRoutingPort } from '../mirror/contracts.ts'
import { checkReplacementSurface, replaceMethods } from './install.ts'
import { REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS, SESSION_CONTROLLER_QUEUE_SIGNATURES } from './patch-contract.ts'

/**
 * The slice of the Host's `sessionController` this adapter replaces.
 *
 * Declared structurally, like every other adapter in this directory: this is an
 * instance patch, so the plugin compiles without the Session-controller
 * package's nominal types, and `REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS` is what
 * keeps the name honest.
 */
interface SessionControllerLike {
  updateQueue(request: MirrorQueueMutationRequest): Promise<MirrorQueueMutationValue>
}

/**
 * Install the mirrored-Session queue routing over the host's Session controller.
 *
 * @param ctx - host context whose `sessionController` service is patched.
 * @param mirrors - mirror registry, which decides whether a Session is remote.
 * @returns a restorer that puts back exactly the property it replaced; safe to
 *   call twice.
 */
export function installRemoteSessionQueue(ctx: Context, mirrors: SessionRoutingPort): () => void {
  const controller = ctx.get('sessionController') as SessionControllerLike | undefined
  if (controller === undefined) return () => {}

  // Captured unbound on purpose: the Gateway invokes a Remote method on a
  // per-call view that carries the invocation, so a delegate bound at install
  // time would lose it. `remote/terminal-controller.ts` documents the same trap.
  const originalUpdateQueue = controller.updateQueue

  const replacements = {
    /**
     * Forward the mutation for a mirrored Session, or run the stock method for a
     * local one.
     *
     * Declared `async` so a refusal arrives as a rejected promise, like the stock
     * method's: the Gateway awaits every Remote result, and a method that threw
     * synchronously would answer outside that contract.
     */
    updateQueue: async function (
      this: SessionControllerLike,
      request: MirrorQueueMutationRequest,
    ): Promise<MirrorQueueMutationValue> {
      const runtime = mirrors.runtimeForLocalSession(request.sessionId)
      if (runtime === undefined) {
        return Reflect.apply(originalUpdateQueue, this, [request]) as Promise<MirrorQueueMutationValue>
      }
      return mirrors.applyMirrorQueueMutation(runtime, request)
    },
  }
  if (!checkReplacementSurface(
    controller as unknown as object,
    replacements,
    SESSION_CONTROLLER_QUEUE_SIGNATURES,
    REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS,
    { allowAsyncOverSync: ['updateQueue'] },
  ).active) {
    return () => {}
  }
  return replaceMethods(controller as unknown as object, replacements)
}
