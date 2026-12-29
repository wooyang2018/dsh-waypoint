/**
 * Browser-side API wrapper around the host's authenticated Fetch route.
 * Components never see `ctx`.
 *
 * @module dsh-waypoint/client/api
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  AcceptedResult,
  SelectedModelResult,
  WorkspaceSessionsResult,
  ModelCatalogResult,
  PromptDeliveryMode,
  RemoteScheduleCreateRequest,
  RemoteScheduleEditRequest,
  RemoteScheduleEntry,
  RemoteScheduleHistoryResult,
  RemoteScheduleRunResult,
  RemoteScheduleTargetRequest,
  RemoteScheduleViewResult,
  RemoteWorkspace,
  SessionSnapshot,
} from '@dsh-waypoint/protocol'
import {
  HOST_API_PATH,
  type HostCreateSessionResult,
  type ArchiveWorkspaceSessionResult,
  type HostApiPayloads,
  type HostApiValues,
  type HostNotice,
  type MirrorFileResult,
  type MirrorGoalAnswer,
  type MirrorTarget,
  type PublishPortResult,
  type RemoteHostsState,
  type SessionsResult,
  type SubagentAttachmentStageResult,
  type SubagentPromptPartPosition,
  type SubagentPromptPartsResult,
  type SyncHostResult,
  type UnarchiveArchivedResult,
  type ValidatedTarget,
  type WebUrlResult,
  type WorkspacesResult,
} from '../host-api/contract.ts'
import type { HostView, SshDiscoveryResult } from '../hosts/types.ts'
import type { AgentToolSettings } from '../agent-tools.ts'
import type { SecuritySettings, SecurityState } from '../security-settings.ts'
import type { UiText } from '../messages.ts'
import { awaitBlankVisible, type SessionListSource } from './blank-visibility.ts'

/** Error surfaced by one host call. */
export class RemoteUiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  readonly ui: UiText | undefined

  constructor(code: string, message: string, details: Record<string, unknown> = {}, ui?: UiText) {
    super(message)
    this.name = 'RemoteUiError'
    this.code = code
    this.details = details
    this.ui = ui
  }
}

/**
 * API surface injected into the Settings component.
 *
 * This mirrors the host API one-to-one rather than exposing only what the
 * current UI happens to call. Each endpoint keeps its wrapper even when the
 * present Settings page does not reach it, so the browser side and
 * `host-api/handler.ts` stay comparable line by line; a missing wrapper would
 * make an implemented endpoint look unimplemented.
 *
 * Members are grouped by their actual consumer. `Settings page` is
 * `RemoteDevelopmentPanel.tsx`; `Mirror UI` is the sidebar/workspace adapters
 * (`routing.ts`, `workspace-add.ts`, `model-catalog-merge.ts`,
 * `remote-files.ts`, `workspace-delete-copy.ts`).
 */
export interface HostsApi {
  // --- Host registry (Settings page) ---
  readonly state: () => Promise<RemoteHostsState>
  readonly discover: (refresh?: boolean) => Promise<SshDiscoveryResult>
  readonly addHost: (input: HostApiPayloads['host/add']) => Promise<HostView>
  readonly removeHost: (hostId: string) => Promise<void>
  readonly connect: (hostId: string) => Promise<HostView>
  readonly disconnect: (hostId: string) => Promise<HostView>
  readonly refresh: (hostId: string) => Promise<HostView>
  readonly provision: (hostId: string) => Promise<HostView>
  readonly upgrade: (hostId: string) => Promise<HostView>
  readonly restart: (hostId: string) => Promise<HostView>
  readonly webUrl: (hostId: string) => Promise<WebUrlResult>
  /**
   * Publish a remote loopback port on this machine's loopback.
   *
   * Called by the click interceptor (`link-forwarding.ts`) and by the card's
   * lazy restore. Idempotent for a port that is already listening; a port that
   * starts listening is recorded on the host, so a reconnect rebuilds it.
   */
  readonly publishPort: (hostId: string, remotePort: number) => Promise<PublishPortResult>
  /** Stop publishing one port, and stop a reconnect from rebuilding it. */
  readonly unpublishPort: (hostId: string, remotePort: number) => Promise<HostView>
  /**
   * Probe the remote's Node.js and install nvm plus the latest LTS when the
   * probe says it is needed; a satisfied host installs nothing.
   *
   * Answers as soon as the run is queued. Progress and the outcome arrive
   * through `HostView.node`, which the page already polls.
   */
  readonly installNode: (hostId: string) => Promise<HostView>

