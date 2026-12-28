/**
 * Refuse Git worktree operations for mirrored Sessions.
 *
 * The rc.1 worktree lifecycle (`worktreeUi/*`) is refused for mirrored Sessions
 * by the surface guard rather than forwarded. This is the local safety net: if
 * a native or third-party caller still hands a mirrored Session to this local
 * checkout service, stop before a local child or filesystem operation runs.
 * Its error is not a product capability message and no normal routed path
 * should reach it.
 *
 * @module dsh-waypoint/remote/worktree
 */

import type { Context } from '@deepseek-ai/cordis'
import { LocalError } from '../errors.ts'
import type { SessionRoutingPort } from '../mirror/contracts.ts'
import { replaceMethods } from './install.ts'

interface WorktreeServiceLike {
  [method: string]: unknown
}

/**
 * Session-addressed `worktrees` operations, covering the rc.5 lifecycle verbs
 * and the rc.1 surface the worktree UI and its scheduler carry
 * (`request`, `cancel`, `stopCreation`, `retry`, `restoreMissing`,
 * `continueInProject`, `holdTurn`, `inspectSource`, `checkMissing`,
 * `baseBranches`, `sessionState`, `cleanupOf`). The first argument is the
 * Agent or Session, except `cleanupOf(sessionId, revision)`, which names the
 * Session by id.
 */
const WORKTREE_METHODS = [
  'create',
  'restore',
  'enter',
  'exit',
  'request',
  'cancel',
  'stopCreation',
  'retry',
  'restoreMissing',
  'continueInProject',
  'holdTurn',
  'inspectSource',
  'checkMissing',
  'baseBranches',
  'sessionState',
  'cleanupOf',
] as const

function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const session = (agent as { session?: { id?: unknown } }).session
  const id = session?.id ?? (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Install the worktree refusal over the optional rc.1 `worktrees` service.
 *
 * @param ctx - Host context.
 * @param mirrors - decides which Sessions belong to a remote host.
 * @returns a restorer that is safe to call twice.
 */
export function installMirroredWorktreeRefusal(ctx: Context, mirrors: SessionRoutingPort): () => void {
  const service = ctx.get('worktrees') as unknown as WorktreeServiceLike | undefined
  if (service === undefined) return () => {}
  const replacements: Record<string, unknown> = {}
  for (const method of WORKTREE_METHODS) {
    const original = Reflect.get(service, method)
    if (typeof original !== 'function') continue
    const target = original as (...params: unknown[]) => unknown
    const idOf = (agent: unknown): string | undefined => method === 'cleanupOf'
      ? typeof agent === 'string' && agent !== '' ? agent : undefined
      : sessionIdOf(agent)
    // Keep the stock callable shape (sync or async): the rc.1 surface mixes
    // both, and a wrapper that is always async changes the contract for a sync
    // caller.
    replacements[method] = target.constructor.name === 'AsyncFunction'
      ? async (agent: unknown, ...args: unknown[]): Promise<unknown> => {
          const id = idOf(agent)
          if (id !== undefined && mirrors.mirrorFor(id) !== undefined) throw refused()
          return await Reflect.apply(target, service, [agent, ...args])
        }
      : (agent: unknown, ...args: unknown[]): unknown => {
          const id = idOf(agent)
          if (id !== undefined && mirrors.mirrorFor(id) !== undefined) throw refused()
          return Reflect.apply(target, service, [agent, ...args])
        }
  }
  return replaceMethods(service as unknown as object, replacements)
}

function refused(): LocalError {
  return new LocalError(
    'mirror/unsupported',
    'a local worktree operation received a mirrored Session and was stopped before touching local files; mirrored worktree lifecycle forwarding is not available in this build',
    { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
  )
}
