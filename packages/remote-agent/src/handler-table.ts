/**
 * The route table behind `handleAgentRequest`.
 *
 * The dispatch used to be two `switch`es over `route.kind` inside the request
 * handler, plus a `POST_ONLY_KINDS` set that re-listed which kinds answered a
 * write. Three separate copies had to agree — the `AgentRoute` union, the POST
 * switch and that set — and none of them was derived from the others. Adding a
 * kind therefore compiled everywhere: the path matcher learned the new route,
 * the switch fell through to `default`, and a correctly implemented new route
 * went live as "<kind> does not accept POST". Nothing failed. The log line was
 * the same one a client mistake produces, so the route read as the caller's
 * error rather than as an omission here.
 *
 * One table keyed by `AgentRoute['kind']` replaces the three. Every route is
 * looked up, so a kind is answered by exactly what its entry says, and the
 * `satisfies` clause on the table makes a missing entry a compile error naming
 * the property instead of a 405 at request time.
 *
 * Each entry holds one handler per method it answers. One handler would not do:
 * `workspaces`, `sessions` and `terminals` answer both — a GET lists and a POST
 * creates — and the old code expressed that by having each kind appear in both
 * switches, which is the arrangement this table exists to make visible.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentRoute } from '@dsh-waypoint/protocol'
import type { RemoteAgentService } from './service.ts'

/** One decoded route narrowed to a single kind. */
export type RouteOf<K extends AgentRoute['kind']> = Extract<AgentRoute, { kind: K }>

/** The methods one route entry can answer. Anything else is a wrong-method request. */
export type RouteMethod = 'GET' | 'POST'

/**
 * What a handler is given besides its route.
 *
 * Passed rather than closed over so the table can be a module constant: a table
 * rebuilt per request would be one object per request to prove the same thing
 * on every call.
 */
export interface RequestScope {
  readonly ctx: Context
  readonly service: RemoteAgentService
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly url: URL
  /** `HEADER_HOST_ID`, parsed and validated. Defaults to `'local'`. */
  readonly hostId: string
}

/** One route's handlers, as the dispatcher reads them. */
export interface RouteHandlers {
  readonly GET?: (route: AgentRoute, scope: RequestScope) => Promise<void> | void
  readonly POST?: (route: AgentRoute, body: unknown, scope: RequestScope) => Promise<void> | void
}

/** Handlers as a caller writes them: narrowed to the entry's own kind. */
interface EntryHandlers<K extends AgentRoute['kind']> {
  readonly GET?: (route: RouteOf<K>, scope: RequestScope) => Promise<void> | void
  readonly POST?: (route: RouteOf<K>, body: unknown, scope: RequestScope) => Promise<void> | void
}

/**
 * Narrow a route to one kind, or report that the table was indexed wrongly.
 *
 * This is the runtime half of what `satisfies` already promises. The dispatcher
 * looks an entry up by `route.kind` while the handler it calls is typed for
 * exactly one kind, and TypeScript cannot connect those two facts on its own.
 * Asserting the kind in one place keeps them connected without a widening cast
 * at each of the 55 call sites.
 *
 * @param route - the decoded route.
 * @param kind - the kind the entry was filed under.
 */
function assertKind<K extends AgentRoute['kind']>(route: AgentRoute, kind: K): asserts route is RouteOf<K> {
  if (route.kind !== kind) {
    throw new Error(`route table indexed ${route.kind} as ${kind}`)
  }
}

/**
 * Build one table entry, narrowing each handler to the entry's own kind.
 *
 * Two overloads rather than one: an entry has to answer at least one method, so
 * `entry('health', {})` must be rejected here rather than at the first request
 * that reaches the kind.
 *
 * @param kind - the kind this entry answers.
 * @param handlers - one handler per method the route answers.
 * @returns the storable entry.
 */
export function entry<K extends AgentRoute['kind']>(
  kind: K,
  handlers: EntryHandlers<K> & { readonly GET: NonNullable<EntryHandlers<K>['GET']> },
): RouteHandlers
export function entry<K extends AgentRoute['kind']>(
  kind: K,
  handlers: EntryHandlers<K> & { readonly POST: NonNullable<EntryHandlers<K>['POST']> },
): RouteHandlers
export function entry<K extends AgentRoute['kind']>(
  kind: K,
  handlers: EntryHandlers<K>,
): RouteHandlers {
  const built: {
    GET?: (route: AgentRoute, scope: RequestScope) => Promise<void> | void
    POST?: (route: AgentRoute, body: unknown, scope: RequestScope) => Promise<void> | void
  } = {}
  if (handlers.GET !== undefined) {
    const handle = handlers.GET
    built.GET = (route, scope) => {
      assertKind(route, kind)
      return handle(route, scope)
    }
  }
  if (handlers.POST !== undefined) {
    const handle = handlers.POST
    built.POST = (route, body, scope) => {
      assertKind(route, kind)
      return handle(route, body, scope)
    }
  }
  return built
}
