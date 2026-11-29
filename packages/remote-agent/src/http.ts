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
import type { ApprovalOutcome, AttachmentReadRequest } from '@dsh-waypoint/protocol'
import type { Context } from '@deepseek-ai/cordis'
import {
  AGENT_API_PREFIX,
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
  type PromptContentPart,
  type PromptSessionRequest,
  type SessionStreamFrame,
  type RemoteTerminalCreateRequest,
  type RemoteTerminalInput,
  type RemoteFileSearchRequest,
  type RemoteFileReferenceRequest,
  type RemoteGitRequest,
  type RemoteChangesSummaryRequest,
  type RemoteChangesDiffRequest,
  type RemoteCatalogRequest,
  type RemoteCommandAttachment,
  type RemoteCommandExecuteRequest,
  type RemoteGoalRequest,
  type RemoteTeamModeRequest,
} from '@dsh-waypoint/protocol'
import type { AgentRoute } from '@dsh-waypoint/protocol'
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
 * than silently refusing a file the prompt route accepts.
 */
const POST_BODY_LIMITS: Partial<Record<AgentRoute['kind'], number>> = {
  'session-prompt': 12 * 1024 * 1024,
  'command-execute': 12 * 1024 * 1024,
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
  'session-prompt',
  'session-cancel',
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
        case 'session-prompt':
          sendJson(res, await service.promptSession(route.sessionId, asPromptRequest(body)))
          return
        case 'session-cancel':
          sendJson(res, service.cancelSession(route.sessionId))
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
          sendJson(res, service.terminals.create(asTerminalCreate(body)))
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
      await streamFileWatch(req, res, url.searchParams.get('path') ?? '')
      return
    }
    if (route.kind === 'terminal-attach') {
      await streamTerminal(service, req, res, route.terminalId)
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

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  res.write('retry: 5000\n\n')

  try {
    for await (const frame of service.followSession(hostId, sessionId, cursor, controller.signal)) {
      if (res.writableEnded) break
      writeStreamFrame(res, frame)
      if (frame.type === 'end') break
    }
    res.end()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: session stream %s failed: %s', sessionId, String(error))
    writeStreamEnd(res, 'error')
    res.end()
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
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  res.write('retry: 5000\n\n')
  try {
    for await (const frame of service.followAssistantFrames(sessionId, controller.signal)) {
      if (res.writableEnded) break
      res.write(`event: assistant\ndata: ${JSON.stringify(frame)}\n\n`)
    }
    res.end()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: assistant stream %s failed: %s', sessionId, String(error))
    writeStreamEnd(res, 'error')
    res.end()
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

function writeStreamFrame(res: ServerResponse, frame: SessionStreamFrame): void {
  res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
}

function writeStreamEnd(res: ServerResponse, reason: 'error' | 'server-shutdown'): void {
  if (res.writableEnded) return
  try {
    res.write(`event: end\ndata: ${JSON.stringify({ type: 'end', cursor: 0, reason })}\n\n`)
  } catch {
    // The peer is already gone; there is nobody to notify.
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {  const chunks: Buffer[] = []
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

function asApprovalAnswer(value: unknown, service: RemoteAgentService): { accepted: true } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.id !== 'string' || body.id === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'id must be a non-empty string' })
  }
  const outcomes: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled', 'unavailable']
  if (typeof body.outcome !== 'string' || !outcomes.includes(body.outcome as ApprovalOutcome)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome is invalid' })
  }
  return service.answerApproval(body.id, body.outcome as ApprovalOutcome)
}

/**
 * Read one question outcome out of its request body.
 *
 * The three kinds are validated before reaching the service: `answer` must carry
 * a non-empty batch whose items name their question, and the two delegation
 * kinds must not smuggle an answer alongside.
 */
function asQuestionAnswer(value: unknown, service: RemoteAgentService): { accepted: true } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.id !== 'string' || body.id === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'id must be a non-empty string' })
  }
  const outcome = body.outcome
  if (typeof outcome !== 'object' || outcome === null || Array.isArray(outcome)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome must be a JSON object' })
  }
  const record = outcome as Record<string, unknown>
  if (record.kind === 'delegated' || record.kind === 'cancelled') {
    return service.answerQuestion(body.id, { kind: record.kind })
  }
  if (record.kind !== 'answer') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome.kind is invalid' })
  }
  const answers = record.answers
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome.answers must be a non-empty array' })
  }
  const parsed = answers.map(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'each answer must be a JSON object' })
    }
    const answer = item as Record<string, unknown>
    if (typeof answer.id !== 'string' || answer.id === '') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'answer.id must be a non-empty string' })
    }
    if (!Array.isArray(answer.selected) || !answer.selected.every(label => typeof label === 'string')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'answer.selected must be a string array' })
    }
    if (answer.custom !== undefined && typeof answer.custom !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'answer.custom must be a string' })
    }
    return {
      id: answer.id,
      selected: answer.selected as string[],
      ...answer.custom === undefined ? {} : { custom: answer.custom },
    }
  })
  return service.answerQuestion(body.id, { kind: 'answer', answers: parsed })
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
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const detach = service.attachQuestionStream()
  const write = (event: string, data: unknown): void => {
    if (res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  // One snapshot, two uses: the replay that follows, and the `snapshot` frame at
  // the end that says what that replay covered. Taking it once is what keeps the
  // two from disagreeing — a second call could see a question registered in
  // between and report a card the receiver was never sent.
  //
  // Nothing can register in between, and that is what makes the frame safe to
  // reconcile against: everything from `ready` to the last write below is
  // synchronous, so a registration from another context can only run once this
  // function has returned — after the `snapshot`. A question minted after this line
  // is therefore delivered by the subscription as a *live* frame that arrives behind
  // the snapshot, never one the receiver reconciles against and then has closed.
  const pending = service.questionRequests()
  write('ready', { type: 'ready' })
  for (const request of pending) write('request', { type: 'request', request })
  // Subscribe before replaying the tombstones: an expiry that lands between the
  // replay and the subscription would otherwise be lost. A duplicate is inert —
  // the mirror's `#expireQuestion` does nothing for an id it has no card for.
  const offExpired = service.onQuestionExpired((id, reason) => {
    write('expired', { type: 'expired', id, reason })
  })
  for (const expiry of service.questionExpiries()) {
    write('expired', { type: 'expired', id: expiry.id, reason: expiry.reason })
  }
  const off = service.onQuestionRequest(request => {
    write('request', { type: 'request', request })
  })
  // After the replay, never before: a tombstone replayed above must be what closes
  // its card, so the receiver can name the remote's own reason. Written even when
  // nothing is outstanding — a restart is the case this frame exists for, and it is
  // the case where the list is empty.
  write('snapshot', { type: 'snapshot', pending: pending.map(request => request.id) })
  const heartbeat = setInterval(() => { write('heartbeat', {}) }, 15_000)
  const close = (): void => {
    clearInterval(heartbeat)
    off()
    offExpired()
    detach()
    if (!res.writableEnded) res.end()
  }
  req.on('close', close)
  req.on('error', close)
}

function asWorkspaceRequest(value: unknown): { path: string; title?: string } {  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.path !== 'string' || body.path.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  if (body.title !== undefined && typeof body.title !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'title must be a string' })
  }
  return { path: body.path.trim(), ...body.title === undefined ? {} : { title: body.title } }
}

