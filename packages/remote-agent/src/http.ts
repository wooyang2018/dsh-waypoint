/**
 * HTTP/SSE adapter for the remote agent.
 *
 * Security posture: the route is a plain named `ctx.webServer` route, so it
 * is not protected by the browser `/api` authentication fence. It therefore
 * enforces its own loopback peer check, bearer token, protocol negotiation,
 * method dispatch, content-type check, and no-store headers.
 *
 * Bodies: a GET route carries none. Every POST body is capped by
 * `POST_BODY_LIMITS`, which is 256 KiB by default and `AGENT_PROMPT_BODY_BYTES`
 * (12 MiB) for `session.prompt` and `command.execute` — the two routes that
 * carry attachments inline, base64-encoded. Those two are why "the agent
 * accepts no request body" was the wrong sentence to put here: it described a
 * threat model whose body limit nobody then thought to check.
 *
 * @module dsh-waypoint-agent/http
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  AGENT_API_PREFIX,
  AGENT_PROMPT_BODY_BYTES,
  AGENT_REQUEST_BODY_BYTES,
  HEADER_AGENT_VERSION,
  HEADER_HOST_ID,
  HEADER_PROTOCOL_VERSION,
  HEADER_REQUEST_ID,
  HEADER_SERVER_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RemoteProtocolError,
  matchAgentRoute,
  negotiateProtocol,
  parseCursorQuery,
  parseProtocolHeader,
  isManagedBundleEnsureRequest,
  type ApiFailure,
  type ApiSuccess,
  type RemoteTerminalInputWindow,
} from '@dsh-waypoint/protocol'
import type { AgentRoute } from '@dsh-waypoint/protocol'
import {
  asApprovalAnswer,
  asAttachmentReadRequest,
  asCatalogRequest,
  asChangesDiffRequest,
  asChangesSummaryRequest,
  asCommandExecuteRequest,
  asCreateRequest,
  asFileReferenceRequest,
  asForkRequest,
  asGitRequest,
  asGoalRequest,
  asQueueMutation,
  asPath,
  asPromptRequest,
  asQuestionAnswer,
  asRenameRequest,
  asScheduleCreateRequest,
  asScheduleEditRequest,
  asScheduleHistoryRequest,
  asScheduleListRequest,
  asScheduleViewRequest,
  asApprovalPolicyRequest,
  asMessageFeedbackDeleteRequest,
  asMessageFeedbackPutRequest,
  asPresetRequest,
  asSearchRequest,
  asSelectModelRequest,
  asSessionReferenceCandidatesRequest,
  asSessionFeedbackRequest,
  asSubagentPromptRequest,
  asSubagentStartRequest,
  asSubagentModelRequest,
  asTeamModeRequest,
  asTerminalCreate,
  asTerminalHandBack,
  asTerminalInputBatch,
  asTerminalScreenRequest,
  asTerminalTitle,
  asWorkingDirectoryRequest,
  asWorkspaceRequest,
  asEnvironmentResourcesRequest,
  optionalInt,
  parseOffsetQuery,
} from './http-bodies.ts'
import { parseBearer, tokensEqual } from './auth.ts'
import { entry, type RouteHandlers } from './handler-table.ts'
import { asForgePanelRequest, type NativeForgeBridge } from './forge.ts'
import type { ForgePanelRequest } from '@dsh-waypoint/protocol'
import { asWorktreeUiRequest, type NativeWorktreeUiBridge } from './worktree.ts'
import type { WorktreeUiRequest } from '@dsh-waypoint/protocol'
import type { ManagedBundleEnsureRequest } from '@dsh-waypoint/protocol'
import { followSchedule, scheduleCall } from './schedule.ts'
import { listDirectories, listFile, readBytes, readText, statFile, watchFile } from './files.ts'
import { searchFiles } from './search.ts'
import { followCatalogEvents } from './catalog-events.ts'
import { followGoalActivationEvents } from './goal-activation-events.ts'
import { listFileReferences } from './file-references.ts'
import { runGit } from './git.ts'
import { diffFor, summaryFor } from './workspace-changes.ts'
import type { RemoteAgentService } from './service.ts'
import { AGENT_VERSION } from './version.ts'

/** Header carrying the client's protocol revision. */
const CLIENT_PROTOCOL_HEADER = HEADER_PROTOCOL_VERSION

/**
 * Largest accepted JSON body per POST route, in bytes.
 *
 * Only routes that can carry attachment bytes need more than the default.
 * A command submission is one of them: its attachments cross the tunnel inline
 * for the same reason a prompt's do, so it shares the prompt's ceiling rather
 * than silently refusing a file the prompt route accepts. That ceiling is
 * `AGENT_PROMPT_BODY_BYTES` rather than a number of its own: the local plugin
 * derives the largest file it forwards from the same constant, so a local
 * literal here would let the two paths disagree about the same body.
 */
const POST_BODY_LIMITS: Partial<Record<AgentRoute['kind'], number>> = {
  'session-prompt': AGENT_PROMPT_BODY_BYTES,
  'command-execute': AGENT_PROMPT_BODY_BYTES,
  // A start carries a file's bytes for the same reason a prompt does, so it
  // reads the same ceiling rather than the 256 KiB default — which would refuse
  // a file the prompt route still sends, at a size that names no user file.
  'session-subagents': AGENT_PROMPT_BODY_BYTES,
  // A continuation prompt can carry an image's base64 bytes for the same
  // reason a prompt does, so it uses the same ceiling.
  'session-subagent-prompt': AGENT_PROMPT_BODY_BYTES,
}

/** The one sentence every wrong-method request gets. */
function methodNotAllowed(kind: AgentRoute['kind'], method: string): RemoteProtocolError {
  return new RemoteProtocolError({
    code: 'request/invalid',
    message: `${kind} does not accept ${method}`,
    httpStatus: 405,
  })
}

/** Register the agent prefix route and return its disposer. */
export function registerAgentRoutes(ctx: Context, service: RemoteAgentService): () => void {
  /**
   * The Host authorizes every route before its handler runs. `'anonymous'` makes
   * that gate pass the request through to this route's own check below.
   *
   * The agent authenticates the caller itself (`parseBearer` + `tokensEqual` in
   * {@link handleAgentRequest}) against a per-host secret and refuses a
   * non-loopback peer before either. The Host's session credential is for a
   * different audience and does not travel through the tunnel.
   */
  return ctx.webServer.register({
    kind: 'prefix',
    path: AGENT_API_PREFIX,
    auth: 'anonymous',
    handler: (req, res) => handleAgentRequest(ctx, service, req, res),
  })
}