  // --- Workspaces (Settings page and the + menu) ---
  readonly workspaces: (hostId: string) => Promise<WorkspacesResult>
  /**
   * Reconcile one host now and report what the pass changed.
   *
   * The periodic pass keeps doing this on its own; the button exists because the
   * automatic pass has no voice — a user who removed a mirror row sees nothing
   * come back and cannot tell a healthy pass from a stuck one.
   */
  readonly syncHost: (hostId: string) => Promise<SyncHostResult>
  readonly listDirectories: (hostId: string, path?: string) => Promise<{ path: string; parent: string; entries: readonly { name: string; path: string }[]; truncated: boolean }>
  readonly listLocalDirectories: (path?: string) => Promise<{ path: string; parent: string; entries: readonly { name: string; path: string }[]; truncated: boolean }>
  readonly createLocalWorkspace: (input: { path: string; title?: string }) => Promise<{ workspaceId: string }>
  readonly createWorkspace: (hostId: string, input: { path: string; title?: string }) => Promise<RemoteWorkspace>
  /** Rename the workspace registration on the host that owns it. */
  readonly renameWorkspace: (hostId: string, workspaceId: string, title: string) => Promise<{ workspaceId: string; title: string }>
  /**
   * Remove one workspace registration on the host.
   *
   * Only the registration: the directory and the session logs stay, and the
   * host's sessions move to Ungrouped there. The local mirror row is retired by
   * the same call.
   */
  readonly deleteWorkspace: (hostId: string, workspaceId: string) => Promise<{ deleted: boolean }>
  /**
   * Rebuild one workspace mirror locally from the remote.
   *
   * No remote write is involved: remote-archived Sessions stay absent, a running
   * remote turn is not cancelled, and local shadows/drafts are recreated from the
   * remote snapshots.
   */
  readonly restoreMirror: (hostId: string, workspaceId: string) => Promise<SyncHostResult>
  /**
   * Mirror-workspace edit (“Edit workspace”) routes, addressed by the local
   * mirrored workspace id. The Host resolves it to the owning host and remote
   * workspace id; the live title and folder list always come from that Host.
   */
  readonly mirrorWorkspaceRename: (localWorkspaceId: string, title: string) => Promise<{ workspaceId: string; title: string }>
  readonly mirrorWorkspaceEnvironment: (localWorkspaceId: string) => Promise<HostApiValues['host/mirror/workspace/environment']>
  readonly mirrorWorkspaceUpdateEnvironment: (localWorkspaceId: string, resources: HostApiPayloads['host/mirror/workspace/environment/update']['resources']) => Promise<HostApiValues['host/mirror/workspace/environment/update']>
  readonly mirrorWorkspaceCheckResources: (localWorkspaceId: string, resources: HostApiPayloads['host/mirror/workspace/environment/check']['resources']) => Promise<HostApiValues['host/mirror/workspace/environment/check']>
  /** List every Session in one workspace (active + archived), on demand. */
  readonly workspaceSessions: (hostId: string, workspaceId: string) => Promise<WorkspaceSessionsResult>
  /** Archive one active remote Session, then delete its local shadow if any. */
  readonly archiveWorkspaceSession: (hostId: string, sessionId: string) => Promise<ArchiveWorkspaceSessionResult>
  /** Unarchive one remote Session, then recreate its shadow when it is mirrorable. */
  readonly unarchiveSession: (hostId: string, sessionId: string) => Promise<UnarchiveArchivedResult>

