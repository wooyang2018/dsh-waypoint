/**
 * Offer a mirrored Session's remote id in its sidebar row menu.
 *
 * The menu's own **Copy Session ID** copies the id the row is stored under on
 * this machine — the local projection — because it cannot know the row is a
 * projection at all. The id people paste into a prompt is the other one: the
 * Session that runs the conversation on the host, and the value every
 * remote-side tool (`remote_session_snapshot`, `remote_session_prompt`,
 * `remote_session_cancel`) expects.
 *
 * This adds a second item beside the native one instead of changing it. A local
 * Session's id is still the right answer for local search, so both stay
 * reachable and neither has to guess what the caller meant.
 *
 * The label deliberately names no host. `host/session/mirror` answers with
 * `hostLabel: host?.label ?? hostId`, so a removed host record arrives as an id
 * pretending to be a name and the client has no field that tells the two apart.
 * The row's workspace group already reads `<host label> · <title>`; a fake name
 * in a menu is worse than no name at all.
 *
 * @module dsh-waypoint/client/session-id-copy
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'
import { showToast } from './toast.ts'

/**
 * The Session row a menu was opened on, as the menu plugin hands it over.
 *
 * Declared here rather than imported: the context-menu package is a peer of the
 * DSH composition, not a dependency of this plugin, and these two fields are the
 * whole surface this module touches. `mirror-command-refusals.ts` reaches the
 * feedback and download services the same way.
 */
interface SessionMenuTarget {
  readonly sessionId: string
  readonly displayTitle: string
}

/** One action as the overlay consumes it: presentation here, callback below. */
interface SessionMenuAction {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string }
  readonly run: () => void
}

/** A plain-data contribution; `resolve` may answer later and may decline. */
interface SessionMenuContribution {
  readonly id: string
  readonly target: 'session'
  readonly order: number
  readonly resolve: (target: SessionMenuTarget) => readonly SessionMenuAction[] | Promise<readonly SessionMenuAction[]>
}

/** The registry service, narrowed to the one call used here. */
interface ContextMenusLike {
  register(contribution: SessionMenuContribution): () => void
}

/** Write one id to the clipboard; false when the page has none or refuses the write. */
async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * The remote id behind a row, or undefined when there is none to copy.
 *
 * A draft answers with its host but an empty id — the Session has not been
 * created on the host yet, so the local id is the only id and the native item
 * owns it. A failed lookup answers undefined too: a menu provider that rejects
 * becomes a persistent error card in the overlay, which is far worse than an
 * item that is simply absent.
 *
 * @param api - host API, whose `sessionMirror` is the authority on ownership.
 * @param localSessionId - the row's id on this machine.
 * @returns the materialized remote id, when there is one.
 */
async function remoteSessionOf(
  api: Pick<HostsApi, 'sessionMirror'>,
  localSessionId: string,
): Promise<string | undefined> {
  try {
    const target = await api.sessionMirror(localSessionId)
    if (target === null || target.remoteSessionId === '') return undefined
    return target.remoteSessionId
  } catch {
    return undefined
  }
}

/**
 * Register the copy action once per client mount.
 *
 * The contribution resolves for every Session row and returns nothing unless the
 * Host names a materialized remote Session, so a local row and a draft keep
 * exactly the menu they had. A composition without the context-menu plugin has
 * nothing to contribute to and stays silent.
 *
 * @param ctx - client context carrying the optional menu service.
 * @param api - host API, used to map a row to the Session behind it.
 * @param t - locale face for the label and the toast.
 */
export function installSessionIdCopy(
  ctx: Context,
  api: Pick<HostsApi, 'sessionMirror'>,
  t: Translate,
): void {
  ctx.inject(['contextMenus'], (scope) => {
    const menus = (scope as unknown as { contextMenus?: ContextMenusLike }).contextMenus
    if (menus === undefined || typeof menus.register !== 'function') return
    scope.effect(() => menus.register({
      id: 'waypoint.remoteSessionId',
      target: 'session',
      // The native Copy Session ID is `session.id` at 450; this sits beside it,
      // before archive (600), which brings its own separator.
      order: 455,
      resolve: async ({ sessionId }) => {
        const remoteSessionId = await remoteSessionOf(api, String(sessionId))
        if (remoteSessionId === undefined) return []
        return [{
          id: 'copy-remote',
          label: t('menu.copyRemoteSessionId'),
          icon: { key: 'workspace.copy' },
          run: () => {
            // The action owns its execution, so it reports rather than throws:
            // a rejection here would surface as the overlay's failure card.
            void copyText(remoteSessionId).then((copied) => {
              showToast(t(copied ? 'toast.remoteSessionIdCopied' : 'toast.sessionIdCopyFailed'))
            })
          },
        }]
      },
    }), 'dsh-waypoint: copy remote Session ID')
  })
}