export async function handleAgentRequest(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestId = firstHeader(req.headers[HEADER_REQUEST_ID]) ?? randomUUID()
  res.setHeader(HEADER_SERVER_PROTOCOL_VERSION, String(PROTOCOL_VERSION))
  res.setHeader(HEADER_AGENT_VERSION, AGENT_VERSION)
  res.setHeader(HEADER_REQUEST_ID, requestId)
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')

  try {
    if (!service.admitsPeer(req.socket.remoteAddress)) {
      throw new RemoteProtocolError({
        code: 'auth/forbidden',
        message: 'the remote agent only accepts loopback peers',
      })
    }

    const presented = parseBearer(req.headers.authorization)
    if (presented === undefined) {
      throw new RemoteProtocolError({
        code: 'auth/missing',
        message: 'missing bearer token',
      })
    }
    if (!tokensEqual(service.token, presented)) {
      throw new RemoteProtocolError({
        code: 'auth/invalid',
        message: 'invalid bearer token',
      })
    }

    const negotiation = negotiateProtocol(parseProtocolHeader(firstHeader(req.headers[CLIENT_PROTOCOL_HEADER])))
    if (!negotiation.ok) {
      throw new RemoteProtocolError({
        code: 'protocol/version-mismatch',
        message: `unsupported protocol revision (${negotiation.reason}); this agent speaks ${negotiation.serverVersion}`,
        details: {
          clientVersion: negotiation.clientVersion ?? null,
          serverVersion: negotiation.serverVersion,
          supported: negotiation.supported,
        },
        httpStatus: 409,
      })
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = matchAgentRoute(url.pathname)
    if (route === undefined) {
      throw new RemoteProtocolError({
        code: 'route/not-found',
        message: `no route for ${url.pathname}`,
      })
    }
    const method = req.method ?? 'GET'

    const entry = AGENT_HANDLERS[route.kind]
    if (method === 'POST') {
      const handle = entry.POST
      if (handle === undefined) throw methodNotAllowed(route.kind, 'POST')
      const body = await readJsonBody(req, POST_BODY_LIMITS[route.kind] ?? AGENT_REQUEST_BODY_BYTES)
      await handle(route, body, { ctx, service, req, res, url, hostId: parseHostId(req) })
      return
    }
    if (method !== 'GET') throw methodNotAllowed(route.kind, method)
    const handle = entry.GET
    if (handle === undefined) {
      // A POST-only route reaching here is a wrong-method request, which is the
      // same answer the old `default:` gave. It cannot mean "unhandled kind": the
      // `satisfies` clause makes a missing entry a compile error, so a kind
      // without a GET is one that deliberately answers only POST.
      throw methodNotAllowed(route.kind, 'GET')
    }
    await handle(route, { ctx, service, req, res, url, hostId: parseHostId(req) })
  } catch (error) {
    if (res.headersSent) {
      // Reached when a stream handler let an error escape instead of closing its
      // own response. This layer knows the position the stream was *opened* at and
      // nothing about how far it got, so any number it wrote here would be
      // fabricated — and `0` is the worst fabrication, because it tells a client
      // implementing the documented contract to replay the whole log. `null` is
      // the honest answer: the client must re-read the snapshot.
      writeStreamEnd(res, 'error', null)
      ctx.logger.warn('dsh-waypoint-agent: request %s failed after headers: %s', requestId, String(error))
      return
    }
    if (error instanceof RemoteProtocolError) {
      sendFailure(res, error)
      return
    }
    ctx.logger.warn('dsh-waypoint-agent: request %s failed: %s', requestId, String(error))
    sendFailure(res, new RemoteProtocolError({
      code: 'internal',
      message: 'remote agent request failed',
    }))
  }
}

/**
 * Every agent route, keyed by `AgentRoute['kind']`.
 *
 * The `satisfies` clause is the point of the table: it makes a kind with no
 * entry a compile error that names the missing property, where the two
 * `switch`es this replaced turned the same omission into a 405 at request time.
 * The method lives in the entry rather than being implied by which switch a kind
 * appeared in, so "which methods answer this route" is a fact beside the handler
 * instead of something a reader reconstructs by scrolling.
 *
 * The stream kinds are entries too. Expressing them as a run of
 * `if (route.kind === …)` guards before the read switch would be a third place a
 * kind could be named and a third place it could be forgotten.
 */
const AGENT_HANDLERS = {
  // ── Reads that answer a JSON document ──────────────────────────────────
  health: entry('health', {
    GET: (_route, { hostId, service, res }) => {
      sendJson(res, service.hostInfo(hostId))
    },
  }),
  host: entry('host', {
    GET: (_route, { hostId, service, res }) => {
      sendJson(res, service.hostInfo(hostId))
    },
  }),
  workspaces: entry('workspaces', {
    GET: (_route, { service, res }) => {
      sendJson(res, service.listWorkspaces())
    },
    POST: async (_route, body, { service, res }) => {
      sendJson(res, await service.createWorkspace(asWorkspaceRequest(body)))
    },
  }),
  sessions: entry('sessions', {
    GET: async (_route, { service, res }) => {
      sendJson(res, await service.listSessions())
    },
    POST: async (_route, body, { service, res }) => {
      sendJson(res, await service.createSession(asCreateRequest(body)))
    },
  }),
  'workspace-sessions-all': entry('workspace-sessions-all', {
    GET: async (route, { service, res }) => {
      sendJson(res, await service.listWorkspaceSessions(route.workspaceId))
    },
  }),
  'workspace-sessions': entry('workspace-sessions', {
    GET: async (route, { service, res }) => {
      sendJson(res, await service.listSessions(route.workspaceId))
    },
  }),
  session: entry('session', {
    GET: async (route, { hostId, service, res, url }) => {
      const limit = parseLimit(url.searchParams.get('limit'), service.config.maxSnapshotEvents)
      const from = parseOffsetQuery(url.searchParams.get('from'))
      // Only the exact opt-in value folds pending into the snapshot; absent or
      // any other value keeps the older response byte-for-byte in shape.
      const includePending = url.searchParams.get('includePending') === '1'
      sendJson(res, await service.snapshotSession(hostId, route.sessionId, limit, from, includePending))
    },
  }),
  'web-url': entry('web-url', {
    GET: (_route, { service, res }) => {
      sendJson(res, service.webUrl())
    },
  }),
  'directory-list': entry('directory-list', {
    GET: async (_route, { res, url }) => {
      sendJson(res, await listDirectories(url.searchParams.get('path') ?? '~'))
    },
  }),
  'model-catalog': entry('model-catalog', {
    GET: async (_route, { service, res }) => {
      sendJson(res, await service.modelCatalog())
    },
  }),
  // An observation, not a stream: the host answers from the activation it holds,
  // so there is nothing to follow and nothing to wait for.
  'session-subagent': entry('session-subagent', {
    GET: (route, { service, res }) => {
      sendJson(res, service.observeSubagent(route.sessionId, route.childId))
    },
  }),
  terminals: entry('terminals', {
    GET: async (_route, { service, res, url }) => {
      sendJson(res, { terminals: await service.terminals.list(terminalSessionId(url)) })
    },
    POST: async (_route, body, { service, res, url }) => {
      sendJson(res, await service.terminals.create(terminalSessionId(url), asTerminalCreate(body)))
    },
  }),
  // ── Reads that answer a stream ─────────────────────────────────────────
  'approval-events': entry('approval-events', {
    GET: (_route, { service, req, res }) => {
      streamApprovals(service, req, res)
    },
  }),
  'question-events': entry('question-events', {
    GET: (_route, { service, req, res }) => {
      streamQuestions(service, req, res)
    },
  }),
  'file-watch': entry('file-watch', {
    GET: async (_route, { req, res, service, url }) => {
      await streamFileWatch(req, res, url.searchParams.get('path') ?? '', service.config.heartbeatMs)
    },
  }),
  'terminal-attach': entry('terminal-attach', {
    GET: async (route, { ctx, req, res, service, url }) => {
      const sessionId = terminalSessionId(url)
      const attachment = terminalAttachment(url)
      const uplinkWindow = terminalUplinkWindow(url)
      await streamTerminalFrames(ctx, service, req, res, `terminal ${route.terminalId}`, signal =>
        service.terminals.attach({ sessionId, terminalId: route.terminalId, attachmentId: attachment, signal, uplinkWindow }))
    },
  }),
  'terminal-environment': entry('terminal-environment', {
    GET: async (_route, { service, res, url }) => {
      sendJson(res, await service.terminals.environment(terminalSessionId(url)))
    },
  }),
  'terminal-shells': entry('terminal-shells', {
    GET: async (_route, { service, res, url }) => {
      sendJson(res, await service.terminals.shells(terminalSessionId(url)))
    },
  }),
  'terminal-watch': entry('terminal-watch', {
    GET: async (_route, { ctx, req, res, service, url }) => {
      const sessionId = terminalSessionId(url)
      await streamTerminalFrames(ctx, service, req, res, 'terminal roster', signal => service.terminals.watch(sessionId, signal))
    },
  }),
  'terminal-retain': entry('terminal-retain', {
    GET: async (route, { ctx, req, res, service, url }) => {
      const sessionId = terminalSessionId(url)
      await streamTerminalFrames(ctx, service, req, res, `terminal ${route.terminalId} retention`, signal =>
        service.terminals.retain(sessionId, route.terminalId, signal))
    },
  }),
  'bundles-ensure': entry('bundles-ensure', {
    POST: async (_route, body, { service, res }) => {
      if (!isManagedBundleEnsureRequest(body)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be { bundle } for a managed bundle key' })
      }
      const request: ManagedBundleEnsureRequest = body
      sendJson(res, await service.bundles.ensure(request.bundle))
    },
  }),
  'forge-panel-call': entry('forge-panel-call', {
    POST: async (route, body, { req, res, service }) => {
      const request = asForgePanelRequest(body, 'call')
      sendJson(res, await service.forge.call(route.sessionId, request, watchCancellation(req, res)))
    },
  }),
  'forge-panel-watch': entry('forge-panel-watch', {
    POST: async (route, body, { ctx, req, res, service }) => {
      const request = asForgePanelRequest(body, 'stream')
      await streamForgePanel(ctx, service, req, res, route.sessionId, request)
    },
  }),
  'worktree-ui-call': entry('worktree-ui-call', {
    POST: async (route, body, { req, res, service }) => {
      const request = asWorktreeUiRequest(body, 'call')
      sendJson(res, await service.worktreeUi.call(route.sessionId, request, watchCancellation(req, res)))
    },
  }),
  'worktree-ui-watch': entry('worktree-ui-watch', {
    POST: async (route, body, { ctx, req, res, service }) => {
      const request = asWorktreeUiRequest(body, 'stream')
      await streamWorktreeUi(ctx, service, req, res, route.sessionId, request)
    },
  }),
  'terminal-read-screen': entry('terminal-read-screen', {
    POST: async (route, body, { service, res, url }) => {
      sendJson(res, await service.terminals.readScreen(
        terminalSessionId(url),
        route.terminalId,
        asTerminalScreenRequest(body),
      ))
    },
  }),
  'terminal-activity': entry('terminal-activity', {
    POST: async (route, _body, { service, res, url }) => {
      sendJson(res, { activity: await service.terminals.inspectActivity(terminalSessionId(url), route.terminalId) })
    },
  }),
  'terminal-hand-back': entry('terminal-hand-back', {
    POST: async (route, body, { service, res, url }) => {
      sendJson(res, {
        outcome: await service.terminals.handBack(
          terminalSessionId(url),
          route.terminalId,
          asTerminalHandBack(body).confirmed,
        ),
      })
    },
  }),
  'session-assistant-events': entry('session-assistant-events', {
    GET: async (route, { ctx, req, res, service }) => {
      await streamAssistant(ctx, service, req, res, route.sessionId)
    },
  }),
  'session-jobs': entry('session-jobs', {
    GET: async (route, { ctx, req, res, service }) => {
      await streamJobs(ctx, service, req, res, route.sessionId)
    },
  }),
  'session-job-follow': entry('session-job-follow', {
    GET: async (route, { ctx, req, res, service, url }) => {
      await streamJobOutput(ctx, service, req, res, route.sessionId, route.jobId, parseOffsetQuery(url.searchParams.get('from')))
    },
  }),
  'session-job-kill': entry('session-job-kill', {
    POST: async (route, _body, { service, res }) => {
      sendJson(res, await service.killJob(route.sessionId, route.jobId))
    },
  }),
  'session-event-page': entry('session-event-page', {
    GET: async (route, { service, res, url }) => {
      const from = parseOffsetQuery(url.searchParams.get('from')) ?? 0
      const count = parseOffsetQuery(url.searchParams.get('count')) ?? service.config.defaultSnapshotEvents
      sendJson(res, await service.sessionEventPage(route.sessionId, from, count))
    },
  }),
  'session-events': entry('session-events', {
    GET: async (route, { ctx, hostId, req, res, service, url }) => {
      let cursor: number
      try {
        cursor = parseCursorQuery(url.searchParams.get('cursor'), 0)
      } catch (error) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: error instanceof Error ? error.message : 'invalid cursor',
        })
      }
      await streamSession(ctx, service, req, res, hostId, route.sessionId, cursor)
    },
  }),
  // ── Writes ─────────────────────────────────────────────────────────────
  'workspace-rename': entry('workspace-rename', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.renameWorkspace(route.workspaceId, asRenameRequest(body)))
    },
  }),
  // rc.1 keeps a workspace's folders in its default environment. The read and
  // the write share one path; the stock workspace controller is not mounted in
  // this agent, so the service reaches the registry's public environment store.
  'workspace-environment': entry('workspace-environment', {
    GET: (route, { service, res }) => {
      sendJson(res, service.workspaceEnvironment(route.workspaceId))
    },
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.updateWorkspaceEnvironment(route.workspaceId, asEnvironmentResourcesRequest(body)))
    },
  }),
  'workspace-resources-check': entry('workspace-resources-check', {
    POST: async (_route, body, { service, res }) => {
      sendJson(res, await service.checkWorkspaceResources(asEnvironmentResourcesRequest(body)))
    },
  }),
  // The body carries nothing: the id is the whole request, and an unknown one is
  // answered idempotently rather than as a miss.
  'workspace-delete': entry('workspace-delete', {
    POST: async (route, _body, { service, res }) => {
      sendJson(res, await service.deleteWorkspace(route.workspaceId))
    },
  }),
  'session-model': entry('session-model', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.selectModel(route.sessionId, asSelectModelRequest(body)))
    },
  }),
  'session-approval': entry('session-approval', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.setApprovalPolicy(route.sessionId, asApprovalPolicyRequest(body)))
    },
  }),
  'session-preset': entry('session-preset', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.selectPreset(route.sessionId, asPresetRequest(body)))
    },
  }),
  'session-prompt': entry('session-prompt', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.promptSession(route.sessionId, asPromptRequest(body)))
    },
  }),
  'session-cancel': entry('session-cancel', {
    POST: (route, _body, { service, res }) => {
      sendJson(res, service.cancelSession(route.sessionId))
    },
  }),
  'session-resume-queue': entry('session-resume-queue', {
    POST: async (route, _body, { service, res }) => {
      sendJson(res, await service.resumeQueueSession(route.sessionId))
    },
  }),
  'session-fork': entry('session-fork', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.forkSession(route.sessionId, asForkRequest(body)))
    },
  }),
  'session-subagents': entry('session-subagents', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.startSubagent(route.sessionId, asSubagentStartRequest(body)))
    },
  }),
  'session-subagent-dispose': entry('session-subagent-dispose', {
    POST: async (route, _body, { service, res }) => {
      await service.disposeSubagent(route.sessionId, route.childId)
      sendJson(res, { accepted: true })
    },
  }),
  'session-subagent-prompt': entry('session-subagent-prompt', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.promptSubagent(
        route.sessionId,
        route.childId,
        asSubagentPromptRequest(body),
      ))
    },
  }),
  'session-subagent-interrupt': entry('session-subagent-interrupt', {
    POST: async (route, _body, { service, res }) => {
      sendJson(res, await service.interruptSubagent(route.sessionId, route.childId))
    },
  }),
  'session-subagent-model': entry('session-subagent-model', {
    POST: async (route, body, { service, res, req }) => {
      sendJson(res, await service.selectSubagentModel(
        route.sessionId,
        route.childId,
        asSubagentModelRequest(body),
        req.signal,
      ))
    },
  }),
  'session-message-feedback': entry('session-message-feedback', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.putMessageFeedback(route.sessionId, asMessageFeedbackPutRequest(body)))
    },
  }),
  'session-message-feedback-delete': entry('session-message-feedback-delete', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.deleteMessageFeedback(route.sessionId, asMessageFeedbackDeleteRequest(body)))
    },
  }),
  'session-feedback': entry('session-feedback', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.recordSessionFeedback(route.sessionId, asSessionFeedbackRequest(body)))
    },
  }),
  'session-goals': entry('session-goals', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.goalOperation(route.sessionId, asGoalRequest(body)))
    },
  }),
  'session-team': entry('session-team', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.setTeamMode(route.sessionId, asTeamModeRequest(body)))
    },
  }),
  // A read, like the job roster: what the Session has accepted but not acted on
  // is process state on this host, so the answer is this host's, not a projection
  // the caller could have folded for itself.
  'session-pending': entry('session-pending', {
    GET: async (route, { service, res }) => {
      sendJson(res, await service.pendingState(route.sessionId))
    },
  }),
  /**
   * The remote Host's Session projection registry, retired passively.
   *
   * `sessionController.projections` answers `null` for an absent Session and
   * throws a named code only for a host that cannot serve the read at all; the
   * route is read-only and never activates or writes the Session.
   */
  'session-projections': entry('session-projections', {
    GET: async (route, { service, res }) => {
      sendJson(res, await service.sessionProjections(route.sessionId))
    },
  }),
  // The write half of the pair above. The queue is this host's inbox, so the item
  // id in the request is one this host minted, and the mutation is its own
  // `updateQueue` — including the refusals the caller's dock already branches on.
  'session-queue': entry('session-queue', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.updateQueue(route.sessionId, asQueueMutation(body)))
    },
  }),
  'session-archive': entry('session-archive', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.archiveSession(
        route.sessionId,
        (body as { stopActivity?: unknown }).stopActivity !== false,
      ))
    },
  }),
  'session-unarchive': entry('session-unarchive', {
    POST: async (route, _body, { service, res }) => {
      sendJson(res, await service.unarchiveSession(route.sessionId))
    },
  }),
  'session-rename': entry('session-rename', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.renameSession(route.sessionId, asRenameRequest(body)))
    },
  }),
  'session-working-directory': entry('session-working-directory', {
    POST: async (route, body, { service, res }) => {
      sendJson(res, await service.setWorkingDirectory(route.sessionId, asWorkingDirectoryRequest(body)))
    },
  }),
  'approval-answer': entry('approval-answer', {
    POST: (_route, body, { service, res }) => {
      sendJson(res, asApprovalAnswer(body, service))
    },
  }),
  'question-answer': entry('question-answer', {
    POST: (_route, body, { service, res }) => {
      sendJson(res, asQuestionAnswer(body, service))
    },
  }),
  'file-stat': entry('file-stat', {
    POST: async (_route, body, { res }) => {
      sendJson(res, await statFile(asPath(body)))
    },
  }),
  'file-list': entry('file-list', {
    POST: async (_route, body, { res }) => {
      sendJson(res, await listFile(asPath(body)))
    },
  }),
  'file-read': entry('file-read', {
    POST: async (_route, body, { res }) => {
      sendJson(res, await readText(asPath(body), optionalInt(body, 'offset'), optionalInt(body, 'limit')))
    },
  }),
  'file-bytes': entry('file-bytes', {
    POST: async (_route, body, { res }) => {
      sendJson(res, await readBytes(asPath(body), optionalInt(body, 'offset'), optionalInt(body, 'length')))
    },
  }),
  'git-exec': entry('git-exec', {
    POST: async (_route, body, { req, res, service }) => {
      sendJson(res, await runGit(
        { gitCommand: service.config.gitCommand },
        asGitRequest(body),
        watchCancellation(req, res),
      ))
    },
  }),
  'changes-summary': entry('changes-summary', {
    POST: async (_route, body, { ctx, res }) => {
      sendJson(res, await summaryFor(ctx, asChangesSummaryRequest(body)))
    },
  }),
  'attachment-read': entry('attachment-read', {
    POST: async (_route, body, { service, res }) => {
      sendJson(res, await service.readAttachment(asAttachmentReadRequest(body)))
    },
  }),
  'catalog-commands': entry('catalog-commands', {
    POST: async (_route, body, { req, res, service }) => {
      sendJson(res, await service.catalog.commands(asCatalogRequest(body), watchCancellation(req, res)))
    },
  }),
  'catalog-events': entry('catalog-events', {
    GET: async (_route, { ctx, req, res, service }) => {
      await streamFrames(ctx, req, res, 'command and skill catalogs', 'frame', signal =>
        followCatalogEvents(ctx, signal), service.config.heartbeatMs)
    },
  }),
  'goal-activation-events': entry('goal-activation-events', {
    GET: async (_route, { ctx, req, res, service }) => {
      await streamFrames(ctx, req, res, 'goal activation', 'frame', signal =>
        followGoalActivationEvents(ctx, signal), service.config.heartbeatMs)
    },
  }),
  'catalog-skills': entry('catalog-skills', {
    POST: async (_route, body, { req, res, service }) => {
      sendJson(res, await service.catalog.skills(asCatalogRequest(body), watchCancellation(req, res)))
    },
  }),
  'command-execute': entry('command-execute', {
    POST: async (_route, body, { req, res, service }) => {
      sendJson(res, await service.catalog.execute(asCommandExecuteRequest(body), watchCancellation(req, res)))
    },
  }),
  'schedule-catalog': entry('schedule-catalog', {
    GET: async (_route, { ctx, res }) => {
      sendJson(res, await scheduleCall(ctx, service => service.catalog()))
    },
  }),
  'schedule-list': entry('schedule-list', {
    POST: async (_route, body, { ctx, res }) => {
      const request = asScheduleListRequest(body)
      sendJson(res, await scheduleCall(ctx, service => service.remoteList(request)))
    },
  }),
  'schedule-view': entry('schedule-view', {
    POST: async (_route, body, { ctx, res }) => {
      const request = asScheduleViewRequest(body)
      sendJson(res, await scheduleCall(ctx, service => service.view(request)))
    },
  }),
  'schedule-history': entry('schedule-history', {
    POST: async (_route, body, { ctx, res }) => {
      const request = asScheduleHistoryRequest(body)
      sendJson(res, await scheduleCall(ctx, service => service.remoteHistory(request)))
    },
  }),
  'schedule-create': entry('schedule-create', {
    POST: async (_route, body, { ctx, res }) => {
      const request = asScheduleCreateRequest(body)
      sendJson(res, await scheduleCall(ctx, service => service.remoteCreate(request)))
    },
  }),
  'schedule-edit': entry('schedule-edit', {
    POST: async (_route, body, { ctx, res }) => {
      const request = asScheduleEditRequest(body)
      sendJson(res, await scheduleCall(ctx, service => service.remoteEdit(request)))
    },
  }),
  'schedule-run': entry('schedule-run', {
    POST: async (_route, body, { ctx, res }) => {
      const request = asScheduleViewRequest(body)
      sendJson(res, await scheduleCall(ctx, service => service.run(request)))
    },
  }),
  'schedule-delete-inactive': entry('schedule-delete-inactive', {
    POST: async (_route, _body, { ctx, res }) => {
      sendJson(res, await scheduleCall(ctx, service => service.deleteInactive()))
    },
  }),
  'schedule-delivery-limits': entry('schedule-delivery-limits', {
    GET: (_route, { ctx, res }) => {
      sendJson(res, scheduleCall(ctx, service => service.deliveryLimits()))
    },
  }),
  'schedule-events': entry('schedule-events', {
    GET: async (_route, { ctx, req, res, service }) => {
      await streamScheduleEvents(ctx, req, res, service.config.heartbeatMs)
    },
  }),
  /**
   * The Timeline panel's edits for a mirrored Session, applied on the host that
   * owns the Timeline. `service.timelineEdit` forwards the body verbatim to the
   * in-process `timeline.edit(payload)` and answers the route's `{ok, value |
   * error}` business union over HTTP 200 — including `timeline/unavailable` when
   * the profile composes no writable Timeline — so a Timeline refusal never
   * masquerades as a transport failure or a missing route.
   */
  'timeline-edit': entry('timeline-edit', {
    POST: async (_route, body, { service, res }) => {
      sendJson(res, await service.timelineEdit(body))
    },
  }),
  /**
   * `@` session mention candidates for a mirrored Session, listed on the Host
   * that owns the remote session index. `service.sessionReferenceCandidates`
   * resolves the Session through `resolveReferenceAgent` (`sessionController.resolveAgent`,
   * falling back to the live registry), so a cold Session is resumed the same way
   * the native UI resumes it on open; an unknown Session or a profile without
   * the resolver answers `{ candidates: [] }`, while a resolver failure is the
   * named `session/references-unavailable` (409) JSON failure.
   */
  'session-reference-candidates': entry('session-reference-candidates', {
    POST: async (_route, body, { req, res, service }) => {
      const request = asSessionReferenceCandidatesRequest(body)
      sendJson(res, await service.sessionReferenceCandidates(
        request.sessionId,
        request.query,
        watchCancellation(req, res),
      ))
    },
  }),
  'changes-diff': entry('changes-diff', {
    POST: async (_route, body, { ctx, req, res }) => {
      sendJson(res, await diffFor(ctx, asChangesDiffRequest(body), watchCancellation(req, res)))
    },
  }),
  'file-search': entry('file-search', {
    POST: async (_route, body, { ctx, req, res }) => {
      const search = asSearchRequest(body)
      sendJson(res, await searchFiles(ctx, search.path, search, watchCancellation(req, res)))
    },
  }),
  'file-references': entry('file-references', {
    POST: async (_route, body, { ctx, req, res }) => {
      sendJson(res, await listFileReferences(ctx, asFileReferenceRequest(body), watchCancellation(req, res)))
    },
  }),
  'terminal-input': entry('terminal-input', {
    POST: (route, body, { service, res, url }) => {
      service.terminals.input(
        terminalSessionId(url),
        route.terminalId,
        terminalAttachment(url),
        asTerminalInputBatch(body).commands,
      )
      sendJson(res, { accepted: true })
    },
  }),
  'terminal-rename': entry('terminal-rename', {
    POST: async (route, body, { service, res, url }) => {
      await service.terminals.rename(terminalSessionId(url), route.terminalId, asTerminalTitle(body))
      sendJson(res, { accepted: true })
    },
  }),
  // Awaited so the reply means the helper is gone, not merely asked to go: the
  // caller's next request may reopen the same id.
  'terminal-close': entry('terminal-close', {
    POST: async (route, _body, { service, res, url }) => {
      await service.terminals.close(terminalSessionId(url), route.terminalId)
      sendJson(res, { accepted: true })
    },
  }),
} satisfies Readonly<Record<AgentRoute['kind'], RouteHandlers>>

