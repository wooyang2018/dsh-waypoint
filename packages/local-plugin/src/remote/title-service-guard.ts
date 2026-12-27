/**
 * Keep DSH's local title service away from mirrored Sessions and mirrored-workspace
 * native drafts.
 *
 * The Session-level append guard stops a local title from reaching a mirror log.
 * It is too late for two other costs: DSH's service would still schedule a
 * fallback, start a title model request, and pin over a remote title. This
 * adapter stops those entry points before they do any of that, and leaves the
 * stock method byte-for-byte in place for every other Session.
 *
 * The service's automatic callbacks (`onUserMessage`, `onRequestHeader`,
 * `onMainRequest`, pending starts and provider execution) are private methods
 * in the shipped type declarations, but present as prototype methods at runtime.
 * A fixed contract check makes a DSH release that moves them fail closed for
 * mirrors instead of silently letting the stock callbacks run.
 *
 * @module dsh-waypoint/remote/title-service-guard
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { checkPatchContract, checkReplacementShape, checkStockShape, type StockMethodSignature } from './patch-contract.ts'
import { replaceMethods } from './install.ts'
import type { TitleOwnershipPort } from '../mirror/contracts.ts'

/** Methods the adapter replaces, with the arities of the pinned DSH release. */
export const REQUIRED_TITLE_SERVICE_METHODS = [
  'rename',
  'refresh',
  'onUserMessage',
  'onRequestHeader',
  'onMainRequest',
  'startPending',
  'startProvider',
  'runProvider',
  'ensureFallback',
  'appendFallback',
] as const

/** Stock shapes recorded from DSH 0.3.0-rc.5's live SessionTitleService prototype. */
export const TITLE_SERVICE_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  rename: { arity: 2, returnsPromise: false },
  refresh: { arity: 2, returnsPromise: true },
  onUserMessage: { arity: 2, returnsPromise: true },
  onRequestHeader: { arity: 2, returnsPromise: false },
  onMainRequest: { arity: 1, returnsPromise: false },
  startPending: { arity: 4, returnsPromise: false },
  startProvider: { arity: 3, returnsPromise: false },
  runProvider: { arity: 3, returnsPromise: true },
  ensureFallback: { arity: 1, returnsPromise: true },
  appendFallback: { arity: 2, returnsPromise: false },
}

/** The part of the local title service this adapter needs. */
interface TitleServiceLike extends Record<string, unknown> {
  rename(session: Session, title: string): unknown
  refresh(session: Session, signal?: AbortSignal): Promise<unknown>
  onUserMessage(session: Session, event: unknown): Promise<void>
  onRequestHeader(session: Session, event: unknown): void
  onMainRequest(options: { readonly sessionId?: unknown }): void
  startPending(session: Session, state: unknown, pending: unknown, route: unknown): void
  startProvider(session: Session, work: unknown, route: unknown): unknown
  runProvider(session: Session, work: unknown, route: unknown): Promise<unknown>
  ensureFallback(session: Session): Promise<unknown>
  appendFallback(session: Session, first: unknown): unknown
}

/** Check the live title service before patching it; absent methods are failures. */
export function checkTitleServiceContract(service: object): ReturnType<typeof checkPatchContract> {
  const report = checkPatchContract(service, REQUIRED_TITLE_SERVICE_METHODS)
  if (!report.active) return report
  const shapes = checkStockShape(service, TITLE_SERVICE_SIGNATURES)
  if (shapes.length === 0) return report
  return {
    active: false,
    missing: shapes.map(item => ({ method: item.method, reason: 'shape' as const })),
  }
}

/** Whether one resolved Session belongs to a mirror or a native mirrored draft. */
function ownedAsMirror(mirrors: TitleOwnershipPort, session: Session): boolean {
  try {
    return mirrors.titleOwnedSession(session) === true
  } catch {
    // The ownership check is the gate for a model call. An unanswerable
    // classification must prefer a refused local title over an accidental
    // local model request on a Session whose identity is still being registered.
    return true
  }
}

/** An unanswerable id classification is treated as mirror-owned, never as a local title. */
function ownedIdAsMirror(mirrors: TitleOwnershipPort, id: string): boolean {
  try {
    return mirrors.titleOwnedSessionId(id) !== false
  } catch {
    return true
  }
}

/**
 * Install the guards on the live title service once, restoring exactly what was
 * installed. Missing or moved methods leave the service unmodified and report
 * the refusal, so callers can expose a bypass/warning instead of claiming the
 * mirror is protected by this layer.
 *
 * @param ctx - host context exposing the optional `sessionTitle` service.
 * @param mirrors - ownership authority for mirrored and native draft Sessions.
 * @returns the patch report and a restorer.
 */
