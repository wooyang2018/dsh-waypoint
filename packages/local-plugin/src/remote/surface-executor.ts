/**
 * The generic Surface executor.
 *
 * Every Host-side adapter is selected, shaped and installed from one manifest
 * row. This module owns the mechanics that used to be repeated in `index.ts`:
 * injecting the real Cordis service(s), validating the stock contract and
 * method shapes, updating adapter routing state, installing exactly once, and
 * restoring on unload. Typed domain handlers only translate their action.
 *
 * No handler decides whether a mirrored target should be forwarded or refused;
 * the manifest row's policy and `installSurfaceEnforcement` own that decision.
 *
 * @module dsh-waypoint/remote/surface-executor
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ResolvedConfig } from '../config.ts'
import type { RemoteMirrorService } from '../mirror/service.ts'
import type { RemoteHostsService } from '../service.ts'
import { registerHostApi } from '../host-api/handler.ts'
import { installRemoteSessionArchive, checkArchiveContract } from './archive.ts'
import { installRemoteCatalog } from './catalog.ts'
import { installRemoteFileReferences } from './file-references.ts'
import { installRemoteOfficeKitRefusal, installRemoteWorkspaceFiles } from './files.ts'
import { installRemoteForgeController } from './forge-controller.ts'
import { RemoteForgePanels } from './forge.ts'
import { installRemoteWorktreeUiController } from './worktree-ui-controller.ts'
import type { RemoteWorktreeUiPanels } from './worktree-ui.ts'
import { installRemoteFileSystem } from './fs.ts'
import { installHttpGuard } from './http-guard.ts'
import {
  installMirroredAgentPreset,
  installMirroredApprovalPolicy,
  installMirroredGoals,
  installMirroredJobs,
  installMirroredMessageFeedback,
  installMirroredModelSelection,
  installMirroredPathOpening,
  installMirroredPermissionPreset,
  installMirroredSessionFeedback,
  installMirroredSessionFork,
  installMirroredSessionReferences,
  installMirroredSubagentControl,
  installMirroredTeamMode,
  installMirroredToolResultStream,
  installMirroredUserQuestionAnswer,
  reportUnclassifiedNamespaces,
} from './namespaces.ts'
import { installProjectionOverlay } from './projection-bridge.ts'
import { installRemoteSessionQueue } from './session-queue.ts'
import { installRemoteSandboxPolicy } from './sandbox-policy.ts'
import { installRemoteConfine } from './sandbox.ts'
import { installRemoteSubprocess } from './subprocess.ts'
import { installRemoteTerminalController } from './terminal-controller.ts'
import type { RemoteTerminals } from './terminal.ts'
import { installMirrorTimelineStorageGate } from './timeline-storage-guard.ts'
import { installRemoteTitleServiceGuard } from './title-service-guard.ts'
import { installRemoteToolGuards, registerRemoteTools } from '../tools.ts'
import { installRemoteWorkingDirectory } from './working-directory.ts'
import { installMirroredWorktreeRefusal } from './worktree.ts'
import { installRemoteWorkspaceChanges, type RemoteChangesCache } from './workspace-changes.ts'
import { installRemoteWorkspaceRename, checkWorkspaceRenameContract } from './workspace-rename.ts'
import { installRemoteSessionRename, checkRenameContract } from './rename.ts'
import {
  buildSurfaceManifest,
  manifestGaps,
  type SurfaceManifestRow,
  type SurfaceInstallSpec,
} from './surface-manifest.ts'
import { installSurfaceEnforcement } from './surface-enforcement.ts'
import {
  checkPatchContract,
  checkStockShape,
  describePatchContract,
} from './patch-contract.ts'

/** Runtime services the executor passes to typed domain handlers. */
export interface SurfaceRuntime {
  readonly mirrors: RemoteMirrorService
  readonly service: RemoteHostsService
  readonly resolved: ResolvedConfig
  readonly platform: NodeJS.Platform
  readonly terminals: RemoteTerminals
  readonly forgePanels: RemoteForgePanels
  readonly worktreePanels: RemoteWorktreeUiPanels
  readonly changesCache: RemoteChangesCache
  readonly catalogInvalidators: Set<(sessionId?: string, hostId?: string) => void>
  /** Report whether the local Host composition has native Timeline mounted. */
  readonly setLocalTimeline: (present: boolean) => void
}