  // --- Model catalog (Settings page and the composer model menu) ---
  readonly modelCatalog: (hostId: string) => Promise<ModelCatalogResult>
  readonly setModelSource: (hostId: string, source: 'proxy' | 'direct') => Promise<HostView>
  readonly setAutoProvision: (hostId: string, enabled: boolean) => Promise<HostView>
  /**
   * Flip one or more Agent tool groups.
   *
   * The host persists the switch before answering; the next model step reads
   * the new values through the tool registration conditions.
   */
  readonly setAgentTools: (patch: Partial<AgentToolSettings>) => Promise<AgentToolSettings>
  readonly security: () => Promise<SecurityState>
  readonly setSecuritySettings: (patch: Partial<SecuritySettings>) => Promise<SecurityState>
  readonly sessionMirror: (localSessionId: string) => Promise<MirrorTarget>
  /**
   * Stage one browser-picked attachment for a materialized mirrored subagent.
   *
   * `handled: false` means the target is not such a mirror; the caller then
   * keeps DSH's own upload path.
   */
  readonly stageSubagentAttachment: (
    localSessionId: string,
    type: 'file' | 'image',
    data: string,
    name?: string,
    mediaType?: string,
  ) => Promise<SubagentAttachmentStageResult>
  /** Register where one continuation's staged uploads sat in its original content. */
  readonly associateSubagentPromptParts: (
    localSessionId: string,
    requestId: string,
    parts: readonly SubagentPromptPartPosition[],
  ) => Promise<SubagentPromptPartsResult>
  /** Drop one continuation's staged association and receipts. */
  readonly discardSubagentPromptParts: (localSessionId: string, requestId: string) => Promise<SubagentPromptPartsResult>
  /**
   * Read — and optionally reconcile — one mirrored Session's goal on its host.
   *
   * The only way this browser can learn a mirror's real `activation`: that value
   * is process-local on the host, so the local projection always says
   * `disarmed`, and a goal whose automation is armed there could never be
   * offered a Resume here.
   */
  readonly sessionGoal: (localSessionId: string) => Promise<MirrorGoalAnswer | null>
  readonly setSessionModel: (input: {
    localSessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }) => Promise<SelectedModelResult>

  // --- Session creation and navigation (mirror UI) ---
  /**
   * Create a blank Session on a host, and wait until the browser can open it.
   *
   * The wait is part of the call rather than the caller's problem: the host answers
   * as soon as it has announced the Session, while the browser's Session list learns
   * the same id from `api-session/added` on a second delivery. `openSession` resolves
   * through `sessions.retain`, which throws `unknown session <id>` for an id that
   * delivery has not published yet, so a caller that opened immediately reported a
   * healthy creation as a failed one. See `blank-visibility.ts`.
   *
   * The wait is best-effort: an id that never appears is not a creation failure and
   * is not reported as one — the answer still carries the id, and the caller keeps the
   * draft rather than archiving a Session nobody can see.
   */
  readonly startBlankSession: (hostId: string, input: { localWorkspaceId?: string; workspaceId?: string; agentPreset?: string }) => Promise<{ localSessionId: string }>
  readonly claimOpenSession: (visibleSessionId?: string) => Promise<{
    localSessionId?: string
    sourceSessionId?: string
    notices?: readonly HostNotice[]
  }>
  readonly openSession: (sessionId: string) => void

