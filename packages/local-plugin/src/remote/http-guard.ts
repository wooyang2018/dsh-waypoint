/**
 * Host-side HTTP route guard for mirrored Sessions.
 *
 * rc5's Timeline panel edits go through the generic Connection RPC channel
 * `POST /timeline/edit`, which the local `dsh-timeline` plugin registers as a
 * WebServer prefix route. `WebServer.register` refuses duplicate paths and there
 * is no override seat, so the one public extension point is the
 * `webserver/request` waterfall, which runs before route matching, admission and
 * body reading. Likewise `POST /open-in-app/open` is registered by
 * `dsh-host-open-in-app` and launches a local desktop application; a mirrored
 * Session's workspace path belongs to the remote host and must not open a local
 * app under the same spelling.
 *
 * The guard only decides for requests it can admit as the local owner: it uses
 * Connection's own `admit` (which applies the Host/Origin trust fence and
 * credentials) before touching a body. Non-owner, untrusted or unrecognised
 * requests are handed to the stock route untouched, so the route's own
 * authentication and validation remain the authority for them.
 *
 * Both routes need the body to make the mirror decision (the Session id for
 * `/timeline/edit`, the directory path for `/open-in-app/open`). When the
 * decision is "not a mirror operation", the exact bytes are replayed through the
 * request's async iterator before `next()`. Every stock rc5 consumer of these
 * two routes reads `req` with `for await`, so it sees the complete body again.
 *
 * `installHttpGuard` is what `src/index.ts` calls once; `createHttpGuard` is the
 * unit under test with a real `node:http` request.
 *
 * @module dsh-waypoint/remote/http-guard
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { Readable } from 'node:stream'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Host WebServer request waterfall; declared structurally because this
     * package does not depend on `@deepseek-ai/dsh-host-webserver` (the rc5
     * composition mounts it, and a local test without it still runs).
     */
    'webserver/request'(
      request: IncomingMessage,
      response: ServerResponse,
      next: () => Promise<void>,
    ): Promise<void>
  }
}
import type { HostTimelinePort } from './timeline-bridge.ts'
import { forwardTimelineEdit } from './timeline-bridge.ts'
import type { MirrorPathSource } from '../mirror/path-owner.ts'
import { attributeRemotePath, mirroredPathWorld } from '../mirror/path-owner.ts'
import type { SessionRoutingPort } from '../mirror/contracts.ts'

/** Absolute pathname of rc5's generic Connection RPC Timeline edit endpoint. */
export const TIMELINE_EDIT_PATH = '/timeline/edit'
/** Absolute pathname of rc5's native open-in-app launcher endpoint. */
export const OPEN_IN_APP_OPEN_PATH = '/open-in-app/open'
/** Absolute pathname of rc5's Session Markdown transcript export (Copy as Markdown), a GET/HEAD exact Fetch route on `/api`. */
export const SESSION_MARKDOWN_PATH = '/api/session.markdown'
/** Absolute pathname of rc5's Session-log ZIP download, another GET/HEAD exact Fetch route on /api. */
export const SESSION_EXPORT_PATH = '/api/session.export'

/**
 * Minimal entry policy table for the HTTP routes this guard owns.
 *
 * It is data so the final policy document can be assembled from one place:
 * every entry names the exact method and path the guard matches, who may reach
 * the decision, and whether a mirrored operation is forwarded to the owning host
 * or refused locally. Routes absent from this table never enter the mirror
 * decision and fall through to the stock WebServer dispatch.
 */
