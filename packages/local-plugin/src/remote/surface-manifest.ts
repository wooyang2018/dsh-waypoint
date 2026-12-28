/**
 * The one runtime Surface Manifest for mirrored Sessions.
 *
 * A mirrored Session touches more than Typert Gateway operations: local Host
 * HTTP routes, Session projections, the optional Forge controller, managed
 * optional bundles and in-process write boundaries (title services, Session
 * append). This module brings every one of those surfaces into a single
 * queryable row shape so coverage can be asserted against the authoritative
 * tables and live descriptors instead of relying on prose or one-off checks.
 *
 * During this stage the rows are assembled from the existing domain tables:
 * `namespace-policy.ts` (Gateway), `http-guard.ts`, `projections-policy.ts`,
 * the protocol's Forge and managed-bundle tables, and the title/timeline guard
 * contracts. The manifest is the only inventory; domain tables remain the
 * single source for their own row values until the adapter migration makes the
 * manifest the single write target.
 *
 * @module dsh-waypoint/remote/surface-manifest
 */

import { MANAGED_REMOTE_BUNDLES } from '@dsh-waypoint/protocol'
import { ENTRY_HTTP_POLICY, OPEN_IN_APP_OPEN_PATH, SESSION_EXPORT_PATH, SESSION_MARKDOWN_PATH, TIMELINE_EDIT_PATH } from './http-guard.ts'
import {
  MIRRORED_METHOD_POLICY,
  MIRRORED_NAMESPACE_POLICY,
  adaptedNamespaces,
  policyFor,
  type MirroredPolicy,
} from './namespace-policy.ts'
import { MIRRORED_PROJECTION_POLICY, type MirroredProjectionKind, type MirroredProjectionOwner } from './projections-policy.ts'
import { REQUIRED_TITLE_SERVICE_METHODS } from './title-service-guard.ts'
import { FORGE_PANEL_METHODS, type ForgePanelMethodSpec } from '@dsh-waypoint/protocol'
import { LOCAL_TITLE_WRITE_TYPES } from '../mirror/title-write-guard.ts'

/** The families of mirrored-Session surfaces the manifest accounts for. */
export type SurfaceKind =
  | 'gateway'
  | 'http'
  | 'projection'
  | 'forge'
  | 'managed-bundle'
  | 'write-boundary'

/** The policy vocabulary of a manifest row. */
export type SurfacePolicy = MirroredPolicy | string

/** One manifest row: a surface identity, who owns it on a mirror, and its handler. */
export interface SurfaceManifestRow {
  /** Stable unique id across all surface families. */
  readonly id: string
  readonly surface: SurfaceKind
  /** Classification for a mirrored Session. */
  readonly policy: SurfacePolicy
  /** Which code implements the decision when the row is active. */
  readonly handler: string
  /** Extra domain facts the coverage tests and readers rely on. */
  readonly details?: Readonly<Record<string, unknown>>
}

const GATEWAY_NAMESPACE_HANDLER: Readonly<Record<string, string>> = {
  goals: 'installMirroredGoals',
  agentTeams: 'installMirroredTeamMode',
  job: 'installMirroredJobs',
  subagents: 'installMirroredSubagentControl',
  messageFeedback: 'installMirroredMessageFeedback',
  sessionFeedback: 'installMirroredSessionFeedback',
  toolResults: 'installMirroredToolResultStream',
  agentPresets: 'installMirroredAgentPreset',
  approval: 'installMirroredApprovalPolicy',
  permissionPresets: 'installMirroredPermissionPreset',
  userQuestions: 'installMirroredUserQuestionAnswer',
  desktopFiles: 'installMirroredPathOpening',
  sessionReferenceResolver: 'installMirroredSessionReferences',
  workspace: 'installRemoteWorkspaceRename',
  session: 'sessionController',
  terminal: 'installRemoteTerminalController',
  workspaceFiles: 'installRemoteWorkspaceFiles',
  fileReferences: 'installRemoteFileReferences',
  skills: 'installRemoteCatalog',
  commands: 'installRemoteCatalog',
  fileUploads: 'RemoteMirrorService',
  forgePanel: 'installRemoteForgeController',
  llm: 'local-host',
  actionCards: 'local-façade',
  directoryPicker: 'workspaceController',
  dynamicCordisRunner: 'local-host',
  pluginRecommendations: 'local-host',
}