async function streamSession(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  hostId: string,
  sessionId: string,
  cursor: number,
): Promise<void> {
  // Validate before committing SSE headers while the failure can still be a
  // normal JSON envelope with a meaningful status code.
  service.assertCanFollow(sessionId, cursor)

  const controller = new AbortController()
  const onClose = (): void => controller.abort()
  req.on('close', onClose)

  // The replayable log stream: its client owns reconnection, so it carries `retry:`
  // and no cache, and it has no keepalive of its own — the stream itself is the
  // heartbeat.
  const sse = openSseStream(res, { cache: 'no-store', retry: true, keepalive: 'none' })

  // Held outside the loop so the failure path can report it. The stream owns the
  // real position, but a throw from `followSession` never says where it got to,
  // so what this file knows is the position the last frame carried — which is
  // what "next expected sequence number" means to the client.
  let position: number = cursor
  try {
    // Resolved (and, for a cold Session, resumed) before the first frame: the
    // stream cannot exist until there is a log to follow.
    const frames = await service.followSession(hostId, sessionId, cursor, controller.signal)
    for await (const frame of frames) {
      if (res.writableEnded) break
      // A frame's own `cursor` is `null` only for an `end` this layer wrote when it
      // could not state a position; one arriving from the stream still says where it
      // was opened, so `position` keeps the last number a frame carried.
      const carried = frame.type === 'event' || frame.type === 'heartbeat' || frame.type === 'end'
        ? frame.cursor
        : undefined
      if (carried !== undefined && carried !== null) position = carried
      sse.write(frame.type, frame)
      if (frame.type === 'end') break
    }
    sse.close()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: session stream %s failed: %s', sessionId, String(error))
    writeStreamEnd(res, 'error', position)
    sse.close()
  } finally {
    req.off('close', onClose)
    controller.abort()
  }
}