/** A typed domain handler selected by a manifest row. */
export type SurfaceHandler = (child: Context, runtime: SurfaceRuntime, row: SurfaceManifestRow) => () => void

const noop = (): void => {}

/** The handler registry: one implementation per manifest handler id. */
export const SURFACE_HANDLERS: Readonly<Record<string, SurfaceHandler>> = {
  'title-service': (child, runtime) => {
    const outcome = installRemoteTitleServiceGuard(child, runtime.mirrors)
    if (!outcome.report.active) {
      child.logger.warn(
        'dsh-waypoint: local session title protection is inactive (%s); mirrored titles remain remote-only and the Session write guard refuses local title appends',
        outcome.report.missing.map(item => `${String(item.method)}:${String(item.reason)}`).join(', '),
      )
    }
    return outcome.restore
  },
  'workspace-files': (child, runtime) => installRemoteWorkspaceFiles(child, runtime.mirrors, runtime.service, undefined, runtime.platform),
  'subprocess': (child, runtime) => installRemoteSubprocess(child, runtime.mirrors, runtime.service, runtime.platform),
  'sandbox': (child, runtime) => installRemoteConfine(child, runtime.mirrors),
  'fs': (child, runtime) => installRemoteFileSystem(child, runtime.mirrors, runtime.service, runtime.platform),
  'working-directory': (child, runtime) => installRemoteWorkingDirectory(child, runtime.mirrors, runtime.service, runtime.platform),
  'workspace-changes': (child, runtime) => installRemoteWorkspaceChanges(child, runtime.mirrors, runtime.service, runtime.changesCache),
  'file-references': (child, runtime) => installRemoteFileReferences(child, runtime.mirrors, runtime.service),
  'session-queue': (child, runtime) => installRemoteSessionQueue(child, runtime.mirrors),
  'terminal-controller': (child, runtime) => {
    const controller = child.get('terminalController') as unknown as object | undefined
    return controller === undefined
      ? noop
      : installRemoteTerminalController(child, controller as never, runtime.terminals)
  },
  'sandbox-policy': (child, runtime) => installRemoteSandboxPolicy(child, runtime.mirrors),
  'commands-catalog': (child, runtime) => installRemoteCatalog(child, runtime.mirrors, runtime.service, runtime.resolved, 'commands', invalidate => {
    runtime.catalogInvalidators.add(invalidate)
    return () => { runtime.catalogInvalidators.delete(invalidate) }
  }),
  'skills-catalog': (child, runtime) => installRemoteCatalog(child, runtime.mirrors, runtime.service, runtime.resolved, 'sessionSkillCatalog', invalidate => {
    runtime.catalogInvalidators.add(invalidate)
    return () => { runtime.catalogInvalidators.delete(invalidate) }
  }),
  'http-guard': (child, runtime) => installHttpGuard(child, runtime.mirrors, {
    agentFor: hostId => runtime.service.agentFor(hostId),
    supportsAgent: (hostId, capability) => runtime.service.supportsAgent(hostId, capability),
    ensureTimeline: async hostId => await runtime.service.ensureManagedBundleOnDemand(hostId, 'timeline'),
  }),
  'officekit': (child, runtime) => installRemoteOfficeKitRefusal(child, runtime.mirrors),
  'projection': (child, runtime) => installProjectionOverlay(child, runtime.mirrors, runtime.service),
  'timeline': (child, runtime) => {
    runtime.setLocalTimeline(true)
    const restore = installMirrorTimelineStorageGate(child, runtime.mirrors)
    return () => {
      restore()
      runtime.setLocalTimeline(false)
    }
  },
  'remote-tools': (child, runtime) => {
    registerRemoteTools(child, runtime.service)
    return noop
  },
  'tool-guards': (child) => {
    installRemoteToolGuards(child)
    return noop
  },
  'goals': (child, runtime) => installMirroredGoals(child, runtime.mirrors),
  'team-mode': (child, runtime) => installMirroredTeamMode(child, runtime.mirrors),
  'jobs': (child, runtime) => installMirroredJobs(child, runtime.mirrors as never),
  'subagent-control': (child, runtime) => installMirroredSubagentControl(child, runtime.mirrors),
  'message-feedback': (child, runtime) => installMirroredMessageFeedback(child, runtime.mirrors),
  'session-feedback': (child, runtime) => installMirroredSessionFeedback(child, runtime.mirrors),
  'tool-results': (child, runtime) => installMirroredToolResultStream(child, runtime.mirrors),
  'agent-preset': (child, runtime) => installMirroredAgentPreset(child, runtime.mirrors),
  'session-fork': (child, runtime) => installMirroredSessionFork(child, runtime.mirrors),
  'model-selection': (child, runtime) => installMirroredModelSelection(child, runtime.mirrors as never),
  'path-opening': (child, runtime) => installMirroredPathOpening(child, runtime.mirrors),
  'approval-policy': (child, runtime) => installMirroredApprovalPolicy(child, runtime.mirrors),
  'permission-preset': (child, runtime) => installMirroredPermissionPreset(child, runtime.mirrors),
  'user-questions': (child, runtime) => installMirroredUserQuestionAnswer(child, runtime.mirrors),
  'session-references': (child, runtime) => installMirroredSessionReferences(child, runtime.mirrors, runtime.service),
  'worktree-refusal': (child, runtime) => installMirroredWorktreeRefusal(child, runtime.mirrors),
  'archive': (child, runtime) => {
    const registry = child.get('workspaceRegistry')
    if (registry !== undefined && !checkArchiveContract(registry).active) {
      child.logger.warn('dsh-waypoint: mirrored Session archiving is inactive; local archives will not reach the remote host')
    }
    return installRemoteSessionArchive(child, runtime.mirrors)
  },
  'session-rename': (child, runtime) => {
    const controller = child.get('sessionController')
    if (controller !== undefined && !checkRenameContract(controller).active) {
      child.logger.warn('dsh-waypoint: mirrored Session renaming is inactive; local renames will not reach the remote host')
    }
    return installRemoteSessionRename(child, runtime.mirrors)
  },
  'workspace-rename': (child, runtime) => {
    const controller = child.get('workspaceController')
    if (controller !== undefined && !checkWorkspaceRenameContract(controller).active) {
      child.logger.warn('dsh-waypoint: mirrored workspace renaming is inactive; local renames will not reach the remote host')
    }
    return installRemoteWorkspaceRename(child, runtime.mirrors, runtime.service)
  },
  'forge-controller': (child, runtime) => {
    const controller = child.get('forgePanel') as unknown as object | undefined
    return controller === undefined ? noop : installRemoteForgeController(child, controller, runtime.forgePanels)
  },
  'worktree-ui-controller': (child, runtime) => {
    const controller = child.get('worktreeUi') as unknown as object | undefined
    return controller === undefined ? noop : installRemoteWorktreeUiController(child, controller, runtime.worktreePanels)
  },
  'host-api': (child, runtime) => {
    const dispose = registerHostApi(child, runtime.service, runtime.mirrors)
    return () => { void dispose() }
  },
  'surface-enforcement': (ctx, runtime) => installSurfaceEnforcement(ctx, runtime.mirrors),
  'classification-report': (ctx) => {
    reportUnclassifiedNamespaces(ctx)
    const gaps = manifestGaps(buildSurfaceManifest())
    if (gaps.length > 0) ctx.logger.warn('dsh-waypoint: Surface Manifest coverage gaps: %s', gaps.join(', '))
    return noop
  },
}

