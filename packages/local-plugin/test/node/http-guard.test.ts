/**
 * The HTTP guard in front of rc5's `/timeline/edit` RPC channel and
 * `/open-in-app/open` launcher, driven through a real `node:http` server.
 *
 * The stock routes below read the request with `for await`, like rc5's
 * `bridge()` and `open-in-app` handler do, so a replay that only works for a
 * synthetic mock fails here. Each case is one of: forward a mirrored Timeline
 * edit to the owning host, refuse it locally (draft / remote failure), or leave
 * the stock route as the authority (non-mirror, non-owner, untrusted, other
 * route).
 *
 * @module dsh-waypoint/test/node/http-guard
 */
import type { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { after, describe, it } from 'node:test'

import {
  createHttpGuard,
  ENTRY_HTTP_POLICY,
  installHttpGuard,
  mirroredPathOwner,
  OPEN_IN_APP_OPEN_PATH,
  replayRequestBody,
  TIMELINE_EDIT_PATH,
  type HttpGuardContext,
  type HttpGuardMirrors,
} from '../../src/remote/http-guard.ts'
import type { RemoteTimelineEditResult } from '@dsh-waypoint/protocol'
import type { HostTimelinePort } from '../../src/remote/timeline-bridge.ts'

const HOST_ID = 'host-1'
const LOCAL_SESSION_ID = 'session-local-mirror'
const REMOTE_SESSION_ID = 'session-remote-real'
const DRAFT_SESSION_ID = 'session-local-draft'
const REMOTE_ROOT = '/srv/project'
const ANCHOR = '/tmp/waypoint-anchors/abc'

/** Every server the suite opens is closed here. */
const servers: Server[] = []
after(async () => {
  await Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
})

/** Recorded calls to a connected fake agent. */
interface TimelineCall {
  readonly hostId: string
  readonly payload: unknown
}

function makeAgent(): { calls: TimelineCall[]; timelineEdit(payload: unknown, signal?: AbortSignal): Promise<RemoteTimelineEditResult> } {
  const calls: TimelineCall[] = []
  const timelineEdit = async (payload: unknown, _signal?: AbortSignal): Promise<RemoteTimelineEditResult> => {
    calls.push({ hostId: HOST_ID, payload })
    return { ok: true as const, value: { action: 'priority' } }
  }
  return { calls, timelineEdit }
}

/** A registry double whose `mirrorFor` is the single source of mirror identity. */
function makeMirrors(options: {
  readonly mirror?: boolean
  readonly draft?: boolean
  readonly capability?: boolean
} = {}): HttpGuardMirrors {
  return {
    mirrorFor(sessionId: string) {
      if (options.mirror === false) return undefined
      if (sessionId === LOCAL_SESSION_ID) {
        return { hostId: HOST_ID, remoteSessionId: options.draft === true ? '' : REMOTE_SESSION_ID }
      }
      if (sessionId === DRAFT_SESSION_ID && options.draft === true) {
        return { hostId: HOST_ID, remoteSessionId: '' }
      }
      return undefined
    },
    remoteFileContext(path: string) {
      if (path === ANCHOR || path.startsWith(`${ANCHOR}/`)) {
        return { hostId: HOST_ID, remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    },
    remoteContextForRemotePath(path: string, hostId: string) {
      if (hostId === HOST_ID && (path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`))) {
        return { hostId: HOST_ID, remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    },
    remotePathClaimants(path: string) {
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`) ? [HOST_ID] : []
    },
    ownsMirroredRemotePath(path: string) {
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`) || path === '/srv/shared'
    },
    mintedContextForPath(path: string) {
      return path === '/tmp/remote-minted' ? { hostId: HOST_ID, remoteRoot: '/tmp', anchor: ANCHOR } : undefined
    },
  }
}

/** A registry double whose connected agent is the fake above. */
function makeHosts(agent: ReturnType<typeof makeAgent>, options: { readonly capability?: boolean } = {}) {
  let agentRequests = 0
  const hosts: HostTimelinePort = {
    agentFor(hostId: string) {
      assert.equal(hostId, HOST_ID)
      agentRequests += 1
      return { timelineEdit: agent.timelineEdit }
    },
    supportsAgent(_hostId, capability) {
      assert.equal(capability, 'session.timeline')
      return options.capability ?? true
    },
  }
  return { hosts, agentRequests: () => agentRequests }
}

/** What the stock route below read and answered. */
interface StockCall {
  readonly path: string
  readonly body: string
}

interface HarnessOptions {
  readonly peer?: { readonly principal: { readonly kind: string }; readonly signal?: AbortSignal } | { readonly rejection: 401 | 403 | 503 }
  readonly mirrors?: HttpGuardMirrors
  readonly agent?: ReturnType<typeof makeAgent>
  readonly capability?: boolean
  /** Make the Connection admit call throw as an unavailable authentication injection does. */
  readonly admitThrows?: boolean
}

interface WebListener {
  (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>): Promise<void>
}

interface ServerHarness {
  readonly url: string
  readonly stock: StockCall[]
  readonly agent: ReturnType<typeof makeAgent>
  readonly agentRequests: () => number
}

/**
 * One real HTTP server serving the two stock routes under the guard.
 *
 * Stock `/timeline/edit` answers `{type:'server-response', rpcId, result:{ok:true, value:{action:'stock'}}}`
 * after reading its body with `for await`; stock `/open-in-app/open` echoes the
 * parsed body it read the same way, so the case can prove the replay was whole.
 */
async function serve(options: HarnessOptions = {}): Promise<ServerHarness> {
  const stock: StockCall[] = []
  const agent = options.agent ?? makeAgent()
  const { hosts, agentRequests } = makeHosts(agent, options.capability === undefined ? {} : { capability: options.capability })
  const mirrors = options.mirrors ?? makeMirrors()
  const peer = options.peer ?? { principal: { kind: 'owner' } }
  const admitted: IncomingMessage['headers'][] = []
  const ctx: HttpGuardContext = {
    get(name: string) {
      if (name !== 'connection') return undefined
      return {
        admit(request: { readonly headers: IncomingMessage['headers'] }) {
          admitted.push(request.headers)
          if (options.admitThrows === true) throw new Error('cannot get property connection.authentication without inject')
          return 'rejection' in peer ? peer : { peer }
        },
      }
    },
    on() {
      return () => undefined
    },
  }
  const guard = createHttpGuard(ctx, mirrors, hosts)

  const readAll = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = []
    for await (const chunk of req as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  }

  const stockHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const target = new URL(req.url ?? '/', 'http://dsh.internal')
    const pathname = target.pathname
    if ((pathname === '/api/session.markdown' || pathname === '/api/session.export')
      && (req.method === 'GET' || req.method === 'HEAD')) {
      stock.push({ path: pathname, body: target.searchParams.get('sessionId') ?? '' })
      const headers = { 'content-type': pathname === '/api/session.export' ? 'application/zip' : 'text/markdown; charset=utf-8' }
      if (req.method === 'HEAD') {
        res.writeHead(200, headers)
        res.end()
        return
      }
      res.writeHead(200, headers)
      res.end(pathname === '/api/session.export' ? 'PK-local-zip' : '# Session transcript\n')
      return
    }
    if (req.method !== 'POST') {
      await readAll(req)
      stock.push({ path: pathname, body: '' })
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('method not allowed')
      return
    }
    if (pathname === TIMELINE_EDIT_PATH) {
      const text = await readAll(req)
      stock.push({ path: pathname, body: text })
      const parsed = JSON.parse(text) as { rpcId?: string; payload?: unknown }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId: parsed.rpcId ?? 'missing',
        result: { ok: true, value: { action: 'stock', sessionId: (parsed.payload as { sessionId?: string } | undefined)?.sessionId } },
      }))
      return
    }
    if (pathname === OPEN_IN_APP_OPEN_PATH) {
      const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        res.writeHead(415, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'unsupported-media-type', message: 'content-type must be application/json' }))
        return
      }
      const text = await readAll(req)
      stock.push({ path: pathname, body: text })
      let parsed: { app?: unknown; path?: unknown } | null = null
      try {
        parsed = JSON.parse(text) as { app?: unknown; path?: unknown }
      } catch {
        parsed = null
      }
      if (parsed === null || typeof parsed.path !== 'string' || typeof parsed.app !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'bad-request', message: 'request body must be JSON with string "app" and "path"' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, stock: true, app: parsed.app, path: parsed.path }))
      return
    }
    await readAll(req)
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  }

  const server = createServer((req, res) => {
    const next = async (): Promise<void> => { await stockHandler(req, res) }
    void guard(req, res, next).catch((error: unknown) => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(error))
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${String(port)}`, stock, agent, agentRequests }
}

/** One `/timeline/edit` client request body. */
function timelineBody(options: {
  readonly sessionId?: string
  readonly rpcId?: string
  readonly method?: string
  readonly payload?: unknown
} = {}): string {
  return JSON.stringify({
    type: 'client-request',
    rpcId: options.rpcId ?? 'rpc-1',
    method: options.method ?? 'edit',
    payload: options.payload ?? {
      action: 'priority',
      sessionId: options.sessionId ?? LOCAL_SESSION_ID,
      tree: 'tree-1',
      task: 'task-1',
      priority: 'P0',
    },
  })
}

async function post(url: string, body: string, contentType: string | null = 'application/json'): Promise<{ status: number; text: string; json: () => Record<string, unknown> }> {
  const headers: Record<string, string> = {}
  if (contentType !== null) headers['content-type'] = contentType
  const response = await fetch(url, { method: 'POST', headers, body })
  const text = await response.text()
  return { status: response.status, text, json: () => JSON.parse(text) as Record<string, unknown> }
}

describe('entry policy table', () => {
  it('names both owned routes, method, audience and disposition', () => {
    assert.deepEqual(ENTRY_HTTP_POLICY.map(entry => ({ method: entry.method, path: entry.path, audience: entry.audience, disposition: entry.disposition })), [
      { method: 'POST', path: '/timeline/edit', audience: 'owner', disposition: 'forward' },
      { method: 'POST', path: '/open-in-app/open', audience: 'owner', disposition: 'mirror-refuse' },
      { method: 'GET/HEAD', path: '/api/session.export', audience: 'owner', disposition: 'mirror-refuse' },
    { method: 'GET/HEAD', path: '/api/session.markdown', audience: 'owner', disposition: 'mirror-refuse' },
    ])
  })
})

describe('POST /timeline/edit', () => {
  it('forwards a materialised mirror edit to the remote Session id and answers in the RPC envelope', async () => {
    const server = await serve()
    const result = await post(`${server.url}/timeline/edit`, timelineBody())
    assert.equal(result.status, 200)
    assert.match(result.text, /"type":"server-response"/u)
    assert.deepEqual(result.json(), {
      type: 'server-response',
      rpcId: 'rpc-1',
      result: { ok: true, value: { action: 'priority' } },
    })
    assert.equal(server.stock.length, 0, 'the local Timeline route did not run')
    assert.equal(server.agent.calls.length, 1)
    const sent = server.agent.calls[0]?.payload as Record<string, unknown>
    assert.equal(sent['sessionId'], REMOTE_SESSION_ID, 'the remote Session id replaces the local one')
    assert.equal(sent['action'], 'priority')
    assert.equal(sent['tree'], 'tree-1')
    assert.equal(sent['task'], 'task-1')
    assert.equal(sent['priority'], 'P0')
  })

  it('forwards every action field verbatim and replaces only sessionId', async () => {
    const server = await serve()
    const payload = {
      action: 'annotate',
      sessionId: LOCAL_SESSION_ID,
      target: { kind: 'tree', tree: 'tree-9' },
      id: 'note-1',
      text: 'please pause this branch',
      futureField: { nested: [1, 2, 3] },
    }
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ payload, rpcId: 'rpc-annotate' }))
    assert.equal(result.status, 200)
    assert.deepEqual(result.json()['result'], { ok: true, value: { action: 'priority' } })
    assert.deepEqual(server.agent.calls[0]?.payload, { ...payload, sessionId: REMOTE_SESSION_ID })
    assert.equal(server.stock.length, 0)
  })

  it('passes a remote timeline/unavailable failure back as HTTP 200 with the same error object', async () => {
    const agent: ReturnType<typeof makeAgent> = {
      calls: [] as TimelineCall[],
      timelineEdit: async (payload: unknown, _signal?: AbortSignal) => {
        agent.calls.push({ hostId: HOST_ID, payload })
        return {
          ok: false as const,
          error: { code: 'timeline/unavailable', message: 'Timeline is not enabled on the remote host', details: { reason: 'no-service' } },
        }
      },
    }
    const server = await serve({ agent })
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ rpcId: 'rpc-unavailable' }))
    assert.equal(result.status, 200)
    assert.deepEqual(result.json(), {
      type: 'server-response',
      rpcId: 'rpc-unavailable',
      result: {
        ok: false,
        error: { code: 'timeline/unavailable', message: 'Timeline is not enabled on the remote host', details: { reason: 'no-service' } },
      },
    })
    assert.equal(server.stock.length, 0, 'a remote refusal never falls back to the local writer')
  })

  it('keeps timeline/request-failed from the remote storage with its message', async () => {
    const agent: ReturnType<typeof makeAgent> = {
      calls: [] as TimelineCall[],
      timelineEdit: async () => ({
        ok: false as const,
        error: { code: 'timeline/request-failed', message: 'Unknown available Timeline task', details: {} },
      }),
    }
    const server = await serve({ agent })
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ rpcId: 'rpc-failed' }))
    assert.equal(result.status, 200)
    assert.deepEqual(result.json()['result'], {
      ok: false,
      error: { code: 'timeline/request-failed', message: 'Unknown available Timeline task', details: {} },
    })
    assert.equal(server.stock.length, 0)
  })

  it('turns a thrown transport error into a named HTTP 200 failure instead of an HTTP 500', async () => {
    const agent: ReturnType<typeof makeAgent> = {
      calls: [] as TimelineCall[],
      timelineEdit: async () => { throw Object.assign(new Error('host host-1 is not connected'), { code: 'host/not-connected' }) },
    }
    const server = await serve({ agent })
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ rpcId: 'rpc-thrown' }))
    assert.equal(result.status, 200)
    assert.deepEqual(result.json()['result'], {
      ok: false,
      error: { code: 'host/not-connected', message: 'host host-1 is not connected', details: {} },
    })
    assert.equal(server.stock.length, 0)
  })

  it('refuses a draft mirror by name without creating a remote Session or writing locally', async () => {
    const server = await serve({ mirrors: makeMirrors({ draft: true }) })
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ sessionId: DRAFT_SESSION_ID, rpcId: 'rpc-draft' }))
    assert.equal(result.status, 200)
    const envelope = result.json()
    assert.equal(envelope['type'], 'server-response')
    assert.equal(envelope['rpcId'], 'rpc-draft')
    const failure = envelope['result'] as { ok: boolean; error: { code: string; message: string; details: Record<string, unknown> } }
    assert.equal(failure.ok, false)
    assert.equal(failure.error.code, 'timeline/request-failed')
    assert.match(failure.error.message, /draft|Open the conversation/u)
    assert.equal(failure.error.details['reason'], 'draft')
    assert.equal(server.agentRequests(), 0, 'no remote agent call was made for a draft')
    assert.equal(server.stock.length, 0, 'the local Timeline writer did not run')
  })

  it('reports an outdated remote agent as timeline/unavailable without calling the route', async () => {
    const server = await serve({ capability: false })
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ rpcId: 'rpc-old' }))
    assert.equal(result.status, 200)
    const envelope = result.json()
    const failure = envelope['result'] as { ok: boolean; error: { code: string; message: string; details: Record<string, unknown> } }
    assert.equal(failure.ok, false)
    assert.equal(failure.error.code, 'timeline/unavailable')
    assert.equal(failure.error.details['reason'], 'capability')
    assert.equal(server.agentRequests(), 0)
    assert.equal(server.stock.length, 0)
  })

  it('answers a method mismatch in the Connection bad-request envelope without forwarding', async () => {
    const server = await serve()
    const result = await post(`${server.url}/timeline/edit`, timelineBody({ method: 'locale', rpcId: 'rpc-method' }))
    assert.equal(result.status, 200)
    assert.deepEqual(result.json(), {
      type: 'server-response',
      rpcId: 'rpc-method',
      result: {
        ok: false,
        error: {
          code: 'gateway/bad-request',
          message: 'method "locale" does not match endpoint "edit"',
          details: { issues: [] },
        },
      },
    })
    assert.equal(server.agent.calls.length, 0)
    assert.equal(server.stock.length, 0)
  })

  it('answers an invalid envelope like Connection does, keeping a string rpcId when present', async () => {
    const server = await serve()
    const result = await post(`${server.url}/timeline/edit`, JSON.stringify({ type: 'something-else', rpcId: 'rpc-bad', method: 'edit', payload: {} }))
    assert.equal(result.status, 200)
    assert.deepEqual(result.json(), {
      type: 'server-response',
      rpcId: 'rpc-bad',
      result: {
        ok: false,
        error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: { issues: [] } },
      },
    })
    assert.equal(server.agent.calls.length, 0)
    assert.equal(server.stock.length, 0)
  })

  it('answers non-JSON like the stock bridge and leaves other endpoints and methods to the route', async () => {
    const server = await serve()
    const notJson = await post(`${server.url}/timeline/edit`, 'not-json-at-all')
    assert.equal(notJson.status, 400)
    assert.equal(notJson.text, 'body is not JSON')
    assert.equal(server.stock.length, 0)

    const locale = await post(`${server.url}/timeline/locale`, JSON.stringify('zh-CN'))
    assert.equal(locale.status, 404, 'a non-owned endpoint is not intercepted')
    assert.equal(server.stock.length, 0)

    const wrongMethod = await fetch(`${server.url}/timeline/edit`, { method: 'GET' })
    assert.equal(wrongMethod.status, 405, 'GET is not intercepted and reaches the stock router')
    await wrongMethod.text()
  })

  it('falls through for a local (non-mirror) Session and replays the complete body to the stock route', async () => {
    const server = await serve({ mirrors: makeMirrors({ mirror: false }) })
    const body = timelineBody({ sessionId: 'session-local-only', rpcId: 'rpc-local' })
    // Split the body across writes so the replay has to produce every byte, not just the first chunk.
    const result = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(`${server.url}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      })
      request.on('error', reject)
      const middle = Math.floor(body.length / 2)
      request.write(body.slice(0, middle))
      setTimeout(() => { request.end(body.slice(middle)) }, 5)
    })
    assert.deepEqual(JSON.parse(result), {
      type: 'server-response',
      rpcId: 'rpc-local',
      result: { ok: true, value: { action: 'stock', sessionId: 'session-local-only' } },
    })
    assert.equal(server.agent.calls.length, 0)
    assert.equal(server.stock.length, 1)
    assert.equal(server.stock[0]?.body, body, 'the stock handler read the full original body')
  })

  it('answers malformed payloads (no sessionId) with a named RPC failure and never touches the stock route', async () => {
    const server = await serve()
    const body = timelineBody({ payload: { action: 'priority', sessionId: 123 } })
    const result = await post(`${server.url}/timeline/edit`, body)
    assert.equal(result.status, 200)
    const envelope = result.json()
    const failure = envelope['result'] as { ok: boolean; error: { code: string; message: string } }
    assert.equal(failure.ok, false)
    assert.equal(failure.error.code, 'gateway/bad-request')
    assert.match(failure.error.message, /sessionId/u)
    assert.equal(server.stock.length, 0)
    assert.equal(server.agent.calls.length, 0)
  })

  it('answers a non-owner or rejected request with its authentication status and never runs the stock route', async () => {
    for (const [peer, status] of [
      [{ principal: { kind: 'guest' } }, 403],
      [{ rejection: 403 as const }, 403],
      [{ rejection: 401 as const }, 401],
    ] as const) {
      const server = await serve({ peer })
      const body = timelineBody()
      const result = await post(`${server.url}/timeline/edit`, body)
      assert.equal(result.status, status)
      assert.equal(server.stock.length, 0, 'the stock Timeline writer did not run')
      assert.equal(server.agent.calls.length, 0)
    }
  })

  it('answers 503 when authentication injection is unavailable and never hands the guarded route to the stock handler', async () => {
    const stock: StockCall[] = []
    const agent = makeAgent()
    const { hosts } = makeHosts(agent)
    const ctx: HttpGuardContext = { get: () => undefined, on: () => () => undefined }
    const guard = createHttpGuard(ctx, makeMirrors(), hosts)
    const server = createServer((req, res) => {
      void guard(req, res, async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk))
        const text = Buffer.concat(chunks).toString('utf8')
        stock.push({ path: '/timeline/edit', body: text })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ stock: true, rpcId: JSON.parse(text).rpcId }))
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const result = await post(`http://127.0.0.1:${String(port)}/timeline/edit`, timelineBody())
      assert.equal(result.status, 503)
      assert.equal(result.json()['code'], 'service-unavailable')
      assert.equal(stock.length, 0)
      assert.equal(agent.calls.length, 0)
    } finally {
      await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
      servers.splice(servers.indexOf(server), 1)
    }
  })

  it('answers 503 when Connection.admit throws as on a scope missing connection.authentication', async () => {
    const server = await serve({ admitThrows: true })
    const result = await post(`${server.url}/timeline/edit`, timelineBody())
    assert.equal(result.status, 503)
    assert.equal(result.json()['code'], 'service-unavailable')
    assert.equal(server.stock.length, 0)
    assert.equal(server.agent.calls.length, 0)
  })
})

