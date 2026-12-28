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
import { registerHostApi } from './host-api/handler.ts'
import { RemoteMirrorService } from './mirror/service.ts'
import { assertAnsweringClientContract } from './mirror/answering-client.ts'
import { installRemoteSessionArchive, checkArchiveContract } from './remote/archive.ts'
import { installRemoteSessionRename, checkRenameContract } from './remote/rename.ts'
import { installRemoteTitleServiceGuard } from './remote/title-service-guard.ts'
import { installRemoteWorkspaceRename, checkWorkspaceRenameContract } from './remote/workspace-rename.ts'
import { installRemoteOfficeKitRefusal, installRemoteWorkspaceFiles } from './remote/files.ts'
import { installRemoteConfine } from './remote/sandbox.ts'
import { installRemoteSandboxPolicy } from './remote/sandbox-policy.ts'
import { installRemoteFileSystem } from './remote/fs.ts'
import { installRemoteSubprocess } from './remote/subprocess.ts'
import { installRemoteWorkspaceChanges, prefetchChangesSummary, RemoteChangesCache } from './remote/workspace-changes.ts'
import { checkPatchContract, checkStockShape, describePatchContract, REQUIRED_COMMAND_METHODS, REQUIRED_FILE_REFERENCE_METHODS, REQUIRED_FS_METHODS, REQUIRED_SANDBOX_METHODS, REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS, REQUIRED_SKILL_CATALOG_METHODS, REQUIRED_SUBPROCESS_METHODS, REQUIRED_WORKING_DIRECTORY_METHODS, REQUIRED_WORKSPACE_CHANGES_METHODS, COMMAND_SIGNATURES, FILE_REFERENCE_METHOD_SIGNATURES, FS_METHOD_SIGNATURES, SANDBOX_SIGNATURES, SESSION_CONTROLLER_QUEUE_SIGNATURES, SKILL_CATALOG_METHOD_SIGNATURES, SUBPROCESS_SIGNATURES, TERMINAL_CONTROLLER_METHOD_SIGNATURES, UNMEASURABLE_STOCK_SHAPES, WORKING_DIRECTORY_SIGNATURES, WORKSPACE_CHANGES_SIGNATURES, WORKSPACE_FILE_METHOD_SIGNATURES, type StockMethodSignature } from './remote/patch-contract.ts'
import { installRemoteTerminalController, PATCHED_TERMINAL_METHODS } from './remote/terminal-controller.ts'
import { installRemoteCatalog } from './remote/catalog.ts'
import { installRemoteWorkingDirectory } from './remote/working-directory.ts'
import { installRemoteFileReferences } from './remote/file-references.ts'
import { installMirroredWorktreeRefusal } from './remote/worktree.ts'
import { RemoteForgePanels } from './remote/forge.ts'
import { installRemoteForgeController } from './remote/forge-controller.ts'
import { installRemoteSessionQueue } from './remote/session-queue.ts'
import { installHttpGuard } from './remote/http-guard.ts'
import { installProjectionOverlay } from './remote/projection-bridge.ts'
import { installMirrorTimelineStorageGate } from './remote/timeline-storage-guard.ts'
import { RemoteTerminals } from './remote/terminal.ts'
import {
  installMirroredApprovalPolicy,
  installMirroredPermissionPreset,
  installMirroredGoals,
  installMirroredJobs,
  installMirroredMessageFeedback,
  installMirroredModelSelection,
  installMirroredPathOpening,
  installMirroredSessionFeedback,
  installMirroredSessionFork,
  installMirroredSubagentControl,
  installMirroredTeamMode,
  installMirroredToolResultStream,
  installMirroredAgentPreset,
  installMirroredSessionReferences,
  installMirroredUserQuestionAnswer,
  reportUnclassifiedNamespaces,
} from './remote/namespaces.ts'
import { installSurfaceEnforcement } from './remote/surface-enforcement.ts'
import { buildSurfaceManifest, manifestGaps } from './remote/surface-manifest.ts'
import { RemoteHostsService, type AdapterRoutingState } from './service.ts'
import { installRemoteToolGuards, registerRemoteTools } from './tools.ts'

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
  ctx.effect(
    () => mirrors.setForgeArchiveReceipts(() => {}),
    'dsh-waypoint: Forge archive receipts',
  )
  ctx.effect(
    () => ctx.on('dsh-waypoint/host-disconnected', hostId => {
      mirrors.forgetForgeArchiveReceipts(hostId)
    }),
    'dsh-waypoint: forget Forge archive receipts on disconnect',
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

  // Bind the local titler to the mirror's ownership authority before the
  // first Session is mounted. If DSH moved the private title-callback methods,
  // report the refusal; the Session-level append guard remains the write
  // boundary, never a silent local fallback.
  ctx.inject(['sessionTitle'], child => {
    child.effect(() => {
      const outcome = installRemoteTitleServiceGuard(child, mirrors)
      if (!outcome.report.active) {
        ctx.logger.warn(
          'dsh-waypoint: local session title protection is inactive (%s); mirrored titles remain remote-only and the Session write guard refuses local title appends',
          outcome.report.missing.map(item => `${String(item.method)}:${String(item.reason)}`).join(', '),
        )
      }
      return outcome.restore
    }, 'dsh-waypoint: mirrored title service protection')
  })
  // Install mirror ownership before the first host-store or connection await.
  await mirrors.start()
  await service.start()
  await terminals.start()
  await mirrors.sync()
  installChecked(ctx, {
    service: 'workspaceFiles',
    label: 'remote workspace files',
    warning: 'dsh-waypoint: remote file routing is %s; mirrored workspaces will show the empty local anchor',
    routing: state => { service.setFileRouting(state) },
    signatures: WORKSPACE_FILE_METHOD_SIGNATURES,
  }, child => installRemoteWorkspaceFiles(child, mirrors, service, undefined, platform))
  // The Forge panel reads a mirrored checkout through `ctx.subprocess` (Git) and
  // `ctx.fs` (file contents), and the change card reads its summary through
  // `ctx.workspaceChanges`. Each adapter routes only mirrored workspaces and
  // delegates everything else, so local Sessions keep the stock behaviour.
  installChecked(ctx, {
    service: 'subprocess',
    label: 'gateway git routing',
    warning: 'dsh-waypoint: gateway git routing is %s; a mirrored Session would run git against this machine\'s checkout',
    methods: REQUIRED_SUBPROCESS_METHODS,
    signatures: SUBPROCESS_SIGNATURES,
  }, child => installRemoteSubprocess(child, mirrors, service, platform))
  installChecked(ctx, {
    service: 'sandbox',
    label: 'remote process confinement bypass',
    warning: 'dsh-waypoint: remote process confinement bypass is %s; a mirrored Session\'s git runner is confined by this machine\'s sandbox policy',
    methods: REQUIRED_SANDBOX_METHODS,
    signatures: SANDBOX_SIGNATURES,
  }, child => installRemoteConfine(child, mirrors))
  // The Forge panel resolves a Session's sandbox policy once per Git runner and
  // never tells `subprocess.spawn` which Session it is working for. That resolve
  // is the only place a mirrored Session's host can be learned from its anchor,
  // so it is recorded here and consulted when a remote path alone is ambiguous.
  ctx.inject(['sandboxPolicy'], child => {
    child.effect(
      () => installRemoteSandboxPolicy(child, mirrors),
      'dsh-waypoint: mirrored Session host registry',
    )
  })
  installChecked(ctx, {
    service: 'fs',
    label: 'remote filesystem reads',
    warning: 'dsh-waypoint: remote filesystem reads are %s; the Forge panel reads a mirrored checkout from this machine\'s disk',
    methods: REQUIRED_FS_METHODS,
    signatures: FS_METHOD_SIGNATURES,
  }, child => installRemoteFileSystem(child, mirrors, service, platform))
  // A mirrored Session's committed directory is the *remote* absolute path: the
  // mirror replays the remote's own `workspace-root/change` events. The stock
  // `ensure` then validates that path with this machine's `ctx.fs`, and it is on
  // the path of every tool that resolves a cwd, of the `@` menu and of the `/`
  // skill list. The adapter answers from the owning host instead, and is skipped
  // entirely in a composition that mounts no `workingDirectory`.
  installChecked(ctx, {
    service: 'workingDirectory',
    label: 'remote working directory',
    warning: 'dsh-waypoint: remote working-directory routing is %s; a mirrored Session validates its remote cwd against this disk',
    methods: REQUIRED_WORKING_DIRECTORY_METHODS,
    signatures: WORKING_DIRECTORY_SIGNATURES,
    routing: state => { service.setWorkingDirectoryRouting(state) },
  }, child => installRemoteWorkingDirectory(child, mirrors, service, platform))
  installChecked(ctx, {
    service: 'workspaceChanges',
    label: 'remote workspace changes',
    warning: 'dsh-waypoint: remote workspace changes are %s; a mirrored Session\'s changed-files card stays empty',
    methods: REQUIRED_WORKSPACE_CHANGES_METHODS,
    signatures: WORKSPACE_CHANGES_SIGNATURES,
  }, child => installRemoteWorkspaceChanges(child, mirrors, service, changesCache))
  // A mirrored Session's `@` menu is answered by this Host's `fileReferences`
  // provider, which walks *this* machine's tree. The Session works in a remote
  // directory, so the adapter asks the owning host for its own provider's answer
  // instead. A composition without the service is skipped entirely.
  installChecked(ctx, {
    service: 'fileReferences',
    label: 'remote file references',
    warning: 'dsh-waypoint: remote file-reference menu is %s; a mirrored Session lists this machine\'s files',
    methods: REQUIRED_FILE_REFERENCE_METHODS,
    signatures: FILE_REFERENCE_METHOD_SIGNATURES,
  }, child => installRemoteFileReferences(child, mirrors, service))
  // A follow-up queued while a mirrored turn runs waits in the façade's own inbox
  // until `turn/end` flushes it. Editing or deleting it in the composer therefore
  // has to reach that inbox, and the flush has to read the inbox as it sends: the
  // pair is what makes the remote receive the message the user left queued. The
  // mirror answers the call itself, so both halves belong to this plugin.
  installChecked(ctx, {
    service: 'sessionController',
    label: 'remote queue mutations',
    warning: 'dsh-waypoint: mirrored queue editing is %s; a queued message is handled by the Host command instead of by the mirror',
    methods: REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS,
    signatures: SESSION_CONTROLLER_QUEUE_SIGNATURES,
  }, child => installRemoteSessionQueue(child, mirrors))
  installChecked(ctx, {
    service: 'terminalController',
    label: 'gateway terminal routing',
    warning: 'dsh-waypoint: gateway terminal routing is %s; a mirrored Session\'s terminals run on this machine',
    methods: PATCHED_TERMINAL_METHODS,
    signatures: TERMINAL_CONTROLLER_METHOD_SIGNATURES,
  }, child => {
    const controller = child.get('terminalController')
    return controller === undefined ? () => {} : installRemoteTerminalController(child, controller, terminals)
  })
  // The official Forge bundle is optional. Install routing only when its native
  // controller is present; its absence leaves the rest of the plugin running.
  // The dispatcher in that controller is the only Forge state machine: this
  // installer routes Session-scoped calls to the mirror's owning host and keeps
  // every other method and every local Session on the stock implementation.
  ctx.inject(['forgePanel'], child => {
    child.effect(() => {
      const controller = child.get('forgePanel') as unknown as object | undefined
      if (controller === undefined) return () => {}
      return installRemoteForgeController(child, controller, forgePanels)
    }, 'dsh-waypoint: gateway Forge panel routing')
  })

  ctx.effect(
    () => {
      const dispose = registerHostApi(ctx, service, mirrors)
      return () => { void dispose() }
    },
    'dsh-waypoint: authenticated host API',
  )

  // A mirrored Session's `/` menu and its command execution are answered by the
  // local Host's `commands` and `sessionSkillCatalog` Remotes, but the layers
  // that populate them belong to the remote composition: the Web bundle keeps
  // the preset-owned command and skill rows off the host plane. Both adapters
  // therefore forward to the host that actually runs the Session.
  //
  // Each service gets its own `inject` because either may mount before or after
  // this plugin does. Each install names exactly one service, so the two can
  // never patch the same method twice and nest their calls.
  for (const [serviceName, methods, what, signatures] of [
    ['commands', REQUIRED_COMMAND_METHODS, 'command', COMMAND_SIGNATURES],
    ['sessionSkillCatalog', REQUIRED_SKILL_CATALOG_METHODS, 'skill', SKILL_CATALOG_METHOD_SIGNATURES],
  ] as const) {
    ctx.inject([serviceName], child => {
      child.effect(() => {
        const target = child.get(serviceName)
        if (target !== undefined && !checkPatchContract(target, methods).active) {
          ctx.logger.warn(
            'dsh-waypoint: remote %s catalog is inactive; a mirrored Session offers only this host\'s own %ss',
            what,
            what,
          )
        }
        if (target !== undefined && signatures !== undefined) {
          const moved = checkStockShape(target as unknown as object, signatures)
          for (const mismatch of moved) {
            ctx.logger.warn(
              'dsh-waypoint: remote %s catalog: %s.%s changed shape (expected %s parameters, found %s); leaving it unpatched',
              what,
              serviceName,
              mismatch.method,
              String(mismatch.expected.arity),
              String(mismatch.actual.arity),
            )
          }
          if (moved.length > 0) return () => {}
        }
        return installRemoteCatalog(child, mirrors, service, resolved, serviceName, invalidate => {
          catalogInvalidators.add(invalidate)
          return () => { catalogInvalidators.delete(invalidate) }
        })
      }, `dsh-waypoint: remote ${what} catalog`)
    })
  }

  installRemoteToolGuards(ctx)
  // rc5's non-Gateway surfaces: the timeline panel's edit channel is a generic
  // Connection RPC route, not a Typert Remote method, and the open-in-app
  // directory opener is a plain Host HTTP route owned by another plugin. Both
  // are decided at the one public request waterfall before local route dispatch.
  // The guard calls `connection.admit()` to verify the request owner. On a
  // real rc5 Host that call reads the `connection.authentication` sub-service
  // through Cordis's injected scope: installed on the plugin root, or on a
  // child that injected only `webServer`, it throws "cannot get property
  // connection.authentication without inject". `admitOwner` catches the
  // throw and falls through to the stock route, which unit doubles never see.
  // Install the guard on a scope that injects both `webServer` and
  // `connection.authentication`.
  ctx.inject(['webServer', 'connection.authentication'], child => {
    child.effect(
      () => installHttpGuard(child, mirrors, {
        agentFor: hostId => service.agentFor(hostId),
        supportsAgent: (hostId, capability) => service.supportsAgent(hostId, capability),
        ensureTimeline: async hostId => await service.ensureManagedBundleOnDemand(hostId, 'timeline'),
      }),
      'dsh-waypoint: mirrored HTTP route guard',
    )
  })
  // OfficeKit's stock renderer compares `source.absolutePath` against
  // `ctx.fs.processPath`; for a mirror the adapter maps the former to the local
  // anchor and the latter to the remote path, so the stock renderer can only
  // answer source-changed. Refuse mirror renders with a remote-host message.
  ctx.effect(
    () => installRemoteOfficeKitRefusal(ctx, mirrors),
    'dsh-waypoint: mirrored Office preview refusal',
  )
  // rc5 computes projections only on the Host that drives the Session. The
  // local Host's fold cannot answer process state that exists only on the
  // owning Host (`plan`, `permissions`, the remote timeline view). The overlay
  // wraps `sessionController`'s outward projection read/push methods: it
  // strips locally folded copies of those keys for mirrors and serves the
  // remote authority's values, falling back to the local fold when the owner
  // cannot answer.
  ctx.inject(['sessionController'], child => {
    child.effect(
      () => installProjectionOverlay(child, mirrors, service),
      'dsh-waypoint: mirrored projection overlay',
    )
  })
  // A local `dsh-timeline` composition must not act for a mirrored Session: its
  // report/reminder timers and record appends ask `timeline.available(session)`,
  // which is answered false for a mirror so the real Timeline stays on the
  // owning host. Installed through the same instance-method mechanism as the
  // other adapters; a profile without Timeline is a no-op.
  ctx.inject(['timeline'], child => {
    localTimeline = true
    child.effect(
      () => () => { localTimeline = false },
      'dsh-waypoint: local Timeline presence',
    )
    child.effect(
      () => installMirrorTimelineStorageGate(child, mirrors),
      'dsh-waypoint: mirrored Timeline storage gate',
    )
  })
  ctx.inject(['tools'], child => {
    // The tool registry has no per-registration step-time condition, so visibility
    // is re-applied on demand instead of being read by the registry on each model
    // step. `registerRemoteTools` owns the registrations and listens for
    // `dsh-waypoint/agent-tools-changed`, so nothing here has to hand it a listener
    // or dispose it: the effect Cordis owns removes every registration when this
    // plugin unloads.
    registerRemoteTools(child, service)
  })

  // A mirrored Session's façade is registered in this Host's `agents` registry, so
  // every `Agent`-addressed Remote service accepts it and reads or writes *this*
  // machine's state for a conversation that runs elsewhere. `remote/namespace-
  // policy.ts` classifies each namespace; these adapters are the enforcement, one
  // `inject` per service so either may mount before or after this plugin.
  for (const [serviceName, install, what] of [
    ['goals', installMirroredGoals, 'goal forwarding'],
    ['agentTeams', installMirroredTeamMode, 'Team-mode forwarding'],
    ['jobController', installMirroredJobs, 'job forwarding'],
    ['subagents', installMirroredSubagentControl, 'subagent control refusal'],
    ['messageFeedback', installMirroredMessageFeedback, 'feedback refusal'],
    ['sessionFeedback', installMirroredSessionFeedback, 'session feedback refusal'],
    ['sessionToolResults', installMirroredToolResultStream, 'live tool-result refusal'],
    // A preset is a Session-log fact fixed at creation, so a materialized mirror
    // refuses the switch instead of appending a node the host never wrote. A draft
    // keeps the stock method: its preset is consumed by `createSession`.
    ['agentPresets', installMirroredAgentPreset, 'agent-preset refusal'],
    ['sessionController', installMirroredSessionFork, 'fork forwarding'],
    // A second pass over the same service is deliberate: each installer replaces
    // its own methods, and `replaceMethods` restores exactly what it took, so two
    // adapters on one service never clobber each other.
    ['sessionController', installMirroredModelSelection, 'model forwarding'],
    // Native open / reveal / file-association actions are on the host-level
    // `desktopFiles` service (mounted by `dsh-api-workspace-files`), not the
    // Session controller. A path owned by a mirror is refused there; local paths
    // pass straight to the stock opener.
    ['desktopFiles', installMirroredPathOpening, 'native path-opening refusal'],
    // `approval` is the name `dsh-user-approval` registers the capability under —
    // the package name and the service name differ, and a wrong guess is silent.
    ['approval', installMirroredApprovalPolicy, 'approval forwarding'],
    // A preset is three durable keys applied by bare log appenders, so forwarding
    // the switch as the host's own `/permission <preset>` command is the only way
    // the host ends up enforcing the preset the picker shows.
    ['permissionPresets', installMirroredPermissionPreset, 'permission-preset forwarding'],
    ['userQuestions', installMirroredUserQuestionAnswer, 'question-answer refusal'],
  ] as const) {
    ctx.inject([serviceName], child => {
      child.effect(() => install(child, mirrors), `dsh-waypoint: mirrored Session ${what}`)
    })
  }
  // rc5's session references (`@[label](dsh-session:…)`) are resolved from the
  // local Session index, where a mirrored Session's own candidates are local
  // shadows whose ids mean nothing on the owning host. A materialized mirror
  // asks its host's agent for the remote candidates instead (capability
  // `session.references`); a draft, an older agent, or an unavailable host
  // answers with no candidates rather than leaking local shadow ids.
  ctx.inject(['sessionReferenceResolver'], child => {
    child.effect(
      () => installMirroredSessionReferences(child, mirrors, service),
      'dsh-waypoint: mirrored Session session reference candidates',
    )
  })
  // The rc5 worktree service prepares directories with a local `node` child and
  // streams Git stdout; that chain has no remote counterpart yet. Refuse the
  // operation explicitly instead of failing halfway against the local anchor.
  ctx.inject(['worktrees'], child => {
    child.effect(() => installMirroredWorktreeRefusal(child, mirrors), 'dsh-waypoint: mirrored Session worktree refusal')
  })
  ctx.effect(() => {
    reportUnclassifiedNamespaces(ctx)
    const gaps = manifestGaps(buildSurfaceManifest())
    if (gaps.length > 0) {
      ctx.logger.warn('dsh-waypoint: Surface Manifest coverage gaps: %s', gaps.join(', '))
    }
    return () => {}
  }, 'dsh-waypoint: mirrored namespace classification')
  // Descriptor-driven fail-closed guard for mirrored-Session Remote surfaces
  // with no live adapter. It follows real Cordis service keys and implementation
  // names, rescans on late/replaced descriptors and services, and never overrides
  // an adapter's explicit claim or a proven-local Session.
  ctx.effect(
    () => installSurfaceEnforcement(ctx, mirrors),
    'dsh-waypoint: mirrored surface enforcement',
  )

  // Archiving a mirrored Session must reach its remote Session. The interposer
  // replaces the Host registry's own methods, because the sidebar's archive and
  // unarchive actions resolve through them and no client adapter can see that.
  ctx.effect(() => {
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined && !checkArchiveContract(registry).active) {
      ctx.logger.warn(
        'dsh-waypoint: mirrored Session archiving is inactive; local archives will not reach the remote host',
      )
    }
    return installRemoteSessionArchive(ctx, mirrors)
  }, 'dsh-waypoint: remote session archive')

  // Renaming a mirrored Session must reach the Session that owns the title. The
  // interposer replaces the controller's own `rename`, because that is the method
  // the sidebar's rename action resolves through and no client adapter can see
  // that resolution. The order — remote first, local never — is the archive
  // interposer's mirror image, and its header says why.
  ctx.inject(['sessionController'], child => {
    child.effect(() => {
      const controller = child.get('sessionController')
      if (controller !== undefined && !checkRenameContract(controller).active) {
        ctx.logger.warn(
          'dsh-waypoint: mirrored Session renaming is inactive; local renames will not reach the remote host',
        )
      }
      return installRemoteSessionRename(child, mirrors)
    }, 'dsh-waypoint: remote session rename')
  })

  // Renaming a mirrored *workspace* must reach the host that registers it. The
  // sidebar's context menu calls `workspaces.rename`, which resolves to the Host's
  // `workspaceController.rename`, so the interposer replaces that instance method
  // for the same reason as the Session pair above. Remote first again, and for the
  // same reason: the mirror's retitle guard only fires on a title that changed on
  // the host, so a local-only rename here would never be repaired.
  ctx.inject(['workspaceController'], child => {
    child.effect(() => {
      const controller = child.get('workspaceController')
      if (controller !== undefined && !checkWorkspaceRenameContract(controller).active) {
        ctx.logger.warn(
          'dsh-waypoint: mirrored workspace renaming is inactive; local renames will not reach the remote host',
        )
      }
      return installRemoteWorkspaceRename(child, mirrors, service)
    }, 'dsh-waypoint: remote workspace rename')
  })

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

