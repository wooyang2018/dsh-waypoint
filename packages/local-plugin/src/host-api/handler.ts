/**
 * Authenticated host API over Connection's exact Fetch route.
 *
 * The route is mounted under `/api`, so Connection owns the Host/Origin fence,
 * browser authentication, owner-Peer check, and body limits. This module only
 * validates the endpoint/payload, dispatches to the service, and shapes the
 * JSON result.
 *
 * @module dsh-waypoint/host-api/handler
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { WorkspaceFileScope, WorkspaceLocation } from '@deepseek-ai/dsh-api-workspace-files'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { LocalError, asLocalError } from '../errors.ts'
import { AGENT_TOOL_GROUP_ORDER } from '../agent-tools.ts'
import { SECURITY_SETTING_KEYS, type SecuritySettings } from '../security-settings.ts'
import { uiForErrorCode } from '../messages.ts'
import type { RemoteHostsService } from '../service.ts'
import type {
  ArchivedSessionPort,
  ClientClaimPort,
  PathAttributionPort,
  SessionLaunchPort,
  SessionRoutingPort,
  WorkspaceMirrorPort,
} from '../mirror/contracts.ts'
import { RemoteScheduleRouter, type ScheduleMirrorPort } from '../remote/schedule.ts'
import type {
  RemoteScheduleCreateRequest,
  RemoteScheduleTargetRequest,
} from '@dsh-waypoint/protocol'
import { listRemoteDirectories } from '../remote/directory.ts'
import { listLocalDirectories } from '../remote/local-directory.ts'
import {
  HOST_API_PATH,
  type HostApiEndpoint,
  type HostApiRequest,
  type HostApiResult,
  type HostApiValues,
  type MirrorFileResult,
} from './contract.ts'

/**
 * The mirror surfaces this API reads: the Settings page's three console concerns
 * plus the two lookups a file request and a session lookup need.
 */
type MirrorPorts =
  & WorkspaceMirrorPort
  & ArchivedSessionPort
  & SessionLaunchPort
  & ClientClaimPort
  & PathAttributionPort
  & SessionRoutingPort

/** Register the route; returns its asynchronous disposer. */
export function registerHostApi(
  ctx: Context,
  service: RemoteHostsService,
  mirrors?: MirrorPorts,
): () => Promise<void> {
  return ctx.connection.fetch.register({
    path: HOST_API_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => handleHostApi(ctx, service, mirrors, request),
  })
}

async function handleHostApi(
  ctx: Context,
  service: RemoteHostsService,
  mirrors: MirrorPorts | undefined,
  request: Request,
): Promise<Response> {
  let body: HostApiRequest
  try {
    body = await request.json() as HostApiRequest
  } catch (error) {
    return jsonResult({
      ok: false,
      error: {
        code: 'request/invalid',
        message: 'request body must be JSON',
        details: {},
      },
    })
  }

  if (typeof body !== 'object' || body === null || typeof body.endpoint !== 'string') {
    return jsonResult({
      ok: false,
      error: { code: 'request/invalid', message: 'request.endpoint must be a string', details: {} },
    })
  }

  try {
    const value = await dispatch(ctx, service, mirrors, body.endpoint, body.payload, request.signal)
    return jsonResult({ ok: true, value })
  } catch (error) {
    const failure = asLocalError(error)
    return jsonResult({
      ok: false,
      error: {
        code: failure.code,
        message: failure.message,
        details: failure.details,
        ui: failure.ui ?? uiForErrorCode(failure.code),
      },
    })
  }
}

/**
 * What one endpoint may read from the request.
 *
 * Passed as one record rather than five positional arguments: the handlers are a
 * table, and a positional call is where an argument order goes wrong unnoticed.
 */
interface EndpointCall {
  readonly ctx: Context
  readonly service: RemoteHostsService
  readonly mirrors: MirrorPorts | undefined
  /** The request's payload, still unvalidated: each handler asserts its own. */
  readonly payload: unknown
  readonly signal: AbortSignal
}

/**
 * One handler per contract endpoint.
 *
 * A mapped type rather than a plain `Record`, because each entry must answer
 * with the value its own endpoint declares — a handler that starts returning
 * another endpoint's shape fails here instead of reaching a browser that decodes
 * it as something else.
 *
 * A handler may answer directly or asynchronously; only the ones that await the
 * service need to.
 */
type EndpointHandlers = {
  readonly [Endpoint in HostApiEndpoint]: (
    call: EndpointCall,
  ) => HostApiValues[Endpoint] | Promise<HostApiValues[Endpoint]>
}

/**
 * Every endpoint, keyed by the name the browser sends.
 *
 * A table rather than a `switch`: an endpoint added to the contract without a
 * handler is then a missing property, which `tsc` reports. The `switch` it
 * replaces fell through to the `unknown endpoint` refusal, so a forgotten case
 * looked exactly like a caller who mistyped a name.
 */