  // --- Remote files (mirror UI) ---
  readonly fileList: (sessionId: string, path: string, signal?: AbortSignal) => Promise<MirrorFileResult>
  readonly fileRead: (sessionId: string, path: string, offset?: number, limit?: number, signal?: AbortSignal) => Promise<MirrorFileResult>
  readonly fileStat: (sessionId: string, path: string, signal?: AbortSignal) => Promise<MirrorFileResult>
  readonly fileBytes: (sessionId: string, path: string, offset?: number, length?: number, signal?: AbortSignal) => Promise<MirrorFileResult>
  readonly fileSearch: (
    sessionId: string,
    request: {
      readonly query: string
      readonly excludedPaths?: readonly string[]
      readonly includeHidden?: boolean
      readonly respectGitignore?: boolean
    },
    signal?: AbortSignal,
  ) => Promise<MirrorFileResult>

  // --- Endpoints with no UI caller yet ---
  // Kept so the browser surface stays one-to-one with the implemented host
  // endpoints. `host/session/create` is also exercised directly over HTTP by
  // `test/workspace_removal.test.ts` and the Playwright suite, so the endpoint
  // is a tested contract regardless of which wrapper calls it.
  /** No caller: `target/validate` is reachable only through the HTTP route. */
  readonly validateTarget: (sshTarget: string) => Promise<ValidatedTarget>
  /** No caller: session listing is not shown in the current Settings page. */
  readonly sessions: (hostId: string, workspaceId?: string) => Promise<SessionsResult>
  /** No caller: the mirror reads transcripts through its own event stream. */
  readonly snapshot: (hostId: string, sessionId: string, limit?: number) => Promise<SessionSnapshot>
  /** No caller in the UI; the endpoint itself is covered by the removal tests. */
  readonly createSession: (hostId: string, input: { workspaceId?: string; cwd?: string; agentPreset?: string }) => Promise<HostCreateSessionResult>
  /** No caller: the mirror service and the `remote_session_prompt` tool reach the endpoint by other paths. */
  readonly prompt: (hostId: string, sessionId: string, text: string, mode?: PromptDeliveryMode) => Promise<AcceptedResult>
  /** No caller: cancellation is issued by the mirror service, not the Settings page. */
  readonly cancel: (hostId: string, sessionId: string) => Promise<AcceptedResult>
  // --- Merged Schedule manager (browser wrapper over the stock Schedule UI) ---
  readonly scheduleRoute: (input: { target?: RemoteScheduleTargetRequest }) => Promise<
    { readonly kind: 'local' } | { readonly kind: 'host'; readonly hostId: string }
  >
  readonly scheduleCatalog: () => Promise<readonly RemoteScheduleEntry[]>
  readonly scheduleView: (id: string) => Promise<RemoteScheduleViewResult>
  readonly scheduleHistory: (request: { id: string; limit: number; before?: string }) => Promise<RemoteScheduleHistoryResult>
  readonly scheduleCreate: (hostId: string, request: RemoteScheduleCreateRequest) => Promise<RemoteScheduleEntry>
  readonly scheduleEdit: (request: RemoteScheduleEditRequest) => Promise<import('@dsh-waypoint/protocol').RemoteScheduleEditResult>
  readonly scheduleRun: (id: string) => Promise<RemoteScheduleRunResult>
  readonly scheduleDeleteInactive: () => Promise<{ readonly deleted: number }>
  readonly scheduleDeliveryLimits: () => Promise<{ readonly newSessionIntervalSeconds?: number }>
}

/**
 * The browser Session list, read through `get` rather than as a declared service.
 *
 * `sessions` is not in this plugin's `inject` list, and Cordis **throws** on a direct
 * property read for a service the fiber did not declare — the failure mode
 * `index.tsx` documents for `remote`. A composition that mounts this client without
 * the Session controller simply answers `undefined`, which the wait treats as "no
 * list to wait for".
 *
 * @param ctx - the client root context.
 * @returns the list source, or undefined when this composition has none.
 */
function sessionList(ctx: Context): SessionListSource | undefined {
  const value = ctx.get('sessions') as Partial<SessionListSource> | undefined
  if (value === undefined || value.list === undefined || typeof value.refresh !== 'function') return undefined
  return value as SessionListSource
}

