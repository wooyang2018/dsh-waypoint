/**
 * `config.heartbeatMs` must reach every stream that pings, not just one.
 *
 * The option used to default to 15 000 inside the SSE helper, and nothing ever
 * passed it, so five of the seven streams ignored the setting: an operator
 * lowering `heartbeatMs` to cross a proxy that reaps idle connections watched the
 * Session log stream follow it while the other five kept pinging on the hardcoded
 * value. That reads as "it half works", which is the worst shape a keepalive bug
 * can take — the connection dies only sometimes, and only on some streams.
 *
 * These cases drive a real HTTP server and a real configured agent, because the
 * failure was never in the timer: it was in the value reaching the timer.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { PROTOCOL_VERSION } from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

/**
 * Headers every request needs: the token, and the negotiated protocol revision.
 *
 * The agent validates the revision before dispatch, so a request without the
 * second header is answered 409 and never reaches a route at all.
 */
const headers = { authorization: 'Bearer heartbeat-test-token', 'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION) }

const tempDirectories: string[] = []
after(async () => {
  for (const directory of tempDirectories) await rm(directory, { recursive: true, force: true })
})

/**
 * The interval this test configures, chosen large enough that the real timer
 * cannot fire during the case and small enough to stay well inside the config
 * schema's 1 000–300 000 range.
 */
const CONFIGURED_MS = 1_500

async function agent(): Promise<{ service: RemoteAgentService, ctx: unknown }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-waypoint-heartbeat-'))
  tempDirectories.push(directory)
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on: () => () => undefined,
    off() {},
    get() { return undefined },
    webServer: {
      register: () => () => {},
      port: 12_345,
      getOrigin: () => 'http://127.0.0.1:12345',
    },
  }
  const service = await RemoteAgentService.create(ctx as never, {
    stateFile: join(directory, 'agent.json'),
    token: 'heartbeat-test-token',
    heartbeatMs: CONFIGURED_MS,
  })
  return { service, ctx }
}

async function serve(service: RemoteAgentService, ctx: unknown): Promise<{ base: string, stop: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handleAgentRequest(ctx as never, service, req, res).catch((error: unknown) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close(error => { error === undefined ? resolve() : reject(error) })
      })
    },
  }
}

/**
 * Capture the delay each `setInterval` is armed with while `work` runs.
 *
 * Spying on the timer is what makes this a test of the *value* rather than of the
 * timer: asserting that "a heartbeat eventually arrives" would pass on the old
 * hardcoded 15 000 just as well, and would take 15 seconds to find out.
 */
async function recordedIntervals(work: () => Promise<void>): Promise<number[]> {
  const delays: number[] = []
  const original = globalThis.setInterval
  globalThis.setInterval = ((handler: () => void, delay?: number, ...rest: unknown[]) => {
    if (typeof delay === 'number') delays.push(delay)
    return original(handler as never, delay as never, ...rest as never[])
  }) as never
  try {
    await work()
  } finally {
    globalThis.setInterval = original
  }
  return delays
}

describe('the configured heartbeat reaches the streams that ping', () => {
  it('arms the approval stream with config.heartbeatMs', async () => {
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    try {
      const delays = await recordedIntervals(async () => {
        const controller = new AbortController()
        const pending = fetch(`${base}/dsh-waypoint-agent/api/v1/approvals/events`, {
          headers,
          signal: controller.signal,
        }).catch(() => undefined)
        await new Promise(resolve => setTimeout(resolve, 150))
        controller.abort()
        await pending
      })
      assert.ok(
        delays.includes(CONFIGURED_MS),
        `the approval stream must ping every ${String(CONFIGURED_MS)}ms; armed ${JSON.stringify(delays)}`,
      )
    } finally {
      await stop()
    }
  })

  it('arms the question stream with config.heartbeatMs', async () => {
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    try {
      const delays = await recordedIntervals(async () => {
        const controller = new AbortController()
        const pending = fetch(`${base}/dsh-waypoint-agent/api/v1/questions/events`, {
          headers,
          signal: controller.signal,
        }).catch(() => undefined)
        await new Promise(resolve => setTimeout(resolve, 150))
        controller.abort()
        await pending
      })
      assert.ok(
        delays.includes(CONFIGURED_MS),
        `the question stream must ping every ${String(CONFIGURED_MS)}ms; armed ${JSON.stringify(delays)}`,
      )
    } finally {
      await stop()
    }
  })

  it('arms the file watch stream with config.heartbeatMs', async () => {
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-waypoint-watch-'))
    tempDirectories.push(directory)
    try {
      const delays = await recordedIntervals(async () => {
        const controller = new AbortController()
        const pending = fetch(
          `${base}/dsh-waypoint-agent/api/v1/files/watch?path=${encodeURIComponent(directory)}`,
          { headers, signal: controller.signal },
        ).catch(() => undefined)
        await new Promise(resolve => setTimeout(resolve, 150))
        controller.abort()
        await pending
      })
      assert.ok(
        delays.includes(CONFIGURED_MS),
        `the file watch must ping every ${String(CONFIGURED_MS)}ms; armed ${JSON.stringify(delays)}`,
      )
    } finally {
      await stop()
    }
  })

  it('leaves the session log stream without a timer of its own', async () => {
    // The other half of the contract, and the reason the option is a union: this
    // stream replays a commit with a sequence number several times a second while
    // a turn runs, so it is its own heartbeat and a second timer would be noise.
    // A change that "fixed" the five by giving all seven a ping would be caught
    // here rather than in production.
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    try {
      const delays = await recordedIntervals(async () => {
        const controller = new AbortController()
        const pending = fetch(`${base}/dsh-waypoint-agent/api/v1/sessions/absent/stream`, {
          headers,
          signal: controller.signal,
        }).catch(() => undefined)
        await new Promise(resolve => setTimeout(resolve, 150))
        controller.abort()
        await pending
      })
      assert.deepEqual(
        delays.filter(delay => delay === CONFIGURED_MS),
        [],
        'the session log stream declares keepalive none; it must install no ping timer',
      )
    } finally {
      await stop()
    }
  })
})
