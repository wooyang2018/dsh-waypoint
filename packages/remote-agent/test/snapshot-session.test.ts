/**
 * Snapshot reads stay exact while shedding per-request fixed work.
 *
 * `snapshotSession` used to rebuild a mapped workspace index on every read and, for
 * a durable log without event-count metadata, re-copy the retained tail on every
 * page. These cases pin both replacements to the old observable answers.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveConfig } from '../src/config.ts'
import { RemoteAgentService } from '../src/service.ts'

interface StoredLog {
  readonly header: { readonly id: string; readonly createdAt: number; readonly cwd?: string }
  readonly events: readonly { readonly seq: number; readonly type: string; readonly time: number; readonly data: Record<string, unknown> }[]
  readonly eventCount?: number
}

function sessionLog(id: string, count: number, options: { readonly eventCount?: boolean } = {}): StoredLog {
  const events = Array.from({ length: count }, (_, seq) => ({
    seq,
    type: 'turn/start',
    time: seq,
    data: { index: seq },
  }))
  return {
    header: { id, createdAt: 1, cwd: '/srv/project' },
    events,
    ...options.eventCount === true ? { eventCount: count } : {},
  }
}

function serviceFor(options: {
  readonly workspaces?: readonly unknown[]
  readonly logs?: Readonly<Record<string, StoredLog>>
  readonly live?: Readonly<Record<string, unknown>>
}) {
  const logs = options.logs ?? {}
  const ctx = {
    workspaceRegistry: { list: () => [...(options.workspaces ?? [])] },
    sessions: { get: (id: string) => (options.live ?? {})[id] },
    sessionPersistence: {
      async stat(id: string) {
        return logs[id]
      },
      async open(id: string) {
        const log = logs[id]
        if (log === undefined) throw new Error(`no log for ${id}`)
        return {
          async read(offset = 0, length = log.events.length - offset) {
            return { events: log.events.slice(offset, offset + length) }
          },
          async close() {},
        }
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  const config = resolveConfig({
    stateFile: '/tmp/dsh-waypoint-snapshot-test/agent.json',
    defaultSnapshotEvents: 500,
    maxSnapshotEvents: 2_000,
  })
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
  })(ctx, config, state, state.token, state.dshVersion)
}

describe('snapshotSession workspace ownership', () => {
  it('finds string, numeric and absent owners without a cached index', async () => {
    const workspaces = [
      { id: 'ws-text', sessionIds: ['s1'] },
      { id: 7, sessionIds: [7] },
    ]
    const service = serviceFor({
      workspaces,
      logs: {
        s1: sessionLog('s1', 1, { eventCount: true }),
        '7': sessionLog('7', 1, { eventCount: true }),
        orphan: sessionLog('orphan', 1, { eventCount: true }),
      },
    })
    assert.equal((await service.snapshotSession('host-a', 's1', 10)).workspaceId, 'ws-text')
    assert.equal((await service.snapshotSession('host-a', '7', 10)).workspaceId, '7')
    assert.equal((await service.snapshotSession('host-a', 'orphan', 10)).workspaceId, null)
    // A second read sees a membership change made between requests, proving exactness.
    workspaces.splice(1, 1)
    assert.equal((await service.snapshotSession('host-a', '7', 10)).workspaceId, null)
  })
})

describe('snapshotSession cold-log tail', () => {
  it('returns the newest bounded events, in order, across many scan pages', async () => {
    const service = serviceFor({ logs: { cold: sessionLog('cold', 3_000) } })
    const snapshot = await service.snapshotSession('host-a', 'cold', 600)
    assert.equal(snapshot.live, false)
    assert.equal(snapshot.events.length, 600)
    assert.deepEqual(
      snapshot.events.map(event => event.seq),
      Array.from({ length: 600 }, (_, index) => 2_400 + index),
    )
    assert.equal(snapshot.cursor, 3_000)
    assert.equal(snapshot.truncated, true)
  })

  it('returns everything and marks the page untruncated when the log fits', async () => {
    const service = serviceFor({ logs: { cold: sessionLog('cold', 200) } })
    const snapshot = await service.snapshotSession('host-a', 'cold', 500)
    assert.equal(snapshot.events.length, 200)
    assert.equal(snapshot.events[0]?.seq, 0)
    assert.equal(snapshot.events.at(-1)?.seq, 199)
    assert.equal(snapshot.cursor, 200)
    assert.equal(snapshot.truncated, false)
  })

  it('keeps the exact bound when the total equals the page limit', async () => {
    const service = serviceFor({ logs: { cold: sessionLog('cold', 500) } })
    const snapshot = await service.snapshotSession('host-a', 'cold', 500)
    assert.equal(snapshot.events.length, 500)
    assert.equal(snapshot.events[0]?.seq, 0)
    assert.equal(snapshot.events.at(-1)?.seq, 499)
    assert.equal(snapshot.truncated, false)
  })

  it('answers an empty cold log with an empty, untruncated page', async () => {
    const service = serviceFor({ logs: { cold: sessionLog('cold', 0) } })
    const snapshot = await service.snapshotSession('host-a', 'cold', 500)
    assert.deepEqual(snapshot.events, [])
    assert.equal(snapshot.cursor, 0)
    assert.equal(snapshot.truncated, false)
  })
})