/** Which manifest row's first service is the contract target. */
function contractTarget(child: Context, spec: SurfaceInstallSpec): object | undefined {
  const name = spec.services[0]
  if (name === undefined) return undefined
  const target = child.get(name)
  return target !== undefined && typeof target === 'object' && target !== null ? target : undefined
}

function setRouting(runtime: SurfaceRuntime, routing: 'workspaceFiles' | 'workingDirectory', status: 'active' | 'bypassed', missing?: readonly string[]): void {
  const next = missing === undefined ? { status } : { status, missing: [...missing] }
  if (routing === 'workspaceFiles') runtime.service.setFileRouting(next as never)
  else runtime.service.setWorkingDirectoryRouting(next as never)
}

/** Validate one row's stock contract and return whether the handler may install. */
function contractActive(ctx: Context, runtime: SurfaceRuntime, child: Context, spec: SurfaceInstallSpec): boolean {
  const needsCheck = spec.methods !== undefined || spec.signatures !== undefined
  if (!needsCheck) return true
  const target = contractTarget(child, spec)
  const report = target === undefined
    ? { active: false, missing: [{ method: spec.services[0] ?? 'target', reason: 'absent' as const }] }
    : checkPatchContract(target, spec.methods)
  if (!report.active && spec.warning !== undefined) ctx.logger.warn(spec.warning, describePatchContract(report))
  const mismatches = target === undefined || spec.signatures === undefined ? [] : checkStockShape(target, spec.signatures)
  for (const mismatch of mismatches) {
    ctx.logger.warn(
      'dsh-waypoint: %s shape changed for %s (expected %s parameters and %s, found %s and %s); leaving it unpatched',
      spec.services[0] ?? 'service',
      mismatch.method,
      String(mismatch.expected.arity),
      mismatch.expected.returnsPromise === true ? 'a promise' : 'a direct value',
      String(mismatch.actual.arity),
      mismatch.actual.shape === 'async' ? 'a promise' : 'a direct value',
    )
  }
  const active = report.active && mismatches.length === 0
  if (spec.routing !== undefined) {
    setRouting(runtime, spec.routing, active ? 'active' : 'bypassed', report.missing.length === 0 ? undefined : report.missing.map(item => item.method))
  }
  return active
}

