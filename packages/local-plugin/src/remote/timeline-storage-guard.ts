/**
 * Keep the local `dsh-timeline` storage from acting on mirrored Sessions.
 *
 * rc5's Timeline host plugin arms its report and reminder timers, and appends
 * `plugin:timeline/*` records, through the `timeline` service. That service's
 * `available(session)` is the common gate: the report scheduler, the reminder
 * and the append path all ask it before touching a Session. For a mirrored
 * Session the real Timeline lives on the owning host — the panel's edits are
 * forwarded to it by the HTTP route guard — so this local service must report
 * the mirror as unavailable rather than write into the local shadow log or
 * run report timers against the façade Agent.
 *
 * Installed through the same instance-method mechanism as every other adapter
 * in `remote/`: the wrapped `available` answers `false` for a mirrored id and
 * delegates the original method otherwise, and restore puts the original back.
 *
 * @module dsh-waypoint/remote/timeline-storage-guard
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionRoutingPort } from '../mirror/contracts.ts'
import { replaceMethods } from './install.ts'

/** The slice of rc5's Timeline storage this gate wraps. */
export interface TimelineStorageLike {
  /** Whether the local storage may act for this Session. */
  available(session: { readonly id?: unknown }): boolean
}

/** Mirror routing slice: local Session id to owning host. */
export type TimelineStorageMirrors = Pick<SessionRoutingPort, 'mirrorFor'>

/**
 * Wrap the local Timeline storage's `available` so a mirrored Session is not
 * owned by this machine's Timeline.
 *
 * A composition that mounts no `timeline` service is a no-op: the gate is a
 * defence for a local timeline that *is* enabled alongside the mirror, not a
 * requirement that it exist. Only a Session whose id `mirrorFor` recognises
 * is refused; local Sessions (and an argument without a string id) keep the
 * stock answer unchanged.
 *
 * @param ctx - host context that may carry the active `timeline` service.
 * @param mirrors - mirror registry for routing a Session id to its owner.
 * @returns a restorer; calling it twice is safe.
 */
export function installMirrorTimelineStorageGate(
  ctx: Context,
  mirrors: TimelineStorageMirrors,
): () => void {
  const storage = ctx.get('timeline') as unknown as TimelineStorageLike | undefined
  if (storage === undefined || typeof storage.available !== 'function') return () => {}
  const original = storage.available.bind(storage)
  return replaceMethods(storage as unknown as object, {
    available: (session: { readonly id?: unknown } | undefined): boolean => {
      const id = session?.id
      if (typeof id === 'string' && id !== '' && mirrors.mirrorFor(id) !== undefined) return false
      return original(session as never)
    },
  })
}
