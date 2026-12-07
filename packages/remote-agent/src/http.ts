/**
 * HTTP/SSE adapter for the remote agent.
 *
 * Security posture: the route is a plain named `ctx.webServer` route, so it
 * is not protected by the browser `/api` authentication fence. It therefore
 * enforces its own loopback peer check, bearer token, protocol negotiation,
 * method allowlist, and no-store headers. It never accepts a request body.
 *
 * @module dsh-waypoint-agent/http
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  AGENT_API_PREFIX,
  AGENT_PROMPT_BODY_BYTES,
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
  type ApiFailure,
  type ApiSuccess,
  type RemoteTerminalFrame,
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
  asPath,
  asPromptRequest,
  asQuestionAnswer,
  asRenameRequest,
  asSandboxModeRequest,
  asApprovalPolicyRequest,
  asSearchRequest,
  asSelectModelRequest,
  asSubagentStartRequest,
  asTeamModeRequest,
  asTerminalCreate,
  asTerminalInput,
  asTerminalTitle,
  asWorkingDirectoryRequest,
  asWorkspaceRequest,
  optionalInt,
  parseOffsetQuery,
} from './http-bodies.ts'
import { parseBearer, tokensEqual } from './auth.ts'
import { listDirectories, listFile, readBytes, readText, statFile, watchFile } from './files.ts'
import { searchFiles } from './search.ts'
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
}

/**
 * Routes that only answer POST.
 *
 * Kept beside the POST switch it mirrors: the matcher used to carry a second
 * `case` list of the same kinds, and the two copies had already drifted — a route
 * missing from the GET list was answered by the GET switch's default with a
 * different sentence (`does not accept GET`) while the POST default said `does not
 * accept POST` for the same mistake.
 *
 * `workspaces`, `sessions` and `terminals` are deliberately absent: they answer
 * both methods, which is why they have a GET case below.
 */
