/**
 * A prompt keeps the identity its caller gave it, all the way to the host that
 * writes the durable message.
 *
 * The client mints one id per submission and settles its own pending echo — and
 * retires the uploads it bound to that id — when a durable `user/message`, or an
 * inbox row, comes back carrying the id as `source.rpcId`. The mirror forwards
 * the prompt to the process that owns the log, so the id has to travel with it:
 * the host writes `source.rpcId` from whatever it is handed, and an id minted
 * here instead is one the caller never sees again. Nothing on this side can
 * repair that afterwards — the message is durable, the replay floor has passed
 * it, and the echo the client is waiting for is keyed by an id that no longer
 * exists anywhere.
 *
 * These cases drive the real service through the real HTTP handler, with only
 * the Host's `sessionController` supplied by hand, so a regression cannot pass by
 * stubbing the step under test. The one thing a double cannot prove is the
 * host's own idempotency for a repeated id; what is asserted here is that the
 * same id is what reaches `sessionController.prompt`, which is the input that
 * idempotency is keyed on.
 *
 * @module test/prompt-identity
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'
import { PROTOCOL_VERSION } from '@dsh-waypoint/protocol'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** One prompt as `sessionController.prompt` received it. */
interface CapturedPrompt {
  readonly sessionId: string
  readonly requestId: unknown
  readonly mode: unknown
  readonly contentLength: number
}

/**
 * Compose the minimum Host a prompt needs, recording what the controller saw.
 *
 * `requestId` is read straight off the request object rather than off the
 * message the controller would build from it: the host copies that field into
 * `source.rpcId`, so it is the field that has to survive the crossing.
 */
function host() {
  const captured: CapturedPrompt[] = []
  const session = { id: 'session-remote', append() {}, header: { cwd: '/srv' } }
  const agent = { session, ctx: {} }
  /** Bound-port surface the agent publishes into its state file. */
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }

  const ctx = {
    sessions: { get: (id: string) => id === session.id ? session : undefined },
    agents: { get: (id: string) => id === session.id ? agent : undefined },
    workspaceRegistry: { list: () => [] },
    sessionController: {
      async prompt(request: {
        sessionId: string
        requestId: unknown
        mode: unknown
        content: readonly unknown[]
      }) {
        captured.push({
          sessionId: request.sessionId,
          requestId: request.requestId,
          mode: request.mode,
          contentLength: request.content.length,
        })
        return { accepted: true }
      },
    },
    logger: { info() {}, warn() {}, debug() {} },
    // Cordis surface `RemoteAgentService.create` touches: approval and question
    // listeners are registered through `effect`, and the web listener reports
    // its bound port.
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    // Cordis refuses a direct property read for a service the fiber never
    // declared, so the agent looks these up through `get`.
    get(key: string) {
      if (key === 'webServer') return webServer
      return undefined
    },
    webServer,
  }

  return { ctx, captured }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-identity-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(h.ctx as never, { stateFile: join(dir, 'agent.json') })
}

interface Served {
  readonly base: string
  stop(): Promise<void>
}

/** Serve the real handler on loopback, so the request parsing is under test. */
async function serve(service: RemoteAgentService, ctx: unknown): Promise<Served> {
  const server = createServer((req, res) => {
    void handleAgentRequest(ctx as never, service, req, res).catch((error: unknown) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  const port = await listenReachable(server)
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => { await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    }) },
  }
}

async function post(base: string, path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      // The agent negotiates the protocol revision before dispatch, so a client
      // that omits this is answered 409 rather than reaching a route.
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
    body: JSON.stringify(body),
  })
}

const PROMPT_PATH = '/dsh-waypoint-agent/api/v1/sessions/session-remote/prompt'

describe('a prompt sent to a remote Session', () => {
  it('reaches the host under the id its caller minted', async () => {
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, PROMPT_PATH, {
        text: 'look at the failing test',
        requestId: 'the-caller-id',
      }, service.token)
      assert.equal(response.status, 200, `expected 200, got ${String(response.status)}: ${await response.clone().text()}`)

      const prompt = h.captured[0]
      assert.ok(prompt !== undefined, 'the prompt must reach the session controller')
      assert.equal(prompt.requestId, 'the-caller-id', 'the id the caller settles its echo on is the one recorded')
      assert.equal(prompt.sessionId, 'session-remote')
    } finally {
      await stop()
    }
  })

  it('carries the id on a continuation, whose message is a retry', async () => {
    // A continuation is a message too: the host records it with a `retry`
    // source, and the retry button's own echo is settled by the same id. A
    // route that honoured the field for a prompt and dropped it here would
    // leave exactly the echo this whole mechanism exists to retire.
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, PROMPT_PATH, {
        continuation: true,
        requestId: 'the-retry-id',
      }, service.token)
      assert.equal(response.status, 200, `expected 200, got ${String(response.status)}: ${await response.clone().text()}`)

      const prompt = h.captured[0]
      assert.ok(prompt !== undefined)
      assert.equal(prompt.requestId, 'the-retry-id')
      assert.equal(prompt.contentLength, 0, 'a continuation carries no content')
    } finally {
      await stop()
    }
  })

  it('mints an id of its own when the caller sent none', async () => {
    // The shape a plain route caller has always used, and the one an agent must
    // keep answering: `requestId` is optional on the wire. A caller that sent
    // none is not waiting for an echo, so nothing is lost by minting.
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, PROMPT_PATH, { text: 'hello' }, service.token)
      assert.equal(response.status, 200)
      const prompt = h.captured[0]
      assert.ok(prompt !== undefined)
      assert.equal(typeof prompt.requestId, 'string', 'the host still gets a usable request id')
      assert.notEqual(prompt.requestId, '', 'an empty id would never match a receipt')
    } finally {
      await stop()
    }
  })

  it('refuses an id that could never match a receipt', async () => {
    // An empty or non-string id is not an identity: it would be recorded as
    // `source.rpcId` and then match nothing, which reads to the caller as a
    // prompt the host silently lost. Better to refuse before anything is
    // written, where the caller can still see why.
    const h = host()
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      for (const requestId of ['', 7, null, {}]) {
        const response = await post(base, PROMPT_PATH, { text: 'hello', requestId }, service.token)
        assert.equal(response.status, 400, `${JSON.stringify(requestId)} must be refused`)
      }
      assert.equal(h.captured.length, 0, 'no refused body may reach the host')
    } finally {
      await stop()
    }
  })
})

describe('the prompt-identity capability', () => {
  it('is advertised unconditionally', async () => {
    // The route has always been here, and so has the field; what this promises
    // is that the agent honours it. A caller that could not see the capability
    // would send a prompt whose echo it can never settle, which is worse than
    // a refusal — so the name must be in the list a client reads before it
    // sends anything.
    const h = host()
    const service = await agentFor(h)
    assert.ok(service.hostInfo('h').capabilities.includes('session.prompt-identity'))
  })
})
