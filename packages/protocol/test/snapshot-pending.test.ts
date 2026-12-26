import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import {
  PROTOCOL_VERSION,
  RemoteAgentClient,
  isSessionSnapshot,
  sessionPath,
} from '../src/index.ts'
import type { AgentCapability, SessionSnapshot } from '../src/index.ts'

const pending = {
  queue: { 'next-turn': [{ id: 'q-1' }], 'next-step': [] },
  plan: { active: false, pending: true },
}

function snapshot(extra: Record<string, unknown> = {}): SessionSnapshot {
  return {
    hostId: 'host-a',
    sessionId: 's1',
    cursor: 0,
    live: true,
    workspaceId: null,
    cwd: '/srv/project',
    events: [],
    truncated: false,
    ...extra,
  } as SessionSnapshot
}

describe('the snapshot pending field', () => {
  it('is optional for old agents and accepts the pending shape when present', () => {
    assert.equal(isSessionSnapshot(snapshot()), true)
    assert.equal(isSessionSnapshot(snapshot({ pending })), true)
    assert.equal(isSessionSnapshot(snapshot({
      pending: { queue: { 'next-turn': [], 'next-step': [] }, plan: { active: false } },
    })), true)
  })

  it('rejects a present pending value that is not a RemoteSessionPending', () => {
    assert.equal(isSessionSnapshot(snapshot({ pending: null })), false)
    assert.equal(isSessionSnapshot(snapshot({ pending: { queue: { 'next-turn': [] }, plan: { active: false } } })), false)
    assert.equal(isSessionSnapshot(snapshot({ pending: { queue: { 'next-turn': [], 'next-step': [] }, plan: { active: 'yes' } } })), false)
  })

  it('names the capability a client requires before sending includePending', () => {
    const capability: AgentCapability = 'session.snapshot-pending'
    assert.equal(capability, 'session.snapshot-pending')
  })
})

describe('RemoteAgentClient.snapshotSession', () => {
  let server: ReturnType<typeof createServer>
  let baseUrl: string
  const paths: string[] = []
  const token = 'snapshot-pending-token'

  before(async () => {
    server = createServer((req, res) => {
      paths.push(req.url ?? '')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const withPending = url.searchParams.get('includePending') === '1'
      const body = {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        serverTime: new Date().toISOString(),
        data: withPending ? { ...snapshot(), pending } : snapshot(),
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    await listenReachable(server)
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('keeps the old request path when includePending is absent', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const result = await client.snapshotSession('s1', { limit: 200 })
    assert.equal(paths.at(-1), `${sessionPath('s1')}?limit=200`)
    assert.equal('pending' in result, false)
  })

  it('composes includePending with limit and parses the pending answer', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const result = await client.snapshotSession('s1', { limit: 200, includePending: true })
    assert.equal(paths.at(-1), `${sessionPath('s1')}?limit=200&includePending=1`)
    assert.deepEqual(result.pending, pending)
  })

  it('sends includePending alone when no limit is given', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.snapshotSession('s1', { includePending: true })
    assert.equal(paths.at(-1), `${sessionPath('s1')}?includePending=1`)
  })

  it('composes limit, from and includePending in one snapshot request', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.snapshotSession('s1', { limit: 100, from: 42, includePending: true })
    assert.equal(paths.at(-1), `${sessionPath('s1')}?limit=100&from=42&includePending=1`)
  })
})
