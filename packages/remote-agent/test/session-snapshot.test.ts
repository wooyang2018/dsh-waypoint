/**
 * Forward snapshot pages let a mirror poll only the events it has not consumed.
 *
 * Without `from` the snapshot is still the newest window, which seeds and old
 * callers rely on. With `from` the host answers the first bounded page starting
 * at that sequence, keeps `cursor` at the end of the whole log, and reports
 * `truncated` only when the requested start is no longer available.
 *
 * @module test/session-snapshot
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { RemoteProtocolError } from '@dsh-waypoint/protocol'

import { RemoteAgentService } from '../src/service.ts'

interface StoredEvent {
  readonly seq: number
  readonly type: string
  readonly time: number
  readonly data: unknown
}

function makeEvents(count: number): StoredEvent[] {
  return Array.from({ length: count }, (_, seq) => ({
    seq,
    type: 'user/message',
    time: 1_700_000_000_000 + seq,
    data: { turn: 1, seq },
  }))
}

function makeService(options: {
  readonly liveEvents?: readonly StoredEvent[]
  readonly persistedEvents?: readonly StoredEvent[]
  readonly eventCount?: number | null
  readonly maxSnapshotEvents?: number
}) {
  const sessions = new Map<string, unknown>()
  if (options.liveEvents !== undefined) {
    const events = options.liveEvents
    sessions.set('session-1', {
      id: 'session-1',
      seq: events.length,
      header: { cwd: '/srv/live' },
      snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
    })
  }
  const persisted = options.persistedEvents
  const ctx = {
    get: () => undefined,
    sessions: { get: (id: string) => sessions.get(id) },
    workspaceRegistry: { list: () => [] },
    sessionPersistence: {
      async stat(id: string) {
        if (id !== 'session-1' || persisted === undefined) return undefined
        return {
          header: { cwd: '/srv/cold' },
          ...options.eventCount === null ? {} : { eventCount: options.eventCount ?? persisted.length },
        }
      },
      async open() {
        assert.ok(persisted !== undefined)
        return {
          async read(offset: number, count: number) {
            return { events: persisted.slice(offset, offset + count) }
          },
          async close() {},
        }
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  const state = {
    version: 1,
    token: 'test-token-0123456789',
    port: 40_001,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    agentVersion: '0.0.0-test',
    dshVersion: '0.3.0-rc.2',
    url: 'http://127.0.0.1:40001',
  }
  return new (RemoteAgentService as unknown as {
    new (ctx: unknown, config: unknown, state: unknown, token: string, dshVersion: string): RemoteAgentService
  })(ctx, {
    defaultSnapshotEvents: 500,
    maxSnapshotEvents: options.maxSnapshotEvents ?? 2_000,
    heartbeatMs: 15_000,
  }, state, state.token, state.dshVersion)
}

describe('forward snapshot paging', () => {
  it('returns live events from the requested sequence, page by page', async () => {
    const events = makeEvents(300)
    const service = makeService({ liveEvents: events })

    const first = await service.snapshotSession('host-1', 'session-1', 100, 120)
    assert.deepEqual(first.events.map(event => event.seq), Array.from({ length: 100 }, (_, index) => 120 + index))
    assert.equal(first.cursor, 300, 'cursor stays at the end of the whole log')
    assert.equal(first.live, true)
    assert.equal(first.truncated, false, 'more events follow this page but the requested start was honoured')

    const second = await service.snapshotSession('host-1', 'session-1', 100, 220)
    assert.deepEqual(second.events.map(event => event.seq), Array.from({ length: 80 }, (_, index) => 220 + index))
    assert.equal(second.cursor, 300)
    assert.equal(second.truncated, false)

    const caughtUp = await service.snapshotSession('host-1', 'session-1', 100, 300)
    assert.deepEqual(caughtUp.events, [])
    assert.equal(caughtUp.cursor, 300)
    assert.equal(caughtUp.truncated, false)

    const ahead = await service.snapshotSession('host-1', 'session-1', 100, 301)
    assert.deepEqual(ahead.events, [])
    assert.equal(ahead.cursor, 300, 'ahead of the log still reports the real end so divergence is visible')
    assert.equal(ahead.truncated, false)
  })

  it('keeps the newest-tail response when from is omitted', async () => {
    const events = makeEvents(300)
    const service = makeService({ liveEvents: events })

    const legacy = await service.snapshotSession('host-1', 'session-1', 100)
    assert.deepEqual(legacy.events.map(event => event.seq), Array.from({ length: 100 }, (_, index) => 200 + index))
    assert.equal(legacy.cursor, 300)
    assert.equal(legacy.truncated, true)
  })

  it('caps a forward page at maxSnapshotEvents while still reporting the log end', async () => {
    const events = makeEvents(300)
    const service = makeService({ liveEvents: events, maxSnapshotEvents: 50 })

    const page = await service.snapshotSession('host-1', 'session-1', 500, 10)
    assert.deepEqual(page.events.map(event => event.seq), Array.from({ length: 50 }, (_, index) => 10 + index))
    assert.equal(page.cursor, 300, 'the page end is not the cursor when the log continues')
    assert.equal(page.truncated, false)
  })

  it('pages a cold log with eventCount from the requested sequence', async () => {
    const events = makeEvents(250)
    const service = makeService({ persistedEvents: events, eventCount: 250 })

    const page = await service.snapshotSession('host-1', 'session-1', 100, 200)
    assert.deepEqual(page.events.map(event => event.seq), Array.from({ length: 50 }, (_, index) => 200 + index))
    assert.equal(page.cursor, 250)
    assert.equal(page.live, false)
    assert.equal(page.truncated, false)

    const empty = await service.snapshotSession('host-1', 'session-1', 100, 250)
    assert.deepEqual(empty.events, [])
    assert.equal(empty.cursor, 250)

    const ahead = await service.snapshotSession('host-1', 'session-1', 100, 999)
    assert.deepEqual(ahead.events, [])
    assert.equal(ahead.cursor, 250)
    assert.equal(ahead.truncated, false)

    const legacy = await service.snapshotSession('host-1', 'session-1', 100)
    assert.deepEqual(legacy.events.map(event => event.seq), Array.from({ length: 100 }, (_, index) => 150 + index))
    assert.equal(legacy.cursor, 250)
    assert.equal(legacy.truncated, true)
  })

  it('pages a cold log without eventCount by scanning for the total and returning a forward page', async () => {
    const events = makeEvents(250)
    const service = makeService({ persistedEvents: events, eventCount: null })

    const page = await service.snapshotSession('host-1', 'session-1', 10, 230)
    assert.deepEqual(page.events.map(event => event.seq), Array.from({ length: 10 }, (_, index) => 230 + index))
    assert.equal(page.cursor, 250, 'the fallback scan still learns the real log end')
    assert.equal(page.truncated, false)

    const ahead = await service.snapshotSession('host-1', 'session-1', 10, 999)
    assert.deepEqual(ahead.events, [])
    assert.equal(ahead.cursor, 250)
    assert.equal(ahead.truncated, false)
  })

  it('rejects a negative or fractional from', async () => {
    const service = makeService({ liveEvents: makeEvents(10) })
    for (const from of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => service.snapshotSession('host-1', 'session-1', 10, from),
        (error: unknown) => error instanceof RemoteProtocolError && error.code === 'request/invalid',
      )
    }
  })
})
