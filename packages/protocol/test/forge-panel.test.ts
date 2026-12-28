/**
 * The mirrored Forge wire contract: only the listed Session-scoped methods are
 * addressable, native failures keep their code inside the call envelope, and a
 * watch either streams native frames or raises the native first-pull refusal.
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import {
  AGENT_ROUTES,
  FORGE_BUNDLE,
  FORGE_PANEL_METHODS,
  ForgePanelNativeFailure,
  PROTOCOL_VERSION,
  RemoteAgentClient,
  RemoteProtocolError,
  bundlesEnsurePath,
  isManagedBundleEnsureResult,
  forgePanelCallPath,
  forgePanelMethod,
  forgePanelWatchPath,
  isForgeJsonValue,
  isForgePanelOutcome,
  isForgePanelRequest,
  matchAgentRoute,
} from '../src/index.ts'

function envelope(data: unknown, contentType = 'application/json; charset=utf-8'): { contentType: string, body: string } {
  return {
    contentType,
    body: JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, serverTime: new Date().toISOString(), data }),
  }
}

describe('the mirrored Forge method table', () => {
  it('covers only Session-scoped native methods and classifies the two streams and the no-cancel cleanup', () => {
    assert.equal(FORGE_PANEL_METHODS.length, 36)
    assert.deepEqual(FORGE_PANEL_METHODS.filter(spec => spec.mode === 'stream').map(spec => spec.name), ['changesLens', 'follow'])
    assert.equal(forgePanelMethod('worktreeCleanup')?.fields.join(), 'revision')
    assert.equal(forgePanelMethod('requestWorktree')?.fields.join(), 'from,name')
    assert.equal(forgePanelMethod('retryWorktree')?.fields.join(), 'fetch')
    assert.equal(new Set(FORGE_PANEL_METHODS.map(spec => spec.name)).size, FORGE_PANEL_METHODS.length)
    for (const name of ['changeRequestStates', 'reviewLists', 'reviewCount', 'reviewRefresh', 'hostReadiness', 'providerHosts', 'extensions', 'reviewActivity', 'reviewComment', 'reviewDiff']) {
      assert.equal(forgePanelMethod(name), undefined, `${name} is global or URL-addressed and stays local`)
    }
  })

  it('routes call and watch under the Session path plus the fixed bundle check', () => {
    assert.equal(forgePanelCallPath('a/b'), `${AGENT_ROUTES.sessions}/a%2Fb/forge-panel/call`)
    assert.equal(forgePanelWatchPath('s1'), `${AGENT_ROUTES.sessions}/s1/forge-panel/watch`)
    assert.equal(bundlesEnsurePath(), AGENT_ROUTES.bundlesEnsure)
    assert.equal(bundlesEnsurePath(), '/dsh-waypoint-agent/api/v1/bundles/ensure')
    assert.deepEqual(matchAgentRoute(new URL(forgePanelCallPath('s1'), 'http://x').pathname), { kind: 'forge-panel-call', sessionId: 's1' })
    assert.deepEqual(matchAgentRoute(new URL(forgePanelWatchPath('s 1'), 'http://x').pathname), { kind: 'forge-panel-watch', sessionId: 's 1' })
    assert.deepEqual(matchAgentRoute(bundlesEnsurePath()), { kind: 'bundles-ensure' })
    assert.equal(matchAgentRoute(`${AGENT_ROUTES.sessions}/s1/forge-panel/other`), undefined)
    assert.equal(FORGE_BUNDLE, '@deepseek-ai/dsh-experimental-forge-bundle')
  })
})

describe('Forge request and result guards', () => {
  it('keeps the request shape narrow while leaving native argument rules to the gateway', () => {
    assert.equal(isForgePanelRequest({ method: 'follow', args: {} }), true)
    assert.equal(isForgePanelRequest({ method: 'requestWorktree', args: { from: null, name: null } }), true)
    assert.equal(isForgePanelRequest({ method: 'requestWorktree', args: { sessionId: 'other' } }), false, 'a body cannot replace the path Session')
    assert.equal(isForgePanelRequest({ method: 'notListed', args: {} }), false)
    assert.equal(isForgePanelRequest({ method: 'follow', args: [] }), false)
    assert.equal(isForgePanelRequest({ method: 'follow', args: { nan: Number.NaN } }), false)
    assert.equal(isForgePanelRequest({ method: 'merge', args: { url: 'u', method: 'squash', headSha: 'h', unknownField: true } }), true)
    assert.equal(isForgeJsonValue('text'), true)
    assert.equal(isForgeJsonValue(Number.POSITIVE_INFINITY), false)
    const sparse: unknown[] = []
    sparse[2] = 1
    assert.equal(isForgeJsonValue(sparse), false)
  })

  it('distinguishes void from null and carries native codes without changing them', () => {
    assert.deepEqual({ ok: true }, { ok: true })
    assert.equal(isForgePanelOutcome({ ok: true }), true)
    assert.equal('value' in { ok: true }, false)
    assert.equal(isForgePanelOutcome({ ok: true, value: null }), true)
    assert.equal(isForgePanelOutcome({ ok: false, error: { code: 'forgePanel/branch-exists', message: 'exists', details: {} } }), true)
    assert.equal(isForgePanelOutcome({ ok: false, error: { code: 'forgePanel/branch-exists', message: 'exists', details: 'not-an-object' } }), true)
    assert.equal(isForgePanelOutcome({ ok: false, error: { code: '', message: 'exists' } }), false)
    assert.equal(isForgePanelOutcome({ ok: false }), false)
    assert.equal(isForgePanelOutcome({ ok: true, value: () => {} }), false)
  })

  it('validates ready, restart-required, manually-disabled and unavailable bundle answers', () => {
    assert.equal(isManagedBundleEnsureResult({ status: 'ready', changed: false }), true)
    assert.equal(isManagedBundleEnsureResult({ status: 'restart-required', changed: true, restartReason: 'no-hmr' }), true)
    assert.equal(isManagedBundleEnsureResult({ status: 'unavailable', changed: true, reason: 'bundle-missing', message: 'not shipped' }), true)
    assert.equal(isManagedBundleEnsureResult({ status: 'unavailable', changed: false, reason: 'preferences-unreadable', message: 'x' }), true)
    assert.equal(isManagedBundleEnsureResult({ status: 'manually-disabled', changed: false, site: 'bundle', message: 'off by user' }), true)
    assert.equal(isManagedBundleEnsureResult({ status: 'manually-disabled', changed: false, site: 'row', message: 'row off' }), true)
    assert.equal(isManagedBundleEnsureResult({ status: 'manually-disabled', changed: true, site: 'bundle', message: 'x' }), false)
    assert.equal(isManagedBundleEnsureResult({ status: 'manually-disabled', changed: false, site: 'cell', message: 'x' }), false)
    assert.equal(isManagedBundleEnsureResult({ status: 'unavailable', changed: false, reason: 'unsupported-platform', message: 'x' }), false)
    assert.equal(isManagedBundleEnsureResult({ status: 'restart-required', changed: true, restartReason: '' }), false)
    assert.equal(isManagedBundleEnsureResult({ status: 'ready' }), false)
  })
})

describe('RemoteAgentClient Forge routes', () => {
  let server: Server
  let baseUrl: string
  const token = 'forge-panel-test-token'
  let handle: (req: { url: string, method: string, headers: Record<string, unknown>, body: unknown, res: import('node:http').ServerResponse }) => void

  before(async () => {
    server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += String(chunk)
      handle({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: raw === '' ? undefined : JSON.parse(raw), res })
    })
    await listenReachable(server)
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('posts the allowed method and its non-Session args to the owning remote Session', async () => {
    const seen: unknown[] = []
    handle = ({ url, method, headers, body, res }) => {
      seen.push({ url, method, token: headers.authorization, host: headers['x-dsh-waypoint-host-id'], body })
      const answer = envelope({ ok: true })
      res.writeHead(200, { 'content-type': answer.contentType })
      res.end(answer.body)
    }
    const client = new RemoteAgentClient({ baseUrl, token, hostId: 'host-a' })
    const result = await client.callForgePanel('remote-1', { method: 'requestWorktree', args: { from: null, name: null } })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(seen, [{
      url: '/dsh-waypoint-agent/api/v1/sessions/remote-1/forge-panel/call',
      method: 'POST',
      token: `Bearer ${token}`,
      host: 'host-a',
      body: { method: 'requestWorktree', args: { from: null, name: null } },
    }])
  })

  it('returns native refusal codes and null values intact', async () => {
    const answers = [
      envelope({ ok: false, error: { code: 'forgePanel/invalid-name', message: 'bad branch', details: {} } }),
      envelope({ ok: true, value: null }),
    ]
    let index = 0
    handle = ({ res }) => {
      const answer = answers[index++]!
      res.writeHead(200, { 'content-type': answer.contentType })
      res.end(answer.body)
    }
    const client = new RemoteAgentClient({ baseUrl, token })
    assert.deepEqual(await client.callForgePanel('s1', { method: 'requestWorktree', args: { from: null, name: 'bad' } }), {
      ok: false, error: { code: 'forgePanel/invalid-name', message: 'bad branch', details: {} },
    })
    const cleanup = await client.callForgePanel('s1', { method: 'worktreeCleanup', args: { revision: null } })
    assert.deepEqual(cleanup, { ok: true, value: null })
  })

  it('throws waypoint failures, not native results, for a rejected HTTP or envelope', async () => {
    handle = ({ res }) => {
      const failure = { ok: false, protocolVersion: PROTOCOL_VERSION, serverTime: new Date().toISOString(), error: { code: 'request/invalid', message: 'sessionId is supplied by the route', retryable: false } }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify(failure))
    }
    const client = new RemoteAgentClient({ baseUrl, token })
    await assert.rejects(() => client.callForgePanel('s1', { method: 'follow', args: {} }), (error: unknown) => error instanceof RemoteProtocolError && error.code === 'request/invalid')
  })

  it('parses native SSE frames on watch and raises the JSON first-pull refusal as the native failure', async () => {
    const nativeRefusal = { code: 'forgePanel/session-busy', message: 'The worktree is being created', details: {} }
    let kind: 'frames' | 'refusal' | 'empty' = 'frames'
    handle = ({ res }) => {
      if (kind === 'refusal') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: nativeRefusal }))
        return
      }
      if (kind === 'empty') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(': heartbeat\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(': heartbeat\n\nevent: frame\ndata: {"n":1}\n\nevent: frame\ndata: {"n":2}\n\n')
    }
    const client = new RemoteAgentClient({ baseUrl, token })
    const controller = new AbortController()
    const frames: unknown[] = []
    for await (const frame of client.watchForgePanel('s1', { method: 'follow', args: {} }, controller.signal)) frames.push(frame)
    assert.deepEqual(frames, [{ n: 1 }, { n: 2 }])
    kind = 'refusal'
    await assert.rejects(
      async () => { for await (const _ of client.watchForgePanel('s1', { method: 'follow', args: {} }, controller.signal)) {} },
      (error: unknown) => error instanceof ForgePanelNativeFailure && error.code === 'forgePanel/session-busy' && error.message === nativeRefusal.message,
    )
    kind = 'empty'
    const bad: unknown[] = []
    for await (const frame of client.watchForgePanel('s1', { method: 'follow', args: {} }, controller.signal)) bad.push(frame)
    assert.deepEqual(bad, [])
  })

  it('round-trips every ensure status and sends the chosen managed bundle key', async () => {
    const answers: unknown[] = [
      { status: 'ready', changed: false },
      { status: 'restart-required', changed: true, restartReason: 'no-hmr' },
      { status: 'manually-disabled', changed: false, site: 'bundle', message: 'turned off in remote DSH' },
      { status: 'unavailable', changed: true, reason: 'runtime-missing', message: 'Timeline did not register' },
    ]
    let body: unknown
    let url = ''
    handle = ({ res, ...seen }) => {
      body = seen.body
      url = seen.url
      const answer = envelope(answers.shift())
      res.writeHead(200, { 'content-type': answer.contentType })
      res.end(answer.body)
    }
    const client = new RemoteAgentClient({ baseUrl, token })
    assert.deepEqual(await client.ensureManagedBundle('timeline'), { status: 'ready', changed: false })
    assert.deepEqual(await client.ensureManagedBundle('forge'), { status: 'restart-required', changed: true, restartReason: 'no-hmr' })
    assert.deepEqual(await client.ensureManagedBundle('timeline'), { status: 'manually-disabled', changed: false, site: 'bundle', message: 'turned off in remote DSH' })
    assert.deepEqual(await client.ensureManagedBundle('forge'), { status: 'unavailable', changed: true, reason: 'runtime-missing', message: 'Timeline did not register' })
    assert.deepEqual(body, { bundle: 'forge' })
    assert.equal(url, bundlesEnsurePath())
  })
})