async function streamAssistant(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  service.assertLiveSession(sessionId)
  const controller = new AbortController()
  const onClose = (): void => controller.abort()
  req.on('close', onClose)
  const sse = openSseStream(res, { cache: 'no-store', retry: true, keepalive: 'none' })
  try {
    for await (const frame of service.followAssistantFrames(sessionId, controller.signal)) {
      if (res.writableEnded) break
      sse.write('assistant', frame)
    }
    sse.close()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: assistant stream %s failed: %s', sessionId, String(error))
    // `0` here is not the old placeholder: `RemoteAssistantFrame` carries no
    // sequence number at all (`attemptId`/`revision` identify a step, not a log
    // position), so this stream genuinely starts at zero and never advances one.
    writeStreamEnd(res, 'error', 0)
    sse.close()
  } finally {
    req.off('close', onClose)
    controller.abort()
  }
}

function sendJson(res: ServerResponse, data: unknown): void {
  const body: ApiSuccess<unknown> = {
    ok: true,
    protocolVersion: PROTOCOL_VERSION,
    serverTime: new Date().toISOString(),
    data,
  }
  res.statusCode = 200
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

function sendFailure(res: ServerResponse, error: RemoteProtocolError): void {
  const body: ApiFailure = {
    ok: false,
    protocolVersion: PROTOCOL_VERSION,
    serverTime: new Date().toISOString(),
    error: error.toFailure(),
  }
  res.statusCode = error.httpStatus
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

/**
 * Close a stream that already sent headers with a final `end` frame.
 *
 * `cursor` is required and has no default: it means "next sequence number the
 * client should expect" (`docs/internals/protocol.md`), so a hardcoded `0` on a
 * Session that has reached seq 900 tells a client implementing the documented
 * contract to replay the whole log. The two consumers today return on
 * `type === 'end'` without reading it, which is why the wrong value was
 * invisible — the frame still has to be right for the third consumer.
 *
 * A stream whose frames carry no sequence of their own passes the position it
 * was opened at, which is the honest answer: nothing has advanced.
 *
 * `null` is for the caller that genuinely cannot say — the outer request handler
 * closing a stream that threw after its headers were sent. It is a distinct
 * answer rather than `0`, because `0` is a claim ("start over") and this caller
 * has no claim to make; a client that sees `null` re-reads the snapshot.
 *
 * @param res - the response, headers already sent.
 * @param reason - why the stream is ending.
 * @param cursor - next sequence number the client should expect, or `null` when
 *   this layer does not know where the stream got to.
 */
export function writeStreamEnd(
  res: ServerResponse,
  reason: 'error' | 'server-shutdown',
  cursor: number | null,
): void {
  if (res.writableEnded) return
  try {
    res.write(`event: end\ndata: ${JSON.stringify({ type: 'end', cursor, reason })}\n\n`)
  } catch {
    // The peer is already gone; there is nobody to notify.
  }
}

/**
 * Open one SSE response and keep it alive.
 *
 * Seven streams here wrote the header block, the keepalive and the close sequence
 * by hand, with differences a reader could only find by diffing them: two send
 * `retry:` and `no-store`, five ping with a comment while the approval and question
 * streams send an `event: heartbeat` frame, and only some `unref` their interval.
 *
 * The option names are what the differences *mean*, not where they happen to
 * appear: `retry` is for a stream whose client owns reconnection (the Session log),
 * `cache: 'no-store'` for a stream whose content is process-local and must not be
 * replayed by any proxy, and `keepalive: 'event'` for the two streams where a
 * waiting client treats a silent socket as dead.
 *
 * `intervalMs` is **required**, and that is the point of the signature: a default of
 * 15 000 here would let five of the seven streams silently ignore
 * `config.heartbeatMs`, so an operator lowering it to cross a proxy that reaps idle
 * connections would see the Session log stream follow the setting while the other
 * five kept pinging on the hardcoded value — which reads as "it half works". The union
 * below turns the omission into a type error — a stream either says how often to
 * ping, or declares `keepalive: 'none'` because it is itself the heartbeat.
 *
 * @param res - response, not yet written.
 * @returns a frame writer and an idempotent close.
 */
function openSseStream(res: ServerResponse, options: ({
  readonly cache?: 'no-store' | 'no-cache'
  readonly retry?: boolean
  readonly keepalive?: 'comment' | 'event'
  /** How often to ping, from `config.heartbeatMs`. Required for a pinging stream. */
  readonly intervalMs: number
} | {
  readonly cache?: 'no-store' | 'no-cache'
  readonly retry?: boolean
  /** The stream carries its own liveness; no timer is installed. */
  readonly keepalive: 'none'
  readonly intervalMs?: never
})): { write(event: string, data: unknown): void, close(): void } {
  const cache = options.cache ?? 'no-cache'
  const keepalive = options.keepalive ?? 'comment'
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': `${cache}, no-transform`,
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  if (options.retry === true) res.write('retry: 5000\n\n')
  const heartbeat = keepalive === 'none'
    ? undefined
    : setInterval(() => {
        if (res.writableEnded) return
        if (keepalive === 'comment') res.write(': heartbeat\n\n')
        else res.write('event: heartbeat\ndata: {}\n\n')
      }, options.intervalMs)
  heartbeat?.unref?.()
  let closed = false
  return {
    write(event: string, data: unknown): void {
      if (closed || res.writableEnded) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    },
    close(): void {
      if (closed) return
      closed = true
      if (heartbeat !== undefined) clearInterval(heartbeat)
      if (!res.writableEnded) res.end()
    },
  }
}

/**
 * Read and parse one POST body.
 *
 * The `content-type` check is not ceremony. Without it any content type is
 * parsed as JSON, and `text/plain`, `application/x-www-form-urlencoded` and
 * `multipart/form-data` are the three a browser sends *without* a CORS preflight
 * — so a future cookie or ambient credential would make every write route a
 * CSRF target reachable from a plain `<form>`. Today the bearer token is a
 * non-simple header and a cross-origin caller is stopped a step earlier, which
 * is why this was harmless; the check is what keeps it harmless when that
 * assumption changes.
 *
 * A request with no body at all is still accepted: `workspace-delete` and
 * `session-unarchive` carry their whole request in the path, and `fetch` sends
 * neither a body nor a content type for them.
 *
 * A declared length over the ceiling is refused before any body listener is
 * attached. A missing, chunked or under-reported length still reaches the live
 * stream, whose chunks are checked before they enter the buffer; once it is too
 * large no further bytes are retained and the request is paused, so the rest
 * of the upload is not read.
 *
 * @param req - the request, positioned before its body.
 * @param maxBytes - ceiling for this route, from `POST_BODY_LIMITS`.
 * @returns the parsed body, or `{}` when the request carried none.
 */
async function readJsonBody(req: IncomingMessage, maxBytes = AGENT_REQUEST_BODY_BYTES): Promise<unknown> {
  const contentType = firstHeader(req.headers['content-type']) ?? ''
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  const hasBody = mediaType !== ''
  if (hasBody && mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `content-type must be application/json, not ${JSON.stringify(mediaType)}`,
    })
  }
  const declared = req.headers['content-length']
  if (declared !== undefined) {
    if (Array.isArray(declared) || !/^\d+$/u.test(declared.trim())) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'content-length must be a single non-negative integer' })
    }
    const length = Number(declared.trim())
    if (!Number.isSafeInteger(length)) {
      throw new RemoteProtocolError({ code: 'request/too-large', message: `request body exceeds ${Math.round(maxBytes / 1024)} KiB` })
    }
    if (length > maxBytes) {
      throw new RemoteProtocolError({ code: 'request/too-large', message: `request body exceeds ${Math.round(maxBytes / 1024)} KiB` })
    }
  }
  const chunks = await collectBody(req, maxBytes)
  const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0)
  if (bytes === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'request body must be JSON', cause: error })
  }
}

