/**
 * The HTTP guard must run on a real Cordis scope that can authenticate an
 * owner request and must fail closed when that authentication is unavailable.
 *
 * On rc5 `connection.admit()` resolves its `connection.authentication`
 * sub-service through the calling scope. Installing the guard directly on the
 * plugin's root scope (or on a child that injected only `webServer`) passed
 * unit doubles that call the listener directly, but every real request made
 * `admitOwner` throw "cannot get property connection.authentication without
 * inject"; the catch fell through to the stock route. These tests boot a real
 * Context with real Cordis Service classes, mount the guard through
 * `ctx.inject(['webServer', 'connection.authentication'], …)` and drive actual
 * HTTP requests through the registered `webserver/request` listener. A source
 * gate still pins that `src/index.ts` keeps the wiring.
 *
 * @module test/http-guard-wiring
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'

import {
  installHttpGuard,
  type HttpGuardMirrors,
} from '../../src/remote/http-guard.ts'
import type { HostTimelinePort } from '../../src/remote/timeline-bridge.ts'

const here = dirname(fileURLToPath(import.meta.url))
const indexSource = readFileSync(join(here, '..', '..', 'src', 'index.ts'), 'utf8')
const servers: Server[] = []
after(async () => {
  await Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
})

/** Real Cordis Authentication service with one controllable provider. */
class FakeAuthentication extends Service {
  peer: unknown
  providerFails = false
  constructor(ctx: Context) {
    super(ctx, 'connection.authentication')
    this.peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  }
  authenticate(_request: unknown): unknown {
    if (this.providerFails) return { rejection: 503 }
    if (this.peer !== null && typeof this.peer === 'object' && 'rejection' in this.peer) return this.peer
    return { peer: this.peer }
  }
}

/** Real Cordis Connection service whose admit reads the injected sub-service. */
class FakeConnection extends Service {
  constructor(ctx: Context) {
    super(ctx, 'connection')
    this.authentication = (ctx as unknown as { readonly 'connection.authentication': FakeAuthentication })['connection.authentication']
  }
  readonly authentication: FakeAuthentication
  admit(_request: unknown): unknown { return this.authentication.authenticate(_request) }
}

class FakeWebServer extends Service {
  constructor(ctx: Context) { super(ctx, 'webServer') }
}

const MIRROR = 'session-mirror'
const LOCAL = 'session-local'

function mirrorsFor(): HttpGuardMirrors {
  return {
    mirrorFor(sessionId: string) {
      return sessionId === MIRROR ? { hostId: 'host-1', remoteSessionId: 'remote-1' } : undefined
    },
    remoteFileContext: () => undefined,
    remoteContextForRemotePath: () => undefined,
    remotePathClaimants: () => [],
    ownsMirroredRemotePath: () => false,
    mintedContextForPath: () => undefined,
  } as unknown as HttpGuardMirrors
}

function hostsFor(): HostTimelinePort {
  return {
    supportsAgent: () => true,
    agentFor: () => ({ timelineEdit: async () => ({ ok: true, value: null }) }),
  } as unknown as HostTimelinePort
}

function requestJson(port: number, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: body === undefined ? {} : {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('error', reject)
    request.end(body)
  })
}

interface ScopeHarness {
  readonly port: number
  readonly stockHits: string[]
  readonly auth: FakeAuthentication
  dispose(): Promise<void>
}

/**
 * Boot a real Cordis Context and mount the production inject wiring.
 *
 * The `webserver/request` waterfall is delivered by a real `node:http` server
 * using Cordis's `emit`, like a Host with an injected guard.
 */
