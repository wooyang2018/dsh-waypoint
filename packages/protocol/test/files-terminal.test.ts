import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'
import {
  AGENT_ROUTES,
  PROTOCOL_VERSION,
  RemoteAgentClient,
  directoryListPath,
  fileWatchPath,
  isRemoteTerminalActivityResult,
  isRemoteTerminalEnvironment,
  isRemoteTerminalFrame,
  isRemoteTerminalHandBackResult,
  isRemoteFileStat,
  isRemoteTerminalInfo,
  isRemoteTerminalInputBatch,
  isRemoteTerminalScreenPage,
  isRemoteTerminalShells,
  matchAgentRoute,
  terminalActivityPath,
  terminalAttachPath,
  terminalEnvironmentPath,
  terminalHandBackPath,
  terminalInputPath,
  terminalListPath,
  terminalReadScreenPath,
  terminalRetainPath,
  terminalShellsPath,
  terminalWatchPath,
} from '../src/index.ts'

const shell = { path: '/bin/bash', name: 'bash', args: [] }
const info = {
  id: 't1', title: 'T', shell, cwd: '/x', cols: 80, rows: 24,
  state: 'running', exitCode: null, origin: 'user', control: 'user',
}

function envelope(data: unknown): string {
  return JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, serverTime: new Date().toISOString(), data })
}

describe('file and terminal routes', () => {
  it('matches fixed and dynamic routes', () => {
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.fileStat), { kind: 'file-stat' })
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.fileWatch), { kind: 'file-watch' })
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.directories), { kind: 'directory-list' })
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.terminals), { kind: 'terminals' })
    assert.equal(new URL(terminalListPath('s1'), 'http://x').searchParams.get('sessionId'), 's1')
    assert.equal(new URL(terminalEnvironmentPath('s1'), 'http://x').searchParams.get('sessionId'), 's1')
    assert.equal(new URL(terminalShellsPath('s1'), 'http://x').searchParams.get('sessionId'), 's1')
    assert.equal(new URL(terminalWatchPath('s1'), 'http://x').searchParams.get('sessionId'), 's1')
    assert.deepEqual(matchAgentRoute(new URL(terminalEnvironmentPath('s1'), 'http://x').pathname), { kind: 'terminal-environment' })
    assert.deepEqual(matchAgentRoute(new URL(terminalShellsPath('s1'), 'http://x').pathname), { kind: 'terminal-shells' })
    assert.deepEqual(matchAgentRoute(new URL(terminalWatchPath('s1'), 'http://x').pathname), { kind: 'terminal-watch' })
    assert.deepEqual(
      matchAgentRoute(new URL(terminalAttachPath('s1', 't 1', 'att-1', { maxBytes: 1024, frameOverheadBytes: 12 }), 'http://x').pathname),
      { kind: 'terminal-attach', terminalId: 't 1' },
    )
    const attachUrl = new URL(terminalAttachPath('s1', 't1', 'att-1', { maxBytes: 1024, frameOverheadBytes: 12 }), 'http://x')
    assert.equal(attachUrl.searchParams.get('attachment'), 'att-1')
    assert.equal(attachUrl.searchParams.get('windowMaxBytes'), '1024')
    assert.equal(attachUrl.searchParams.get('windowFrameOverheadBytes'), '12')
    assert.deepEqual(matchAgentRoute(new URL(terminalInputPath('s1', 't1', 'att-1'), 'http://x').pathname), { kind: 'terminal-input', terminalId: 't1' })
    for (const [path, kind] of [
      [terminalRetainPath('s1', 't1'), 'terminal-retain'],
      [terminalReadScreenPath('s1', 't1'), 'terminal-read-screen'],
      [terminalActivityPath('s1', 't1'), 'terminal-activity'],
      [terminalHandBackPath('s1', 't1'), 'terminal-hand-back'],
    ] as const) {
      assert.deepEqual(matchAgentRoute(new URL(path, 'http://x').pathname), { kind, terminalId: 't1' })
    }
    assert.equal(new URL(fileWatchPath('/a b'), 'http://x').searchParams.get('path'), '/a b')
    assert.equal(new URL(directoryListPath('~'), 'http://x').searchParams.get('path'), '~')
  })
})

