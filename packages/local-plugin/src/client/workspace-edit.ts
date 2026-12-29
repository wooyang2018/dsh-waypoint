/**
 * Route DSH's “Edit workspace” entry for mirrored workspaces to the plugin's
 * remote-folder dialog.
 *
 * Both native entry points — the workspace context menu's `workspace.edit`
 * provider and the Session panel's environment row — call
 * `ctx.uiWorkspace.editProject(workspaceId)`, so replacing that one instance
 * method redirects both without touching the menu, the Session panel or DSH's
 * `workspace.dialogs.directoryFlow` slot. A workspace that is not a mirror keeps
 * the stock dialog with its local picker and local checks: the native method is
 * called with its call-time receiver, exactly as if the wrapper were not there.
 *
 * @module dsh-waypoint/client/workspace-edit
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'
import { openMirrorWorkspaceEdit } from './mirror-workspace-edit.tsx'

interface WorkspaceService {
  editProject(workspaceId: unknown): void
}

/**
 * Install the `editProject` routing adapter once per client mount.
 *
 * `editProject` is synchronous (void), so mirror membership is read from an
 * in-memory snapshot maintained here rather than awaited per click: the last
 * `api.state()` answer decides immediately, and a first click before any answer
 * takes the native path while refreshing the snapshot for the next one.
 */
export function installWorkspaceEditRouting(ctx: Context, api: HostsApi, t: Translate): void {
  const workspace = ctx.uiWorkspace as unknown as WorkspaceService | undefined
  if (workspace === undefined || typeof workspace.editProject !== 'function') return
  const originalEdit = workspace.editProject
  let mirrored = new Set<string>()
  let loaded = false
  let pending: Promise<void> | undefined
  const refresh = (): Promise<void> => {
    if (pending !== undefined) return pending
    pending = api.state().then(state => {
      mirrored = new Set(state.mirroredWorkspaces.map(item => item.id))
      loaded = true
    }).catch(() => {
      // An unreachable Host API does not change what a workspace is; keep the
      // last answer and let the next click refresh again.
    }).finally(() => { pending = undefined })
    return pending
  }
  // Prime the snapshot at install; failures are swallowed above and retried on
  // each click until one succeeds.
  void refresh()

  workspace.editProject = function (this: unknown, workspaceId: unknown): void {
    const localId = typeof workspaceId === 'string' ? workspaceId : String(workspaceId)
    if (mirrored.has(localId)) {
      openMirrorWorkspaceEdit({ ctx, api, t }, localId)
      return
    }
    if (loaded) {
      originalEdit.call(this, workspaceId)
      return
    }
    // No snapshot yet: refresh once, then decide from the fresh answer. The
    // native path runs synchronously only when the workspace is known local.
    void refresh().then(() => {
      if (mirrored.has(localId)) openMirrorWorkspaceEdit({ ctx, api, t }, localId)
      else originalEdit.call(this, workspaceId)
    })
  }
}