function asCreateRequest(value: unknown): { workspaceId?: string; cwd?: string; agentPreset?: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  const result: { workspaceId?: string; cwd?: string; agentPreset?: string } = {}
  for (const key of ['workspaceId', 'cwd', 'agentPreset'] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a string` })
      }
      result[key] = body[key]
    }
  }
  return result
}

function asSandboxModeRequest(value: unknown): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const mode = (value as Record<string, unknown>).mode
  if (mode !== 'read-only' && mode !== 'workspace-write' && mode !== 'danger-full-access') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'mode is invalid' })
  }
  return mode
}

/**
 * Validate one rename request.
 *
 * Shared by the session and workspace rename routes because the framing rule is
 * identical: a title must be a string with a visible character. Whether the
 * text is *acceptable* is the owning service's decision (`sessionTitle`'s for a
 * Session, the workspace registry's for a workspace), and duplicating those
 * rules here would make this agent reject titles its own host would have
 * stored.
 *
 * @param value - parsed JSON body.
 * @returns the proposed title, verbatim.
 */
function asRenameRequest(value: unknown): { title: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const title = (value as Record<string, unknown>).title
  if (typeof title !== 'string' || title.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'title must be a non-empty string' })
  }
  return { title }
}

/**
 * Validate one forwarded working-directory change.
 *
 * Only the framing is checked here: whether the path resolves to a directory
 * is the owning service's decision, and duplicating its rules would let the two
 * disagree about what the host accepts. A blank path is different — it is not a
 * path at all, and answering `request/invalid` keeps a caller from blaming the
 * directory service for a request that never had a subject.
 *
 * @param value - parsed JSON body.
 * @returns the requested path, verbatim.
 */
function asWorkingDirectoryRequest(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const path = (value as Record<string, unknown>).path
  if (typeof path !== 'string' || path === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  return path
}

/**
 * Read one forwarded goal operation out of its request body.
 *
 * Only the envelope is validated here; whether the operation is allowed in the
 * goal's current phase is the owning service's decision, and duplicating those
 * rules would let the two disagree. The one shape this must enforce is that a
 * ref is a `{ id, revision }` pair: a malformed one would reach a
 * compare-and-set as `undefined` and read as a stale revision.
 * @param value - parsed JSON body.
 * @returns the operation plus the fields it carries.
 */
function asGoalRequest(value: unknown): RemoteGoalRequest {
  const body = objectBody(value)
  const op = body.op
  if (op !== 'create' && op !== 'edit' && op !== 'pause' && op !== 'resume'
    && op !== 'complete' && op !== 'clear' && op !== 'block') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'op must name a goal operation' })
  }
  if (op === 'create' || op === 'edit') {
    if (body.objective !== undefined && (typeof body.objective !== 'string' || body.objective.trim() === '')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'objective must be a non-empty string' })
    }
    if (body.maxGoalRounds !== undefined && typeof body.maxGoalRounds !== 'number') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'maxGoalRounds must be a number' })
    }
  }
  let ref: RemoteGoalRequest['ref']
  if (body.ref !== undefined) {
    const record = objectBody(body.ref)
    if (typeof record.id !== 'string' || record.id === '' || typeof record.revision !== 'number') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'ref must carry an id and a revision' })
    }
    ref = { id: record.id, revision: record.revision }
  }
  if (op !== 'create' && ref === undefined) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${op} requires ref` })
  }
  let reason: RemoteGoalRequest['reason']
  if (body.reason !== undefined) {
    const record = objectBody(body.reason)
    if (typeof record.code !== 'string' || typeof record.message !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'reason must carry a code and a message' })
    }
    reason = { code: record.code, message: record.message }
  }
  return {
    op,
    ...typeof body.objective === 'string' ? { objective: body.objective } : {},
    ...typeof body.maxGoalRounds === 'number' ? { maxGoalRounds: body.maxGoalRounds } : {},
    ...ref === undefined ? {} : { ref },
    ...reason === undefined ? {} : { reason },
  }
}