/**
 * Collect one request body without retaining a chunk that crosses the ceiling.
 *
 * Listening explicitly rather than iterating lets the refusal pause the stream
 * before another read is scheduled. The listeners are removed on every exit,
 * including an oversized chunk and an aborted peer.
 */
function collectBody(req: IncomingMessage, maxBytes: number): Promise<Buffer[]> {
  return new Promise<Buffer[]>((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const cleanup = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const fail = (error: RemoteProtocolError): void => {
      if (settled) return
      settled = true
      cleanup()
      // Stop reading without closing the socket: the peer still needs to read
      // the 413 response, while its remaining upload must not be consumed.
      req.pause()
      reject(error)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > maxBytes) {
        fail(new RemoteProtocolError({
          code: 'request/too-large',
          message: `request body exceeds ${Math.round(maxBytes / 1024)} KiB`,
        }))
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(chunks)
    }
    const onError = (error: Error): void => {
      fail(new RemoteProtocolError({ code: 'request/invalid', message: 'request body could not be read', cause: error }))
    }
    const onAborted = (): void => {
      fail(new RemoteProtocolError({ code: 'request/invalid', message: 'request body was aborted' }))
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.resume()
  })
}

/**
 * Stream pending questions and every new one.
 *
 * The stream registering itself is what tells {@link RemoteAgentService} that a
 * local bridge is attached, so a question is only claimed while somebody can
 * answer it. Replaying `questionRequests()` first is what makes a reconnect
 * recover an unanswered question rather than lose it.
 *
 * The replay ends with a `snapshot` frame naming what this host still holds. That
 * is the one state neither the replay nor the tombstones can express: after a
 * restart the pending table and the tombstone map are both empty, so a bridge that
 * reconnects would otherwise leave the cards of its previous stream waiting for
 * answers nobody will read.
 */
function streamQuestions(service: RemoteAgentService, req: IncomingMessage, res: ServerResponse): void {
  // Attach before the replay: `hasQuestionSubscriber` is what makes this agent claim
  // a question at all, and a question minted during the replay must find a listener.
  const detach = service.attachQuestionStream()
  const sse = openSseStream(res, { keepalive: 'event', intervalMs: service.config.heartbeatMs })
  const subscriptions = replayQuestions(service, sse.write)
  const close = (): void => {
    subscriptions.off()
    subscriptions.offExpired()
    detach()
    sse.close()
  }
  req.on('close', close)
  req.on('error', close)
}

/**
 * Stream Schedule invalidation frames for the Host's registry.
 *
 * The first frame is pulled before headers are written, so a host without a
 * Schedule service answers with a normal failure instead of an empty stream.
 * After `ready`, only "changed" travels: the browser refetches through the
 * management routes rather than receiving task data on the stream.
 */
async function streamScheduleEvents(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  heartbeatMs: number,
): Promise<void> {
  const controller = new AbortController()
  const onClose = (): void => { controller.abort() }
  req.on('close', onClose)
  const iterator = followSchedule(ctx, controller.signal)[Symbol.asyncIterator]()
  let first: IteratorResult<{ readonly type: 'ready' | 'changed' }>
  try {
    first = await iterator.next()
  } catch (error) {
    req.off('close', onClose)
    await iterator.return?.(undefined)
    throw error
  }
  const sse = openSseStream(res, { cache: 'no-store', keepalive: 'event', intervalMs: heartbeatMs })
  try {
    if (!first.done) sse.write(first.value.type, first.value)
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      if (res.writableEnded) break
      sse.write(next.value.type, next.value)
    }
    sse.close()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: schedule stream failed: %s', String(error))
    sse.close()
  } finally {
    req.off('close', onClose)
    controller.abort()
    await iterator.return?.(undefined)
  }
}

