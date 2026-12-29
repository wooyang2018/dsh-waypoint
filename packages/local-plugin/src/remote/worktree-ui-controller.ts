/**
 * Install the mirrored-Session gateway routing for native `worktreeUi` methods.
 *
 * rc.1 moved the worktree lifecycle out of `forgePanel` into the Session-addressed
 * `worktreeUi` namespace. Only the methods in `WORKTREE_UI_METHODS` are replaced.
 * A mirrored call never enters the stock controller or any local worktree state
 * (the local anchor is an empty directory); a local Session is reflected straight
 * into the stock method with the gateway's per-call receiver so that
 * `this.ctx.invocation` and cancellation survive.
 *
 * The local `worktrees` refusal (`remote/worktree.ts`) stays as the safety net
 * for a misrouted local call; the normal mirrored path dispatches here.
 *
 * @module dsh-waypoint/remote/worktree-ui-controller
 */

import type { Context } from '@deepseek-ai/cordis'
import { WORKTREE_UI_METHODS, type WorktreeUiMethod, type WorktreeUiMethodSpec } from '@dsh-waypoint/protocol'
import type { RemoteWorktreeUiPanels } from './worktree-ui.ts'
import { replaceMethods } from './install.ts'

/** Extract the Session id from the native first parameter, live or wire shaped. */
function sessionIdOf(session: unknown): string | undefined {
  if (typeof session === 'string') return session === '' ? undefined : session
  if (typeof session === 'object' && session !== null) {
    const id = (session as { readonly id?: unknown }).id
    if (typeof id === 'string') return id === '' ? undefined : id
  }
  return undefined
}

/** Call the stock method with the call-time receiver, never an install-time binding. */
function delegate<Result>(receiver: unknown, method: (this: unknown, ...args: unknown[]) => Result, args: readonly unknown[]): Result {
  return Reflect.apply(method, receiver, args) as Result
}

/** The argument positions following the Session, in generated declaration order. */
function trailing(args: unknown[], spec: WorktreeUiMethodSpec): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  spec.fields.forEach((field, index) => {
    const value = args[index + 1]
    if (value !== undefined) values[field] = value
  })
  return values
}

/** Split the trailing cancellation signal off a native argument list. */
function splitSignal(input: unknown[]): { readonly business: unknown[]; readonly signal: AbortSignal | undefined } {
  const last = input[input.length - 1]
  if (last instanceof AbortSignal) return { business: input.slice(0, -1), signal: last }
  return { business: input, signal: undefined }
}

/** The worktreeUi controller methods this installer replaces. */
export const PATCHED_WORKTREE_UI_METHODS: readonly WorktreeUiMethod[] = WORKTREE_UI_METHODS.map(spec => spec.name)

/**
 * Install the routing patch over the live native worktree UI controller.
 *
 * @param _ctx - host context, retained for parity with the Forge installer.
 * @param controller - the live `worktreeUi` service instance.
 * @param panels - remote adapter used for mirrored Sessions only.
 * @returns a restorer safe to call more than once.
 */
export function installRemoteWorktreeUiController(
  _ctx: Context,
  controller: object,
  panels: RemoteWorktreeUiPanels,
): () => void {
  const replacements: Record<string, unknown> = {}
  for (const spec of WORKTREE_UI_METHODS) {
    const name = spec.name
    const stock = Reflect.get(controller, name)
    const hasStock = typeof stock === 'function'
    /** Reproduce the stock controller's own missing-method failure for a local call. */
    const missingStock = (): never => {
      throw new TypeError(`worktreeUi.${name} is not a function`)
    }
    if (spec.mode === 'call') {
      replacements[name] = function (this: unknown, ...input: unknown[]): Promise<unknown> {
        const { business, signal } = splitSignal(input)
        const localId = sessionIdOf(business[0])
        if (localId === undefined || !panels.owns(localId)) {
          return hasStock ? delegate(this, stock, input) : missingStock()
        }
        return panels.call(localId, name, trailing(business, spec), signal)
      }
    } else {
      replacements[name] = async function* (this: unknown, ...input: unknown[]): AsyncGenerator<unknown> {
        const { business, signal } = splitSignal(input)
        const localId = sessionIdOf(business[0])
        if (localId === undefined || !panels.owns(localId)) {
          if (hasStock) yield* delegate(this, stock, input) as AsyncIterable<unknown>
          else await Promise.reject(missingStock())
          return
        }
        yield* panels.watch(localId, name, trailing(business, spec), signal as AbortSignal)
      }
    }
  }
  // Install the forwarder regardless of whether the native controller exposes every
  // listed method: a mirror can still be served by the remote Host, and a local call
  // fails the way the stock method did.
  return replaceMethods(controller, replacements, undefined, { installMissing: true })
}