export function installRemoteTitleServiceGuard(
  ctx: Context,
  mirrors: TitleOwnershipPort,
): { readonly report: ReturnType<typeof checkPatchContract>; readonly restore: () => void } {
  const service = ctx.get('sessionTitle') as unknown as TitleServiceLike | undefined
  if (service === undefined) {
    // No local title service is composed: no local fallback, pin or model call
    // exists to suppress, and the Session write guard remains in force. This is
    // an unavailable optional layer, not a failed patch of an installed one.
    return { report: { active: true, missing: [] }, restore: () => {} }
  }
  const report = checkTitleServiceContract(service as unknown as object)
  if (!report.active) return { report, restore: () => {} }

  const original = {
    rename: service.rename.bind(service),
    refresh: service.refresh.bind(service),
    onUserMessage: service.onUserMessage.bind(service),
    onRequestHeader: service.onRequestHeader.bind(service),
    onMainRequest: service.onMainRequest.bind(service),
    startPending: service.startPending.bind(service),
    startProvider: service.startProvider.bind(service),
    runProvider: service.runProvider.bind(service),
    ensureFallback: service.ensureFallback.bind(service),
    appendFallback: service.appendFallback.bind(service),
  }

  // `ensureFallback` and `appendFallback` are patched too: stock defers fallback
  // work through the first method, and a deferral queued before this adapter
  // installed would otherwise reach it without going through another callback.
  // The append guard remains the lower boundary for anything not listed here.
  const replacements = {
    rename(session: Session, title: string): unknown {
      if (ownedAsMirror(mirrors, session)) {
        throw new Error('dsh-waypoint: local title rename is unavailable for a mirrored Session; rename it on the remote host')
      }
      return original.rename(session, title)
    },
    async refresh(session: Session, signal?: AbortSignal): Promise<unknown> {
      if (ownedAsMirror(mirrors, session)) return Promise.resolve(undefined)
      return original.refresh(session, signal)
    },
    async onUserMessage(session: Session, event: unknown): Promise<void> {
      if (ownedAsMirror(mirrors, session)) return Promise.resolve()
      return original.onUserMessage(session, event)
    },
    onRequestHeader(session: Session, event: unknown): void {
      if (ownedAsMirror(mirrors, session)) return
      original.onRequestHeader(session, event)
    },
    onMainRequest(options: { readonly sessionId?: unknown }): void {
      const id = typeof options?.sessionId === 'string'
        ? options.sessionId
        : options?.sessionId === undefined ? undefined : String(options.sessionId)
      if (id !== undefined && ownedIdAsMirror(mirrors, id)) return
      original.onMainRequest(options)
    },
    startPending(session: Session, state: unknown, pending: unknown, route: unknown): void {
      if (ownedAsMirror(mirrors, session)) return
      original.startPending(session, state, pending, route)
    },
    startProvider(session: Session, work: unknown, route: unknown): unknown {
      if (ownedAsMirror(mirrors, session)) return Promise.resolve(undefined)
      return original.startProvider(session, work, route)
    },
    async runProvider(session: Session, work: unknown, route: unknown): Promise<unknown> {
      if (ownedAsMirror(mirrors, session)) return Promise.resolve(undefined)
      return original.runProvider(session, work, route)
    },
    async ensureFallback(session: Session): Promise<unknown> {
      if (ownedAsMirror(mirrors, session)) return undefined
      return original.ensureFallback(session)
    },
    appendFallback(session: Session, first: unknown): unknown {
      if (ownedAsMirror(mirrors, session)) return undefined
      return original.appendFallback(session, first)
    },
  }
  const shape = checkReplacementShape(service as unknown as object, replacements)
  if (shape.length > 0) {
    return {
      report: { active: false, missing: shape.map(item => ({ method: item.method, reason: 'shape' as const })) },
      restore: () => {},
    }
  }
  const missing = Object.keys(replacements).filter(name => typeof Reflect.get(service, name) !== 'function')
  if (missing.length > 0) {
    return {
      report: { active: false, missing: missing.map(method => ({ method, reason: 'absent' as const })) },
      restore: () => {},
    }
  }
  // `ctx.get` hands out a per-caller tracker over tracked methods. Replacing or
  // deleting a tracker property changes only that snapshot: it does not replace
  // the method on the composed service, and it cannot restore its prototype
  // after the fact. Patch the raw service Cordis itself registered, keeping the
  // tracker solely for lookup and contract checks. Never patch the shared class
  // prototype, which would affect another host composition in this process.
  const reflect = (ctx as unknown as {
    reflect?: { _getImpl?: (name: string) => { readonly value?: unknown } | undefined }
  }).reflect
  const raw = reflect?._getImpl?.('sessionTitle')?.value
  if (raw === undefined || raw === null || typeof raw !== 'object') {
    return {
      report: { active: false, missing: [{ method: 'sessionTitle', reason: 'absent' }] },
      restore: () => {},
    }
  }
  const restore = replaceMethods(raw, replacements)
  return { report, restore }
}