/**
 * Read one Team mode selection out of its request body.
 * @param value - parsed JSON body.
 * @returns the requested mode.
 */
function asTeamModeRequest(value: unknown): RemoteTeamModeRequest {
  const body = objectBody(value)
  if (typeof body.enabled !== 'boolean') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'enabled must be a boolean' })
  }
  return { enabled: body.enabled }
}

function asSelectModelRequest(value: unknown): { provider: string; model: string; reasoningEffort?: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  for (const key of ['provider', 'model'] as const) {
    if (typeof body[key] !== 'string' || body[key].trim() === '') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-empty string` })
    }
  }
  if (body.reasoningEffort !== undefined && typeof body.reasoningEffort !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'reasoningEffort must be a string' })
  }
  return {
    provider: body.provider as string,
    model: body.model as string,
    ...typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {},
  }
}

function inferImageMediaType(data: string): string | undefined {
  const head = Buffer.from(data.slice(0, 64), 'base64')
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head.length >= 6 && (head.subarray(0, 6).toString('ascii') === 'GIF87a' || head.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

/**
 * Validate one durable-attachment read request.
 * @param value - parsed JSON body.
 * @returns kind plus the reference to read.
 */
function asAttachmentReadRequest(value: unknown): AttachmentReadRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (body.kind !== 'image' && body.kind !== 'file') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'kind must be image or file' })
  }
  if (typeof body.ref !== 'object' || body.ref === null || Array.isArray(body.ref)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'ref must be an attachment reference object' })
  }
  return { kind: body.kind, ref: body.ref as Record<string, unknown> }
}

/**
 * Validate one catalog request.
 *
 * Exactly one addressing mode is admitted, because the two resolve differently:
 * a Session id reads that Session's own working directory and preset, while a
 * draft names both outright. Accepting both at once would leave which one wins
 * undefined, and accepting a draft without a directory would make the project
 * roots — and therefore the skill list — depend on this process's own idea of a
 * default rather than on the directory the Session will actually run in.
 *
 * @param value - parsed JSON body.
 * @returns the addressing pair the catalog service needs.
 */
function asCatalogRequest(value: unknown): RemoteCatalogRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  for (const key of ['sessionId', 'agentPreset', 'cwd'] as const) {
    if (body[key] !== undefined && (typeof body[key] !== 'string' || body[key] === '')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-empty string` })
    }
  }
  if (typeof body.sessionId === 'string') {
    if (body.agentPreset !== undefined || body.cwd !== undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'a catalog request names either a sessionId or a draft preset with its directory, not both',
      })
    }
    return { sessionId: body.sessionId }
  }
  if (typeof body.agentPreset !== 'string' || typeof body.cwd !== 'string') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'a catalog request requires sessionId, or agentPreset with cwd',
    })
  }
  return { agentPreset: body.agentPreset, cwd: body.cwd }
}

