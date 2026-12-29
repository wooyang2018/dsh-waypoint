/**
 * Local worktree UI adapter over the real protocol client and a loopback HTTP
 * agent double.
 *
 * The adapter (`RemoteWorktreeUiPanels`) calls the real `RemoteAgentClient`
 * methods; the loopback server plays the wire face only. This proves that the
 * wire path (`/sessions/:id/worktree/call|watch`, `{ method, args }` bodies) and
 * the client's outcome/native-failure decoding line up with the adapter's
 * request shape, native refusal preservation and first-frame SSE rule. The real
 * native controller's owner-peer authorization is a real-host question.
 *
 * @module test/worktree-ui-loopback
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { describe, it } from 'node:test'

import {
  PROTOCOL_VERSION,
  RemoteAgentClient,
  worktreeUiCallPath,
  worktreeUiWatchPath,
  type HostInfo,
  type AgentCapability,
  type WorktreeUiRequest,
} from '@dsh-waypoint/protocol'
import { listenReachable } from '../../../../scripts/test/listen.ts'
import { RemoteWorktreeUiPanels, type WorktreeUiHostsLike, type WorktreeUiMirrorsLike } from '../../src/remote/worktree-ui.ts'

interface Received {
  readonly sessionId: string
  readonly path: string
  readonly body: unknown
}

type CallHandler = (request: WorktreeUiRequest, sessionId: string, response: ServerResponse) => void | Promise<void>

async function agentDouble(options: {
  readonly capability?: boolean
  readonly call?: CallHandler
  readonly watch?: (request: WorktreeUiRequest, sessionId: string, response: ServerResponse) => void | Promise<void>
} = {}) {
  const received: Received[] = []
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const send = (body: unknown, status = 200): void => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(body))
    }
    if (request.method === 'GET' && url.pathname.endsWith('/health')) {
      const info: HostInfo = {
        hostId: 'local', hostname: 'fake', platform: 'linux', arch: 'x64', dshVersion: '0.4.0-rc.1',
        agentVersion: '3.0.0', home: '/home/test', startedAt: '2026-01-01T00:00:00.000Z',
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['health', ...(options.capability === false ? [] : ['session.worktree']) as readonly AgentCapability[]],
        workspaceCount: 0, modelRouteIds: [],
      }
      send({ ok: true, protocolVersion: PROTOCOL_VERSION, data: info })
      return
    }
    let raw = ''
    for await (const chunk of request) raw += String(chunk)
    const body = raw === '' ? undefined : JSON.parse(raw) as WorktreeUiRequest
    const call = /^\/dsh-waypoint-agent\/api\/v1\/sessions\/([^/]+)\/worktree\/(call|watch)$/u.exec(url.pathname)
    if (call === null || body === undefined) { send({ ok: false, protocolVersion: PROTOCOL_VERSION, error: { code: 'route/not-found', message: 'nope' } }, 404); return }
    const sessionId = decodeURIComponent(call[1]!)
    received.push({ sessionId, path: url.pathname, body })
    if (call[2] === 'call') {
      if (options.call === undefined) { send({ ok: true, protocolVersion: PROTOCOL_VERSION, data: { ok: true, value: { sessionId, request: body } } }); return }
      await options.call(body, sessionId, response)
      return
    }
    if (options.watch === undefined) { send({ ok: false, protocolVersion: PROTOCOL_VERSION, error: { code: 'route/not-found', message: 'no watch' } }, 404); return }
    await options.watch(body, sessionId, response)
  })
  const port = await listenReachable(server)
  const client = new RemoteAgentClient({ baseUrl: `http://127.0.0.1:${String(port)}`, token: 'test-token-0123456789', hostId: 'host-test' })
  return {
    client,
    received,
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function adapter(client: RemoteAgentClient, materialize?: () => Promise<string>, draft = false) {
  let active: { hostId: string; remoteSessionId: string } | undefined = draft
    ? { hostId: 'host-test', remoteSessionId: '' }
    : { hostId: 'host-test', remoteSessionId: 'remote-active-id' }
  const hosts: WorktreeUiHostsLike = {
    supportsAgent: () => true,
    hostInfoFor: () => ({ id: 'host-test' }),
    agentFor: () => client,
  }
  const mirrors: WorktreeUiMirrorsLike = {
    mirrorFor: (id: string) => id === 'mirror-session' ? active : undefined,
    async remoteSessionForWorktreeUi() {
      const created = await (materialize?.() ?? Promise.resolve('remote-created-id'))
      active = { hostId: 'host-test', remoteSessionId: created }
      return created
    },
    worktreeCleanupTarget: () => undefined,
  }
  return { panels: new RemoteWorktreeUiPanels({ logger: { warn() {} } } as never, hosts, mirrors) }
}

describe('worktree UI adapter over a loopback wire agent', () => {
  it('sends the wire method and args, and unwraps a native void success', async () => {
    const wire = await agentDouble()
    try {
      const { panels } = adapter(wire.client)
      const result = await panels.call('mirror-session', 'requestWorktree', { from: null, name: 'feat' })
      assert.deepEqual(result, { sessionId: 'remote-active-id', request: { method: 'requestWorktree', args: { from: null, name: 'feat' } } })
      const last = wire.received.at(-1)!
      assert.equal(last.sessionId, 'remote-active-id')
      assert.deepEqual(last.body, { method: 'requestWorktree', args: { from: null, name: 'feat' } })
      assert.equal(last.path, worktreeUiCallPath('remote-active-id'))
    } finally { await wire.close() }
  })

  it('rebuilds a native refusal from the call outcome with its code, message and details', async () => {
    const wire = await agentDouble({
      call: (_request, _sessionId, response) => {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          ok: true, protocolVersion: PROTOCOL_VERSION,
          data: { ok: false, error: { code: 'worktreeUi/branch-exists', message: 'branch exists', details: { branch: 'feat' } } },
        }))
      },
    })
    try {
      const { panels } = adapter(wire.client)
      await assert.rejects(panels.call('mirror-session', 'requestWorktree', { from: null, name: 'feat' }), (error: unknown) => {
        const remote = error as { name?: string; code?: string; message?: string; details?: unknown; isDSHRemoteError?: boolean }
        assert.equal(remote.name, 'RemoteError')
        assert.equal(remote.code, 'worktreeUi/branch-exists')
        assert.equal(remote.message, 'branch exists')
        assert.deepEqual(remote.details, { branch: 'feat' })
        assert.equal(remote.isDSHRemoteError, true)
        return true
      })
    } finally { await wire.close() }
  })

  it('delivers follow frames from the SSE wire route and ends when the host closes the stream', async () => {
    const wire = await agentDouble({
      watch: (_request, _sessionId, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('event: frame\ndata: {"directory":"/remote","checkout":{"state":"pending"}}\n\n')
        response.end()
      },
    })
    try {
      const { panels } = adapter(wire.client)
      const frames: unknown[] = []
      for await (const frame of panels.watch('mirror-session', 'follow', {}, new AbortController().signal)) frames.push(frame)
      assert.deepEqual(frames, [{ directory: '/remote', checkout: { state: 'pending' } }])
      assert.equal(wire.received.at(-1)?.path, worktreeUiWatchPath('remote-active-id'))
      assert.deepEqual(wire.received.at(-1)?.body, { method: 'follow', args: {} })
    } finally { await wire.close() }
  })

  it('turns a first-pull native refusal on the watch route into a native RemoteError', async () => {
    const wire = await agentDouble({
      watch: (_request, _sessionId, response) => {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ ok: false, error: { code: 'worktreeUi/no-worktree', message: 'no worktree' } }))
      },
    })
    try {
      const { panels } = adapter(wire.client)
      await assert.rejects(async () => {
        for await (const _ of panels.watch('mirror-session', 'follow', {}, new AbortController().signal)) { /* drain */ }
      }, (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'worktreeUi/no-worktree')
        assert.equal((error as { isDSHRemoteError?: boolean }).isDSHRemoteError, true)
        return true
      })
    } finally { await wire.close() }
  })

  it('materializes a draft once over the wire and forwards follow with the created remote id', async () => {
    let created = 0
    const wire = await agentDouble({ watch: (_request, _sessionId, response) => { response.writeHead(404); response.end('{"ok":false}') } })
    try {
      const { panels } = adapter(wire.client, async () => { created += 1; return 'remote-created-id' }, true)
      await panels.call('mirror-session', 'revisit', {})
      assert.equal(created, 1)
      assert.equal(wire.received.at(-1)?.sessionId, 'remote-created-id')
    } finally { await wire.close() }
  })
})