const POST_ONLY_KINDS: ReadonlySet<AgentRoute['kind']> = new Set([
  'workspace-rename',
  'workspace-delete',
  'session-model',
  'session-sandbox',
  'session-approval',
  'session-prompt',
  'session-cancel',
  'session-fork',
  'session-subagents',
  'session-subagent-dispose',
  'session-goals',
  'session-team',
  'session-archive',
  'session-unarchive',
  'session-rename',
  'session-working-directory',
  'approval-answer',
  'question-answer',
  'file-stat',
  'file-list',
  'file-read',
  'file-bytes',
  'git-exec',
  'changes-summary',
  'changes-diff',
  'file-search',
  'file-references',
  'attachment-read',
  'catalog-commands',
  'catalog-skills',
  'command-execute',
  'terminal-input',
  'terminal-rename',
  'terminal-close',
])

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
  return ctx.webServer.register({
    kind: 'prefix',
    path: AGENT_API_PREFIX,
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

    // Write routes. Everything else is read-only GET.
    if (method === 'POST') {
      const body = await readJsonBody(req, POST_BODY_LIMITS[route.kind] ?? 256 * 1024)
      switch (route.kind) {
        case 'workspaces':
          sendJson(res, await service.createWorkspace(asWorkspaceRequest(body)))
          return
        case 'workspace-rename':
          sendJson(res, await service.renameWorkspace(route.workspaceId, asRenameRequest(body)))
          return
        case 'workspace-delete':
          // The body carries nothing: the id is the whole request, and an
          // unknown one is answered idempotently rather than as a miss.
          sendJson(res, await service.deleteWorkspace(route.workspaceId))
          return
        case 'sessions':
          sendJson(res, await service.createSession(asCreateRequest(body)))
          return
        case 'session-model':
          sendJson(res, await service.selectModel(route.sessionId, asSelectModelRequest(body)))
          return
        case 'session-sandbox':
          sendJson(res, await service.setSandboxMode(route.sessionId, asSandboxModeRequest(body)))
          return
        case 'session-approval':
          sendJson(res, await service.setApprovalPolicy(route.sessionId, asApprovalPolicyRequest(body)))
          return
        case 'session-prompt':
          sendJson(res, await service.promptSession(route.sessionId, asPromptRequest(body)))
          return
        case 'session-cancel':
          sendJson(res, service.cancelSession(route.sessionId))
          return
        case 'session-fork':
          sendJson(res, await service.forkSession(route.sessionId, asForkRequest(body)))
          return
        case 'session-subagents':
          sendJson(res, await service.startSubagent(route.sessionId, asSubagentStartRequest(body)))
          return
        case 'session-subagent-dispose':
          await service.disposeSubagent(route.sessionId, route.childId)
          sendJson(res, { accepted: true })
          return
        case 'session-goals':
          sendJson(res, await service.goalOperation(route.sessionId, asGoalRequest(body)))
          return
        case 'session-team':
          sendJson(res, await service.setTeamMode(route.sessionId, asTeamModeRequest(body)))
          return
        case 'session-archive':
          sendJson(res, await service.archiveSession(
            route.sessionId,
            (body as { stopActivity?: unknown }).stopActivity !== false,
          ))
          return
        case 'session-unarchive':
          sendJson(res, await service.unarchiveSession(route.sessionId))
          return
        case 'session-rename':
          sendJson(res, await service.renameSession(route.sessionId, asRenameRequest(body)))
          return
        case 'session-working-directory':
          sendJson(res, await service.setWorkingDirectory(route.sessionId, asWorkingDirectoryRequest(body)))
          return
        case 'approval-answer':
          sendJson(res, asApprovalAnswer(body, service))
          return
        case 'question-answer':
          sendJson(res, asQuestionAnswer(body, service))
          return
        case 'file-stat':
          sendJson(res, await statFile(asPath(body)))
          return
        case 'file-list':
          sendJson(res, await listFile(asPath(body)))
          return
        case 'file-read':
          sendJson(res, await readText(asPath(body), optionalInt(body, 'offset'), optionalInt(body, 'limit')))
          return
        case 'file-bytes':
          sendJson(res, await readBytes(asPath(body), optionalInt(body, 'offset'), optionalInt(body, 'length')))
          return
        case 'git-exec':
          sendJson(res, await runGit(
            { gitCommand: service.config.gitCommand },
            asGitRequest(body),
            watchCancellation(req, res),
          ))
          return
        case 'changes-summary':
          sendJson(res, await summaryFor(ctx, asChangesSummaryRequest(body)))
          return
        case 'attachment-read':
          sendJson(res, await service.readAttachment(asAttachmentReadRequest(body)))
          return
        case 'catalog-commands':
          sendJson(res, await service.catalog.commands(asCatalogRequest(body), watchCancellation(req, res)))
          return
        case 'catalog-skills':
          sendJson(res, await service.catalog.skills(asCatalogRequest(body), watchCancellation(req, res)))
          return
        case 'command-execute':
          sendJson(res, await service.catalog.execute(asCommandExecuteRequest(body), watchCancellation(req, res)))
          return
        case 'changes-diff':
          sendJson(res, await diffFor(ctx, asChangesDiffRequest(body), watchCancellation(req, res)))
          return
        case 'file-search': {
          const search = asSearchRequest(body)
          sendJson(res, await searchFiles(search.path, search, watchCancellation(req, res)))
          return
        }
        case 'file-references':
          sendJson(res, await listFileReferences(ctx, asFileReferenceRequest(body), watchCancellation(req, res)))
          return
        case 'terminals':
          sendJson(res, await service.terminals.create(asTerminalCreate(body)))
          return
        case 'terminal-input':
          service.terminals.input(route.terminalId, asTerminalInput(body))
          sendJson(res, { accepted: true })
          return
        case 'terminal-rename':
          service.terminals.rename(route.terminalId, asTerminalTitle(body))
          sendJson(res, { accepted: true })
          return
        case 'terminal-close':
          // Awaited so the reply means the helper is gone, not merely asked to
          // go: the caller's next request may reopen the same id.
          await service.terminals.close(route.terminalId)
          sendJson(res, { accepted: true })
          return
        default:
          throw methodNotAllowed(route.kind, 'POST')
      }
    }
    if (method !== 'GET') throw methodNotAllowed(route.kind, method)

    if (route.kind === 'approval-events') {
      streamApprovals(service, req, res)
      return
    }
    if (route.kind === 'question-events') {
      streamQuestions(service, req, res)
      return
    }
    if (route.kind === 'file-watch') {
      await streamFileWatch(req, res, url.searchParams.get('path') ?? '', service.config.heartbeatMs)
      return
    }
    if (route.kind === 'terminal-attach') {
      await streamTerminal(ctx, service, req, res, route.terminalId)
      return
    }
    if (route.kind === 'session-assistant-events') {
      await streamAssistant(ctx, service, req, res, route.sessionId)
      return
    }
    if (route.kind === 'session-jobs') {
      await streamJobs(ctx, service, req, res, route.sessionId)
      return
    }
    if (route.kind === 'session-job-follow') {
      await streamJobOutput(ctx, service, req, res, route.sessionId, route.jobId, parseOffsetQuery(url.searchParams.get('from')))
      return
    }
    // One method policy for the read side: the POST switch above owns the list of
    // routes it answers, and this refuses the same list here. The GET switch used
    // to repeat eleven of those kinds, so a route added to one copy and not the
    // other either answered a GET with a write route's body shape or fell into the
    // default with a different sentence.
    if (POST_ONLY_KINDS.has(route.kind)) throw methodNotAllowed(route.kind, 'GET')
    const hostId = parseHostId(req)
    switch (route.kind) {
      case 'health':
      case 'host':
        sendJson(res, service.hostInfo(hostId))
        return
      case 'workspaces':
        sendJson(res, service.listWorkspaces())
        return
      case 'sessions':
        sendJson(res, await service.listSessions())
        return
      case 'workspace-sessions':
        sendJson(res, await service.listSessions(route.workspaceId))
        return
      case 'session': {
        const limit = parseLimit(url.searchParams.get('limit'), service.config.maxSnapshotEvents)
        sendJson(res, await service.snapshotSession(hostId, route.sessionId, limit))
        return
      }
      case 'session-subagent':
        // An observation, not a stream: the host answers from the activation it
        // holds, so there is nothing to follow and nothing to wait for.
        sendJson(res, service.observeSubagent(route.sessionId, route.childId))
        return
      case 'session-events': {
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
        return
      }
      case 'web-url':
        sendJson(res, service.webUrl())
        return
      case 'directory-list':
        sendJson(res, await listDirectories(url.searchParams.get('path') ?? '~'))
        return
      case 'model-catalog':
        sendJson(res, await service.modelCatalog())
        return
      case 'terminals':
        sendJson(res, { terminals: service.terminals.list() })
        return
      default:
        // A POST-only route is refused before this switch, so reaching here means
        // the matcher knows a kind this function never learned to answer. Without
        // it the request had no response at all and the client waited for its
        // timeout, which reads as a hung agent rather than a wrong method.
        throw methodNotAllowed(route.kind, 'GET')
    }
  } catch (error) {
    if (res.headersSent) {
      writeStreamEnd(res, 'error')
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

  try {
    for await (const frame of service.followSession(hostId, sessionId, cursor, controller.signal)) {
      if (res.writableEnded) break
      sse.write(frame.type, frame)
      if (frame.type === 'end') break
    }
    sse.close()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: session stream %s failed: %s', sessionId, String(error))
    writeStreamEnd(res, 'error')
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
    writeStreamEnd(res, 'error')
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

function writeStreamEnd(res: ServerResponse, reason: 'error' | 'server-shutdown'): void {
  if (res.writableEnded) return
  try {
    res.write(`event: end\ndata: ${JSON.stringify({ type: 'end', cursor: 0, reason })}\n\n`)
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
 * `intervalMs` is **required**, and that is the point of the signature. It used to
 * default to 15 000 here, so five of the seven streams silently ignored
 * `config.heartbeatMs`: an operator lowering it to cross a proxy that reaps idle
 * connections saw the Session log stream follow the setting while the other five
 * kept pinging on the hardcoded value, which reads as "it half works". The union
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

async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > maxBytes) {
      throw new RemoteProtocolError({ code: 'request/too-large', message: `request body exceeds ${Math.round(maxBytes / 1024)} KiB` })
    }
    chunks.push(buffer)
  }
  if (bytes === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'request body must be JSON', cause: error })
  }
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
  for (const request of service.approvalRequests()) write('request', { type: 'request', request })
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
 * Stream one terminal attachment.
 *
 * The first frame is pulled **before** the headers are written, like every other
 * frame stream in this file: `attach` refuses an unknown or finished terminal at
 * that first pull, and a response that has already committed to `text/event-stream`
 * cannot report why. It used to write an `event: error` frame instead, which no
 * terminal frame guard accepts — so a host saying `terminal/unavailable` (409, a
 * refusal the caller can act on) reached the local side as `request/invalid`,
 * "remote agent sent an unknown terminal frame". Everything after the first frame
 * is a drop, and the closed carrier is the honest report of it.
 *
 * The event name stays `frame` rather than the frame's own `type`, which is what
 * docs/internals/protocol.md contracts.
 *
 * @param ctx - Host context, for the diagnostic log.
 * @param service - agent service owning the terminals.
 * @param req - caller request, whose close event cancels the source.
 * @param res - response to write frames to.
 * @param id - terminal to attach.
 */
async function streamTerminal(
  ctx: Context,
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<void> {
  const controller = new AbortController()
  const onClose = (): void => { controller.abort() }
  const iterator = service.terminals.attach(id, controller.signal)[Symbol.asyncIterator]()
  let first: IteratorResult<RemoteTerminalFrame>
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
    ctx.logger.warn('dsh-waypoint-agent: terminal %s stream failed: %s', id, String(error))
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