describe('POST /open-in-app/open', () => {
  it('refuses an anchor path below a mirrored workspace with a remote-host message and no launch', async () => {
    const server = await serve()
    const result = await post(`${server.url}/open-in-app/open`, JSON.stringify({ app: 'vscode', path: `${ANCHOR}/src` }))
    assert.equal(result.status, 403)
    const body = result.json()
    assert.equal(body['code'], 'forbidden')
    assert.match(String(body['message']), /lives on host-1/u)
    assert.match(String(body['message']), /remote/u)
    assert.deepEqual(body['ui'], { key: 'error.mirrorOpenInAppRemotePath', params: { host: HOST_ID } })
    assert.equal(server.stock.length, 0, 'the stock launcher did not run')
  })

  it('refuses a claimed remote absolute path and a minted remote path', async () => {
    for (const path of [REMOTE_ROOT, `${REMOTE_ROOT}/src`, '/tmp/remote-minted', '/srv/shared']) {
      const server = await serve()
      const result = await post(`${server.url}/open-in-app/open`, JSON.stringify({ app: 'code', path }))
      assert.equal(result.status, 403, `${path} was refused`)
      const body = result.json()
      assert.equal(body['code'], 'forbidden')
      assert.match(String(body['message']), /remote/u)
      assert.equal(server.stock.length, 0, 'no stock launch for a mirrored path')
    }
  })

  it('falls through for a local path and replays the complete body to the stock launcher', async () => {
    const server = await serve()
    const payload = { app: 'vscode', path: 'C:\\Users\\dev\\project' }
    const body = JSON.stringify(payload)
    const result = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(`${server.url}/open-in-app/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }, response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      })
      request.on('error', reject)
      // Chunked encoding without content-length, split across writes.
      const middle = Math.floor(body.length / 2)
      request.write(body.slice(0, middle))
      setTimeout(() => { request.end(body.slice(middle)) }, 5)
    })
    assert.deepEqual(JSON.parse(result), { ok: true, stock: true, app: 'vscode', path: 'C:\\Users\\dev\\project' })
    assert.equal(server.stock.length, 1)
    assert.equal(server.stock[0]?.body, body, 'the stock route read the entire original JSON body')
  })

  it('replayRequestBody makes an already-consumed stream yield the exact bytes to a downstream for-await', async () => {
    const body = Buffer.from('{"app":"vscode","path":"/local/only"}')
    // An already-ended readable is what the guard holds after readBody(); it
    // yields nothing more natively, so the override is what brings the bytes back.
    const synthetic: AsyncIterable<unknown> = Readable.from([])
    replayRequestBody(synthetic, body)
    const chunks: Buffer[] = []
    for await (const chunk of synthetic) chunks.push(Buffer.from(chunk as Uint8Array))
    assert.equal(Buffer.concat(chunks).toString('utf8'), body.toString('utf8'))
  })

  it('answers malformed JSON with its own 400 and never hands it to the stock launcher', async () => {
    const server = await serve()
    const result = await post(`${server.url}/open-in-app/open`, '{not json')
    assert.equal(result.status, 400)
    assert.equal(result.json()['code'], 'bad-request')
    assert.equal(server.stock.length, 0)
  })

  it('answers a non-owner request with 403 and never hands it to the stock launcher', async () => {
    const server = await serve({ peer: { principal: { kind: 'guest' } } })
    const body = JSON.stringify({ app: 'vscode', path: `${ANCHOR}/src` })
    const result = await post(`${server.url}/open-in-app/open`, body)
    assert.equal(result.status, 403)
    assert.equal(server.stock.length, 0)
  })

  it('lets the stock route enforce its own media type (415) without the guard reading anything', async () => {
    const server = await serve()
    const result = await post(`${server.url}/open-in-app/open`, JSON.stringify({ app: 'vscode', path: ANCHOR }), 'text/plain')
    assert.equal(result.status, 415)
    assert.equal(server.stock.length, 0)
  })
})

describe('GET/HEAD /api/session.markdown (Copy as Markdown)', () => {
  it('refuses a materialised mirror with a remote-host message and never reads the local log', async () => {
    for (const method of ['GET', 'HEAD'] as const) {
      const server = await serve()
      const response = await fetch(`${server.url}/api/session.markdown?sessionId=${encodeURIComponent(LOCAL_SESSION_ID)}`, { method })
      assert.equal(response.status, 403, `${method} is refused`)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      if (method === 'HEAD') {
        assert.equal(await response.text(), '')
      } else {
        const body = await response.json() as { code: string; message: string; ui: { key: string; params: { host: string } } }
        assert.equal(body.code, 'mirror/unsupported')
        assert.match(body.message, /host-1/u)
        assert.match(body.message, /remote DSH web UI/u)
        assert.deepEqual(body.ui, { key: 'error.mirrorExportUnsupported', params: { host: HOST_ID } })
      }
      assert.equal(server.stock.length, 0, 'the local Markdown route did not run for a mirror')
      assert.equal(server.agent.calls.length, 0)
    }
  })

  it('lets a local Session and a draft mirror reach the local Markdown route while missing sessionId is a 400', async () => {
    for (const id of ['session-local-only', DRAFT_SESSION_ID]) {
      const server = await serve({ mirrors: makeMirrors({ draft: true }) })
      const response = await fetch(`${server.url}/api/session.markdown?sessionId=${encodeURIComponent(id)}`)
      assert.equal(response.status, 200, `${id} is not refused`)
      assert.equal(await response.text(), '# Session transcript\n')
      assert.deepEqual(server.stock, [{ path: '/api/session.markdown', body: id }])
    }
    const noId = await serve()
    const response = await fetch(`${noId.url}/api/session.markdown`)
    assert.equal(response.status, 400)
    assert.equal((await response.json() as { code: string }).code, 'bad-request')
    assert.equal(noId.stock.length, 0)

    const unknown = await serve({ mirrors: makeMirrors({ mirror: false }) })
    const other = await fetch(`${unknown.url}/api/session.markdown?sessionId=session-local-mirror`)
    assert.equal(other.status, 200, 'no mirror registry answer means fall through')
    await other.text()
  })

  it('answers a rejected request with 401 and never runs the stock Markdown route', async () => {
    const server = await serve({ peer: { rejection: 401 } })
    const response = await fetch(`${server.url}/api/session.markdown?sessionId=${encodeURIComponent(LOCAL_SESSION_ID)}`)
    assert.equal(response.status, 401)
    await response.text()
    assert.equal(server.stock.length, 0)
  })

  it('leaves POST on the Markdown path to the stock router', async () => {
    const server = await serve()
    const postMarkdown = await fetch(`${server.url}/api/session.markdown?sessionId=${encodeURIComponent(LOCAL_SESSION_ID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(postMarkdown.status, 404, 'POST on the Markdown path is not intercepted; the stock router answers it')
    await postMarkdown.text()
    assert.deepEqual(server.stock, [], 'the POST was not pushed to the stock GET handler')
  })
})

describe('GET/HEAD /api/session.export (Session-log ZIP)', () => {
  it('refuses a materialised mirror with a remote-host message and never reads the local log', async () => {
    for (const method of ['GET', 'HEAD']) {
      const server = await serve()
      const response = await fetch(`${server.url}/api/session.export?sessionId=${encodeURIComponent(LOCAL_SESSION_ID)}`, { method })
      assert.equal(response.status, 403, `${method} is refused`)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      if (method === 'HEAD') {
        assert.equal(await response.text(), '')
      } else {
        const body = await response.json() as { code: string; message: string; ui: { key: string; params: { host: string } } }
        assert.equal(body.code, 'mirror/unsupported')
        assert.match(body.message, /host-1/u)
        assert.match(body.message, /remote DSH web UI/u)
        assert.deepEqual(body.ui, { key: 'error.mirrorExportUnsupported', params: { host: HOST_ID } })
      }
      assert.equal(server.stock.length, 0, 'the local export route did not run for a mirror')
      assert.equal(server.agent.calls.length, 0)
    }
  })

  it('lets a local Session and a draft mirror reach the local export route while missing sessionId is a 400', async () => {
    for (const id of ['session-local-only', DRAFT_SESSION_ID]) {
      const server = await serve({ mirrors: makeMirrors({ draft: true }) })
      const response = await fetch(`${server.url}/api/session.export?sessionId=${encodeURIComponent(id)}`)
      assert.equal(response.status, 200, `${id} is not refused`)
      assert.equal(await response.text(), 'PK-local-zip')
      assert.deepEqual(server.stock, [{ path: '/api/session.export', body: id }])
    }
    const noId = await serve()
    const response = await fetch(`${noId.url}/api/session.export`)
    assert.equal(response.status, 400)
    assert.equal((await response.json() as { code: string }).code, 'bad-request')
    assert.equal(noId.stock.length, 0)

    const unknown = await serve({ mirrors: makeMirrors({ mirror: false }) })
    const other = await fetch(`${unknown.url}/api/session.export?sessionId=session-local-mirror`)
    assert.equal(other.status, 200, 'no mirror registry answer means fall through')
    await other.text()
  })

  it('answers a rejected request with 401 and never runs the stock export route', async () => {
    const server = await serve({ peer: { rejection: 401 } })
    const response = await fetch(`${server.url}/api/session.export?sessionId=${encodeURIComponent(LOCAL_SESSION_ID)}`)
    assert.equal(response.status, 401)
    await response.text()
    assert.equal(server.stock.length, 0)
  })

  it('leaves POST to the stock router', async () => {
    const server = await serve()
    const postExport = await fetch(`${server.url}/api/session.export?sessionId=${encodeURIComponent(LOCAL_SESSION_ID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(postExport.status, 404, 'POST on the export path is not intercepted; the stock router answers it')
    await postExport.text()
    assert.deepEqual(server.stock, [], 'the POST was not pushed to the stock GET handler')
  })
})

describe('installHttpGuard', () => {
  it('registers on webserver/request and its restorer removes that exact listener', () => {
    const registered: Array<{ name: string; listener: WebListener }> = []
    let removed = 0
    const ctx: HttpGuardContext = {
      get: () => undefined,
      on(name: string, listener: WebListener) {
        registered.push({ name, listener })
        return () => { removed += 1 }
      },
    }
    const agent = makeAgent()
    const restore = installHttpGuard(ctx as unknown as Context, makeMirrors(), makeHosts(agent).hosts)
    assert.equal(registered.length, 1)
    assert.equal(registered[0]?.name, 'webserver/request')
    restore()
    restore()
    assert.equal(removed, 1, 'restoring twice only removes the one listener')
  })
})

describe('path ownership', () => {
  it('attributes anchors, claimants, minted paths, enclosure and ties without guessing a host', () => {
    const mirrors = makeMirrors()
    assert.equal(mirroredPathOwner(mirrors, `${ANCHOR}/src`), HOST_ID)
    assert.equal(mirroredPathOwner(mirrors, REMOTE_ROOT), HOST_ID)
    assert.equal(mirroredPathOwner(mirrors, '/tmp/remote-minted'), HOST_ID)
    assert.equal(mirroredPathOwner(mirrors, '/srv/shared'), 'a mirrored host', 'enclosed without a claimant stays generic')
    assert.equal(mirroredPathOwner(mirrors, '/home/user/local'), undefined)
    assert.equal(mirroredPathOwner(mirrors, 'relative/path'), undefined)

    const tied: HttpGuardMirrors = {
      ...mirrors,
      remotePathClaimants: () => ['host-1', 'host-2'],
    }
    assert.equal(mirroredPathOwner(tied, REMOTE_ROOT), 'a mirrored host')
  })
})

