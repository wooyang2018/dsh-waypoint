/**
 * Refuse the two "about this Session" actions a mirrored Session cannot own.
 *
 * `/export` and `feedback` both read or write the Session log, and a mirrored
 * Session's log lives on the machine that runs the conversation: the local copy
 * is a projection with no persisted log behind it. Running them here fails —
 * the ZIP download answers `session not found`, and a feedback record lands in a
 * projection the next rebuild discards — so the honest answer is to say where
 * the action works and do nothing.
 *
 * Three surfaces reach these actions without a command line, and none of them
 * passes through the Host's command executor:
 *
 * - the header menu's **Feedback** item, which calls `feedbackUi.openSession`;
 * - a bare `/feedback` in the composer, whose client decoration opens the same
 *   dialog;
 * - the header menu's **Download** item, which calls `sessionLogDownload.download`
 *   directly.
 *
 * Typed `/feedback <text>` and `/export` are refused on the Host instead (see
 * `remote/catalog.ts`); this module covers the surfaces the Host never sees.
 *
 * @module dsh-waypoint/client/mirror-command-refusals
 */

import type { Context } from '@deepseek-ai/cordis'
import type { MirrorTarget } from '../host-api/contract.ts'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'
import { formatUiText } from './errors.ts'
import { showToast } from './toast.ts'

/** The feedback dialog opener another client plugin provides. */
interface FeedbackUiLike {
  openSession(sessionId: string): void
}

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
  ctx.inject(['feedbackUi'], scope => {
    const ui = (scope as unknown as { feedbackUi?: FeedbackUiLike }).feedbackUi
    if (ui === undefined || typeof ui.openSession !== 'function') return
    const original = ui.openSession.bind(ui)
    scope.effect(() => {
      ui.openSession = (sessionId: string) => {
        void api.sessionMirror(String(sessionId))
          .then(target => {
            if (onAnotherMachine(target)) {
              showToast(formatUiText(t, {
                key: 'error.mirrorSessionFeedbackUnsupported',
                params: { host: target?.hostLabel ?? '' },
              }))
              return
            }
            original(sessionId)
          })
          .catch(() => { original(sessionId) })
      }
      return () => { ui.openSession = original }
    }, 'dsh-waypoint: refuse session feedback for mirrors')
  })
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
