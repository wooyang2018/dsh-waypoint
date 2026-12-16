/**
 * Pure projections from DSH workspace/session records to wire values.
 *
 * These functions deliberately accept structural shapes instead of importing
 * DSH classes, so the projection can be exercised against the exact code the agent
 * uses without booting Cordis.
 *
 * @module dsh-waypoint-agent/projection
 */

import type {
  RemoteSessionEvent,
  RemoteSessionSummary,
  RemoteWorkspace,
} from '@dsh-waypoint/protocol'

/** Structural workspace shape shared by `Workspace` and test fakes. */
export interface WorkspaceLike {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  /** How many accounted Sessions the host archived. */
  readonly archivedSessionCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Structural session header shape.
 *
 * `origin` carries DSH's whole vocabulary rather than the one member this agent
 * acts on. The wire field is a closed set, so narrowing it here would make a side
 * conversation or a rewind child fail to project — and what fails is the session
 * *list*, not one row: the guard rejects the whole answer.
 */
export interface SessionHeaderLike {
  readonly id: string
  readonly createdAt: number
  readonly cwd?: string
  /**
   * What produced this session, when it was not a person.
   *
   * DSH widened this from `'subagent'` to `'subagent' | 'side' | 'rewind'`, and this
   * mirror only needs to *carry* the value through — nothing here branches on it. It
   * is spelled as a union rather than `string` so a future value DSH adds fails the
   * build here instead of being silently narrowed downstream.
   */
  readonly origin?: SessionOriginLike
  readonly parentSession?: string
}

/** DSH's `SessionOrigin`, restated structurally to avoid a nominal import. */
export type SessionOriginLike = 'subagent' | 'side' | 'rewind'

/** Project one workspace record. */
export function projectWorkspace(workspace: WorkspaceLike): RemoteWorkspace {
  return {
    workspaceId: workspace.id,
    path: workspace.path,
    title: workspace.title,
    sessionIds: [...workspace.sessionIds],
    archivedSessionCount: workspace.archivedSessionCount,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  }
}

/** Project the whole registry order. */
export function projectWorkspaces(workspaces: readonly WorkspaceLike[]): RemoteWorkspace[] {
  return workspaces.map(projectWorkspace)
}

/** The workspace-membership fields needed to assign a Session to its owner. */
export interface WorkspaceOwnerLike {
  readonly id: string
  readonly sessionIds: readonly string[]
}

/**
 * Find the workspace owning a session id.
 *
 * Membership comes from the registry account itself, not from the grouping
 * projection: an archived Session still belongs to its workspace even though
 * the sidebar list excludes it.
 */
export function findWorkspaceId(
  workspaces: readonly WorkspaceOwnerLike[],
  sessionId: string,
): string | null {
  for (const workspace of workspaces) {
    if (workspace.sessionIds.includes(sessionId)) return workspace.id
  }
  return null
}

/** Project one session summary. */
export function projectSession(input: {
  readonly header: SessionHeaderLike
  readonly live: boolean
  readonly eventCount: number | null
  readonly workspaceId: string | null
}): RemoteSessionSummary {
  return {
    sessionId: input.header.id,
    workspaceId: input.workspaceId,
    cwd: input.header.cwd ?? null,
    createdAt: new Date(input.header.createdAt).toISOString(),
    live: input.live,
    eventCount: input.eventCount,
    ...input.header.origin === undefined ? {} : { origin: input.header.origin },
    ...input.header.parentSession === undefined ? {} : { parentSession: input.header.parentSession },
  }
}

/** Take the newest `limit` entries and report whether older ones were dropped. */
export function takeTail<T>(items: readonly T[], limit: number): { items: T[]; truncated: boolean } {
  if (limit <= 0) return { items: [], truncated: items.length > 0 }
  if (items.length <= limit) return { items: [...items], truncated: false }
  return { items: items.slice(items.length - limit), truncated: true }
}

/**
 * The `developer/message` payload a mirror may replay.
 *
 * `headerSeq` refers to a request/header sequence in the *remote* log. A mirror
 * renumbers events, so replaying that remote number makes the local Session
 * reject the developer message. Tool-addition blocks also require the historical
 * header; a mirror does not rebuild model tool state from these events, so any
 * text is kept and the tool-change blocks and the header reference are dropped.
 *
 * @param data - the event's data, whatever shape it arrived in.
 * @returns a copy safe to replay locally.
 */
function stripDeveloperMessage(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return data
  const copy = { ...(data as Record<string, unknown>) }
  delete copy.headerSeq
  const message = copy.message
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return copy
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return copy
  copy.message = {
    ...(message as Record<string, unknown>),
    content: content.filter(block => {
      const type = typeof block === 'object' && block !== null ? (block as { type?: unknown }).type : undefined
      return type !== 'tool-addition' && type !== 'tool-removal'
    }),
  }
  return copy
}

/** Convert one DSH session event to its wire shape. */
export function toWireEvent(event: {
  readonly seq: number
  readonly type: string
  readonly time: number
  readonly data: unknown
}): RemoteSessionEvent {
  const surface = event as unknown as {
    readonly surfaceOp?: RemoteSessionEvent['surfaceOp']
    readonly sourceEventSeqs?: readonly number[]
    readonly ignorable?: true
  }
  // The one event whose data is rewritten on the way out; everything else is a
  // field copy, which is why this is a named function instead of an inline IIFE
  // inside a ternary.
  const data = event.type === 'developer/message' ? stripDeveloperMessage(event.data) : event.data
  return {
    seq: event.seq,
    type: event.type,
    time: event.time,
    data: data as RemoteSessionEvent['data'],
    ...surface.surfaceOp === undefined ? {} : { surfaceOp: surface.surfaceOp },
    ...surface.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: surface.sourceEventSeqs },
    // Copied because the mirror re-appends this event and DSH reads the marker to
    // decide whether an unrecognized type may be skipped. See
    // `RemoteSessionEvent.ignorable`.
    ...surface.ignorable === true ? { ignorable: true as const } : {},
  }
}
