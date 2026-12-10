/**
 * The pending-input routes: what a Session has accepted but not yet acted on.
 *
 * Two half-facts travel here and they are genuinely different shapes of state.
 * The queue is the Agent loop's inbox — the input it will consume at its next turn
 * or step boundary — and a pending plan selection lives in the plan service's
 * `pendingIntents` until an accepted pre-step writes `plan/mode`. Neither is
 * something the mirror could fold out of the log: the selection is not in it yet,
 * and the queue's `agent/inbox/spliced` records are the history of that queue
 * rather than the queue's current contents.
 *
 * The cases below pin the three answers that matter: what the host reports, that a
 * missing plan service degrades to "inactive" instead of failing the route, and
 * that a refusal from `sessionController.updateQueue` keeps the code the caller's
 * queue dock branches on.
 *
 * @module test/session-pending
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import {
  PROTOCOL_VERSION,
  RemoteProtocolError,
  sessionPendingPath,
  sessionQueuePath,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** One queued message, shaped the way an Agent's inbox holds it. */
const queued = (id: string, text: string) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

/**
 * The minimum host these two routes touch.
 *
 * `sessionController.resolveAgent` is how the real agent reaches a Session, so it
 * is what the fake implements — a fake that put the Agent straight in `ctx.agents`
 * would exercise the fallback rather than the path production takes.
 *
 * @param options - the inbox contents, the plan state, and any refusal to inject.
 */
function host(options: {
  nextTurn?: readonly unknown[]
  nextStep?: readonly unknown[]
  plan?: { active: boolean; pending?: boolean }
  /** Omit the plan service, as a profile that never mounted `plan-mode`. */
  noPlanService?: boolean
  /** Refuse `updateQueue` with this error. */
  refuse?: Error
  /** Omit the controller entirely, as a profile that composes none. */
  noController?: boolean
}) {
  const inbox = {
    nextTurn: [...options.nextTurn ?? []],
    nextStep: [...options.nextStep ?? []],
  }
  const agent = { id: 's1', session: { id: 's1' }, inbox }
  const updates: Array<Record<string, unknown>> = []
  const controller = {
    resolveAgent: async () => ({ agent }),
    async updateQueue(request: Record<string, unknown>) {
      if (options.refuse !== undefined) throw options.refuse
      updates.push(request)
    },
  }
  const planMode = { get: () => options.plan ?? { active: false } }
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const ctx = {
    webServer,
    workspaceRegistry: { list: () => [] },
    sessions: { get: () => undefined, list: () => [] },
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      if (key === 'webServer') return webServer
      if (key === 'workspaceRegistry') return ctx.workspaceRegistry
      if (key === 'sessions') return ctx.sessions
      if (key === 'planMode') return options.noPlanService === true ? undefined : planMode
      if (key === 'sessionController') return options.noController === true ? undefined : controller
      return undefined
    },
  }
  return { ctx, inbox, updates, planMode }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-pending-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(h.ctx as never, { stateFile: join(dir, 'agent.json') })
}

async function serve(service: RemoteAgentService, ctx: unknown): Promise<{ stop: () => Promise<void>; base: string }> {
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

/**
 * One request with the protocol and bearer headers the client always sends.
 *
 * The token comes from the service that answers: it is minted per instance, so a
 * hard-coded one would turn every case into an authentication test.
 */
function call(base: string, path: string, method: 'GET' | 'POST', token: string, body?: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...body === undefined ? {} : { 'content-type': 'application/json' },
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
    ...body === undefined ? {} : { body: JSON.stringify(body) },
  })
}

describe('the pending input a host reports', () => {
  it('is the Agent inbox plus the plan service\u2019s own answer', async () => {
    const h = host({
      nextTurn: [queued('q-1', 'queued turn')],
      nextStep: [queued('q-2', 'queued step')],
      plan: { active: false, pending: true },
    })
    const service = await agentFor(h)
    const pending = await service.pendingState('s1')
    assert.deepEqual(
      pending.queue['next-turn'].map(message => (message as { id?: unknown }).id),
      ['q-1'],
    )
    assert.deepEqual(
      pending.queue['next-step'].map(message => (message as { id?: unknown }).id),
      ['q-2'],
    )
    // `pending` is the half no replay could produce: the selection is not in the
    // log until an accepted pre-step writes `plan/mode`.
    assert.deepEqual(pending.plan, { active: false, pending: true })
  })

  it('drops `pending` when there is no uncommitted selection', async () => {
    // The key is absent rather than `false` in the real service (`get` omits it
    // when `pendingIntents` has no entry), and a client that read `false` as
    // "committed" would be wrong: the two are the same state there.
    const service = await agentFor(host({ plan: { active: true } }))
    const pending = await service.pendingState('s1')
    assert.deepEqual(pending.plan, { active: true })
    assert.equal('pending' in pending.plan, false)
  })

  it('answers "inactive" for a profile that mounts no plan service', async () => {
    // A host without `plan-mode` still has a queue, and refusing the whole read
    // would take a fact it does answer down with one it does not.
    const service = await agentFor(host({ nextTurn: [queued('q-1', 'still here')], noPlanService: true }))
    const pending = await service.pendingState('s1')
    assert.deepEqual(pending.plan, { active: false })
    assert.equal(pending.queue['next-turn'].length, 1)
  })

  it('travels over GET /sessions/:id/pending', async () => {
    const h = host({ nextTurn: [queued('q-1', 'over the wire')] })
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await call(server.base, sessionPendingPath('s1'), 'GET', service.token)
      assert.equal(response.status, 200)
      const body = await response.json() as {
        data: { queue: { 'next-turn': unknown[] }; plan: { active: boolean } }
      }
      assert.equal(body.data.queue['next-turn'].length, 1)
      assert.deepEqual(body.data.plan, { active: false })
    } finally {
      await server.stop()
    }
  })
})

