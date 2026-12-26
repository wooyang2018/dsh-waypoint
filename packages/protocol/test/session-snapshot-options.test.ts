import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import { PROTOCOL_VERSION, RemoteAgentClient } from '../src/index.ts'

describe('RemoteAgentClient.snapshotSession options', () => {
  let server: Server
  let baseUrl: string
  const queries: string[] = []

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      queries.push(url.search)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        serverTime: new Date().toISOString(),
        data: {
          hostId: 'host-1',
          sessionId: 's1',
          cursor: 10,
          live: true,
          workspaceId: null,
          cwd: null,
          events: [],
          truncated: false,
        },
      }))
    })
    await listenReachable(server)
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('sends limit and from when both are present and keeps the old query when they are absent', async () => {
    const client = new RemoteAgentClient({ baseUrl, token: 'snapshot-token' })
    await client.snapshotSession('s1')
    await client.snapshotSession('s1', { limit: 200 })
    await client.snapshotSession('s1', { limit: 100, from: 42 })
    await client.snapshotSession('s1', { from: 0 })
    assert.deepEqual(queries, ['', '?limit=200', '?limit=100&from=42', '?from=0'])
  })
})
