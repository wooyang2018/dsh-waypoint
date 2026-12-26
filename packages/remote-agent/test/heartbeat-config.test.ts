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
 * These cases read the heartbeat off the wire rather than spying on the timer.
 * The first version of this file replaced `globalThis.setInterval` for the
 * duration of a request, which is wrong in a way that only shows up under load:
 * two cases running concurrently in one process each swap the global, and the
 * second one's restore removes the first one's spy, so the first records nothing
 * and fails with `armed []`. Observing an SSE response cannot interfere with
 * anything else, and it asserts the thing that actually matters — that a client
 * receives a ping at the configured interval.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { PROTOCOL_VERSION } from '@dsh-waypoint/protocol'
import { listenReachable } from '../../../scripts/test/listen.ts'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirectories: string[] = []
after(async () => {
  for (const directory of tempDirectories) await rm(directory, { recursive: true, force: true })
})

/**
 * The interval these cases configure.
 *
 * Small enough that a heartbeat arrives inside a test's patience, and inside the
 * config schema's 1 000–300 000 range. It is deliberately not 15 000: a test that
 * waited for the default would pass against the bug and take 15 seconds to do it.
 */
const CONFIGURED_MS = 1_000

/**
 * Headers every request needs: the token, and the negotiated protocol revision.
 *
 * The agent validates the revision before dispatch, so a request without the
 * second header is answered 409 and never reaches a route at all.
 */
const headers = {
  authorization: 'Bearer heartbeat-test-token',
  'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
}

async function agent(options: { liveSession?: string } = {}): Promise<{ service: RemoteAgentService, ctx: unknown }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-waypoint-heartbeat-'))
  tempDirectories.push(directory)
  const live = options.liveSession === undefined
    ? undefined
    : {
        id: options.liveSession,
        seq: 0,
        header: { cwd: '/tmp' },
        snapshotEvents: () => [],
      }
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on: () => () => undefined,
    off() {},
    get() { return undefined },
    sessions: { get: (id: string) => live !== undefined && id === live.id ? live : undefined },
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
  const port = await listenReachable(server)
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
 * Read an SSE response until `label` appears, and report what arrived.
 *
 * Bounded by `waitMs` rather than by the stream ending, because none of these
 * streams ends on its own — the point of them is that they stay open.
 *
 * @param url - absolute address of the stream.
 * @param label - the frame or comment marker to wait for.
 * @param waitMs - how long to wait before giving up.
 * @returns the raw text received, whether or not the label was found.
 */
async function readUntil(url: string, label: string, waitMs: number): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, waitMs)
  let text = ''
  try {
    const response = await fetch(url, { headers, signal: controller.signal })
    const reader = response.body?.getReader()
    if (reader === undefined) return text
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.includes(label)) break
    }
  } catch {
    // An abort is how this loop ends when the label never arrives; the caller
    // asserts on the text, which is more useful than the exception.
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return text
}

describe('the configured heartbeat reaches the streams that ping', () => {
  it('sends an approval-stream heartbeat at config.heartbeatMs', async () => {
    // The approval stream pings with `event: heartbeat`, so the frame itself is the
    // evidence. Waiting a little over one interval is enough: a hardcoded 15 000
    // produces nothing in that window.
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    try {
      const text = await readUntil(
        `${base}/dsh-waypoint-agent/api/v1/approvals/events`,
        'event: heartbeat',
        CONFIGURED_MS * 2.5,
      )
      assert.match(
        text,
        /event: heartbeat/u,
        `the approval stream must ping every ${String(CONFIGURED_MS)}ms; received ${JSON.stringify(text.slice(0, 200))}`,
      )
    } finally {
      await stop()
    }
  })

  it('sends a question-stream heartbeat at config.heartbeatMs', async () => {
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    try {
      const text = await readUntil(
        `${base}/dsh-waypoint-agent/api/v1/questions/events`,
        'event: heartbeat',
        CONFIGURED_MS * 2.5,
      )
      assert.match(
        text,
        /event: heartbeat/u,
        `the question stream must ping every ${String(CONFIGURED_MS)}ms; received ${JSON.stringify(text.slice(0, 200))}`,
      )
    } finally {
      await stop()
    }
  })

  it('sends a file-watch heartbeat at config.heartbeatMs', async () => {
    // This stream pings with a comment rather than a frame, so the marker is the
    // comment text. It is the shape five of the seven streams share.
    const { service, ctx } = await agent()
    const { base, stop } = await serve(service, ctx)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-waypoint-watch-'))
    tempDirectories.push(directory)
    try {
      const text = await readUntil(
        `${base}/dsh-waypoint-agent/api/v1/files/watch?path=${encodeURIComponent(directory)}`,
        ': heartbeat',
        CONFIGURED_MS * 2.5,
      )
      assert.match(
        text,
        /: heartbeat/u,
        `the file watch must ping every ${String(CONFIGURED_MS)}ms; received ${JSON.stringify(text.slice(0, 200))}`,
      )
    } finally {
      await stop()
    }
  })

  it('leaves the Session log stream without an SSE keepalive comment of its own', async () => {
    // The other half of the contract, and the reason the option is a union: this
    // stream replays a commit several times a second while a turn runs, so it is
    // its own heartbeat and a second keepalive would be noise. Session heartbeats
    // arrive as `event: heartbeat` from the service's shared ticker, never as the
    // comment `openSseStream` writes for the other streams.
    const { service, ctx } = await agent({ liveSession: 'session-no-keepalive' })
    const { base, stop } = await serve(service, ctx)
    try {
      const text = await readUntil(
        `${base}/dsh-waypoint-agent/api/v1/sessions/session-no-keepalive/events?cursor=0`,
        '\n: heartbeat',
        CONFIGURED_MS * 2.5,
      )
      assert.match(text, /event: ready/u, 'the real Session stream was reached')
      assert.doesNotMatch(
        text,
        /(?:^|\n): heartbeat/u,
        'a log stream must carry no SSE keepalive comment of its own',
      )
    } finally {
      await stop()
      await service.dispose()
    }
  })

  it('delivers heartbeat frames on each Session stream at config.heartbeatMs', async () => {
    // The Session stream has no `event: heartbeat` keepalive of its own; these
    // frames come from the service's shared ticker via the follower. Two
    // concurrent followers must both receive them from the one configured
    // interval, and a hardcoded 15 000 would produce nothing in this window.
    const { service, ctx } = await agent({ liveSession: 'session-heartbeat' })
    const { base, stop } = await serve(service, ctx)
    try {
      const url = `${base}/dsh-waypoint-agent/api/v1/sessions/session-heartbeat/events?cursor=0`
      const [first, second] = await Promise.all([
        readUntil(url, 'event: heartbeat', CONFIGURED_MS * 2.5),
        readUntil(url, 'event: heartbeat', CONFIGURED_MS * 2.5),
      ])
      for (const [label, text] of [['first', first], ['second', second]] as const) {
        assert.match(
          text,
          /event: heartbeat\ndata: \{[^\n]*"type":"heartbeat"/u,
          `the ${label} Session follower must receive a heartbeat at ${String(CONFIGURED_MS)}ms; received ${JSON.stringify(text.slice(0, 300))}`,
        )
      }
    } finally {
      await stop()
      await service.dispose()
    }
  })
})