const HANDLERS: EndpointHandlers = {
  state: async ({ service, mirrors }) => {
    const mirroredWorkspaces = mirrors?.mirroredWorkspaces() ?? []
    return {
      ...service.state(),
      mirroredWorkspaceIds: mirroredWorkspaces.map(workspace => workspace.id),
      mirroredWorkspaces,
    }
  },
  security: ({ service }) => service.securityState(),
  'security-settings': ({ service, payload }) => {
    const body = requireRecord(payload)
    const patch: Partial<Record<keyof SecuritySettings, boolean>> = {}
    for (const key of SECURITY_SETTING_KEYS) {
      const value = optionalBooleanField(body, key)
      if (value !== undefined) patch[key] = value
    }
    if (Object.keys(patch).length === 0) {
      throw new LocalError('request/invalid', 'security-settings needs at least one capability boolean')
    }
    return service.setSecuritySettings(patch)
  },
  'agent-tools': async ({ service, payload }) => {
    const body = requireRecord(payload)
    const patch: { hosts?: boolean; workspaces?: boolean; sessions?: boolean } = {}
    for (const group of AGENT_TOOL_GROUP_ORDER) {
      const value = optionalBooleanField(body, group)
      if (value !== undefined) patch[group] = value
    }
    if (Object.keys(patch).length === 0) {
      throw new LocalError('request/invalid', 'agent-tools needs at least one group boolean')
    }
    return service.setAgentTools(patch)
  },
  'target/validate': ({ service, payload }) => service.validateTarget(requireStringField(payload, 'sshTarget')),
  'host/discover': ({ service, payload }) => {
    const refresh = payload === undefined ? undefined : optionalBooleanField(payload, 'refresh')
    return service.discover(refresh ?? false)
  },
  'host/add': ({ service, payload }) => {
    const body = requireRecord(payload)
    const modelSource = body.modelSource
    if (modelSource !== undefined && modelSource !== 'proxy' && modelSource !== 'direct') {
      throw new LocalError('request/invalid', 'modelSource must be "proxy" or "direct"')
    }
    return service.add({
      sshTarget: requireStringField(body, 'sshTarget'),
      ...optionalTrimmedField(body, 'label') === undefined ? {} : { label: optionalTrimmedField(body, 'label') },
      ...optionalStringField(body, 'token') === undefined ? {} : { token: optionalStringField(body, 'token') },
      ...optionalNumberField(body, 'remoteAgentPort') === undefined
        ? {}
        : { remoteAgentPort: optionalNumberField(body, 'remoteAgentPort') },
      ...optionalBooleanField(body, 'autoConnect') === undefined
        ? {}
        : { autoConnect: optionalBooleanField(body, 'autoConnect') },
      ...modelSource === undefined ? {} : { modelSource },
    })
  },
  'host/remove': async ({ service, payload }) => {
    const body = requireRecord(payload)
    await service.remove(requireStringField(body, 'hostId'))
    return { removed: true }
  },
  'host/connect': ({ service, payload }) => service.connect(requireStringField(payload, 'hostId')),
  'host/disconnect': ({ service, payload }) => service.disconnect(requireStringField(payload, 'hostId')),
  'host/refresh': ({ service, payload }) => service.refresh(requireStringField(payload, 'hostId')),
  'host/provision': ({ service, payload }) => service.provision(requireStringField(payload, 'hostId')),
  'host/upgrade': ({ service, payload }) => service.upgrade(requireStringField(payload, 'hostId')),
  'host/restart': ({ service, payload }) => service.restart(requireStringField(payload, 'hostId')),
  'host/workspaces': async ({ service, mirrors, payload }) => {
    const hostId = requireStringField(payload, 'hostId')
    const workspaces = await service.workspaces(hostId)
    return {
      workspaces: workspaces
        .filter(workspace => mirrors?.isTestHidden(workspace.workspaceId, workspace.path) !== true)
        .map(workspace => {
          const localWorkspaceId = mirrors?.localWorkspaceId(hostId, workspace.workspaceId)
          // `mirror` is what turns "the sidebar does not show this row" into an
          // answer: active / removed / unmirrored each call for a different
          // action, and a removed row will never come back on its own.
          const mirror = mirrors?.mirrorState(hostId, workspace.workspaceId, workspace.path) ?? 'unmirrored'
          return localWorkspaceId === undefined
            ? { ...workspace, mirror }
            : { ...workspace, localWorkspaceId, mirror }
        }),
    }
  },
  'host/mirror/sync': ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    return mirrors.syncHostNow(requireStringField(payload, 'hostId'))
  },
  'host/workspace/create': ({ service, payload }) => {
    const body = requireRecord(payload)
    return service.createWorkspace(requireStringField(body, 'hostId'), {
      path: requireStringField(body, 'path'),
      ...optionalTrimmedField(body, 'title') === undefined ? {} : { title: optionalTrimmedField(body, 'title') },
    })
  },
  'host/workspace/rename': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const hostId = requireStringField(body, 'hostId')
    const workspaceId = requireStringField(body, 'workspaceId')
    const renamed = await service.renameWorkspace(hostId, workspaceId, requireStringField(body, 'title'))
    // The host accepted the title; the local mirror row is named after it, so
    // the rename lands here too instead of waiting for the next catalog read.
    await mirrors?.applyRemoteTitle(hostId, workspaceId, renamed.title)
    return renamed
  },
  // ── Mirror workspace edit (Edit workspace in the plugin dialog) ─────────
  // Every route below is addressed by the local workspace id and resolves it to
  // the owning host and remote workspace id first. A non-mirror or an inactive
  // mirror is refused here instead of falling through to a local registry write:
  // the directories live on the Host and the local store would `stat` them here.
  'host/mirror/workspace/rename': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const mirror = requireMirror(mirrors, requireStringField(body, 'localWorkspaceId'))
    const renamed = await service.renameWorkspace(
      mirror.hostId,
      mirror.remoteWorkspaceId,
      requireStringField(body, 'title'),
    )
    await mirrors?.applyRemoteTitle(mirror.hostId, mirror.remoteWorkspaceId, renamed.title)
    return renamed
  },
  'host/mirror/workspace/environment': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const mirror = requireMirror(mirrors, requireStringField(body, 'localWorkspaceId'))
    const current = await service.workspaceEnvironment(mirror.hostId, mirror.remoteWorkspaceId)
    return { title: current.title, environment: current.environment }
  },
  'host/mirror/workspace/environment/update': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const mirror = requireMirror(mirrors, requireStringField(body, 'localWorkspaceId'))
    const resources = requireEnvironmentResources(body.resources)
    const updated = await service.updateWorkspaceEnvironment(mirror.hostId, mirror.remoteWorkspaceId, { resources })
    return { environment: updated.environment }
  },
  'host/mirror/workspace/environment/check': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const mirror = requireMirror(mirrors, requireStringField(body, 'localWorkspaceId'))
    const resources = requireEnvironmentResources(body.resources)
    return await service.checkWorkspaceResources(mirror.hostId, { resources })
  },
  'host/workspace/delete': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const hostId = requireStringField(body, 'hostId')
    const workspaceId = requireStringField(body, 'workspaceId')
    // Remote first. The host keeps the directory and the session logs; only the
    // registration goes. The local mirror is retired *after* that succeeded, so
    // a failed delete leaves both sides untouched.
    const deleted = await service.deleteWorkspace(hostId, workspaceId)
    await mirrors?.remoteWorkspaceGone(hostId, workspaceId)
    return deleted
  },
  'host/workspace/restore-mirror': async ({ mirrors, payload }) => {
    const body = requireRecord(payload)
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    return await mirrors.restoreWorkspaceMirror(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'workspaceId'),
    )
  },
  'host/directory/list': ({ service, payload }) => {
    const body = requireRecord(payload)
    return listRemoteDirectories(service, requireStringField(body, 'hostId'), optionalStringField(body, 'path') ?? '~')
  },
  'local/directory/list': ({ payload }) => {
    const body = requireRecord(payload)
    return listLocalDirectories(optionalStringField(body, 'path'))
  },
  'local/workspace/create': async ({ ctx, payload }) => {
    const body = requireRecord(payload)
    const registry = ctx.get('workspaceRegistry') as
      | { create(path: string, title?: string): Promise<{ id: string }> }
      | undefined
    if (registry === undefined) throw new LocalError('agent/unavailable', 'workspace registry is unavailable')
    const workspace = await registry.create(
      requireStringField(body, 'path'),
      optionalStringField(body, 'title'),
    )
    return { workspaceId: String(workspace.id) }
  },
  'host/sessions': ({ service, payload }) => {
    const body = requireRecord(payload)
    return service.sessions(
      requireStringField(body, 'hostId'),
      optionalStringField(body, 'workspaceId'),
    )
  },
  'host/workspace/sessions': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const hostId = requireStringField(body, 'hostId')
    const result = await service.workspaceSessions(hostId, requireStringField(body, 'workspaceId'))
    if (mirrors?.isTestHidden(result.workspaceId, result.path) === true) {
      throw new LocalError('request/invalid', 'this workspace is hidden from the local settings page', {
        retryable: false,
      })
    }
    return result
  },
  'host/session/archive': async ({ mirrors, payload }) => {
    const body = requireRecord(payload)
    if (mirrors === undefined) {
      throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    }
    return await mirrors.archiveWorkspaceSession(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'sessionId'),
    )
  },
  'host/session/unarchive': async ({ mirrors, payload }) => {
    const body = requireRecord(payload)
    if (mirrors === undefined) {
      throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    }
    return await mirrors.unarchiveArchivedSession(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'sessionId'),
    )
  },
  'host/session': ({ service, payload }) => {
    const body = requireRecord(payload)
    return service.snapshot(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'sessionId'),
      optionalNumberField(body, 'limit'),
    )
  },
  'host/session/create': async ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const hostId = requireStringField(body, 'hostId')
    if (mirrors?.isSessionWorkspaceRemoved(hostId, optionalStringField(body, 'workspaceId'), optionalStringField(body, 'cwd'))) {
      throw new LocalError('request/invalid', 'This workspace was removed locally. Add it again before creating a session.', {
        ui: { key: 'error.workspaceRemoved' },
      })
    }
    const created = await service.createSession(hostId, {
      ...optionalStringField(body, 'workspaceId') === undefined
        ? {}
        : { workspaceId: optionalStringField(body, 'workspaceId') },
      ...optionalStringField(body, 'cwd') === undefined ? {} : { cwd: optionalStringField(body, 'cwd') },
      ...optionalStringField(body, 'agentPreset') === undefined
        ? {}
        : { agentPreset: optionalStringField(body, 'agentPreset') },
    })
    const localSessionId = await mirrors?.ensureRemoteSession(hostId, created.sessionId)
    return { ...created, ...localSessionId === undefined ? {} : { localSessionId } }
  },
  'host/session/open/claim': ({ mirrors, payload }) => {
    const body = payload === undefined ? undefined : requireRecord(payload)
    const visibleSessionId = body === undefined ? undefined : optionalStringField(body, 'visibleSessionId')
    mirrors?.reportVisibleSession(visibleSessionId)
    // Notices ride this heartbeat so no extra request is needed to surface a
    // failed remote archive. They are additive: the claim itself still drives
    // navigation exactly as before.
    //
    // Scoped to the Session the client is showing, because taking a notice is
    // destroying it: asking for all of them and then filtering client-side lost
    // every notice that belonged to another conversation.
    const notices = mirrors?.takeNotices(visibleSessionId) ?? []
    return {
      ...mirrors?.takeOpenSession() ?? {},
      ...notices.length === 0 ? {} : { notices },
    }
  },
  /** Run one slash command on a mirrored Session, in the process that owns it. */
  'host/session/command': async ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    const body = requireRecord(payload)
    return await mirrors.executeCommandOnHost(
      requireStringField(body, 'localSessionId'),
      requireText(body, 'line'),
    )
  },
  /**
   * The owning host's goal for one mirrored Session — a read, and only a read.
   *
   * It exists for one field: `activation`. That value lives in the process running
   * the conversation, and a *replayed* `goal/change` always folds to `disarmed` by
   * design, which is what keeps this side's round driver from treating a mirror as
   * drivable. Without this read the banner would offer Resume for goals whose
   * automation is already running on the host.
   *
   * Deliberately not a repair entry point. The goal's own state is a local
   * projection and is never taken from this answer — that would make this side a
   * second reader of a fact it already projects, with nothing able to arbitrate
   * when the two disagree. Recovery does not need this endpoint at all: a
   * mirrored Session holds no persisted log, so reopening it re-seeds from the
   * host snapshot, which is the whole of what a rebuild would do.
   */
  'host/session/goal': async ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    const body = requireRecord(payload)
    const answer = await mirrors.remoteGoal(requireStringField(body, 'localSessionId'))
    if (answer === undefined) return null
    return answer.view === undefined ? {} : { view: answer.view }
  },
  'host/session/blank': ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    const body = requireRecord(payload)
    return mirrors.startBlankSession(requireStringField(body, 'hostId'), {
      ...optionalStringField(body, 'localWorkspaceId') === undefined
        ? {}
        : { localWorkspaceId: optionalStringField(body, 'localWorkspaceId') },
      ...optionalStringField(body, 'workspaceId') === undefined
        ? {}
        : { workspaceId: optionalStringField(body, 'workspaceId') },
      ...optionalStringField(body, 'agentPreset') === undefined
        ? {}
        : { agentPreset: optionalStringField(body, 'agentPreset') },
    })
  },
  'host/session/prompt': ({ service, payload }) => {
    const body = requireRecord(payload)
    const mode = optionalStringField(body, 'mode')
    if (mode !== undefined && mode !== 'queue' && mode !== 'steer') {
      throw new LocalError('request/invalid', 'mode must be queue or steer')
    }
    // No provider/model here, deliberately. A prompt is a message; the model it
    // runs under is the Session's own state, changed through `host/session/model`.
    // The remote's `promptSession` re-runs its `selectModel` for a request that
    // names one, so accepting these fields would let a message silently put back a
    // choice this machine had merely replayed.
    return service.promptSession(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'sessionId'),
      requireText(body, 'text'),
      mode,
    )
  },
  'host/session/cancel': ({ service, payload }) => {
    const body = requireRecord(payload)
    return service.cancelSession(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'sessionId'),
    )
  },
  // The harness sets this to reach the approval bridge at all: whether a model
  // calls a file-writing tool is its own choice, but whether the *host raises an
  // approval* is a policy. Without it a scenario can only hope the model asks.
  'host/session/approval': ({ service, payload }) => {
    const body = requireRecord(payload)
    const policy = requireStringField(body, 'policy')
    if (policy !== 'ask' && policy !== 'never') {
      throw new LocalError('request/invalid', 'policy must be "ask" or "never"')
    }
    return service.setApprovalPolicy(
      requireStringField(body, 'hostId'),
      requireStringField(body, 'sessionId'),
      policy,
    )
  },
  'host/web-url': ({ service, payload }) => service.webUrl(requireStringField(payload, 'hostId')),
  'host/ports/publish': async ({ service, payload }) => {
    const body = requireRecord(payload)
    const hostId = requireStringField(body, 'hostId')
    const forward = await service.publishPort(hostId, requireNumberField(body, 'remotePort'))
    return { forward }
  },
  'host/ports/unpublish': async ({ service, payload }) => {
    const body = requireRecord(payload)
    const hostId = requireStringField(body, 'hostId')
    return await service.unpublishPort(hostId, requireNumberField(body, 'remotePort'))
  },
  'host/model-catalog': ({ service, payload }) => service.modelCatalog(requireStringField(payload, 'hostId')),
  'host/model-source': ({ service, payload }) => {
    const body = requireRecord(payload)
    const source = requireStringField(body, 'source')
    if (source !== 'proxy' && source !== 'direct') {
      throw new LocalError('request/invalid', 'source must be "proxy" or "direct"')
    }
    return service.setModelSource(requireStringField(body, 'hostId'), source)
  },
  'host/auto-provision': ({ service, payload }) => {
    const body = requireRecord(payload)
    return service.setAutoProvision(
      requireStringField(body, 'hostId'),
      requireBooleanField(body, 'enabled'),
    )
  },
  'host/node-install': ({ service, payload }) => service.installNode(requireStringField(payload, 'hostId')),
  'host/session/mirror': ({ service, mirrors, payload }) => {
    const localSessionId = requireStringField(payload, 'localSessionId')
    const target = mirrors?.mirrorFor(localSessionId)
    if (target === undefined) return null
    // The label is what the menu shows the user; fall back to the raw id so a
    // stale host record never renders an empty group title.
    const host = service.state().hosts.find(item => item.id === target.hostId)
    return {
      hostId: target.hostId,
      hostLabel: host?.label ?? target.hostId,
      remoteSessionId: target.remoteSessionId,
      ...mirrors?.selectionUnconfirmed?.(localSessionId) === true ? { selectionUnconfirmed: true } : {},
    }
  },
  'host/subagent/attachment': async ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    const body = requireRecord(payload)
    const type = body.type
    if (type !== 'file' && type !== 'image') {
      throw new LocalError('request/invalid', 'payload.type must be "file" or "image"')
    }
    const name = optionalStringField(body, 'name')
    const mediaType = optionalStringField(body, 'mediaType')
    const data = body.data
    if (typeof data !== 'string') {
      // Empty base64 is a valid zero-byte file; only a missing or non-string field is malformed.
      throw new LocalError('request/invalid', 'payload.data must be a string')
    }
    return mirrors.stageSubagentAttachment(requireStringField(body, 'localSessionId'), {
      type,
      data,
      ...name === undefined ? {} : { name },
      ...mediaType === undefined ? {} : { mediaType },
    })
  },
  'host/subagent/prompt-parts': ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    const body = requireRecord(payload)
    const rawParts = body.parts
    if (!Array.isArray(rawParts)) {
      throw new LocalError('request/invalid', 'payload.parts must be an array')
    }
    const parts = rawParts.map((part): { readonly index: number; readonly receiptId: string } => {
      const item = requireRecord(part)
      const index = item.index
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
        throw new LocalError('request/invalid', 'payload.parts[].index must be a non-negative integer')
      }
      return { index, receiptId: requireStringField(item, 'receiptId') }
    })
    return mirrors.associateSubagentPromptParts(
      requireStringField(body, 'localSessionId'),
      requireStringField(body, 'requestId'),
      parts,
    )
  },
  'host/subagent/prompt-parts/discard': ({ mirrors, payload }) => {
    if (mirrors === undefined) throw new LocalError('agent/unavailable', 'remote mirror service is unavailable')
    const body = requireRecord(payload)
    return mirrors.discardSubagentPromptParts(
      requireStringField(body, 'localSessionId'),
      requireStringField(body, 'requestId'),
    )
  },
  'host/session/model': async ({ mirrors, payload, signal }) => {
    const body = requireRecord(payload)
    const localSessionId = requireStringField(body, 'localSessionId')
    const provider = requireStringField(body, 'provider')
    const model = requireStringField(body, 'model')
    const reasoningEffort = optionalStringField(body, 'reasoningEffort')
    if (mirrors === undefined) throw new LocalError('internal', 'remote mirror service is unavailable')
    // The same operation the Host's `sessionController.selectModel` reaches: one
    // method decides whether the choice is recorded for a draft or forwarded to a
    // materialized Session, so the two entry points cannot drift.
    const installed = await mirrors.installSelection(localSessionId, {
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    }, signal)
    if (installed === false) throw new LocalError('request/invalid', `${localSessionId} is not a mirrored Session`)
    return installed
  },
  'host/files/search': async ({ ctx, mirrors, payload, signal }) => {
    const body = requireRecord(payload)
    const sessionId = requireStringField(body, 'sessionId')
    const sessions = ctx.get('sessions')
    const session = sessions?.get(sessionId as SessionId)
    const root = session?.header.cwd
    if (root === undefined || mirrors?.remoteFileContext(root) === undefined) return { mirrored: false }
    const files = ctx.get('workspaceFiles')
    if (files === undefined || typeof files.search !== 'function') return { mirrored: false }
    const scope = await workspaceFileScope(files, sessionId as SessionId, signal)
    if (scope === undefined) return { mirrored: false }
    const location: WorkspaceLocation = { path: root }
    const excluded = body.excludedPaths
    if (excluded !== undefined && (!Array.isArray(excluded) || !excluded.every(item => typeof item === 'string'))) {
      throw new LocalError('request/invalid', 'payload.excludedPaths must be an array of strings')
    }
    return {
      mirrored: true,
      value: await files.search(scope, location, {
        query: requireStringField(body, 'query'),
        // The service's request type has every field required; this plugin's
        // wire type makes the filters optional so a caller can omit them and
        // let the agent apply its own defaults. Resolve the difference here.
        excludedPaths: (excluded ?? []) as readonly string[],
        includeHidden: optionalBooleanField(body, 'includeHidden') ?? false,
        respectGitignore: optionalBooleanField(body, 'respectGitignore') ?? false,
      }, signal),
    }
  },
  'host/files/list': filesHandler('host/files/list'),
  'host/files/read': filesHandler('host/files/read'),
  'host/files/stat': filesHandler('host/files/stat'),
  'host/files/bytes': filesHandler('host/files/bytes'),
  'schedule/route': ({ service, mirrors, payload }) => {
    const body = payload === undefined ? {} : requireRecord(payload)
    const target = optionalScheduleTarget(body.target)
    return scheduleRouter(service, mirrors).routeForCreate(target === undefined ? {} : { target })
  },
  'schedule/catalog': async ({ service, mirrors }) => {
    const router = scheduleRouter(service, mirrors)
    const parts = await Promise.all(router.scheduleHosts().map(hostId => router.catalogOf(hostId)))
    return parts.flat()
  },
  'schedule/view': ({ service, mirrors, payload }) =>
    scheduleRouter(service, mirrors).view(requireStringField(payload, 'id')),
  'schedule/history': ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const limit = body.limit
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new LocalError('request/invalid', 'schedule history limit must be an integer from 1 through 100')
    }
    const before = optionalStringField(body, 'before')
    return scheduleRouter(service, mirrors).history(requireStringField(body, 'id'), {
      limit,
      ...before === undefined ? {} : { before },
    })
  },
  'schedule/create': ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const request = requireRecord(body.request) as unknown as RemoteScheduleCreateRequest
    return scheduleRouter(service, mirrors).create(requireStringField(body, 'hostId'), request)
  },
  'schedule/edit': ({ service, mirrors, payload }) => {
    const body = requireRecord(payload)
    const id = requireStringField(body, 'id')
    const action = body.action
    if (action !== 'update' && action !== 'delete') {
      throw new LocalError('request/invalid', 'schedule edit action must be update or delete')
    }
    const expected = body.expectedUpdatedAt
    if (expected !== undefined && expected !== null && typeof expected !== 'string') {
      throw new LocalError('request/invalid', 'schedule expectedUpdatedAt must be a string or null')
    }
    const expectedUpdatedAt = expected === undefined ? {} : { expectedUpdatedAt: expected as string | null }
    if (action === 'delete') {
      return scheduleRouter(service, mirrors).edit(id, { action: 'delete', ...expectedUpdatedAt })
    }
    return scheduleRouter(service, mirrors).edit(id, {
      action: 'update',
      patch: requireRecord(body.patch) as never,
      ...expectedUpdatedAt,
    })
  },
  'schedule/run': ({ service, mirrors, payload }) =>
    scheduleRouter(service, mirrors).run(requireStringField(payload, 'id')),
  'schedule/delete-inactive': async ({ service, mirrors }) => {
    const router = scheduleRouter(service, mirrors)
    let deleted = 0
    for (const hostId of router.scheduleHosts()) deleted += (await router.deleteInactive(hostId)).deleted
    return { deleted }
  },
  'schedule/delivery-limits': async ({ service, mirrors }) => {
    const router = scheduleRouter(service, mirrors)
    const hostIds = router.scheduleHosts()
    if (hostIds.length === 0) return {}
    const limits = await Promise.all(hostIds.map(hostId => router.deliveryLimits(hostId)))
    return { newSessionIntervalSeconds: Math.max(...limits.map(limit => limit.newSessionIntervalSeconds)) }
  },
}