describe('a queue mutation the host is asked to make', () => {
  it('reaches the Host controller, with the item id it was given', async () => {
    // The controller is the only code that knows where the item lives and whether
    // a steer is still legal, so the route must not reimplement any of it.
    const h = host({})
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await call(server.base, sessionQueuePath('s1'), 'POST', service.token, {
        itemId: 'item-1',
        action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] },
      })
      assert.equal(response.status, 200)
      // Every answer travels in the ApiEnvelope, so the receipt is `data`.
      const body = await response.json() as { data: { accepted: boolean } }
      assert.deepEqual(body.data, { accepted: true })
      assert.deepEqual(h.updates, [{
        sessionId: 's1',
        itemId: 'item-1',
        action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] },
      }])
    } finally {
      await server.stop()
    }
  })

  it('keeps the code a stale queue dock branches on', async () => {
    // "That message already started sending" is an ordinary race. Flattening it
    // into `internal` turns it into a fault report the user cannot act on.
    const refusal = Object.assign(new Error('queued item is no longer pending'), {
      name: 'RemoteError',
      code: 'session/queue-item-not-found',
      isDSHRemoteError: true,
    })
    const h = host({ refuse: refusal })
    const service = await agentFor(h)
    await assert.rejects(
      service.updateQueue('s1', { itemId: 'gone', action: { kind: 'remove' } }),
      (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'session/queue-item-not-found')
        assert.deepEqual(error.details, { sessionId: 's1', itemId: 'gone' })
        return true
      },
    )
  })

  it('translates a steer the running turn will not take', async () => {
    const refusal = Object.assign(new Error('current turn no longer accepts steering'), {
      name: 'RemoteError',
      code: 'session/steer-unavailable',
      isDSHRemoteError: true,
    })
    const service = await agentFor(host({ refuse: refusal }))
    await assert.rejects(
      service.updateQueue('s1', { itemId: 'gone', action: { kind: 'steer' } }),
      (error: unknown) => (error as { code?: unknown }).code === 'session/steer-unavailable',
    )
  })

  it('reports an unrecognized failure as internal, keeping the host\u2019s sentence', async () => {
    const service = await agentFor(host({ refuse: new Error('the disk caught fire') }))
    await assert.rejects(
      service.updateQueue('s1', { itemId: 'item-1', action: { kind: 'remove' } }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'internal')
        assert.match((error as Error).message, /disk caught fire/u)
        return true
      },
    )
  })

  it('refuses the route outright on a profile with no controller', async () => {
    // No controller means no queue to edit. Answering `accepted` would report a
    // mutation nothing performed.
    const service = await agentFor(host({ noController: true }))
    await assert.rejects(
      service.updateQueue('s1', { itemId: 'item-1', action: { kind: 'remove' } }),
      (error: unknown) => (error as { code?: unknown }).code === 'request/invalid',
    )
  })
})

describe('the request body a queue mutation carries', () => {
  it('refuses an unknown action kind instead of falling through to a removal', async () => {
    // The envelope decides whether a message is edited, deleted or handed to a
    // running turn. A newer client could send a fourth kind; a lenient reading
    // would delete the user's message.
    const h = host({})
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await call(server.base, sessionQueuePath('s1'), 'POST', service.token, {
        itemId: 'item-1',
        action: { kind: 'reorder' },
      })
      assert.equal(response.status, 400)
      const body = await response.json() as { error?: { code?: string } }
      assert.equal(body.error?.code, 'request/invalid')
      assert.deepEqual(h.updates, [], 'nothing reached the controller')
    } finally {
      await server.stop()
    }
  })

  it('refuses a mutation that names no item', async () => {
    const h = host({})
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await call(server.base, sessionQueuePath('s1'), 'POST', service.token, {
        action: { kind: 'remove' },
      })
      assert.equal(response.status, 400)
      assert.deepEqual(h.updates, [])
    } finally {
      await server.stop()
    }
  })
})