/**
 * Validate one command-execution request.
 *
 * Attachment parts are validated here rather than trusted: this body is up to
 * 12 MiB of caller-supplied bytes, and the registry below would otherwise hand a
 * malformed part to admission, where the failure would read as a storage fault
 * instead of a bad request.
 *
 * @param value - parsed JSON body.
 * @returns the session, the exact line, and the ordered attachments.
 */
function asCommandExecuteRequest(value: unknown): RemoteCommandExecuteRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.sessionId !== 'string' || body.sessionId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'sessionId must be a non-empty string' })
  }
  if (typeof body.line !== 'string' || body.line.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'line must be a non-empty string' })
  }
  const raw = body.attachments
  const attachments: RemoteCommandAttachment[] = []
  if (raw !== undefined) {
    if (!Array.isArray(raw)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'attachments must be an array' })
    }
    for (const part of raw) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'attachment parts must be objects' })
      }
      attachments.push(parseAttachmentPart(part as Record<string, unknown>) as RemoteCommandAttachment)
    }
  }
  return {
    sessionId: body.sessionId,
    line: body.line,
    ...attachments.length === 0 ? {} : { attachments },
  }
}

/**
 * Validate one image or file part and resolve an image's media type.
 *
 * The command body and the prompt body carry the same parts under the same rules —
 * an image must be decodable as one, a file is bytes plus an optional name — and
 * each parser spelled the checks out. The two copies had already grown different
 * sentences for the same failure, which is the smaller sign that a rule written
 * once will not disagree with itself.
 *
 * A `file` part has no media type in either body: its kind is the display name
 * and the bytes are stored verbatim, so there is nothing to verify.
 *
 * @param record - the part, already known to be an object.
 * @returns the normalized part, shaped for both wire types.
 */