export const ENTRY_HTTP_POLICY = [
  {
    method: 'POST',
    path: TIMELINE_EDIT_PATH,
    audience: 'owner',
    disposition: 'forward',
    target: 'remote Timeline storage through the remote agent timelineEdit route',
    note: 'Only the envelope endpoint `/timeline/edit` is matched. A materialised mirrored Session is forwarded with its remote Session id; a draft is refused and nothing is written to the local mirror. Non-mirror Sessions and malformed payloads fall through to the local Timeline route with their body replayed.',
  },
  {
    method: 'POST',
    path: OPEN_IN_APP_OPEN_PATH,
    audience: 'owner',
    disposition: 'mirror-refuse',
    target: 'local desktop launcher for local paths; refused for mirrored paths',
    note: 'A path inside a mirrored workspace (anchor, claimed remote root or minted remote path) is refused with a remote-host message. Local paths, and bodies that cannot be parsed, fall through to the stock launcher with their body replayed.',
  },
  {
    method: 'GET/HEAD',
    path: SESSION_EXPORT_PATH,
    audience: 'owner',
    disposition: 'mirror-refuse',
    target: 'local Session-log ZIP read; refused for materialised mirrors',
    note: 'The exact Fetch route is registered under the /api prefix route like the Markdown copy, so it still passes through webserver/request first. A materialised mirror (query sessionId with a non-empty remote id) is refused with the remote-host message; deleting locally the ZIP that would name a shadow log the remote owns. Local Sessions, drafts and unknown ids fall through untouched.',
  },
  {
    method: 'GET/HEAD',
    path: SESSION_MARKDOWN_PATH,
    audience: 'owner',
    disposition: 'mirror-refuse',
    target: 'local Session transcript read for Copy as Markdown; refused for materialised mirrors',
    note: 'The exact Fetch route is served under the `/api` prefix route, so it still passes through `webserver/request` first. A materialised mirror (query `sessionId` with a non-empty remote id) is refused with a remote-host message; local Sessions, drafts and unknown ids fall through untouched.',
  },
] as const

/** One entry of {@link ENTRY_HTTP_POLICY}. */
export type EntryHttpPolicy = (typeof ENTRY_HTTP_POLICY)[number]

/** Cap for the `/timeline/edit` request body, matching Connection's default RPC body cap. */
const MAX_TIMELINE_BODY_BYTES = 300 * 1024 * 1024
/** Cap for the `/open-in-app/open` body, matching the stock launcher's 64 KiB ceiling. */
const MAX_OPEN_IN_APP_BODY_BYTES = 64 * 1024

/** The `webserver/request` waterfall listener shape used by rc5 WebServer. */
export type WebRequestListener = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => Promise<void>,
) => Promise<void>

/** Connection admission facts and result, as the guard consumes them. */
export interface HttpGuardConnection {
  admit(request: {
    readonly headers: IncomingMessage['headers']
    readonly method?: string
    readonly url?: string
    readonly signal?: AbortSignal
    readonly socket?: { readonly destroyed: boolean }
  }): { readonly peer: { readonly principal: { readonly kind: string }; readonly signal?: AbortSignal } } | { readonly rejection: number }
}

/** Context slice read by the guard installer. */
export interface HttpGuardContext {
  get(name: string): unknown
  /** The one Cordis event this guard observes. */
  on(name: 'webserver/request', listener: WebRequestListener): unknown
}

/** Mirror lookups the guard needs: Session routing plus path attribution. */
export type HttpGuardMirrors = Pick<SessionRoutingPort, 'mirrorFor'> & MirrorPathSource & {
  /** Resolve a local workspace anchor to its remote filesystem context. */
  remoteFileContext(workspaceRoot: string): { readonly hostId: string; readonly remoteRoot: string; readonly anchor: string } | undefined
}

/**
 * Install the guard on a Host context's `webserver/request` waterfall.
 *
 * The caller owns the returned restorer's lifetime (e.g.
 * `child.effect(() => installHttpGuard(child, mirrors, service), '…')`). The
 * listener is registered with `ctx.on`, which is owned by the caller's Cordis
 * fiber for automatic cleanup on unload; the restorer also removes it explicitly.
 *
 * @param ctx - context whose `webserver/request` event is observed.
 * @param mirrors - mirror registry for Session routing and path attribution.
 * @param service - host registry exposing connected agent clients and capabilities.
 * @returns a restorer that removes this listener; calling it twice is safe.
 */
export function installHttpGuard(
  ctx: Context,
  mirrors: HttpGuardMirrors,
  service: HostTimelinePort,
): () => void {
  const listener = createHttpGuard(ctx as unknown as HttpGuardContext, mirrors, service)
  // ctx.on removes the listener when the owning fiber unloads; the restorer
  // also asks for removal explicitly. Both are idempotent.
  const dispose: unknown = ctx.on('webserver/request', listener)
  let restored = false
  return () => {
    if (restored) return
    restored = true
    if (typeof dispose === 'function') dispose()
  }
}

/**
 * Build one `webserver/request` listener from its dependencies.
 *
 * Exported separately so tests can drive it with a real `node:http` server
 * whose route handlers consume the body through `for await`, exactly like the
 * stock rc5 handlers do.
 *
 * @param ctx - context carrying the `connection` service.
 * @param mirrors - mirror registry for Session routing and path attribution.
 * @param service - host registry exposing connected agent clients and capabilities.
 * @returns the waterfall listener.
 */
