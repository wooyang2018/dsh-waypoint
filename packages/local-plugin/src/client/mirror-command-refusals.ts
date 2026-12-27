/**
 * Refuse `/export` on a mirrored Session, where the local copy has no persisted log.
 *
 * `/export` reads the Session log, and a mirrored Session's log lives on the
 * machine that runs the conversation: the local copy is a projection with no
 * persisted log behind it, so the ZIP download answers `session not found`. The
 * honest answer is to say where the action works and do nothing.
 *
 * The header menu's **Download** item reaches this action without a command line
 * and does not pass through the Host's command executor; this module covers that
 * surface. Typed `/export` is refused on the Host instead (see
 * `remote/catalog.ts`). rc5's companion **Copy as Markdown** action is also
 * local to the browser, but its `SessionMarkdownCopyController` is a private
 * variable created inside the export client plugin's `apply`, with no Context
 * service name; its Header menu callback closes over that instance. The public
 * `contextMenus.resolve` is not the path the built-in popup uses (it calls the
 * registry internally), so this module does not claim to intercept it: the
 * reliable mirror guard for that action is Host-side on `GET /api/session.markdown`
 * (see `remote/http-guard.ts`). Feedback
 * used to be refused here too because its record had nowhere to go; it is now
 * forwarded to the host, so the dialog opens as it does for a local Session and
 * its writes travel to the owner of the log.
 *
 * @module dsh-waypoint/client/mirror-command-refusals
 */

import type { Context } from '@deepseek-ai/cordis'
import type { MirrorTarget } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'
import { formatUiText } from './errors.ts'
import { showToast } from './toast.ts'

/** The download controller another client plugin provides. */
interface DownloadControllerLike {
  download(sessionId: string): Promise<void>
}

/**
 * Whether a Session's log belongs to another machine.
 *
 * A draft answers with its host but no remote Session id: it is still an
 * ordinary local Session, so the action must keep working for it.
 * @param target - the mirror lookup answer.
 * @returns whether the record names a materialized remote Session.
 */
function onAnotherMachine(target: MirrorTarget): boolean {
  return target !== null && target.remoteSessionId !== ''
}

/**
 * Install the refusals once per client mount.
 *
 * Each patch is installed inside `ctx.inject`, so it only ever targets a service
 * that is actually mounted: a composition without the feedback or export client
 * plugin has nothing to refuse. Every lookup falls back to the original method
 * when the Host cannot answer — an unreachable Host proves nothing about the
 * Session, and the Host-side refusal still covers a materialized mirror.
 *
 * @param ctx - browser context carrying the optional services.
 * @param api - host API, whose `sessionMirror` is the authority on ownership.
 * @param t - locale face for the toast text.
 */
export function installMirrorCommandRefusals(ctx: Context, api: HostsApi, t: Translate): void {
  ctx.inject(['sessionLogDownload'], scope => {
    const controller = (scope as unknown as { sessionLogDownload?: DownloadControllerLike }).sessionLogDownload
    if (controller === undefined || typeof controller.download !== 'function') return
    const original = controller.download.bind(controller)
    scope.effect(() => {
      controller.download = (sessionId: string) => api.sessionMirror(String(sessionId))
        .then(target => {
          if (onAnotherMachine(target)) {
            showToast(formatUiText(t, {
              key: 'error.mirrorExportUnsupported',
              params: { host: target?.hostLabel ?? '' },
            }))
            return undefined
          }
          return original(sessionId)
        })
        .catch(() => original(sessionId))
      return () => { controller.download = original }
    }, 'dsh-waypoint: refuse export for mirrors')
  })

}