/** The Schedule router over the live registry and mirror ports. */
function scheduleRouter(service: RemoteHostsService, mirrors: MirrorPorts | undefined): RemoteScheduleRouter {
  return new RemoteScheduleRouter(service, mirrors as ScheduleMirrorPort | undefined)
}

/** Validate the optional target a create-route request carries. */
function optionalScheduleTarget(value: unknown): RemoteScheduleTargetRequest | undefined {
  if (value === undefined || value === null) return undefined
  const target = requireRecord(value)
  if (target.kind !== 'session' && target.kind !== 'new_once' && target.kind !== 'new') {
    throw new LocalError('request/invalid', 'schedule target kind must be session, new_once or new')
  }
  if (target.kind === 'session' && requireStringField(target, 'sessionId') === '') {
    throw new LocalError('request/invalid', 'schedule session target needs a sessionId')
  }
  return target as unknown as RemoteScheduleTargetRequest
}

async function dispatch(
  ctx: Context,
  service: RemoteHostsService,
  mirrors: MirrorPorts | undefined,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<HostApiValues[HostApiEndpoint]> {
  const handler = handlerFor(endpoint)
  if (handler === undefined) {
    throw new LocalError('request/invalid', `unknown remote-host endpoint: ${JSON.stringify(endpoint)}`)
  }
  return await handler({ ctx, service, mirrors, payload, signal })
}

/** The four `host/files/*` endpoints, which differ only in the call they end on. */
type FilesEndpoint = 'host/files/bytes' | 'host/files/list' | 'host/files/read' | 'host/files/stat'

/**
 * One `host/files/*` endpoint.
 *
 * The four validate identically — session, mirrored root, service availability,
 * and the offset/length fields — and differ only in which method answers, so the
 * checks are written once and the handler is told which endpoint asked.
 *
 * @param endpoint - the endpoint this handler answers for.
 * @returns a handler whose result carries the files answer.
 */
function filesHandler(endpoint: FilesEndpoint): (call: EndpointCall) => Promise<MirrorFileResult> {
  return async ({ ctx, mirrors, payload, signal }) => {
    const body = requireRecord(payload)
    const sessionId = requireStringField(body, 'sessionId')
    // A workspace path is relative to the workspace root and EMPTY for the
    // root itself (`WorkspaceDirectoryListing.path` in
    // `@deepseek-ai/dsh-api-workspace-files`). `requireStringField` rejects an
    // empty string, which made the root unlistable: every "Remote files" tab
    // opened on a remote workspace answered `request/invalid` ("invalid
    // request") instead of listing the directory it names.
    const path = requireWorkspacePath(body, 'path')
    const sessions = ctx.get('sessions')
    const session = sessions?.get(sessionId as SessionId)
    const root = session?.header.cwd
    if (root === undefined || mirrors?.remoteFileContext(root) === undefined) return { mirrored: false }
    // The real service type, not a hand-copied face: `range`/`options` as
    // `unknown` let an offset or limit of the wrong shape reach the service
    // and surface as `internal` instead of `request/invalid`, and a signature
    // change here would have compiled silently.
    const files = ctx.get('workspaceFiles')
    if (files === undefined) return { mirrored: false }
    const scope = await workspaceFileScope(files, sessionId as SessionId, signal)
    if (scope === undefined) return { mirrored: false }
    const offset = optionalNumberField(body, 'offset')
    const length = optionalNumberField(body, 'length')
    const limit = optionalNumberField(body, 'limit')
    const target: WorkspaceLocation = { path }
    if (endpoint === 'host/files/list') return { mirrored: true, value: await files.list(scope, target, signal) }
    if (endpoint === 'host/files/stat') return { mirrored: true, value: await files.stat(scope, target, signal) }
    if (endpoint === 'host/files/bytes') return {
      mirrored: true,
      value: await files.readBytes(scope, target, {
        range: {
          ...offset === undefined ? {} : { offset },
          ...length === undefined ? {} : { length },
        },
      }, signal),
    }
    return {
      mirrored: true,
      value: await files.read(scope, target, {
        ...offset === undefined ? {} : { offset },
        ...limit === undefined ? {} : { limit },
      }, signal),
    }
  }
}

/** The widest handler shape: the union of everything the contract declares. */
type AnyEndpointHandler = (call: EndpointCall) => HostApiValues[HostApiEndpoint] | Promise<HostApiValues[HostApiEndpoint]>

/**
 * Look one endpoint up by the raw string the wire carried.
 *
 * The table is total over `HostApiEndpoint`, so this answers `undefined` only
 * for a name that is not an endpoint at all. The lookup still widens to
 * `string`: the name arrives from JSON, where the type system sees a string.
 *
 * @param endpoint - the endpoint name from the request body.
 * @returns its handler, or `undefined` when no endpoint is called that.
 */
function handlerFor(endpoint: string): AnyEndpointHandler | undefined {
  const table: Readonly<Record<string, AnyEndpointHandler | undefined>> = HANDLERS
  return table[endpoint]
}

function jsonResult(result: HostApiResult<unknown>): Response {
  return Response.json(result, {
    status: 200,
    headers: { 'cache-control': 'no-store' },
  })
}

/**
 * Resolve a Session's rc.1 workspace-file scope.
 *
 * rc.1 replaced the hand-built `{ sessionId, workspaceRoot }` scope with the
 * Session's authorized `(host, rootDir)` bindings, resolved by the stock
 * `WorkspaceFiles.scopeOf`. A service that predates `scopeOf` cannot authorize a
 * location here; returning `undefined` keeps the handler on the stock path.
 */
async function workspaceFileScope(
  files: Pick<WorkspaceFiles, 'scopeOf'>,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<WorkspaceFileScope | undefined> {
  if (typeof files.scopeOf !== 'function') return undefined
  return await files.scopeOf(sessionId, signal)
}

interface WorkspaceFiles {
  search(scope: WorkspaceFileScope, location: WorkspaceLocation, request: unknown, signal: AbortSignal): Promise<unknown>
  list(scope: WorkspaceFileScope, location: WorkspaceLocation, signal: AbortSignal): Promise<unknown>
  stat(scope: WorkspaceFileScope, location: WorkspaceLocation, signal: AbortSignal): Promise<unknown>
  readBytes(scope: WorkspaceFileScope, location: WorkspaceLocation, options: unknown, signal: AbortSignal): Promise<unknown>
  read(scope: WorkspaceFileScope, location: WorkspaceLocation, options: unknown, signal: AbortSignal): Promise<unknown>
  scopeOf?(sessionId: SessionId, signal?: AbortSignal): Promise<WorkspaceFileScope | undefined>
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LocalError('request/invalid', 'payload must be a JSON object')
  }
  return value as Record<string, unknown>
}

function requireStringField(value: unknown, field: string): string {
  const record = requireRecord(value)
  const fieldValue = record[field]
  if (typeof fieldValue !== 'string' || fieldValue.trim() === '') {
    throw new LocalError('request/invalid', `payload.${field} must be a non-empty string`)
  }
  return fieldValue.trim()
}

/**
 * Read a workspace path, which may legitimately be the empty string.
 *
 * Every path this plugin forwards lives in the workspace-files namespace, where
 * a relative path resolves against the workspace root and THE ROOT ITSELF is
 * spelled `''`. Rejecting that spelling makes the root unreachable, so this is
 * deliberately not {@link requireStringField}. Surrounding whitespace is still
 * trimmed: a path of spaces names nothing and means the root.
 */
function requireWorkspacePath(value: unknown, field: string): string {
  const record = requireRecord(value)
  const fieldValue = record[field]
  if (typeof fieldValue !== 'string') {
    throw new LocalError('request/invalid', `payload.${field} must be a string`)
  }
  return fieldValue.trim()
}

/**
 * A required value whose whitespace is content, not noise.
 *
 * A prompt is the case: leading indentation carries meaning in a code block,
 * and trailing spaces carry it in a Markdown continuation. `requireStringField`
 * trims, which silently rewrote what the user typed.
 */
function requireText(value: unknown, field: string): string {
  const record = requireRecord(value)
  const fieldValue = record[field]
  if (typeof fieldValue !== 'string' || fieldValue.trim() === '') {
    throw new LocalError('request/invalid', `payload.${field} must be a non-empty string`)
  }
  return fieldValue
}

/**
 * An optional value that is trimmed when present.
 *
 * Titles and labels are the case: a whitespace-only title is not a title, and
 * accepting one put blank rows in the workspace list.
 */
function optionalTrimmedField(value: unknown, field: string): string | undefined {
  const trimmed = optionalStringField(value, field)?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}

function optionalStringField(value: unknown, field: string): string | undefined {
  const record = requireRecord(value)
  const fieldValue = record[field]
  if (fieldValue === undefined || fieldValue === null) return undefined
  if (typeof fieldValue !== 'string') {
    throw new LocalError('request/invalid', `payload.${field} must be a string`)
  }
  return fieldValue
}

function optionalNumberField(value: unknown, field: string): number | undefined {
  const record = requireRecord(value)
  const fieldValue = record[field]
  if (fieldValue === undefined || fieldValue === null) return undefined
  if (typeof fieldValue !== 'number' || !Number.isFinite(fieldValue)) {
    throw new LocalError('request/invalid', `payload.${field} must be a number`)
  }
  return fieldValue
}

/**
 * A required number, validated only as "finite number" here.
 *
 * Port ranges are checked by the forward planner, which is also what the argv
 * builder enforces: two validators for the same rule is how they drift apart.
 */
function requireNumberField(value: unknown, field: string): number {
  const parsed = optionalNumberField(value, field)
  if (parsed === undefined) {
    throw new LocalError('request/invalid', `payload.${field} must be a number`)
  }
  return parsed
}

/**
 * Read one required boolean field.
 *
 * Separate from {@link optionalBooleanField} because `false` is a meaningful
 * value here: a caller that omits the field must fail rather than be read as
 * "leave it alone", which would silently do nothing to a setting it asked to
 * change.
 */
function requireBooleanField(value: unknown, field: string): boolean {
  const fieldValue = optionalBooleanField(value, field)
  if (fieldValue === undefined) {
    throw new LocalError('request/invalid', `payload.${field} is required`)
  }
  return fieldValue
}

/**
 * Resolve an active mirrored workspace from the local id a dialog holds.
 *
 * `remoteWorkspaceFor` is undefined for a local workspace and for a mirror the
 * user removed; both are refused as `request/invalid` so a remote path is never
 * written into this machine's registry. A mirror whose owning host is
 * disconnected is refused separately by the service's client lookup.
 */
function requireMirror(
  mirrors: MirrorPorts | undefined,
  localWorkspaceId: string,
): { readonly hostId: string; readonly remoteWorkspaceId: string } {
  const mirror = mirrors?.remoteWorkspaceFor(localWorkspaceId)
  if (mirror === undefined) {
    throw new LocalError('request/invalid', 'workspace is not an active remote mirror', {
      retryable: false,
      details: { localWorkspaceId },
    })
  }
  return mirror
}

/**
 * Parse a `resources` array from a mirror-edit payload.
 *
 * Only framing: the Host's environment store decides whether the list is empty,
 * repeats a directory, or names a path that is not a directory there. Repeating
 * that rule here would let the two answers drift. `kind` is required to be
 * `dir` — the closed discriminant this protocol publishes.
 */
function requireEnvironmentResources(value: unknown): { kind: 'dir'; path: string }[] {
  if (!Array.isArray(value)) {
    throw new LocalError('request/invalid', 'payload.resources must be an array')
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new LocalError('request/invalid', `payload.resources[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    if (record.kind !== 'dir') {
      throw new LocalError('request/invalid', `payload.resources[${index}].kind must be "dir"`)
    }
    if (typeof record.path !== 'string' || record.path.trim() === '') {
      throw new LocalError('request/invalid', `payload.resources[${index}].path must be a non-empty string`)
    }
    return { kind: 'dir' as const, path: record.path }
  })
}

function optionalBooleanField(value: unknown, field: string): boolean | undefined {  const record = requireRecord(value)
  const fieldValue = record[field]
  if (fieldValue === undefined || fieldValue === null) return undefined
  if (typeof fieldValue !== 'boolean') {
    throw new LocalError('request/invalid', `payload.${field} must be a boolean`)
  }
  return fieldValue
}
