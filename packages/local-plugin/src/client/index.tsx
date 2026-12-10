/**
 * dsh-waypoint browser entry.
 *
 * Registers one Settings section and merges a mirrored Session's model catalog
 * into the shared directory every selector reads. The components talk only to
 * the injected API closure; the Cordis context stays in `apply`.
 *
 * @module dsh-waypoint/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { createHostsApi } from './api.ts'
import { RemoteDevelopmentPanel } from './RemoteDevelopmentPanel.tsx'
import { installNativeWorkspaceRouting } from './routing.ts'
import { installModelCatalogMerge } from './model-catalog-merge.ts'
import { installLoopbackLinkRouting } from './link-forwarding.ts'
import { installMirrorCommandRefusals } from './mirror-command-refusals.ts'
import { installMirrorGoalActivation } from './mirror-goal-activation.ts'
import { installSessionIdCopy } from './session-id-copy.ts'
import { NS, en, zh, type LocaleFace } from './locale.ts'
import { installPromotionPoll } from './promotion-poll.ts'
import { installWorkspaceAddMenu } from './workspace-add.ts'
import { installWorkspaceDirectoryFlow } from './workspace-flow.tsx'
import { installWorkspaceDeleteCopy } from './workspace-delete-copy.ts'

/** The Settings shell's slot registry and the authenticated connection. */
export const inject = ['slots', 'uiWorkspace', 'uiSession', 'locale']

/** Register the Remote development settings page. */
export function apply(ctx: Context): void {
  const api = createHostsApi(ctx)
  const locale = (ctx as unknown as { locale: LocaleFace }).locale
  ctx.effect(() => locale.register(NS, { zh, en }), 'dsh-waypoint: locale dictionaries')
  const t = locale.bind(NS)
  ctx.effect(() => {
    const schedule = globalThis.setTimeout
    if (typeof schedule !== 'function') return () => {}
    // The poll itself lives in `promotion-poll.ts`: its backoff, its notice
    // filter and its visibility handling are three separate behaviours with
    // three separate histories, and an effect body that reads `globalThis` can
    // be asserted by nothing. Everything it needs to be driven is a parameter.
    return installPromotionPoll(api, t, {
      schedule: (callback, ms) => schedule(callback, ms),
      cancel: handle => { globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>) },
      document: globalThis.document,
      currentSessionId: () => {
        const key = ctx.uiSession.adapter.current.getSnapshot().key
        return key === undefined ? undefined : String(key)
      },
      openSession: sessionId => { api.openSession(sessionId) },
    })
  }, 'dsh-waypoint: reveal promoted draft')
  installNativeWorkspaceRouting(ctx, api, t)
  // The directory-flow slot occupants are the primary route into the create
  // workspace dialog: DSH renders the "+" only while a hole is occupied, and the
  // owner contract replaces label matching. The click listener below is the
  // fallback for a surface whose occupant did not register (an older DSH, or a
  // shadowing rank taken by another plugin); it defers to the occupant.
  const workspaceFlow = installWorkspaceDirectoryFlow(ctx, api, t)
  ctx.effect(() => workspaceFlow.dispose, 'dsh-waypoint: workspace directory flow')
  installWorkspaceAddMenu(ctx, api, t, {
    servesSidebarFlow: () => workspaceFlow.occupies('sidebar.workspaces.directoryFlow'),
  })
  installLoopbackLinkRouting(ctx, api, t)
  installMirrorCommandRefusals(ctx, api, t)
  // The goal banner's activation read. Durable goal state already arrives in the
  // projection; only `activation` exists solely in the host's process, and a
  // replayed change always folds to `disarmed` here — so without this every
  // mirrored goal offers Resume for automation that is already armed remotely.
  ctx.effect(() => {
    const dispose = installMirrorGoalActivation(ctx, api)
    return () => dispose?.()
  }, 'dsh-waypoint: mirror goal activation')
  installSessionIdCopy(ctx, api, t)
  ctx.effect(() => installWorkspaceDeleteCopy(api), 'dsh-waypoint: mirrored workspace delete copy')
  // No client-side workspace-files proxy: the Host's Typert Gateway resolves a
  // Remote method with `Reflect.get(receiver, method)` on every call, so the
  // host-side adapter in `remote/files.ts` is already what the sidebar tree and
  // the document preview reach. See that module's header for the mechanism.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'remote-development',
    order: 76,
    label: () => t('settings.title'),
    locale: NS,
    inject: () => ({ api }),
  }, RemoteDevelopmentPanel))
  // Offer a mirrored Session's models by merging them into the shared
  // per-Session model directory, which every selector reads. Registering rows
  // into the composer seat's `options` slot does not work for this: the slot
  // only renders while that menu is on its root pane, and a skin that draws its
  // own menu never renders it at all.
  try {
    installModelCatalogMerge(ctx, api)
  } catch (error) {
    // A merge failure must not take the rest of the plugin down with it.
    console.warn('dsh-waypoint: model catalog merge unavailable:', error)
  }
}