const GATEWAY_OPERATION_HANDLER: Readonly<Record<string, string>> = {
  'session/fork': 'installMirroredSessionFork',
  'session/selectModel': 'installMirroredModelSelection',
  'session/rename': 'installRemoteSessionRename',
  'session/updateQueue': 'installRemoteSessionQueue',
  'workspace/rename': 'installRemoteWorkspaceRename',
  'goals/get': 'local-fold',
}

const GATEWAY_ENFORCER = 'installSurfaceEnforcement'

function gatewayRows(): SurfaceManifestRow[] {
  const rows: SurfaceManifestRow[] = []
  for (const namespace of Object.keys(MIRRORED_NAMESPACE_POLICY)) {
    rows.push({
      id: `gateway/${namespace}`,
      surface: 'gateway',
      policy: MIRRORED_NAMESPACE_POLICY[namespace as keyof typeof MIRRORED_NAMESPACE_POLICY],
      handler: GATEWAY_NAMESPACE_HANDLER[namespace] ?? GATEWAY_ENFORCER,
      details: { namespace, scope: 'namespace' },
    })
  }
  for (const endpoint of Object.keys(MIRRORED_METHOD_POLICY)) {
    const [namespace, method] = endpoint.split('/')
    if (namespace === undefined || method === undefined) continue
    rows.push({
      id: `gateway/${endpoint}`,
      surface: 'gateway',
      policy: MIRRORED_METHOD_POLICY[endpoint as keyof typeof MIRRORED_METHOD_POLICY],
      handler: GATEWAY_OPERATION_HANDLER[endpoint]
        ?? GATEWAY_NAMESPACE_HANDLER[namespace]
        ?? GATEWAY_ENFORCER,
      details: { namespace, method, scope: 'endpoint' },
    })
  }
  return rows
}

function httpRows(): SurfaceManifestRow[] {
  const handlers: Readonly<Record<string, string>> = {
    [TIMELINE_EDIT_PATH]: 'installHttpGuard:timelineEdit',
    [OPEN_IN_APP_OPEN_PATH]: 'installHttpGuard:openInApp',
    [SESSION_EXPORT_PATH]: 'installHttpGuard:sessionExport',
    [SESSION_MARKDOWN_PATH]: 'installHttpGuard:sessionMarkdown',
  }
  return ENTRY_HTTP_POLICY.map(entry => ({
    id: `http/${entry.method}/${entry.path}`,
    surface: 'http',
    policy: entry.disposition,
    handler: handlers[entry.path] ?? 'installHttpGuard',
    details: {
      method: entry.method,
      path: entry.path,
      audience: entry.audience,
      target: entry.target,
    },
  }))
}

function projectionRows(): SurfaceManifestRow[] {
  return Object.entries(MIRRORED_PROJECTION_POLICY).map(([key, row]) => ({
    id: `projection/${key}`,
    surface: 'projection',
    policy: row.kind,
    handler: row.kind === 'durable-replay'
      ? 'local-fold'
      : row.kind === 'local-view'
        ? 'local-view'
        : 'installProjectionOverlay:remoteHost',
    details: { key, owner: row.owner as MirroredProjectionOwner, kind: row.kind as MirroredProjectionKind },
  }))
}

function forgeRows(): SurfaceManifestRow[] {
  return FORGE_PANEL_METHODS.map((spec: ForgePanelMethodSpec) => ({
    id: `forge/${spec.name}`,
    surface: 'forge',
    policy: 'forward',
    handler: 'installRemoteForgeController',
    details: { name: spec.name, mode: spec.mode, transport: spec.mode === 'stream' ? 'sse' : 'call', fields: spec.fields },
  }))
}

function bundleRows(): SurfaceManifestRow[] {
  return Object.entries(MANAGED_REMOTE_BUNDLES).map(([id, bundle]) => ({
    id: `managed-bundle/${id}`,
    surface: 'managed-bundle',
    policy: 'opt-in-native-managed',
    handler: 'RemoteHostsService.ensureManagedBundleOnDemand',
    details: { bundle, package: bundle },
  }))
}