function parseAttachmentPart(record: Record<string, unknown>):
  | { readonly type: 'image'; readonly data: string; readonly mediaType: string; readonly name?: string }
  | { readonly type: 'file'; readonly data: string; readonly name?: string } {
  if (record.type === 'image') {
    if (typeof record.data !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
    }
    const mediaType = typeof record.mediaType === 'string' ? record.mediaType : inferImageMediaType(record.data)
    if (mediaType === undefined) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
    }
    return {
      type: 'image',
      data: record.data,
      mediaType,
      ...typeof record.name === 'string' ? { name: record.name } : {},
    }
  }
  if (record.type === 'file') {
    if (typeof record.data !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'file part is invalid' })
    }
    return {
      type: 'file',
      data: record.data,
      ...typeof record.name === 'string' ? { name: record.name } : {},
    }
  }
  throw new RemoteProtocolError({ code: 'request/invalid', message: 'unsupported part' })
}

/**
 * Validate one prompt body.
 *
 * A `file` part carries base64 bytes with no `mediaType`: its kind is the
 * file's display name, and the bytes are stored verbatim, so there is no media
 * type to verify. Images still require one.
 *
 * @param value - parsed JSON body.
 * @returns a request with every content part normalized.
 */
function asPromptRequest(value: unknown): PromptSessionRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  const content = Array.isArray(body.content) ? body.content : undefined
  // An attachment of any kind satisfies the non-empty requirement: a prompt may
  // carry an image or a file with no text at all.
  const hasAttachment = content?.some(part => typeof part === 'object' && part !== null
    && ((part as { type?: unknown }).type === 'image' || (part as { type?: unknown }).type === 'file')) === true
  if ((typeof body.text !== 'string' || body.text.trim() === '') && !hasAttachment) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'text must be a non-empty string or content must include an attachment' })
  }
  if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'mode must be queue or steer' })
  }
  for (const key of ['text', 'provider', 'model', 'reasoningEffort'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a string` })
    }
  }
  const parts: PromptContentPart[] = []
  for (const part of content ?? []) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'content parts must be objects' })
    }
    const record = part as Record<string, unknown>
    if (record.type === 'text') {
      if (typeof record.text !== 'string') throw new RemoteProtocolError({ code: 'request/invalid', message: 'text content part is invalid' })
      parts.push({ type: 'text', text: record.text })
      continue
    }
    parts.push(parseAttachmentPart(record) as PromptContentPart)
  }
  return {
    text: typeof body.text === 'string' ? body.text : '',
    ...parts.length === 0 ? {} : { content: parts },
    ...body.mode === undefined ? {} : { mode: body.mode },
    ...typeof body.provider === 'string' ? { provider: body.provider } : {},
    ...typeof body.model === 'string' ? { model: body.model } : {},
    ...typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {},
  }
}

function streamApprovals(service: RemoteAgentService, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const write = (event: string, data: unknown): void => {
    if (res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  write('ready', { type: 'ready' })
  for (const request of service.approvalRequests()) write('request', { type: 'request', request })
  const off = service.onApprovalRequest(request => {
    write('request', { type: 'request', request })
  })
  const heartbeat = setInterval(() => { write('heartbeat', {}) }, 15_000)
  const close = (): void => {
    clearInterval(heartbeat)
    off()
    if (!res.writableEnded) res.end()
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
    service.followJobs(sessionId, signal))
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
    service.followJobOutput(sessionId, jobId, from, signal))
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
 */
async function streamFrames<T extends { readonly type?: string }>(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  subject: string,
  firstEvent: string,
  open: (signal: AbortSignal) => AsyncIterable<T>,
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
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  res.write('retry: 5000\n\n')
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n') }, 15_000)
  heartbeat.unref?.()
  const write = (frame: T): void => {
    if (res.writableEnded) return
    res.write(`event: ${frame.type ?? firstEvent}\ndata: ${JSON.stringify(frame)}\n\n`)
  }
  try {
    if (!first.done) write(first.value)
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      write(next.value)
    }
    res.end()
  } catch (error) {
    ctx.logger.warn('dsh-waypoint-agent: %s stream failed: %s', subject, String(error))
    if (!res.writableEnded) res.end()
  } finally {
    clearInterval(heartbeat)
    req.off('close', onClose)
    controller.abort()
    await iterator.return?.(undefined)
  }
}

/**
 * Read the resume offset of one job output stream.
 * @param raw - the `from` query value.
 * @returns the offset, or undefined for the retained head.
 */
function parseOffsetQuery(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/u.test(raw)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `invalid from: ${JSON.stringify(raw)}`,
    })
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `from is too large: ${raw}` })
  }
  return value
}

function asPath(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const path = (value as Record<string, unknown>).path
  if (typeof path !== 'string' || path.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  return path
}

/**
 * Read the search fields out of one request body.
 *
 * The query is the only required field and is trimmed here rather than trusted:
 * an empty query would otherwise let the walk answer with the entire tree, which
 * a panel renders as "everything matched". Optional collections are validated
 * element by element so a malformed value cannot reach the walk as `undefined`
 * and broaden it silently.
 */
function asSearchRequest(value: unknown): RemoteFileSearchRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.path !== 'string' || body.path.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  if (typeof body.query !== 'string' || body.query.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'query must be a non-empty string' })
  }
  let excludedPaths: string[] | undefined
  if (body.excludedPaths !== undefined && body.excludedPaths !== null) {
    if (!Array.isArray(body.excludedPaths) || !body.excludedPaths.every(entry => typeof entry === 'string')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'excludedPaths must be an array of strings' })
    }
    excludedPaths = body.excludedPaths as string[]
  }
  for (const key of ['includeHidden', 'respectGitignore'] as const) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'boolean') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a boolean` })
    }
  }
  return {
    path: body.path as string,
    query: body.query,
    ...excludedPaths === undefined ? {} : { excludedPaths },
    ...typeof body.includeHidden === 'boolean' ? { includeHidden: body.includeHidden } : {},
    ...typeof body.respectGitignore === 'boolean' ? { respectGitignore: body.respectGitignore } : {},
  }
}