/**
 * Write the connect-time replay for one question stream.
 *
 * The order *is* the contract, and it is one synchronous run — nothing can register
 * between the snapshot and the frames that describe it, because a registration from
 * another context only runs once this function has returned:
 *
 * 1. `ready`;
 * 2. every pending question, from one reading that the final `snapshot` also
 *    describes (a second reading could see a question registered in between and
 *    report a card the receiver was never sent);
 * 3. subscribe to expiries, *then* replay the tombstones — an expiry landing between
 *    the two would otherwise be lost, and a duplicate is inert;
 * 4. subscribe to new questions;
 * 5. `snapshot`, naming what step 2 covered. Written even when the list is empty: a
 *    restart is the case this frame exists for.
 *
 * @param service - agent service owning the pending and tombstone maps.
 * @param write - SSE frame writer from {@link openSseStream}.
 * @returns the two subscriptions, for the caller's close path.
 */
function replayQuestions(
  service: RemoteAgentService,
  write: (event: string, data: unknown) => void,
): { readonly off: () => void, readonly offExpired: () => void } {
  const pending = service.questionRequests()
  write('ready', { type: 'ready' })
  for (const request of pending) write('request', { type: 'request', request })
  const offExpired = service.onQuestionExpired((id, reason) => {
    write('expired', { type: 'expired', id, reason })
  })
  for (const expiry of service.questionExpiries()) {
    write('expired', { type: 'expired', id: expiry.id, reason: expiry.reason })
  }
  const off = service.onQuestionRequest(request => {
    write('request', { type: 'request', request })
  })
  write('snapshot', { type: 'snapshot', pending: pending.map(request => request.id) })
  return { off, offExpired }
}

