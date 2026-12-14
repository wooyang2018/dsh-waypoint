/**
 * Route ordinary sidebar and global "new session" actions for mirrored
 * workspaces to the remote agent instead of creating a local Agent in the
 * mirror anchor.
 *
 * The native workspace service resolves the current/recent workspace inside
 * `startSession` and then calls `openWorkspace`. Wrapping `startSession` alone
 * cannot see that resolution and can fall back to a native local blank. This
 * adapter marks only the synchronous `startSession` window and routes the
 * `openWorkspace` it reaches; ordinary workspace opens keep the native path.
 *
 * @module dsh-waypoint/client/routing
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostsApi } from './api.ts'
import { localizedError } from './errors.ts'
import type { Translate } from './locale.ts'
import { showToast } from './toast.ts'

interface StartSessionOptions {
  readonly agentPreset?: string
  readonly prompt?: unknown
  readonly whenDraftExists?: unknown
  readonly clearPreviousDraft?: boolean
}

type BeforeOpen = (sessionId: string) => void

interface WorkspaceService {
  startSession(workspaceId?: unknown, options?: StartSessionOptions): void
  openWorkspace?(workspaceId: unknown, beforeOpen?: BeforeOpen, options?: StartSessionOptions): Promise<unknown>
  openSession?(sessionId: unknown): void
}

/**
 * A Session the host created that this browser could not navigate to.
 *
 * Distinct from a creation failure because the two are different facts and want
 * different words: one says nothing was made, the other says it was made and could
 * not be shown. The previous single `try` reported both with
 * `toast.createSessionFailed` ("Could not create a session on the remote
 * workspace"), which was simply false for the second — and the user-visible cost is
 * that they retry a creation that already worked, making another draft each time.
 */
class SessionOpenFailure extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'SessionOpenFailure'
  }
}

/**
 * What one routed new-session attempt did.
 *
 * `local` means "this workspace is not mirrored, use the native path"; `handled`
 * means the remote side created the Session and this adapter opened it. Failures
 * are thrown rather than encoded, and the two possible ones stay distinguishable by
 * where they come from: the host refusing to create, or navigation throwing after
 * the creation succeeded.
 */
type RouteOutcome = 'handled' | 'local'

/** Install the sidebar routing adapter once per client mount. */
export function installNativeWorkspaceRouting(ctx: Context, api: HostsApi, t: Translate): void {
  const workspace = ctx.uiWorkspace as unknown as WorkspaceService | undefined
  if (workspace === undefined || typeof workspace.startSession !== 'function') return
  const originalStart = workspace.startSession.bind(workspace)
  const originalOpen = typeof workspace.openWorkspace === 'function'
    ? workspace.openWorkspace.bind(workspace)
    : undefined
  if (originalOpen === undefined) return
  let newSessionInFlight = false

  /**
   * Report one routed attempt's failure under its own name.
   *
   * Two sentences for two facts. `toast.createSessionFailed` was applied to both,
   * so an open that failed said the Session could not be created — after the host
   * had already created and announced it. The user's reasonable next move is to
   * click again, which makes another draft.
   */
  const reportFailure = (error: unknown): void => {
    const fallback = error instanceof SessionOpenFailure
      ? t('toast.openSessionFailed')
      : t('toast.createSessionFailed')
    showToast(localizedError(t, error, fallback))
  }

  workspace.startSession = (workspaceId, options) => {
    // The workspace-row + button passes only an explicit workspace id (and
    // possibly a preset). Route that directly so a workspace plus never takes
    // the native blank path.
    const hasDraftOptions = options !== undefined
      && Object.keys(options).some(key => key !== 'agentPreset')
    if (workspaceId !== undefined && !hasDraftOptions) {
      void route(api, String(workspaceId), undefined, options)
        .then(result => {
          if (result === 'local') originalStart(workspaceId, options)
        })
        .catch(reportFailure)
      return
    }
    // Global New Session, and explicit startSession calls carrying draft
    // options, need the native resolver/preparation callback. The native
    // `startSession` synchronously calls `openWorkspace`; route only that call.
    newSessionInFlight = true
    try {
      originalStart(workspaceId, options)
    } finally {
      newSessionInFlight = false
    }
  }

  workspace.openWorkspace = (workspaceId, beforeOpen, options) => {
    if (!newSessionInFlight || workspaceId === undefined) {
      return originalOpen(workspaceId, beforeOpen, options)
    }
    return route(api, String(workspaceId), beforeOpen, options).then(result => {
      if (result === 'local') {
        return originalOpen(workspaceId, beforeOpen, options)
      }
      return undefined
    }).catch(error => {
      reportFailure(error)
      throw error
    })
  }
}

/**
 * Create one blank on the host and show it.
 *
 * The two steps are deliberately not one `try`: `startBlankSession` already waits for
 * the browser's Session list to publish the id (`blank-visibility.ts`), so a failure
 * after it is a failure to *navigate*, not to create. Reporting the second as the
 * first was wrong twice over — it told the user nothing was created when something
 * was, and the cleanup it ran archived a draft that the archive path could not
 * actually retire, leaving rows nobody could see or remove.
 *
 * There is no cleanup on a failed open, on purpose. The draft is a real Session the
 * host announced: it is in the list, it holds the preset the click asked for, and
 * the next `+` in that workspace reuses it. Archiving it here would destroy work the
 * user did not ask to discard to tidy up after a navigation the browser can retry by
 * clicking the row.
 *
 * @param api - the browser API wrapper.
 * @param localWorkspaceId - the mirrored workspace the click named.
 * @param beforeOpen - native draft preparation; runs before navigation so the
 *   conversation mounts with its prompt already in place.
 * @param options - preset and draft options the click carried.
 * @returns `handled`, or `local` when the workspace is not mirrored.
 */
async function route(
  api: HostsApi,
  localWorkspaceId: string,
  beforeOpen: BeforeOpen | undefined,
  options: StartSessionOptions | undefined,
): Promise<RouteOutcome> {
  const state = await api.state()
  const mirrored = state.mirroredWorkspaces.find(workspace => workspace.id === localWorkspaceId)
  if (mirrored === undefined) return 'local'
  const host = state.hosts.find(item => item.id === mirrored.hostId)
  if (host === undefined || host.phase !== 'connected') {
    throw new Error('remote host is not connected')
  }
  const created = await api.startBlankSession(host.id, {
    localWorkspaceId,
    ...options?.agentPreset === undefined ? {} : { agentPreset: options.agentPreset },
  })
  try {
    // The native draft callback prepares prompt/attachments; it must run before
    // navigation so the blank is ready when the conversation mounts.
    beforeOpen?.(created.localSessionId)
    api.openSession(created.localSessionId)
  } catch (error) {
    // Named apart from a creation failure, and nothing is cleaned up: the draft is a
    // real Session the host announced, it holds the preset this click asked for, and
    // the next `+` in the workspace reuses it.
    throw new SessionOpenFailure(error)
  }
  return 'handled'
}