/**
 * Read the Session and query out of one file-reference request.
 *
 * The query is intentionally *not* trimmed or bounded: it is path text whose
 * meaning belongs to the remote provider, and an empty one is the menu's opening
 * state rather than a missing field. Only its type is checked, so a body that is
 * not a string cannot reach the provider as `undefined`.
 *
 * @param value - parsed JSON body.
 * @returns the remote Session and the raw query.
 */
function asFileReferenceRequest(value: unknown): RemoteFileReferenceRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.sessionId !== 'string' || body.sessionId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'sessionId must be a non-empty string' })
  }
  if (typeof body.query !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'query must be a string' })
  }
  return { sessionId: body.sessionId, query: body.query }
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

/** Require a non-array object body, which every write route has. */
function objectBody(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  return value as Record<string, unknown>
}

/** Require a non-empty string field. */
function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-empty string` })
  }
  return value
}

/** Require a non-negative integer field. */
function requiredIndex(body: Record<string, unknown>, key: string): number {
  const value = body[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-negative integer` })
  }
  return value
}

/**
 * Read one Git bridge request.
 *
 * Only the shape is validated here; whether the subcommand is permitted is the
 * bridge's own decision, so a refusal names the subcommand instead of reading
 * as a malformed body.
 */
function asGitRequest(value: unknown): RemoteGitRequest {
  const body = objectBody(value)
  const cwd = requiredString(body, 'cwd')
  const rawArgs = body.args
  if (!Array.isArray(rawArgs) || rawArgs.length === 0 || !rawArgs.every(entry => typeof entry === 'string')) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'args must be a non-empty array of strings' })
  }
  let env: Record<string, string> | undefined
  if (body.env !== undefined && body.env !== null) {
    env = {}
    for (const [key, entry] of Object.entries(objectBody(body.env))) {
      if (typeof entry !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: `env.${key} must be a string` })
      }
      env[key] = entry
    }
  }
  const timeoutMs = optionalInt(body, 'timeoutMs')
  return { cwd, args: rawArgs as string[], ...env === undefined ? {} : { env }, ...timeoutMs === undefined ? {} : { timeoutMs } }
}