function streamApprovals(service: RemoteAgentService, req: IncomingMessage, res: ServerResponse): void {
  // Attach before the replay, for the same reason `streamQuestions` does: an
  // attached stream is what lets this agent claim an `approval/request` at all,
  // and a request minted during the replay must find a listener. Without this the
  // bridge declined every request and the remote browser's own answerer took
  // them, so a mirrored Session showed no approval cards.
  const detach = service.attachApprovalStream()
  const sse = openSseStream(res, { keepalive: 'event', intervalMs: service.config.heartbeatMs })
  const write = sse.write
  write('ready', { type: 'ready' })
  const pending = service.approvalRequests()
  for (const request of pending) write('request', { type: 'request', request })
  // The replay ends with what this host still holds, for the reason the question
  // stream states one section down: after a restart the pending table is empty, so
  // neither the replay nor a later answer can tell a reconnecting bridge that the
  // card it is still showing has nothing behind it any more. Written after the
  // requests for the same ordering reason — a request minted during the replay is in
  // both, and the bridge treats membership as "keep".
  write('snapshot', { type: 'snapshot', pending: pending.map(request => request.id) })
  const off = service.onApprovalRequest(request => {
    write('request', { type: 'request', request })
  })
  const close = (): void => {
    off()
    detach()
    sse.close()
  }
  req.on('close', close)
  req.on('error', close)
}

/**
 * Stream this host's job roster for one Session.
 *
 * The stream never ends on its own, exactly like the local `job/list` it stands
 * in for: the carrier closes it when the caller stops listening.
 * @param ctx - Host context, for the diagnostic log.
 * @param service - agent service owning the roster projection.
 * @param req - caller request, whose close event ends the stream.
 * @param res - response to write frames to.
 * @param sessionId - Session whose visible jobs to project.
 */
async function streamJobs(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  await streamFrames(ctx, req, res, `job roster of ${sessionId}`, 'rows', signal =>
    service.followJobs(sessionId, signal), service.config.heartbeatMs)
}

/**
 * Stream one remote job's retained output and settlement.
 *
 * Ends normally when the job settles and its ring is drained, which is how the
 * consumer distinguishes "finished" from a dropped carrier.
 * @param ctx - Host context, for the diagnostic log.
 * @param service - agent service owning the job projection.
 * @param req - caller request, whose close event ends the stream.
 * @param res - response to write frames to.
 * @param sessionId - Session the job belongs to.
 * @param jobId - id in this host's job registry.
 * @param from - absolute byte offset to resume from.
 */
async function streamJobOutput(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  jobId: string,
  from: number | undefined,
): Promise<void> {
  await streamFrames(ctx, req, res, `output of job ${jobId}`, 'frame', signal =>
    service.followJobOutput(sessionId, jobId, from, signal), service.config.heartbeatMs)
}

/**
 * Write one `AsyncIterable` of JSON frames as SSE.
 *
 * The first frame is pulled **before** any header is written. A job stream fails
 * at that first pull for reasons the caller must see — no job controller on this
 * host, or an unknown/foreign job id — and an SSE response that opens and closes
 * without a frame reads as "the job finished", which is a claim, not a failure.
 * Everything after the first frame is a drop, and the carrier closing is then
 * the honest report.
 * @param ctx - Host context, for the diagnostic log.
 * @param req - caller request, whose close event cancels the source.
 * @param res - response to write frames to.
 * @param subject - what the stream carries, for the failure message.
 * @param firstEvent - SSE event name used when the frame does not name its own.
 * @param open - builds the frame source for one cancellation signal.
 * @param intervalMs - how often to ping, from `config.heartbeatMs`.
 */
async function streamFrames<T extends { readonly type?: string }>(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  subject: string,
  firstEvent: string,
  open: (signal: AbortSignal) => AsyncIterable<T>,
  intervalMs: number,
): Promise<void> {
  const controller = new AbortController()
  const onClose = (): void => { controller.abort() }
  const iterator = open(controller.signal)[Symbol.asyncIterator]()
  let first: IteratorResult<T>
  try {
    first = await iterator.next()
  } catch (error) {
    await iterator.return?.(undefined)
    throw error
  }
  req.on('close', onClose)
  const sse = openSseStream(res, { cache: 'no-store', intervalMs })
  const write = (frame: T): void => {
    sse.write(frame.type ?? firstEvent, frame)
  }
  try {
    if (!first.done) write(first.value)
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      write(next.value)
    }
    sse.close()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: %s stream failed: %s', subject, String(error))
    sse.close()
  } finally {
    req.off('close', onClose)
    controller.abort()
    await iterator.return?.(undefined)
  }
}

/**
 * Cancellation for one non-streaming request.
 *
 * A long search must stop when the browser drops the request, but a plain
 * request has no `AbortSignal` of its own; the socket closing is the only
 * signal available before the response is written.
 */
function watchCancellation(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  const close = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  req.on('close', close)
  res.on('close', close)
  return controller.signal
}

async function streamFileWatch(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  intervalMs: number,
): Promise<void> {
  if (path === '') throw new RemoteProtocolError({ code: 'request/invalid', message: 'path query is required' })
  const controller = new AbortController()
  const onClose = (): void => controller.abort()
  req.on('close', onClose)
  const sse = openSseStream(res, { cache: 'no-store', intervalMs })
  try {
    for await (const frame of watchFile(path, controller.signal)) {
      if (res.writableEnded) break
      sse.write('file', frame)
    }
    sse.close()
  } finally {
    req.off('close', onClose)
    controller.abort()
  }
}

/**
 * Stream one native Forge panel watch.
 *
 * The bridge pulls the first native frame before anything is written. A native
 * refusal or unavailable service can therefore answer with a JSON failure
 * envelope, which the protocol client raises as the same native code the local
 * adapter rebuilds for the browser. Only after that first frame is accepted
 * does the response become SSE `event: frame` with comment heartbeats; a later
 * native error or end closes the stream. Closing the request aborts only this
 * native watch, never a worktree request or creation.
 */
async function streamForgePanel(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  request: ForgePanelRequest,
): Promise<void> {
  // A POST is fully read before this handler runs, so "aborted" on the request
  // and premature "close" on the response are the signals that the caller went
  // away; a request "close" after its body ends is normal and must not abort
  // the watch before its first frame.
  const controller = new AbortController()
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  req.on('aborted', onClose)
  res.on('close', onClose)
  let opened: Awaited<ReturnType<NativeForgeBridge['watch']>>
  try {
    opened = await service.forge.watch(sessionId, request, controller.signal)
  } catch (error) {
    const gone = controller.signal.aborted && !res.writableEnded
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
    if (gone) return
    if (error instanceof RemoteProtocolError) throw error
    ctx.logger.warn('dsh-waypoint-agent: forgePanel/%s watch could not open: %s', request.method, String(error))
    throw new RemoteProtocolError({
      code: 'forge/unavailable',
      message: `native forgePanel/${request.method} watch could not open`,
      cause: error,
    })
  }
  const goneBeforeHeaders = controller.signal.aborted && !res.writableEnded
  if (opened.kind === 'refused') {
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
    if (!goneBeforeHeaders) sendNativeForgeRefusal(res, opened.error)
    return
  }
  if (goneBeforeHeaders) {
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
    void opened.frames[Symbol.asyncIterator]().return?.(undefined).catch(() => undefined)
    return
  }
  const sse = openSseStream(res, { cache: 'no-store', intervalMs: service.config.heartbeatMs })
  try {
    for await (const frame of opened.frames) {
      if (controller.signal.aborted || res.writableEnded) break
      sse.write('frame', frame)
    }
    sse.close()
  } catch (error) {
    if (!controller.signal.aborted) {
      ctx.logger.warn('dsh-waypoint-agent: forgePanel/%s %s stream failed: %s', request.method, sessionId, String(error))
    }
    sse.close()
  } finally {
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
  }
}