export function createHttpGuard(
  ctx: HttpGuardContext,
  mirrors: HttpGuardMirrors,
  service: HostTimelinePort,
): WebRequestListener {
  return async (req, res, next) => {
    const method = req.method ?? 'GET'
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://dsh.internal')
    } catch {
      await next()
      return
    }
    const pathname = url.pathname
    const fetchedExport = (pathname === SESSION_MARKDOWN_PATH || pathname === SESSION_EXPORT_PATH)
      && (method === 'GET' || method === 'HEAD')
    if (method !== 'POST' && !fetchedExport) {
      await next()
      return
    }
    if (method === 'POST' && pathname !== TIMELINE_EDIT_PATH && pathname !== OPEN_IN_APP_OPEN_PATH) {
      await next()
      return
    }
    const connection = readConnection(ctx)
    if (connection === undefined) {
      await next()
      return
    }
    const abort = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) abort.abort()
    }
    res.on('close', onClose)
    try {
      if (!admitOwner(connection, req, method, abort.signal)) {
        await next()
        return
      }
      if (abort.signal.aborted || res.destroyed || req.socket?.destroyed === true) return
      if (fetchedExport) {
        await handleSessionExport(req, res, url, mirrors, next)
        return
      }
      if (pathname === TIMELINE_EDIT_PATH) {
        await handleTimelineEdit(req, res, abort.signal, mirrors, service, next)
      } else {
        await handleOpenInApp(req, res, mirrors, next)
      }
    } finally {
      res.off('close', onClose)
    }
  }
}

/**
 * Handle one admitted `GET`/`HEAD /api/session.markdown?sessionId=<local id>`.
 *
 * The rc5 Session Markdown copy reads this machine's Session log. For a
 * materialised mirror that is a replayed copy, not the owning host's log, so
 * the request is refused and the user is pointed at the remote DSH web UI. A
 * local Session, a draft mirror (no remote Session yet) and an unknown id all
 * pass through to the stock route; no request body is read for GET/HEAD.
 */
async function handleSessionExport(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  mirrors: HttpGuardMirrors,
  next: () => Promise<void>,
): Promise<void> {
  const sessionId = url.searchParams.get('sessionId')
  if (sessionId === null || sessionId === '') {
    await next()
    return
  }
  const mirror = mirrors.mirrorFor(sessionId)
  if (mirror === undefined || mirror.remoteSessionId === '') {
    await next()
    return
  }
  const body = JSON.stringify({
    code: 'mirror/unsupported',
    message: `Session "${sessionId}" is a mirror of a Session on ${mirror.hostId}; its transcript log lives on the remote host, not here. Export or copy it from the remote DSH web UI instead.`,
    ui: { key: 'error.mirrorExportUnsupported', params: { host: mirror.hostId } },
  })
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (res.destroyed || res.writableEnded) return
  if (req.method === 'HEAD') {
    res.writeHead(403, headers)
    res.end()
    return
  }
  res.writeHead(403, headers)
  res.end(body)
}

/** Admit the request as the local owner; false means "fall through untouched". */
function admitOwner(
  connection: HttpGuardConnection,
  req: IncomingMessage,
  method: string,
  signal: AbortSignal,
): boolean {
  if (typeof connection.admit !== 'function') return false
  let admission: ReturnType<HttpGuardConnection['admit']>
  try {
    admission = connection.admit({
      headers: req.headers,
      method,
      url: req.url ?? '/',
      signal,
      socket: req.socket,
    })
  } catch {
    return false
  }
  if (admission === null || typeof admission !== 'object') return false
  if ('rejection' in admission) return false
  const peer = admission.peer
  if (peer?.principal?.kind !== 'owner') return false
  if (peer.signal?.aborted === true) return false
  return true
}

