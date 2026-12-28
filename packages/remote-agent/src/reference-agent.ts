/**
 * Resolve the Agent that answers an `@` reference query.
 *
 * rc5's native reference UI only asks for candidates after the Session is open;
 * opening a Session resumes a cold Agent. A mirrored Session is open locally
 * while its remote Agent may still be cold after a Host restart, so the remote
 * route resolves through the same `sessionController.resolveAgent` path every
 * other session-scoped read uses. An unknown Session still answers no
 * candidates; a cold existing Session is resumed exactly as the native UI
 * would resume it on open.
 *
 * @module dsh-waypoint-agent/reference-agent
 */

import type { Context } from '@deepseek-ai/cordis'

interface SessionControllerLike {
  resolveAgent?(id: string): Promise<{ readonly agent?: unknown; readonly error?: unknown }>
}

interface AgentLookup {
  get(id: string): unknown
}

/**
 * Resolve one Session to its live Agent, resuming a cold Session when the Host
 * exposes `sessionController.resolveAgent`. Returns undefined for an unknown
 * Session or a Host that cannot resolve it.
 */
export async function resolveReferenceAgent(ctx: Context, sessionId: string): Promise<unknown | undefined> {
  const controller = ctx.get('sessionController') as unknown as SessionControllerLike | undefined
  if (controller?.resolveAgent !== undefined) {
    try {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved.agent !== undefined) return resolved.agent
    } catch {
      // An unknown or unresolvable Session is an empty candidate list, not a
      // failure of the `@` menu.
    }
  }
  return (ctx.get('agents') as unknown as AgentLookup | undefined)?.get(sessionId)
}