/** Read one change summary request. */
function asChangesSummaryRequest(value: unknown): RemoteChangesSummaryRequest {
  const body = objectBody(value)
  return { sessionId: requiredString(body, 'sessionId'), turn: requiredIndex(body, 'turn') }
}

/** Read one file comparison request. */
function asChangesDiffRequest(value: unknown): RemoteChangesDiffRequest {
  const body = objectBody(value)
  return { sessionId: requiredString(body, 'sessionId'), turn: requiredIndex(body, 'turn'), index: requiredIndex(body, 'index') }
}

function optionalInt(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = (value as Record<string, unknown>)[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a number` })
  }
  return Math.trunc(raw)
}

async function streamFileWatch(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (path === '') throw new RemoteProtocolError({ code: 'request/invalid', message: 'path query is required' })
  const controller = new AbortController()
  const onClose = (): void => controller.abort()
  req.on('close', onClose)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n') }, 15_000)
  heartbeat.unref?.()
  try {
    for await (const frame of watchFile(path, controller.signal)) {
      if (res.writableEnded) break
      res.write(`event: file\ndata: ${JSON.stringify(frame)}\n\n`)
    }
    res.end()
  } finally {
    clearInterval(heartbeat)
    req.off('close', onClose)
    controller.abort()
  }
}

function asTerminalCreate(value: unknown): RemoteTerminalCreateRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.cwd !== 'string' || body.cwd.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'cwd must be a non-empty string' })
  }
  return {
    cwd: body.cwd,
    ...typeof body.id === 'string' && body.id !== '' ? { id: body.id } : {},
    ...typeof body.title === 'string' ? { title: body.title } : {},
    ...typeof body.shellPath === 'string' ? { shellPath: body.shellPath } : {},
    ...typeof body.cols === 'number' ? { cols: body.cols } : {},
    ...typeof body.rows === 'number' ? { rows: body.rows } : {},
  }
}

function asTerminalInput(value: unknown): RemoteTerminalInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (body.type === 'write') {
    if (typeof body.data !== 'string') throw new RemoteProtocolError({ code: 'request/invalid', message: 'data must be a string' })
    return { type: 'write', data: body.data }
  }
  if (body.type === 'resize') {
    if (typeof body.cols !== 'number' || typeof body.rows !== 'number') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'cols and rows must be numbers' })
    }
    return { type: 'resize', cols: body.cols, rows: body.rows }
  }
  throw new RemoteProtocolError({ code: 'request/invalid', message: 'input type must be write or resize' })
}

function asTerminalTitle(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const title = (value as Record<string, unknown>).title
  if (typeof title !== 'string' || title.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'title must be a non-empty string' })
  }
  return title
}

async function streamTerminal(
  service: RemoteAgentService,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<void> {
  const controller = new AbortController()
  const onClose = (): void => controller.abort()
  req.on('close', onClose)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n') }, 15_000)
  heartbeat.unref?.()
  try {
    for await (const frame of service.terminals.attach(id, controller.signal)) {
      if (res.writableEnded) break
      res.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`)
    }
    res.end()
  } catch (error) {
    if (!res.writableEnded) {
      res.write(`event: error\ndata: ${JSON.stringify({ message: error instanceof Error ? error.message : String(error) })}\n\n`)
      res.end()
    }
  } finally {
    clearInterval(heartbeat)
    req.off('close', onClose)
    controller.abort()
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