/** One service this plugin replaces methods on, as `installChecked` needs it. */
interface CheckedInstall {
  /** Service name, used for both `ctx.inject` and `child.get`. */
  readonly service: string
  /** Tail of the effect label: `dsh-waypoint: <label>`. */
  readonly label: string
  /** `logger.warn` format; the report fills its single `%s`. */
  readonly warning: string
  /** Methods the caller intends to replace; omitted means the workspace-file list. */
  readonly methods?: readonly string[]
  /** Records the outcome for the Settings card, when this adapter has a field. */
  readonly routing?: (next: AdapterRoutingState) => void
  /**
   * The stock shapes this installer was written against.
   *
   * A method that is present but no longer takes the same arguments — or no longer
   * returns what its callers expect — is the failure a name-only check cannot see.
   * The replacement then installs, runs, and is silently wrong: a shifted positional
   * call reads the wrong parameter, and a sync method that became `async` turns a
   * `try`/`catch` into an unhandled rejection, which DSH's fail-loud bootstrap ends
   * the process for. Declaring the shapes turns that into one warning and no patch,
   * which is the same degradation a missing method already produces.
   */
  readonly signatures?: Readonly<Record<string, StockMethodSignature>>
}

/**
 * Check one service surface, report a missing method, install, and record it.
 *
 * These five statements were repeated per adapter, and the order between them is
 * the contract: the report has to be written before the replacement is installed
 * (or a check that fails after the install reports the wrong state), and both
 * have to be undone together. Only the wording, the method list and whether the
 * outcome is recorded differ per service, so those are the parameters.
 *
 * @param ctx - the Host context the adapter is installed into.
 * @param spec - service name, effect label, warning copy, methods and routing sink.
 * @param install - builds the replacement's restorer from the injected context.
 */