describe('RemoteAgentClient file and terminal calls', () => {
  let server: Server
  let baseUrl: string
  const token = 'test-token'

  before(async () => {
    server = createServer((req, res) => {
      if (req.headers['x-dsh-waypoint-protocol'] === undefined || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, protocolVersion: PROTOCOL_VERSION, serverTime: new Date().toISOString(), error: { code: 'auth/invalid', message: 'bad token', retryable: false } }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = matchAgentRoute(url.pathname)
      if (route?.kind === 'file-stat') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ absolutePath: '/x', version: '1:2', bytes: 2, type: 'file' }))
        return
      }
      if (route?.kind === 'file-list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ path: '/x', entries: [{ name: 'a', type: 'file', size: 2 }], truncated: false }))
        return
      }
      if (route?.kind === 'file-read') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ absolutePath: '/x', version: '1:2', bytes: 2, type: 'file', offset: 1, lines: 1, text: 'a', eof: true }))
        return
      }
      if (route?.kind === 'file-bytes') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ absolutePath: '/x', version: '1:2', bytes: 2, type: 'file', offset: 0, data: 'YQ==', eof: true }))
        return
      }
      if (route?.kind === 'directory-list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ path: '/x', parent: '/', entries: [{ name: 'a', path: '/x/a' }], truncated: false }))
        return
      }
      if (route?.kind === 'file-watch') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: file\ndata: ${JSON.stringify({ kind: 'ready' })}\n\n`)
        res.write(`event: file\ndata: ${JSON.stringify({ kind: 'change', change: { absolutePath: '/x', version: 'v2' } })}\n\n`)
        res.end()
        return
      }
      if (route?.kind === 'terminals' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope(info))
        return
      }
      if (route?.kind === 'terminals') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ terminals: [info] }))
        return
      }
      if (route?.kind === 'terminal-environment') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ cwd: '/x', maxInputBytes: 1024, maxBufferedBytes: 4096, maxCols: 500, maxRows: 200, scrollback: 1000 }))
        return
      }
      if (route?.kind === 'terminal-shells') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope([shell]))
        return
      }
      if (route?.kind === 'terminal-read-screen') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ text: 'hello', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }))
        return
      }
      if (route?.kind === 'terminal-activity') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ activity: 'idle' }))
        return
      }
      if (route?.kind === 'terminal-hand-back') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ outcome: 'returned' }))
        return
      }
      if (route?.kind === 'terminal-input' || route?.kind === 'terminal-rename' || route?.kind === 'terminal-close') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(envelope({ accepted: true }))
        return
      }
      if (route?.kind === 'terminal-watch') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: frame\ndata: ${JSON.stringify([info])}\n\n`)
        res.end()
        return
      }
      if (route?.kind === 'terminal-retain') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'retained' })}\n\n`)
        res.end()
        return
      }
      if (route?.kind === 'terminal-attach') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', sequence: 0, screen: '', info, writable: true, inputWindow: { maxBytes: 1024, frameOverheadBytes: 12 } })}\n\n`)
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'output', sequence: 1, data: 'hello' })}\n\n`)
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'ack', sequence: 1 })}\n\n`)
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'ack', sequence: 2, refusal: 'read-only' })}\n\n`)
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'state', info: { ...info, state: 'exited', exitCode: 0 }, writable: false })}\n\n`)
        res.end()
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, protocolVersion: PROTOCOL_VERSION, serverTime: new Date().toISOString(), error: { code: 'route/not-found', message: 'not found', retryable: false } }))
    })
    await listenReachable(server)
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => new Promise<void>(resolve => server.close(() => resolve())))

  it('round-trips file and directory APIs', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    assert.equal((await client.fileStat('/x')).version, '1:2')
    assert.equal((await client.fileList('/x')).entries[0]?.name, 'a')
    assert.equal((await client.fileRead('/x')).text, 'a')
    assert.equal((await client.fileBytes('/x')).data, 'YQ==')
    assert.equal((await client.listDirectories('~')).entries[0]?.path, '/x/a')
    const frames = []
    for await (const frame of client.followFileChanges('/x', new AbortController().signal)) frames.push(frame)
    assert.deepEqual(frames.map(frame => frame.kind), ['ready', 'change'])
  })

  it('round-trips terminal APIs', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    assert.equal((await client.createTerminal('s1', { id: 't1', cols: 80, rows: 24 })).id, 't1')
    assert.equal((await client.listTerminals('s1'))[0]?.id, 't1')
    assert.equal((await client.terminalEnvironment('s1')).maxInputBytes, 1024)
    assert.deepEqual(await client.terminalShells('s1'), [shell])
    await client.terminalInput('s1', 't1', 'att-1', [
      { type: 'write', sequence: 1, data: 'echo hi\n', typed: true },
      { type: 'resize', sequence: 2, cols: 100, rows: 30 },
    ])
    assert.equal(await client.terminalActivity('s1', 't1'), 'idle')
    assert.equal(await client.readTerminalScreen('s1', 't1', { offset: 0, count: 10, maxBytes: 1024 }).then(page => page.text), 'hello')
    assert.equal(await client.terminalHandBack('s1', 't1', true), 'returned')
    await client.renameTerminal('s1', 't1', 'new')
    await client.closeTerminal('s1', 't1')
    const frames = []
    for await (const frame of client.attachTerminal('s1', 't1', 'att-1', new AbortController().signal, { maxBytes: 1024, frameOverheadBytes: 12 })) frames.push(frame)
    assert.deepEqual(frames.map(frame => frame.type), ['snapshot', 'output', 'ack', 'ack', 'state'])
    assert.deepEqual(frames[2], { type: 'ack', sequence: 1 })
    assert.deepEqual(frames[3], { type: 'ack', sequence: 2, refusal: 'read-only' })
    const watched = []
    for await (const roster of client.watchTerminals('s1', new AbortController().signal)) watched.push(roster)
    assert.equal(watched[0]?.[0]?.id, 't1')
    const retained = []
    for await (const frame of client.retainTerminal('s1', 't1', new AbortController().signal)) retained.push(frame)
    assert.deepEqual(retained, [{ type: 'retained' }])
  })
})