function installRow(ctx: Context, runtime: SurfaceRuntime, row: SurfaceManifestRow): void {
  const spec = row.install
  if (spec === undefined) return
  const run = (child: Context): void => {
    child.effect(() => {
      const handler = SURFACE_HANDLERS[row.handler]
      if (handler === undefined) {
        ctx.logger.warn('dsh-waypoint: Surface Manifest row %s names missing handler %s', row.id, row.handler)
        return noop
      }
      if (spec.optional === true) {
        const missing = spec.services.some(name => child.get(name) === undefined)
        if (missing) return noop
      }
      if (!contractActive(ctx, runtime, child, spec)) return () => {
        if (spec.routing !== undefined) setRouting(runtime, spec.routing, 'bypassed')
      }
      const restore = handler(child, runtime, row)
      return () => {
        restore()
        if (spec.routing !== undefined) setRouting(runtime, spec.routing, 'bypassed')
      }
    }, `dsh-waypoint: ${spec.label}`)
  }
  if (spec.rootEffect === true || spec.services.length === 0) {
    run(ctx)
    return
  }
  ctx.inject([...spec.services], child => { run(child) })
}

/**
 * Install every executable manifest row through the one generic executor.
 *
 * The manifest is read once; only rows with an `install` spec run. The
 * descriptor-driven enforcement layer is itself one root row, so it always
 * covers the whole Typert surface after all domain adapters are registered.
 */
export function installSurfaceExecutor(ctx: Context, runtime: SurfaceRuntime): void {
  const rows = buildSurfaceManifest().filter(row => row.install !== undefined)
  for (const row of rows) installRow(ctx, runtime, row)
}
