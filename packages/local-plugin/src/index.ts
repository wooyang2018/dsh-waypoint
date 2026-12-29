/**
 * dsh-waypoint host entry.
 *
 * Owns the host registry, SSH tunnels, the authenticated Connection RPC
 * channel used by the Settings page, and the model-facing remote tools.
 *
 * @module dsh-waypoint
 */

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-client-connection'
import { Config, resolveConfig, type Config as LocalConfig } from './config.ts'
import { RemoteMirrorService } from './mirror/service.ts'
import { assertAnsweringClientContract } from './mirror/answering-client.ts'
import { prefetchChangesSummary, RemoteChangesCache } from './remote/workspace-changes.ts'
import { RemoteForgePanels } from './remote/forge.ts'
import { RemoteWorktreeUiPanels } from './remote/worktree-ui.ts'
import { RemoteTerminals } from './remote/terminal.ts'
import { UNMEASURABLE_STOCK_SHAPES } from './remote/patch-contract.ts'
import { installSurfaceExecutor, type SurfaceRuntime } from './remote/surface-executor.ts'
import { RemoteHostsService } from './service.ts'


export const name = 'dsh-waypoint'

/**
 * Connection owns the authenticated `/api` carrier; credentials stay local.
 *
 * `agentLoop` is required because the mirror façades mint their scopes from
 * the AgentLoop service's context—the same parent a native Agent uses. That
 * context carries the dependency API DSH's built-in `agent/created` listeners
 * read on `agent.ctx` (tools, systemPrompt, llm, sessionProjections, …), so
 * the façades follow DSH's agent runtime instead of duplicating its service
 * list in this plugin's `inject`.
 */
export const inject = ['connection', 'credentials', 'workspaceRegistry', 'agents', 'sessions', 'agentLoop']

export { Config }
export type { LocalConfig }
export { RemoteHostsService } from './service.ts'
export { HOST_API_PATH } from './host-api/contract.ts'

/** Mount the host registry and its extension points. */
export async function apply(ctx: Context, config: LocalConfig = {}): Promise<void> {
  // The card bridges cannot answer a forwarded waterfall without this probe;
  // fail before a mirror or host service exists rather than after startup.
  assertAnsweringClientContract(ctx)
  const resolved = resolveConfig(config)
  /**
   * The client platform every path decision is made for.
   *
   * One constant rather than a reading at each site, so the adapters cannot disagree
   * and a test can inject another. It is a value here rather than a parameter of
   * `apply` because DSH calls `apply` itself; the seam that matters for testing is the
   * one on the installers below and on `RemoteMirrorService`.
   */
  const platform: NodeJS.Platform = process.platform
  // The optional Timeline service may be mounted after this plugin in the
  // same profile. Read it at connect time instead of snapshotting presence
  // during apply, so a delayed Timeline still makes the remote eligible.
  let localTimeline = false
  const service = new RemoteHostsService(ctx, resolved, {
    localTimeline: () => localTimeline || (ctx.get('timeline') as unknown !== undefined),
    resolveModelKey: async () => {
      try {
        const resolvedKey = await ctx.credentials.resolve(credentialRef(resolved.modelCredentialRef))
        return resolvedKey?.value
      } catch (error) {
        ctx.logger.warn('dsh-waypoint: could not resolve %s: %s', resolved.modelCredentialRef, String(error))
        return undefined
      }
    },
  })
  const catalogInvalidators = new Set<(sessionId?: string, hostId?: string) => void>()
  const mirrors = new RemoteMirrorService(ctx, service, resolved)
  const forgePanels = new RemoteForgePanels(ctx, service, mirrors)
  const worktreePanels = new RemoteWorktreeUiPanels(ctx, service, mirrors)
  ctx.effect(
    () => ctx.on('dsh-waypoint/host-disconnected', hostId => mirrors.forgetWorktreeArchiveReceipts(hostId)),
    'dsh-waypoint: forget worktree archive receipts on disconnect',
  )
  mirrors.setCatalogInvalidator((sessionId, hostId) => {
    for (const invalidate of catalogInvalidators) invalidate(sessionId, hostId)
  })
  // Shared between the mirror's prefetch hook and the workspaceChanges
  // replacement, so the summary is already cached when the event lands.
  const changesCache = new RemoteChangesCache()
  mirrors.setChangesPrefetch((sessionId, target) => prefetchChangesSummary(
    service,
    changesCache,
    sessionId,
    target,
  ))
  const terminals = new RemoteTerminals(ctx, service, mirrors, resolved.stateDir)
  ctx.effect(
    () => ctx.on('dsh-waypoint/security-changed', state => {
      if (!state.effective.allowRemoteTerminal) void terminals.closeOwned()
    }),
    'dsh-waypoint: close remote terminals when security policy disables them',
  )
  ctx.effect(
    () => async () => {
      await terminals.dispose()
      try {
        await mirrors.dispose()
      } finally {
        await service.dispose()
      }
    },
    'dsh-waypoint: tunnel and mirror lifecycle',
  )

  // Install mirror ownership before the first host-store or connection await,
  // then bring each service up in dependency order: the mirror loads its
  // workspace bindings and subscribes before hosts can connect, hosts then load
  // the registry and start auto-connect, terminals load their owned records, and
  // the first sync reconciles whatever is already connected.
  await mirrors.start()
  await service.start()
  await terminals.start()
  await mirrors.sync()

  // Every Host adapter is selected and installed from the single Surface
  // Manifest through one generic executor. The executor owns service
  // injection, stock-contract checks, lifecycle and restore; typed handlers
  // only translate their domain action. The descriptor-driven enforcement row
  // runs inside the same table and covers any descriptor without an active
  // domain adapter.
  const runtime: SurfaceRuntime = {
    mirrors,
    service,
    resolved,
    platform,
    terminals,
    forgePanels,
    worktreePanels,
    changesCache,
    catalogInvalidators,
    setLocalTimeline: present => { localTimeline = present },
  }
  installSurfaceExecutor(ctx, runtime)

  // What the stock-shape check does *not* cover, said once at startup rather than
  // left for someone to infer from a missing table. Every entry names a service whose
  // methods have no runtime property to measure; the reason travels with it.
  const unmeasurable = Object.entries(UNMEASURABLE_STOCK_SHAPES)
  if (unmeasurable.length > 0) {
    ctx.logger.debug(
      'dsh-waypoint: %d replaced service(s) are name-checked only (no stock arity to compare): %s',
      unmeasurable.length,
      unmeasurable.map(([service, reason]) => `${service} — ${reason}`).join('; '),
    )
  }

  ctx.logger.info(
    'dsh-waypoint: %d host(s), state in %s',
    service.list().length,
    resolved.stateDir,
  )
}