function readConnection(ctx: HttpGuardContext): HttpGuardConnection | undefined {
  let value: unknown
  try {
    value = ctx.get('connection')
  } catch {
    return undefined
  }
  if (value === undefined || value === null || typeof value !== 'object') return undefined
  return value as HttpGuardConnection
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function headerEssence(value: string | string[] | undefined): string {
  const text = Array.isArray(value) ? value[0] : value
  return (text ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

function respondJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  contentType = 'application/json',
): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function respondText(res: ServerResponse, status: number, body: string): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(body)
}

type BodyRead =
  | { readonly ok: true; readonly buffer: Buffer }
  | { readonly ok: false; readonly reason: 'too-large' | 'error' }

/**
 * Read the request body, capped at `maxBytes`.
 *
 * An oversize body is drained to its end before reporting `too-large`, so the
 * caller can answer with a readable status rather than a cut socket. A read
 * error reports `error`; the body is then incomplete and the caller answers a
 * 400-like status itself instead of replaying.
 */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<BodyRead> {
  const chunks: Buffer[] = []
  let total = 0
  let tooLarge = false
  try {
    for await (const chunk of req as AsyncIterable<unknown>) {
      const buffer = typeof chunk === 'string'
        ? Buffer.from(chunk)
        : Buffer.from(chunk as Uint8Array)
      total += buffer.byteLength
      if (total > maxBytes) tooLarge = true
      else if (!tooLarge) chunks.push(buffer)
    }
  } catch {
    return { ok: false, reason: 'error' }
  }
  if (tooLarge || total > maxBytes) return { ok: false, reason: 'too-large' }
  return { ok: true, buffer: Buffer.concat(chunks, total) }
}

/**
 * Make an already-read request body available to the next route handler.
 *
 * The stock rc5 `bridge` and `open-in-app` handler both consume the request
 * through `for await (const chunk of req)`. Overriding the instance's
 * `Symbol.asyncIterator` with a fresh readable over the buffered bytes makes
 * that iteration see the complete body again; Node's ended-stream `unshift`
 * cannot do that once `end` has fired.
 *
 * @param req - the request whose async iterator should be replaced.
 * @param body - the exact bytes that were read from it.
 */
export function replayRequestBody(req: IncomingMessage | AsyncIterable<unknown>, body: Uint8Array): void {
  const copy = Buffer.from(body)
  const replay = Readable.from(copy.byteLength === 0 ? [] : [copy])
  Object.defineProperty(req, Symbol.asyncIterator, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: () => replay[Symbol.asyncIterator](),
  })
}

/** Handle `POST /timeline/edit` for an admitted owner. */
async function handleTimelineEdit(
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal,
  mirrors: HttpGuardMirrors,
  service: HostTimelinePort,
  next: () => Promise<void>,
): Promise<void> {
  // A wrong media type is the stock Connection route's own 415: nothing has
  // been read yet, so let it answer.
  if (headerEssence(req.headers['content-type']) !== 'application/json') {
    await next()
    return
  }
  const body = await readBody(req, MAX_TIMELINE_BODY_BYTES)
  if (!body.ok) {
    if (body.reason === 'too-large') {
      if (!res.destroyed && !res.writableEnded) res.writeHead(413, { connection: 'close' })
      res.end()
      req.destroy()
      return
    }
    // The stock bridge has no readable JSON request left; answer as its parse failure does.
    respondText(res, 400, 'body is not JSON')
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.buffer.toString('utf8'))
  } catch {
    respondText(res, 400, 'body is not JSON')
    return
  }
  const envelope = readClientEnvelope(parsed)
  if (envelope === undefined) {
    // Same envelope rejection shape as Connection's `invalidEnvelopeResponse`.
    respondJson(res, 200, {
      type: 'server-response',
      rpcId: rawRpcId(parsed),
      result: {
        ok: false,
        error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: { issues: [] } },
      },
    })
    return
  }
  if (envelope.method !== 'edit') {
    // Same method mismatch shape as Connection's `rpcFetchHandler`.
    respondJson(res, 200, {
      type: 'server-response',
      rpcId: envelope.rpcId,
      result: {
        ok: false,
        error: {
          code: 'gateway/bad-request',
          message: `method ${JSON.stringify(envelope.method)} does not match endpoint "edit"`,
          details: { issues: [] },
        },
      },
    })
    return
  }
  const payload = envelope.payload
  if (!isRecord(payload) || typeof payload['sessionId'] !== 'string' || payload['sessionId'] === '') {
    // Not a shape the guard can route; the stock Timeline handler validates the
    // payload and answers its own `timeline/request-failed` envelope.
    replayRequestBody(req, body.buffer)
    await next()
    return
  }
  const outcome = await forwardTimelineEdit(payload, mirrors, service, signal)
  if (outcome.kind === 'not-mirror') {
    replayRequestBody(req, body.buffer)
    await next()
    return
  }
  const result = outcome.result
  if (result.ok) {
    respondJson(res, 200, {
      type: 'server-response',
      rpcId: envelope.rpcId,
      result: { ok: true, value: result.value },
    })
    return
  }
  // A business failure is still HTTP 200 with a `server-response` envelope and
  // the error object Connection's client requires (`code`, `message`, `details`).
  respondJson(res, 200, {
    type: 'server-response',
    rpcId: envelope.rpcId,
    result: {
      ok: false,
      error: {
        code: typeof result.error.code === 'string' && result.error.code !== ''
          ? result.error.code
          : 'timeline/request-failed',
        message: typeof result.error.message === 'string' && result.error.message !== ''
          ? result.error.message
          : 'Timeline request failed',
        details: isRecord(result.error.details) ? result.error.details : {},
      },
    },
  })
}

