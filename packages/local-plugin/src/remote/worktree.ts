/**
 * Refuse Git worktree operations for mirrored Sessions.
 *
 * Native Forge panel calls for mirrored Sessions are routed to the owning host
 * by `remote/forge-controller.ts`. This is only the local safety net: if a
 * native or third-party caller still hands a mirrored Session to this local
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
  create(agent: unknown, ...args: unknown[]): Promise<unknown>
  restore(agent: unknown, ...args: unknown[]): Promise<unknown>
  enter(agent: unknown, ...args: unknown[]): Promise<unknown>
  exit(agent: unknown, ...args: unknown[]): Promise<unknown>
}

const WORKTREE_METHODS = ['create', 'restore', 'enter', 'exit'] as const

function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const session = (agent as { session?: { id?: unknown } }).session
  const id = session?.id ?? (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Install the worktree refusal over the optional rc5 `worktrees` service.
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
    replacements[method] = async (agent: unknown, ...args: unknown[]): Promise<unknown> => {
      const id = sessionIdOf(agent)
      if (id !== undefined && mirrors.mirrorFor(id) !== undefined) throw refused()
      return await Reflect.apply(original as (...params: unknown[]) => Promise<unknown>, service, [agent, ...args])
    }
  }
  return replaceMethods(service as unknown as object, replacements)
}

function refused(): LocalError {
  return new LocalError(
    'mirror/unsupported',
    'a local worktree operation received a mirrored Session and was stopped before touching local files; route it through the remote Forge panel',
    { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
  )
}