/**
 * Answer a native refusal from the pre-first-frame pull. The call succeeded at
 * the transport level and the native business outcome is the body, so it uses
 * HTTP 200 with a JSON content type rather than a waypoint failure envelope.
 */
function sendNativeForgeRefusal(res: ServerResponse, error: { code: string, message: string, details?: unknown }): void {
  if (res.writableEnded || res.destroyed) return
  res.statusCode = 200
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store, no-transform')
  res.end(JSON.stringify({
    ok: false,
    error: { code: error.code, message: error.message, ...error.details === undefined ? {} : { details: error.details } },
  }))
}

/**
 * Stream one native `worktreeUi` watch.
 *
 * The bridge pulls the first native frame before anything is written. A native
 * refusal or unavailable service therefore answers with a JSON failure envelope,
 * which the protocol client raises as the same native code the local adapter
 * rebuilds for the browser. Only after that first frame is accepted does the
 * response become SSE `event: frame` with comment heartbeats; a later native
 * error or end closes the stream. Closing the request aborts only this native
 * watch, never a worktree request or creation.
 */
async function streamWorktreeUi(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  request: WorktreeUiRequest,
): Promise<void> {
  const controller = new AbortController()
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  req.on('aborted', onClose)
  res.on('close', onClose)
  let opened: Awaited<ReturnType<NativeWorktreeUiBridge['watch']>>
  try {
    opened = await service.worktreeUi.watch(sessionId, request, controller.signal)
  } catch (error) {
    const gone = controller.signal.aborted && !res.writableEnded
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
    if (gone) return
    if (error instanceof RemoteProtocolError) throw error
    ctx.logger.warn('dsh-waypoint-agent: worktreeUi/%s watch could not open: %s', request.method, String(error))
    throw new RemoteProtocolError({
      code: 'worktree/unavailable',
      message: `native worktreeUi/${request.method} watch could not open`,
      cause: error,
    })
  }
  const goneBeforeHeaders = controller.signal.aborted && !res.writableEnded
  if (opened.kind === 'refused') {
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
    if (!goneBeforeHeaders) sendNativeForgeRefusal(res, opened.error)
    return
  }
  if (goneBeforeHeaders) {
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
    void opened.frames[Symbol.asyncIterator]().return?.(undefined).catch(() => undefined)
    return
  }
  const sse = openSseStream(res, { cache: 'no-store', intervalMs: service.config.heartbeatMs })
  try {
    for await (const frame of opened.frames) {
      if (controller.signal.aborted || res.writableEnded) break
      sse.write('frame', frame)
    }
    sse.close()
  } catch (error) {
    if (!controller.signal.aborted) {
      ctx.logger.warn('dsh-waypoint-agent: worktreeUi/%s %s stream failed: %s', request.method, sessionId, String(error))
    }
    sse.close()
  } finally {
    req.off('aborted', onClose)
    res.off('close', onClose)
    controller.abort()
  }
}

/**
 * Read one required Session query parameter from a terminal route.
 *
 * @param url - request URL carrying the decoded route.
 * @returns the remote Session id.
 */
function terminalSessionId(url: URL): string {
  const sessionId = url.searchParams.get('sessionId')?.trim() ?? ''
  if (sessionId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'sessionId query parameter is required' })
  }
  return sessionId
}

/**
 * Read the attachment identity a terminal attach/input call addresses.
 *
 * @param url - request URL carrying the decoded route.
 * @returns the client-generated attachment id.
 */
function terminalAttachment(url: URL): string {
  const attachment = url.searchParams.get('attachment')?.trim() ?? ''
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(attachment)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'attachment query parameter must match [A-Za-z0-9._:-]{1,128}',
    })
  }
  return attachment
}

/**
 * Read the optional browser-carrier input window forwarded by the local Host.
 *
 * @param url - request URL carrying the decoded attach route.
 * @returns the window the native snapshot should advertise, or undefined when absent.
 */
function terminalUplinkWindow(url: URL): RemoteTerminalInputWindow | undefined {
  const maxBytes = url.searchParams.get('windowMaxBytes')
  const frameOverheadBytes = url.searchParams.get('windowFrameOverheadBytes')
  if (maxBytes === null && frameOverheadBytes === null) return undefined
  const parsedMax = Number(maxBytes)
  const parsedOverhead = Number(frameOverheadBytes)
  if (maxBytes === null || frameOverheadBytes === null
    || !Number.isSafeInteger(parsedMax) || parsedMax <= 0
    || !Number.isSafeInteger(parsedOverhead) || parsedOverhead < 0) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'windowMaxBytes (positive integer) and windowFrameOverheadBytes (non-negative integer) must travel together',
    })
  }
  return { maxBytes: parsedMax, frameOverheadBytes: parsedOverhead }
}

/**
 * Stream frames produced by one native bridge source.
 *
 * The first frame is pulled **before** the headers are written, like every other
 * frame stream in this file: a native refusal at the first pull (unknown or
 * finished terminal, malformed attachment) can still be reported as an HTTP
 * failure instead of an SSE stream that has already committed to a 200. After
 * that, an error is a dropped stream and the closed response is the report.
 *
 * The event name stays `frame` rather than the frame's own `type`, which is what
 * docs/internals/protocol.md contracts.
 *
 * @param ctx - Host context, for the diagnostic log.
 * @param service - agent service carrying heartbeat and terminal bridge.
 * @param req - caller request, whose close event cancels the source.
 * @param res - response to write frames to.
 * @param subject - short subject used in logs.
 * @param produce - opens the source for one cancellation signal.
 */
async function streamTerminalFrames(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  subject: string,
  produce: (signal: AbortSignal) => AsyncIterable<unknown>,
): Promise<void> {
  const controller = new AbortController()
  const onClose = (): void => { controller.abort() }
  const iterator = produce(controller.signal)[Symbol.asyncIterator]()
  let first: IteratorResult<unknown>
  try {
    first = await iterator.next()
  } catch (error) {
    await iterator.return?.(undefined)
    throw error
  }
  req.on('close', onClose)
  const sse = openSseStream(res, { cache: 'no-store', intervalMs: service.config.heartbeatMs })
  try {
    if (!first.done) sse.write('frame', first.value)
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      if (res.writableEnded) break
      sse.write('frame', next.value)
    }
    sse.close()
  } catch (error) {
    if (!controller.signal.aborted) {
      ctx.logger.warn('dsh-waypoint-agent: %s stream failed: %s', subject, String(error))
    }
    sse.close()
  } finally {
    req.off('close', onClose)
    controller.abort()
    await iterator.return?.(undefined)
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function parseHostId(req: IncomingMessage): string {
  const raw = firstHeader(req.headers[HEADER_HOST_ID])
  if (raw === undefined || raw.trim() === '') return 'local'
  const hostId = raw.trim()
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(hostId)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'invalid host id header',
      details: { hostId },
    })
  }
  return hostId
}

function parseLimit(raw: string | null, maximum: number): number | undefined {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/u.test(raw)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `invalid limit: ${JSON.stringify(raw)}`,
    })
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `limit must be between 1 and ${maximum}`,
      details: { limit: raw, maximum },
    })
  }
  return value
}

export { AGENT_VERSION }