/** One decoded Connection client request, as far as this guard validates it. */
interface ClientEnvelope {
  readonly rpcId: string
  readonly method: string
  readonly payload: unknown
}

function rawRpcId(body: unknown): string {
  const value = isRecord(body) ? body['rpcId'] : undefined
  return typeof value === 'string' ? value : 'invalid-request'
}

function readClientEnvelope(body: unknown): ClientEnvelope | undefined {
  if (!isRecord(body)) return undefined
  if (body['type'] !== 'client-request') return undefined
  if (typeof body['rpcId'] !== 'string') return undefined
  if (typeof body['method'] !== 'string') return undefined
  return { rpcId: body['rpcId'], method: body['method'], payload: body['payload'] }
}

/** Handle `POST /open-in-app/open` for an admitted owner. */
async function handleOpenInApp(
  req: IncomingMessage,
  res: ServerResponse,
  mirrors: HttpGuardMirrors,
  next: () => Promise<void>,
): Promise<void> {
  // A wrong media type is the stock route's 415; it reads nothing before rejecting.
  if (headerEssence(req.headers['content-type']) !== 'application/json') {
    await next()
    return
  }
  const body = await readBody(req, MAX_OPEN_IN_APP_BODY_BYTES)
  if (!body.ok) {
    if (body.reason === 'too-large') {
      respondJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
      return
    }
    respondJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.buffer.toString('utf8'))
  } catch {
    parsed = undefined
  }
  const target = readOpenTarget(parsed)
  if (target === undefined) {
    // The stock route owns its 400 JSON body for malformed shapes.
    replayRequestBody(req, body.buffer)
    await next()
    return
  }
  const owner = mirroredPathOwner(mirrors, target.path)
  if (owner === undefined) {
    replayRequestBody(req, body.buffer)
    await next()
    return
  }
  respondJson(
    res,
    403,
    {
      code: 'forbidden',
      message: `"${target.path}" lives on ${owner} and cannot be opened with a local application on this machine; open it on the remote host instead (remote DSH web UI or a remote terminal).`,
      ui: { key: 'error.mirrorOpenInAppRemotePath', params: { host: owner } },
    },
    'application/json; charset=utf-8',
  )
}

function readOpenTarget(parsed: unknown): { readonly app: string; readonly path: string } | undefined {
  if (!isRecord(parsed)) return undefined
  const app = parsed['app']
  const path = parsed['path']
  if (typeof app !== 'string' || typeof path !== 'string') return undefined
  return { app, path }
}

/**
 * Host that owns a path handed to the open-in-app route, or undefined when the
 * path belongs to this machine.
 *
 * The rules are the ones `remote/namespaces.ts` applies to the desktop-files
 * service: an anchor path names its workspace outright; a remote absolute path
 * names a host through its claimants or its minted provenance; a path enclosed
 * by a mirrored workspace without a single claimant still refuses locally with
 * a generic phrase rather than guessing a host.
 *
 * @param mirrors - mirror registry for path attribution.
 * @param path - the directory a caller asked to open.
 * @returns an owning host id, the generic phrase for a claimed-but-ambiguous
 *   mirrored path, or undefined for a path that belongs here.
 */
export function mirroredPathOwner(mirrors: HttpGuardMirrors, path: string): string | undefined {
  const workspace = mirrors.remoteFileContext(path)
  if (workspace !== undefined) return workspace.hostId
  const outcome = attributeRemotePath(path, mirroredPathWorld(mirrors), { order: ['claims', 'provenance'] })
  if (outcome.kind === 'owned') return outcome.workspace.hostId
  if (outcome.kind === 'tie') return 'a mirrored host'
  return mirrors.ownsMirroredRemotePath(path) ? 'a mirrored host' : undefined
}