function installChecked(
  ctx: Context,
  spec: CheckedInstall,
  install: (child: Context) => () => void,
): void {
  ctx.inject([spec.service], child => {
    child.effect(() => {
      const target = child.get(spec.service) as unknown as object | undefined
      const report = target === undefined
        ? { active: false, missing: [{ method: spec.service, reason: 'absent' as const }] }
        : checkPatchContract(target, spec.methods)
      if (!report.active) ctx.logger.warn(spec.warning, describePatchContract(report))
      // A method that is present but no longer has the shape this installer was
      // written against. Refusing here leaves the service untouched, which is the
      // same outcome as a missing method — one documented degradation instead of two,
      // one of which would be silent.
      const shapeMismatches = target === undefined || spec.signatures === undefined
        ? []
        : checkStockShape(target, spec.signatures)
      for (const mismatch of shapeMismatches) {
        ctx.logger.warn(
          'dsh-waypoint: %s shape changed for %s (expected %s parameters and %s, found %s and %s); leaving it unpatched',
          spec.service,
          mismatch.method,
          String(mismatch.expected.arity),
          mismatch.expected.returnsPromise === true ? 'a promise' : 'a direct value',
          String(mismatch.actual.arity),
          mismatch.actual.shape === 'async' ? 'a promise' : 'a direct value',
        )
      }
      const active = report.active && shapeMismatches.length === 0
      spec.routing?.({
        status: active ? 'active' : 'bypassed',
        ...report.missing.length === 0 ? {} : { missing: report.missing.map(item => item.method) },
      })
      if (!active) return () => { spec.routing?.({ status: 'bypassed' }) }
      const restore = install(child)
      return () => {
        restore()
        spec.routing?.({ status: 'bypassed' })
      }
    }, `dsh-waypoint: ${spec.label}`)
  })
}