function writeBoundaryRows(): SurfaceManifestRow[] {
  const rows: SurfaceManifestRow[] = []
  for (const method of REQUIRED_TITLE_SERVICE_METHODS) {
    rows.push({
      id: `write-boundary/sessionTitle.${method}`,
      surface: 'write-boundary',
      policy: 'mirror-owned-leave',
      handler: 'installRemoteTitleServiceGuard',
      details: { service: 'sessionTitle', method },
    })
  }
  for (const type of LOCAL_TITLE_WRITE_TYPES) {
    rows.push({
      id: `write-boundary/session.append:${type}`,
      surface: 'write-boundary',
      policy: 'mirror-owned-refuse',
      handler: 'installTitleWriteGuard',
      details: { service: 'Session.append', type },
    })
  }
  rows.push({
    id: 'write-boundary/timeline.available',
    surface: 'write-boundary',
    policy: 'mirror-owned-unavailable',
    handler: 'installMirrorTimelineStorageGate',
    details: { service: 'timeline', method: 'available' },
  })
  rows.push({
    id: 'write-boundary/tools/pre-execute',
    surface: 'write-boundary',
    policy: 'owner-approval',
    handler: 'installRemoteToolGuards',
    details: { event: 'tools/pre-execute' },
  })
  return rows
}

/**
 * Build the complete runtime Surface Manifest.
 *
 * The Gateway section is expanded from the current live policy tables so a new
 * namespace or endpoint is immediately part of the manifest; the other sections
 * reflect their authoritative domain tables.
 */
export function buildSurfaceManifest(): readonly SurfaceManifestRow[] {
  return [
    ...gatewayRows(),
    ...httpRows(),
    ...projectionRows(),
    ...forgeRows(),
    ...bundleRows(),
    ...writeBoundaryRows(),
  ]
}

/** Row counts grouped by surface family. */
export function surfaceManifestCoverage(
  rows: readonly SurfaceManifestRow[] = buildSurfaceManifest(),
): Record<SurfaceKind, number> {
  const counts: Record<SurfaceKind, number> = {
    gateway: 0,
    http: 0,
    projection: 0,
    forge: 0,
    'managed-bundle': 0,
    'write-boundary': 0,
  }
  for (const row of rows) counts[row.surface] += 1
  return counts
}

/**
 * Report manifest coverage gaps: a Gateway endpoint present in the live
 * namespace policy but absent from a supplied manifest, or duplicate row ids.
 */
export function manifestGaps(rows: readonly SurfaceManifestRow[]): string[] {
  const ids = new Set<string>()
  const gaps: string[] = []
  for (const row of rows) {
    if (ids.has(row.id)) gaps.push(`duplicate manifest row: ${row.id}`)
    ids.add(row.id)
    if (row.handler.trim() === '') gaps.push(`manifest row without handler: ${row.id}`)
  }
  for (const namespace of adaptedNamespaces()) {
    const prefix = `gateway/${namespace}/`
    const hasNamespace = ids.has(`gateway/${namespace}`)
    const hasEndpoint = [...ids].some(id => id.startsWith(prefix))
    if (!hasNamespace && !hasEndpoint) gaps.push(`missing gateway rows: ${namespace}`)
  }
  for (const endpoint of Object.keys(MIRRORED_METHOD_POLICY)) {
    if (!ids.has(`gateway/${endpoint}`)) gaps.push(`missing gateway endpoint row: ${endpoint}`)
  }
  return gaps.sort()
}

/**
 * Resolve one Gateway operation's manifest row; undefined means the operation
 * has no explicit row, which is exactly what the runtime enforcement reports
 * and refuses for addressable mirror operations.
 */
export function manifestGatewayRow(namespace: string, method?: string): SurfaceManifestRow | undefined {
  const rows = buildSurfaceManifest()
  if (method !== undefined) {
    const endpoint = `gateway/${namespace}/${method}`
    const exact = rows.find(row => row.id === endpoint)
    if (exact !== undefined) return exact
  }
  return rows.find(row => row.id === `gateway/${namespace}`)
}

/** Whether a Gateway operation is explicitly classified in the manifest. */
export function manifestCovers(namespace: string, method?: string): boolean {
  const policy = policyFor(namespace, method)
  if (policy !== undefined) return true
  return manifestGatewayRow(namespace, method) !== undefined
}