describe('file stat guard', () => {
  it('refuses a stat without a type', () => {
    assert.equal(isRemoteFileStat({ absolutePath: '/x', version: '1:2', bytes: 2 }), false)
  })

  it('requires a type for every stat', () => {
    assert.equal(isRemoteFileStat({ absolutePath: '/x', version: '1:2', bytes: 2, type: 'file' }), true)
  })

  it('accepts every reported type', () => {
    for (const type of ['file', 'directory', 'other']) {
      assert.equal(isRemoteFileStat({ absolutePath: '/x', version: '1:2', type }), true, type)
    }
  })

  it('rejects a type outside the union', () => {
    assert.equal(isRemoteFileStat({ absolutePath: '/x', version: '1:2', type: 'symlink' }), false)
  })
})

describe('terminal info guard', () => {
  const base = {
    id: 't1',
    title: 'T',
    shell: { path: '/bin/bash', args: [], name: 'bash' },
    cwd: '/srv',
    cols: 80,
    rows: 24,
    state: 'exited',
    exitCode: null,
    origin: 'user',
    control: 'user',
  }

  it('accepts the native ownership fields', () => {
    assert.equal(isRemoteTerminalInfo(base), true)
    assert.equal(isRemoteTerminalInfo({ ...base, origin: 'agent', control: 'agent', sandboxMode: 'workspace-write', agentReleased: false }), true)
  })

  it('requires origin and control', () => {
    const { origin: _origin, ...withoutOrigin } = base
    assert.equal(isRemoteTerminalInfo(withoutOrigin), false)
  })

  it('rejects ownership or sandbox values outside the native unions', () => {
    assert.equal(isRemoteTerminalInfo({ ...base, origin: 'system' }), false)
    assert.equal(isRemoteTerminalInfo({ ...base, sandboxMode: 'unconfined' }), false)
  })

  it('guards native snapshot windows and acknowledgements', () => {
    const snapshot = { type: 'snapshot', sequence: 0, screen: 'ready', info: base, writable: true }
    assert.equal(isRemoteTerminalFrame(snapshot), true)
    assert.equal(isRemoteTerminalFrame({ ...snapshot, inputWindow: { maxBytes: 1024, frameOverheadBytes: 16 } }), true)
    assert.equal(isRemoteTerminalFrame({ ...snapshot, inputWindow: { maxBytes: 0, frameOverheadBytes: 16 } }), false)
    assert.equal(isRemoteTerminalFrame({ type: 'ack', sequence: 1 }), true)
    assert.equal(isRemoteTerminalFrame({ type: 'ack', sequence: 1, refusal: 'read-only' }), true)
    assert.equal(isRemoteTerminalFrame({ type: 'ack', sequence: 0 }), false)
    assert.equal(isRemoteTerminalFrame({ type: 'ack', sequence: 1, refusal: 'other' }), false)
  })

  it('guards input batches and terminal result shapes', () => {
    assert.equal(isRemoteTerminalInputBatch({ commands: [{ type: 'write', sequence: 1, data: 'x', typed: true }] }), true)
    assert.equal(isRemoteTerminalInputBatch({ commands: [{ type: 'write', sequence: 0, data: 'x' }] }), false)
    assert.equal(isRemoteTerminalInputBatch({ commands: [] }), false)
    assert.equal(isRemoteTerminalInputBatch({ commands: [{ type: 'resize', sequence: 2, cols: 80, rows: 24 }] }), true)
    assert.equal(isRemoteTerminalEnvironment({ cwd: '/x', maxInputBytes: 64, maxBufferedBytes: 128, maxCols: 500, maxRows: 200, scrollback: 1000 }), true)
    assert.equal(isRemoteTerminalEnvironment({ cwd: '/x', maxInputBytes: 0 }), false)
    assert.equal(isRemoteTerminalShells([shell]), true)
    assert.equal(isRemoteTerminalScreenPage({ text: '', totalLines: 0, lineBegin: 0, lineEnd: 0, truncated: false }), true)
    assert.equal(isRemoteTerminalActivityResult({ activity: 'unknown' }), true)
    assert.equal(isRemoteTerminalActivityResult({ activity: 'sleeping' }), false)
    assert.equal(isRemoteTerminalHandBackResult({ outcome: 'needs-confirmation' }), true)
    assert.equal(isRemoteTerminalHandBackResult({ outcome: 'lost' }), false)
  })
})
