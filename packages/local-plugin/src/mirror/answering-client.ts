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
import {
  checkPatchContract,
  checkStockShape,
  REQUIRED_TYPERT_GATEWAY_METHODS,
  TYPERT_GATEWAY_SIGNATURES,
  type PatchContractReport,
} from '../remote/patch-contract.ts'

/** The slice of the Typert gateway this probe reads. */
interface LiveClientProbe {
  hasLiveClient(): boolean
}

/**
 * Check the gateway surface the card bridges depend on.
 *
 * The gateway is provided by DSH, and both bridges ask it before opening a card.
 * A missing service, a missing method or a changed callable shape therefore
 * cannot fall back to any useful default: guessing "a Client is attached" hides
 * a Host incompatibility until the forwarded waterfall hangs.
 *
 * @param ctx - the Host context that owns the gateway.
 * @returns whether the probe is present with its expected synchronous shape.
 */
export function checkAnsweringClientContract(ctx: Context): PatchContractReport {
  const gateway = ctx.get('typertGateway') as unknown as object | undefined
  if (gateway === undefined) {
    return { active: false, missing: [{ method: 'typertGateway', reason: 'absent' }] }
  }
  const report = checkPatchContract(gateway, REQUIRED_TYPERT_GATEWAY_METHODS)
  if (!report.active) return report
  const moved = checkStockShape(gateway, TYPERT_GATEWAY_SIGNATURES)
  if (moved.length === 0) return report
  return {
    active: false,
    missing: moved.map(item => ({ method: item.method, reason: 'shape' as const })),
  }
}

/**
 * Refuse to install the mirror when the gateway cannot answer the probe.
 *
 * This runs before the mirror or the host service is constructed, so an
 * incompatible Host fails at startup instead of leaving bridge streams or
 * mirror state behind.
 *
 * @param ctx - the Host context installing this plugin.
 * @throws when the gateway service or its live-client probe is missing or moved.
 */
export function assertAnsweringClientContract(ctx: Context): void {
  const report = checkAnsweringClientContract(ctx)
  if (report.active) return
  const problem = report.missing.map(item => `${item.method}: ${item.reason}`).join(', ')
  throw new Error(
    'dsh-waypoint: the Typert gateway live-client probe is unavailable '
      + `(${problem}); mirrored approvals and questions require typertGateway.hasLiveClient`,
  )
}

/**
 * Whether a Client that can answer a forwarded waterfall is attached.
 *
 * The probe contract is checked at plugin installation, and every call repeats
 * the check: a Host without the gateway or a moved method fails with a named
 * error rather than being read as "a Client is attached".
 *
 * A probe that *throws* is also treated as "there": turning a question or an
 * approval into a refusal because the gateway hiccuped is worse than the ordinary
 * path deciding, which is a wait the caller can still abandon.
 *
 * @param ctx - the host context that owns the gateway.
 * @returns whether a Client that can answer a forwarded waterfall is attached.
 */
export function answeringClientAttached(ctx: Context): boolean {
  assertAnsweringClientContract(ctx)
  const gateway = ctx.get('typertGateway') as unknown as LiveClientProbe
  try {
    return gateway.hasLiveClient()
  } catch (error) {
    ctx.logger.debug('dsh-waypoint: Client probe failed: %s', String(error))
    return true
  }
}
