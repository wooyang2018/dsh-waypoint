/**
 * Install the mirrored-Session gateway routing for native Forge panel methods.
 *
 * Only the Session- or SessionId-addressed entries in FORGE_PANEL_METHODS are
 * replaced. Global panels, provider readiness and URL-addressed review methods
 * remain the stock implementation on the local native controller. A mirrored
 * call never enters the stock method or any local worktree state; a local
 * Session is reflected straight into the stock method with the gateway's
 * per-call receiver so that `this.ctx.invocation` and cancellation survive.
 *
 * @module dsh-waypoint/remote/forge-controller
 */

import type { Context } from '@deepseek-ai/cordis'
import { FORGE_PANEL_METHODS, type ForgePanelMethod, type ForgePanelMethodSpec } from '@dsh-waypoint/protocol'
import type { RemoteForgePanels } from './forge.ts'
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
function trailing(args: unknown[], spec: ForgePanelMethodSpec): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  spec.fields.forEach((field, index) => {
    const value = args[index + 1]
    if (value !== undefined) values[field] = value
  })
  return values
}

/**
 * The Forge controller methods this installer replaces.
 *
 * The names are the one protocol table, not a second inventory. Every entry is
 * generated as an async method; follow and changesLens are async generators
 * and all unary methods are async. methodSignal says whether the generated
 * wire signature has a trailing cancellation signal.
 */
export const PATCHED_FORGE_METHODS: readonly ForgePanelMethod[] = FORGE_PANEL_METHODS.map(spec => spec.name)

/**
 * Install the routing patch over the live native Forge controller.
 *
 * @param _ctx - host context, retained for parity with the terminal installer.
 * @param controller - the live `forgePanel` service instance.
 * @param panels - remote adapter used for mirrored Sessions only.
 * @returns a restorer safe to call more than once.
 */
export function installRemoteForgeController(
  _ctx: Context,
  controller: object,
  panels: RemoteForgePanels,
): () => void {
  const replacements: Record<string, unknown> = {}
  for (const spec of FORGE_PANEL_METHODS) {
    const name = spec.name
    const stock = Reflect.get(controller, name)
    if (typeof stock !== 'function') continue
    if (spec.mode === 'call') {
      replacements[name] = function (this: unknown, ...input: unknown[]): Promise<unknown> {
        // worktreeCleanup is addressed directly by id, without a trailing signal.
        if (name === 'worktreeCleanup') {
          const localId = sessionIdOf(input[0])
          if (localId === undefined || !panels.owns(localId, name)) return delegate(this, stock, input)
          return panels.call(localId, name, trailing(input, spec))
        }
        // Every other call method ends with the generated cancellation signal.
        const signalIndex = input.length - 1
        const signal = input[signalIndex]
        const business = input.slice(0, signalIndex)
        const localId = sessionIdOf(business[0])
        if (localId === undefined || !panels.owns(localId, name)) return delegate(this, stock, input)
        return panels.call(localId, name, trailing(business, spec), signal instanceof AbortSignal ? signal : undefined)
      }
    } else {
      replacements[name] = async function* (this: unknown, ...input: unknown[]): AsyncGenerator<unknown> {
        const signal = input[input.length - 1]
        const business = input.slice(0, -1)
        const localId = sessionIdOf(business[0])
        if (localId === undefined || !panels.owns(localId, name)) {
          yield* delegate(this, stock, input) as AsyncIterable<unknown>
          return
        }
        yield* panels.watch(localId, name, trailing(business, spec), signal as AbortSignal)
      }
    }
  }
  return replaceMethods(controller, replacements)
}
