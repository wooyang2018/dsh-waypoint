/**
 * The one question both card bridges ask before they claim a forwarded turn.
 *
 * A remote question and a remote approval reach the local UI the same way: the
 * Host forwards a waterfall (`user-questions/request`, `approval/request`) to
 * Clients that own the Session, and one of them opens a card. The Host delivers
 * that waterfall to owner Clients only, and with none attached it is never
 * settled by either side — no card appears anywhere, and the local wait parks the
 * remote turn for as long as it lives.
 *
 * That is not a rare state. It is every headless run and every closed window, so
 * both bridges have to ask before they claim rather than discover it from a hang.
 * The question was already written once, in `question-bridge.ts`; the approval
 * bridge had no such check, which is why a closed window parked an approval the
 * question path would have handed back. Copies of this probe would drift the same
 * way every other duplicated decision in this package has, so there is one.
 *
 * @module dsh-waypoint/mirror/answering-client
 */

import type { Context } from '@deepseek-ai/cordis'

/** The slice of the Typert gateway this probe reads. */
interface LiveClientProbe {
  hasLiveClient?: () => boolean
}

/**
 * Whether a Client that can answer a forwarded waterfall is attached.
 *
 * A Host that does not offer the probe — an older release, or a test double that
 * provides only the seams the mirror patches — answers `undefined`, and the caller
 * keeps the behaviour it had before this check existed. That default is
 * deliberate: a probe that is *absent* must not read as "nobody is there", or
 * every mirrored card would be handed back to the remote UI on such a Host.
 *
 * A probe that *throws* is also treated as "there": turning a question or an
 * approval into a refusal because the gateway hiccuped is worse than the ordinary
 * path deciding, which is a wait the caller can still abandon.
 *
 * @param ctx - the host context that owns the gateway.
 * @returns whether a Client that can answer a forwarded waterfall is attached.
 */
export function answeringClientAttached(ctx: Context): boolean {
  const gateway = ctx.get('typertGateway') as LiveClientProbe | undefined
  if (gateway === undefined || typeof gateway.hasLiveClient !== 'function') return true
  try {
    return gateway.hasLiveClient()
  } catch (error) {
    ctx.logger.debug('dsh-waypoint: Client probe failed: %s', String(error))
    return true
  }
}