async function serveWithGuard(options: { readonly providerFails?: boolean } = {}): Promise<ScopeHarness> {
  const root = new Context()
  const auth = new FakeAuthentication(root)
  auth.providerFails = options.providerFails === true
  new FakeConnection(root)
  new FakeWebServer(root)
  const stockHits: string[] = []
  const server = createServer((req, res) => {
    const next = async (): Promise<void> => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
      stockHits.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ stock: true }))
    }
    const dispatch = async (): Promise<void> => {
      // Deliver the real webserver waterfall event to the installed listener.
      await root.parallel('webserver/request', req, res, next)
    }
    void dispatch().catch((error: unknown) => {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error))
      }
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  let activated = false
  root.inject(['webServer', 'connection.authentication'], child => {
    child.effect(() => {
      activated = true
      return installHttpGuard(child, mirrorsFor(), hostsFor())
    }, 'test guard')
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(activated, true, 'the guard fiber activated on the injected scope')
  return {
    port,
    stockHits,
    auth,
    async dispose(): Promise<void> {
      await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
      servers.splice(servers.indexOf(server), 1)
    },
  }
}

describe('http guard wiring in src/index.ts', () => {
  it('installs installHttpGuard inside a scope that injects webServer and connection.authentication', () => {
    const marker = "ctx.inject(['webServer', 'connection.authentication'], child => {"
    const at = indexSource.indexOf(marker)
    assert.ok(at >= 0, 'index.ts injects webServer and connection.authentication for the guard')
    const wrapped = indexSource.slice(at, at + 600)
    assert.match(
      wrapped,
      /child\.effect\([\s\S]*installHttpGuard\(child,/u,
      'the guard must be registered through a child scope injecting both webServer and connection.authentication',
    )
    assert.doesNotMatch(
      indexSource.slice(Math.max(0, at - 1200), at),
      /ctx\.effect\(\s*\(\)\s*=>\s*installHttpGuard\(ctx,/u,
      'the guard must not be registered directly on the plugin root scope',
    )
  })
})

describe('http guard on a real Cordis scope', () => {
  it('authenticates the owner on the injected scope and refuses a mirrored export without touching stock', async () => {
    const harness = await serveWithGuard()
    try {
      const refused = await requestJson(harness.port, 'GET', `/api/session.export?sessionId=${MIRROR}`)
      assert.equal(refused.status, 403)
      assert.match(refused.text, /remote/u)
      assert.deepEqual(harness.stockHits, [], 'the stock export route did not run for a mirror')
      const local = await requestJson(harness.port, 'GET', `/api/session.export?sessionId=${LOCAL}`)
      assert.equal(local.status, 200)
      assert.deepEqual(JSON.parse(local.text), { stock: true })
      assert.equal(harness.stockHits.length, 1)
    } finally {
      await harness.dispose()
    }
  })

  it('returns 401/403/503 from the real scope admission without handing any guarded route to stock', async () => {
    for (const [peer, status] of [
      [{ rejection: 401 }, 401],
      [{ principal: { kind: 'guest' }, signal: new AbortController().signal }, 403],
    ] as const) {
      const harness = await serveWithGuard()
      try {
        harness.auth.peer = peer
        const response = await requestJson(harness.port, 'GET', `/api/session.export?sessionId=${MIRROR}`)
        assert.equal(response.status, status)
        assert.deepEqual(harness.stockHits, [])
      } finally {
        await harness.dispose()
      }
    }
  })

  it('returns 503 from a failing authentication provider and never runs stock', async () => {
    const harness = await serveWithGuard({ providerFails: true })
    try {
      const response = await requestJson(harness.port, 'GET', `/api/session.export?sessionId=${MIRROR}`)
      assert.equal(response.status, 503)
      assert.deepEqual(harness.stockHits, [])
      const local = await requestJson(harness.port, 'GET', `/api/session.export?sessionId=${LOCAL}`)
      assert.equal(local.status, 503, 'even a local target is not served by stock when authentication is unavailable')
      assert.deepEqual(harness.stockHits, [])
    } finally {
      await harness.dispose()
    }
  })

  it('installs when webServer and connection.authentication arrive after the guard plugin', async () => {
    const root = new Context()
    const stockHits: string[] = []
    root.inject(['webServer', 'connection.authentication'], child => {
      child.effect(() => installHttpGuard(child, mirrorsFor(), hostsFor()), 'late guard')
    })
    // The guard fiber waits until both dependencies arrive.
    await new Promise(resolve => setTimeout(resolve, 10))
    new FakeWebServer(root)
    new FakeConnection(root)
    new FakeAuthentication(root)
    const server = createServer((req, res) => {
      const next = async (): Promise<void> => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
        stockHits.push(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ stock: true }))
      }
      void root.parallel('webserver/request', req, res, next).catch((error: unknown) => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'text/plain' })
          res.end(String(error))
        }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const response = await requestJson(port, 'GET', `/api/session.export?sessionId=${MIRROR}`)
      assert.equal(response.status, 403)
      assert.deepEqual(stockHits, [])
    } finally {
      await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
      servers.splice(servers.indexOf(server), 1)
    }
  })
})
