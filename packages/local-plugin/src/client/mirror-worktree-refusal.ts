/**
 * Stop Forge's worktree controls for mirrored Sessions before they create a
 * local request or start a local worktree operation.
 *
 * The Host-side worktree service also refuses these calls; this client guard
 * exists so the user gets the waypoint explanation instead of Forge's generic
 * "worktree option could not change" toast and never opens a naming dialog.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostsApi } from './api.ts'
import { formatUiText } from './errors.ts'
import type { Translate } from './locale.ts'
import { showToast } from './toast.ts'

interface RemoteResult<T> {
  readonly ok: boolean
  readonly value?: T
}

interface ForgePanelFace {
  requestWorktree(sessionId: string, from: string | null, name: string | null): Promise<RemoteResult<void>>
  restoreWorktree(sessionId: string): Promise<RemoteResult<void>>
  retryWorktree(sessionId: string, fetch: boolean): Promise<RemoteResult<void>>
  continueInProject(sessionId: string): Promise<RemoteResult<void>>
}

const GUARDED = ['requestWorktree', 'restoreWorktree', 'retryWorktree', 'continueInProject'] as const

const noopSuccess = { ok: true, value: undefined }

export function installMirrorForgeWorktreeRefusal(
  _ctx: Context,
  face: ForgePanelFace,
  api: HostsApi,
  t: Translate,
): () => void {
  const originals: Partial<Record<(typeof GUARDED)[number], unknown>> = {}
  let active = true
  for (const method of GUARDED) {
    const original = face[method]
    if (typeof original !== 'function') continue
    originals[method] = original
    ;(face as unknown as Record<string, unknown>)[method] = async (...args: unknown[]): Promise<RemoteResult<void>> => {
      const sessionId = typeof args[0] === 'string' ? args[0] : undefined
      if (sessionId !== undefined) {
        try {
          const target = await api.sessionMirror(sessionId)
          if (target !== null) {
            showToast(formatUiText(t, { key: 'error.mirrorWorktreeUnsupported' }))
            return noopSuccess
          }
        } catch {
          // If ownership cannot be read, let the Host guard decide; it still
          // refuses a mirrored Session and only a local one reaches git.
        }
      }
      return await Reflect.apply(original as (...params: unknown[]) => Promise<RemoteResult<void>>, face, args)
    }
  }
  return () => {
    if (!active) return
    active = false
    for (const method of GUARDED) {
      const original = originals[method]
      if (original === undefined) continue
      ;(face as unknown as Record<string, unknown>)[method] = original
    }
  }
}