/** Build the API closure once per plugin mount. */
export function createHostsApi(ctx: Context): HostsApi {
  return {
    state: () => call('state', undefined),
    validateTarget: sshTarget => call('target/validate', { sshTarget }),
    discover: refresh => call('host/discover', refresh === undefined ? undefined : { refresh }),
    addHost: input => call('host/add', input),
    removeHost: async hostId => { await call('host/remove', { hostId }) },
    connect: hostId => call('host/connect', { hostId }),
    disconnect: hostId => call('host/disconnect', { hostId }),
    refresh: hostId => call('host/refresh', { hostId }),
    provision: hostId => call('host/provision', { hostId }),
    upgrade: hostId => call('host/upgrade', { hostId }),
    restart: hostId => call('host/restart', { hostId }),
    workspaces: hostId => call('host/workspaces', { hostId }),
    syncHost: hostId => call('host/mirror/sync', { hostId }),
    listDirectories: (hostId, path) => call('host/directory/list', { hostId, ...path === undefined ? {} : { path } }),
    listLocalDirectories: path => call('local/directory/list', { ...path === undefined ? {} : { path } }),
    createLocalWorkspace: input => call('local/workspace/create', input),
    createWorkspace: (hostId, input) => call('host/workspace/create', { hostId, ...input }),
    renameWorkspace: (hostId, workspaceId, title) => call('host/workspace/rename', { hostId, workspaceId, title }),
  deleteWorkspace: (hostId, workspaceId) => call('host/workspace/delete', { hostId, workspaceId }),
    restoreMirror: (hostId, workspaceId) => call('host/workspace/restore-mirror', { hostId, workspaceId }),
    mirrorWorkspaceRename: (localWorkspaceId, title) => call('host/mirror/workspace/rename', { localWorkspaceId, title }),
    mirrorWorkspaceEnvironment: localWorkspaceId => call('host/mirror/workspace/environment', { localWorkspaceId }),
    mirrorWorkspaceUpdateEnvironment: (localWorkspaceId, resources) => call('host/mirror/workspace/environment/update', { localWorkspaceId, resources }),
    mirrorWorkspaceCheckResources: (localWorkspaceId, resources) => call('host/mirror/workspace/environment/check', { localWorkspaceId, resources }),
    workspaceSessions: (hostId, workspaceId) => call('host/workspace/sessions', { hostId, workspaceId }),
    archiveWorkspaceSession: (hostId, sessionId) => call('host/session/archive', { hostId, sessionId }),
    unarchiveSession: (hostId, sessionId) => call('host/session/unarchive', { hostId, sessionId }),
    sessions: (hostId, workspaceId) => call('host/sessions', {
      hostId,
      ...workspaceId === undefined ? {} : { workspaceId },
    }),
    webUrl: hostId => call('host/web-url', { hostId }),
    publishPort: (hostId, remotePort) => call('host/ports/publish', { hostId, remotePort }),
    unpublishPort: (hostId, remotePort) => call('host/ports/unpublish', { hostId, remotePort }),
    installNode: hostId => call('host/node-install', { hostId }),
    modelCatalog: hostId => call('host/model-catalog', { hostId }),
    sessionMirror: localSessionId => call('host/session/mirror', { localSessionId }),
    stageSubagentAttachment: (localSessionId, type, data, name, mediaType) => call('host/subagent/attachment', {
      localSessionId,
      type,
      data,
      ...name === undefined ? {} : { name },
      ...mediaType === undefined ? {} : { mediaType },
    }),
    associateSubagentPromptParts: (localSessionId, requestId, parts) =>
      call('host/subagent/prompt-parts', { localSessionId, requestId, parts }),
    discardSubagentPromptParts: (localSessionId, requestId) =>
      call('host/subagent/prompt-parts/discard', { localSessionId, requestId }),
    sessionGoal: localSessionId => call('host/session/goal', { localSessionId }),
    setModelSource: (hostId, source) => call('host/model-source', { hostId, source }),
    setAutoProvision: (hostId, enabled) => call('host/auto-provision', { hostId, enabled }),
    setAgentTools: patch => call('agent-tools', patch),
    security: () => call('security', undefined),
    setSecuritySettings: patch => call('security-settings', patch),
    setSessionModel: input => call('host/session/model', input),
    snapshot: (hostId, sessionId, limit) => call('host/session', {
      hostId,
      sessionId,
      ...limit === undefined ? {} : { limit },
    }),
    createSession: (hostId, input) => call('host/session/create', { hostId, ...input }),
    startBlankSession: async (hostId, input) => {
      const created = await call('host/session/blank', { hostId, ...input })
      // Wait for the browser's own Session list to carry the id before answering.
      // The host's answer and the list are two deliveries of two events; the caller
      // navigates on the strength of this one. See `blank-visibility.ts` for the
      // measured failure — `openSession` resolving through `sessions.retain`, which
      // throws `unknown session` for an id the list has not published yet.
      await awaitBlankVisible(sessionList(ctx), created.localSessionId)
      return created
    },
    claimOpenSession: visibleSessionId => call('host/session/open/claim',
      visibleSessionId === undefined ? undefined : { visibleSessionId }),
    openSession: sessionId => { ctx.uiWorkspace.openSession(sessionId as never) },
    fileList: (sessionId, path, signal) => call('host/files/list', { sessionId, path }, signal),
    fileRead: (sessionId, path, offset, limit, signal) => call('host/files/read', {
      sessionId,
      path,
      ...offset === undefined ? {} : { offset },
      ...limit === undefined ? {} : { limit },
    }, signal),
    fileStat: (sessionId, path, signal) => call('host/files/stat', { sessionId, path }, signal),
    fileBytes: (sessionId, path, offset, length, signal) => call('host/files/bytes', {
      sessionId,
      path,
      ...offset === undefined ? {} : { offset },
      ...length === undefined ? {} : { length },
    }, signal),
    fileSearch: (sessionId, request, signal) => call('host/files/search', { sessionId, ...request }, signal),
    prompt: (hostId, sessionId, text, mode) => call('host/session/prompt', {
      hostId,
      sessionId,
      text,
      ...mode === undefined ? {} : { mode },
    }),
    cancel: (hostId, sessionId) => call('host/session/cancel', { hostId, sessionId }),
    scheduleRoute: input => call('schedule/route', input),
    scheduleCatalog: () => call('schedule/catalog', undefined),
    scheduleView: id => call('schedule/view', { id }),
    scheduleHistory: request => call('schedule/history', request),
    scheduleCreate: (hostId, request) => call('schedule/create', { hostId, request }),
    scheduleEdit: request => call('schedule/edit', request),
    scheduleRun: id => call('schedule/run', { id }),
    scheduleDeleteInactive: () => call('schedule/delete-inactive', undefined),
    scheduleDeliveryLimits: () => call('schedule/delivery-limits', undefined),
  }
}

async function call<K extends keyof HostApiPayloads & string>(
  endpoint: K,
  payload: HostApiPayloads[K],
  signal?: AbortSignal,
): Promise<HostApiValues[K]> {
  const response = await fetch(HOST_API_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload === undefined ? { endpoint } : { endpoint, payload }),
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) {
    throw new RemoteUiError('request/invalid', `host API returned HTTP ${response.status}`)
  }
  const result = await response.json() as
    | { ok: true; value: HostApiValues[K] }
    | { ok: false; error: { code: string; message: string; details?: Record<string, unknown>; ui?: UiText } }
  if (!result.ok) {
    throw new RemoteUiError(result.error.code, result.error.message, result.error.details ?? {}, result.error.ui)
  }
  return result.value
}
