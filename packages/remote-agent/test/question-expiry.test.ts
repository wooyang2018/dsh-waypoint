/**
 * The expiry side of the question bridge.
 *
 * Two defects live here, and both are invisible to a test that only asserts the
 * live `expired` frame:
 *
 * 1. The expiry is one-shot, and the pending record is deleted with it. A bridge
 *    that was disconnected at that moment used to learn nothing: `questionRequests()`
 *    no longer replays it and no listener saw the event, so the local card stayed
 *    open and every answer was refused as "not pending".
 * 2. A *blocking* ask that this deployment bounded (`questionTimeoutMs`) skipped the
 *    expiry path entirely, because the expiry branch required a `wait.callId` that
 *    only a timed wait carries. The record survived, so every reconnect replayed a
 *    question no answer could satisfy.
 *
 * The tombstones are bounded on purpose ({@link pruneQuestionExpiries}), which is
 * also covered here: an unbounded map is a leak, and a TTL shorter than a reconnect
 * is the same as no tombstone at all.
 *
 * @module test/question-expiry
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { pruneQuestionExpiries, RemoteAgentService, type QuestionExpiry } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Pump timers until `done` holds, bounded so a hung case fails instead of hanging. */
async function waitFor(done: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts && !done(); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * Compose the Cordis surface `RemoteAgentService.create` touches, and keep the
 * question waterfall's handler so a case can drive it directly.
 */
async function host(options: { questionTimeoutMs?: number } = {}) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  /** Bound-port surface the agent publishes into its state file. */
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(name, handler)
      return () => { handlers.delete(name) }
    },
    off() {},
    get() { return undefined },
    webServer,
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-question-'))
  tempDirs.push(dir)
  const service = await RemoteAgentService.create(ctx as never, {
    stateFile: join(dir, 'agent.json'),
    ...options.questionTimeoutMs === undefined ? {} : { questionTimeoutMs: options.questionTimeoutMs },
  })
  const ask = handlers.get('user-questions/request')
  assert.ok(ask !== undefined, 'the bridge must register itself')
  return {
    service,
    ask: ask as (request: unknown, next: () => Promise<unknown>) => Promise<unknown>,
  }
}

/** The wire request one blocking ask sends. */
const asked = {
  agent: { id: 'session-remote' },
  questions: [{ id: 'q1', question: 'Go?' }],
}

describe('question expiry', () => {
  it('retires a blocked question when the deployment timeout fires', async () => {
    const { service, ask } = await host({ questionTimeoutMs: 10 })
    // Without a subscriber the bridge hands the question back to the remote UI and
    // never claims it, so the expiry path would not run at all.
    service.attachQuestionStream()

    // The deployment's bound is an unref'd timer — a bridge must never be the reason a
    // process stays alive — so the tombstone is polled for and the rejection read after
    // it: the test asserts the deadline actually fired, instead of inferring it from
    // whichever way the ask happened to settle.
    const settled = ask({ ...asked }, async () => await new Promise(() => {})).then(
      () => undefined,
      (error: { code?: string }) => error,
    )
    await waitFor(() => service.questionExpiries().length === 1)
    assert.equal(service.questionExpiries().length, 1, 'the bounded ask must expire')
    const error = await settled

    assert.equal(error?.code, 'ASK_CANCELLED')
    assert.deepEqual(service.questionRequests(), [], 'the record must not survive the expiry')
    const expiries = service.questionExpiries()
    assert.equal(expiries.length, 1, 'and it must stay replayable')
    assert.match(expiries[0]!.reason, /window closed/)
  })

  it('keeps the record out of the way for a timed wait that expired', async () => {
    const { service, ask } = await host()
    service.attachQuestionStream()
    const controller = new AbortController()
    const pending = ask({ ...asked, wait: { callId: 'call-1' }, signal: controller.signal },
      async () => await new Promise(() => {}))
    await waitFor(() => service.questionRequests().length === 1)

    controller.abort(Object.assign(new Error('timed out'), { code: 'ASK_TIMED_OUT' }))
    await assert.rejects(() => pending, (error: { code?: string }) => error.code === 'ASK_TIMED_OUT')

    assert.deepEqual(service.questionRequests(), [])
    assert.equal(service.questionExpiries().length, 1, 'a timed expiry is replayable too')
  })

  it('classifies a signal that aborted before the bridge claimed the request', async () => {
    const { service, ask } = await host()
    service.attachQuestionStream()
    // `askTimed` can abort between choosing this handler and the bridge running.
    // The reason still says the call is answerable as a late reply, so the reply
    // code must not be flattened into a withdrawal on that path.
    const controller = new AbortController()
    controller.abort(Object.assign(new Error('timed out'), { code: 'ASK_TIMED_OUT' }))
    const pending = ask({ ...asked, wait: { callId: 'call-2' }, signal: controller.signal },
      async () => await new Promise(() => {}))

    await assert.rejects(() => pending, (error: { code?: string }) => error.code === 'ASK_TIMED_OUT')
    assert.deepEqual(service.questionRequests(), [], 'the record must not stay pending')
    assert.equal(service.questionExpiries().length, 1, 'and the expiry must be replayable')
  })

  it('leaves no tombstone for a question that was answered', async () => {
    const { service, ask } = await host()
    service.attachQuestionStream()
    const detach = service.attachQuestionStream()
    let resolveRemote: ((value: { answers: Array<{ id: string; selected: string[] }> }) => void) | undefined
    // A fresh object per ask: the race assigns a child `signal` onto the request,
    // and reusing the module-level literal would make the next case inherit it.
    const pending = ask({ ...asked }, () => new Promise(resolve => { resolveRemote = resolve }))
    await waitFor(() => service.questionRequests().length === 1)
    const id = service.questionRequests()[0]!.id
    assert.ok(id.length > 0)

    // The remote Web UI answers first; the bridge must resolve with that batch and
    // leave no tombstone (this is not an expiry).
    resolveRemote?.({ answers: [{ id: 'q1', selected: ['fast'] }] })
    const answer = await pending as { answers?: unknown[] }

    assert.equal(answer.answers?.length, 1, 'the batch reaches the waiter')
    assert.deepEqual(service.questionExpiries(), [], 'an answered question expires nothing')
  })
})

describe('expiry replay bounds', () => {
  const now = 1_000_000_000_000

  it('drops tombstones older than the replay bound', () => {
    const entries = new Map<string, QuestionExpiry>([
      ['fresh', { id: 'fresh', reason: 'r', at: now }],
      ['stale', { id: 'stale', reason: 'r', at: now - 16 * 60_000 }],
    ])
    pruneQuestionExpiries(entries, now)
    assert.deepEqual([...entries.keys()], ['fresh'])
  })

  it('keeps the newest tombstones when the map is full', () => {
    const entries = new Map<string, QuestionExpiry>()
    for (let index = 0; index < 70; index += 1) {
      entries.set(`q${String(index)}`, { id: `q${String(index)}`, reason: 'r', at: now })
    }
    pruneQuestionExpiries(entries, now)
    assert.equal(entries.size, 64)
    assert.equal(entries.has('q0'), false, 'the oldest goes first')
    assert.equal(entries.has('q69'), true)
  })
})
