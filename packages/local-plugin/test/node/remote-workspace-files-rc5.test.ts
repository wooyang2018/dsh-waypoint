/**
 * rc5 Gateway fidelity for the `workspaceFiles` adapter.
 *
 * Three facts rc5's native file tree, preview and office preview depend on:
 *
 * 1. A failure thrown by `workspaceFiles.*` must be the shape the Gateway's
 *    `rpcFailure` keeps (`isDSHRemoteError === true` plus a string `code`).
 *    A plain `LocalError` or `RemoteProtocolError` becomes `gateway/internal`
 *    and every `workspace-file/*` branch in the browser goes dead.
 * 2. Routing keys on the Session id, not the derived `workspaceRoot`: after a
 *    remote `/cd`, rc5's stock scope carries the remote absolute directory and
 *    the anchor lookup alone would fall back to this machine's disk.
 * 3. `read` follows rc5's page semantics: no per-line truncation, CRLF kept,
 *    invalid UTF-8 and NUL refused as `workspace-file/not-text`, an oversized
 *    page refused as `workspace-file/too-large`.
 */
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  asWorkspaceFileRemoteError,
  installRemoteOfficeKitRefusal,
  installRemoteWorkspaceFiles,
} from '../../src/remote/files.ts'

const anchor = join(tmpdir(), 'dsh-waypoint-rc5-files-anchor')

/** The rc5 Gateway's `remoteErrorOf` (dsh-typert-protocol/src/remote-error.ts), verbatim in effect. */
function rc5RemoteErrorOf(value: unknown): { code: string; message: string; details: Record<string, unknown> } | undefined {
  if (typeof value === 'object' && value !== null
    && (value as { isDSHRemoteError?: unknown }).isDSHRemoteError === true
    && typeof (value as { code?: unknown }).code === 'string') {
    const failure = value as { code: string; message?: unknown; details?: unknown }
    return {
      code: failure.code,
      message: typeof failure.message === 'string' ? failure.message : '',
      details: typeof failure.details === 'object' && failure.details !== null ? failure.details as Record<string, unknown> : {},
    }
  }
  return undefined
}

/** The rc5 Gateway's `rpcFailure` (dsh-api-gateway/src/index.ts:1493-1506), verbatim in effect. */
function rc5RpcFailure(error: unknown): { ok: false; error: { code: string; message: string; details: Record<string, unknown> } } {
  const remote = rc5RemoteErrorOf(error)
  if (remote !== undefined) {
    return { ok: false, error: { code: remote.code, message: remote.message, details: remote.details } }
  }
  return {
    ok: false,
    error: {
      code: 'gateway/internal',
      message: error instanceof Error ? error.message : String(error),
      details: {},
    },
  }
}

interface FixtureOptions {
  readonly client?: Record<string, unknown>
  readonly serviceOverrides?: Record<string, unknown>
  readonly bySession?: (sessionId: string) => { hostId: string; remoteRoot: string; anchor: string } | undefined
  readonly mirrorFor?: (sessionId: string) => { hostId: string; remoteSessionId: string } | undefined
}

function fixture(options: FixtureOptions = {}) {
  const service: any = {
    read: async (_s: unknown, _p: unknown, _r: unknown, _sig: unknown) => { throw new Error('stock read') },
    readBytes: async (_s: unknown, _p: unknown, _o: unknown, _sig: unknown) => { throw new Error('stock bytes') },
    stat: async (_s: unknown, _p: unknown, _sig: unknown) => { throw new Error('stock stat') },
    list: async (_s: unknown, _p: unknown, _sig: unknown) => { throw new Error('stock list') },
    changes: async function* (_s: unknown, _p: unknown, _sig: unknown) { throw new Error('stock changes') },
    search: async (_s: unknown, _l: unknown, _r: unknown, _sig: unknown) => { throw new Error('stock search') },
    ...options.serviceOverrides,
  }
  const normalized = anchor.split('\\').join('/')
  const mirrors = {
    remoteFileContext: (path: string) => {
      const value = path.split('\\').join('/')
      return value === normalized || value.startsWith(`${normalized}/`)
        ? { hostId: 'h', remoteRoot: '/remote', anchor }
        : undefined
    },
    remoteFileContextForSession: options.bySession ?? (() => undefined),
    mirrorFor: options.mirrorFor ?? (() => undefined),
  }
  const hosts = { supportsAgent: () => true, agentFor: () => options.client ?? {} }
  installRemoteWorkspaceFiles({ get: () => service } as never, mirrors as never, hosts as never)
  return { service, signal: new AbortController().signal }
}

/** Byte-paged response for one literal body, like the remote agent's `fileBytes`. */
function bytesOf(body: Buffer, version = 'v1') {
  return (path: string, offset: number, length: number) => {
    const end = Math.min(body.length, offset + length)
    return Promise.resolve({
      absolutePath: path,
      version,
      bytes: body.length,
      offset,
      data: body.subarray(offset, end).toString('base64'),
      eof: end >= body.length,
    })
  }
}

function textClient(body: Buffer) {
  const page = bytesOf(body)
  return { fileBytes: page, fileStat: async (p: string) => ({ absolutePath: p, version: 'v1', type: 'file', bytes: body.length }) }
}

describe('workspaceFiles failures keep their rc5 code through the Gateway', () => {
  it('recognizes a plain LocalError as no Remote failure — the reason this translation exists', () => {
    const local = Object.assign(new Error('too big'), { code: 'workspace-file/too-large', details: { path: 'a', limit: 1 } })
    assert.equal(rc5RemoteErrorOf(local), undefined, 'without the marker the Gateway folds it to gateway/internal')
    assert.equal(rc5RpcFailure(local).error.code, 'gateway/internal')
    const translated = asWorkspaceFileRemoteError(local)
    assert.equal(rc5RemoteErrorOf(translated)?.code, 'workspace-file/too-large')
  })

  it('preserves named details and code through a Gateway rpcFailure for readBytes too-large', async () => {
    let read = false
    const client = {
      async fileBytes() { read = true; throw new Error('unexpected read') },
      async fileStat(path: string) { return { absolutePath: path, version: 'v', type: 'file', bytes: 32 * 1024 * 1024 + 1 } },
    }
    const { service, signal } = fixture({ client })
    let caught: unknown
    try {
      await service.readBytes({ workspaceRoot: anchor }, { path: 'huge.bin' }, {}, signal)
    } catch (error) {
      caught = error
    }
    assert.equal(read, false)
    assert.equal((caught as Error).name, 'RemoteError', 'the rc5 client rebuilds on marker, name documents the class')
    const wire = rc5RpcFailure(caught)
    assert.equal(wire.ok, false)
    assert.equal(wire.error.code, 'workspace-file/too-large')
    assert.deepEqual(wire.error.details, { path: join(anchor, 'huge.bin'), limit: 32 * 1024 * 1024 })
  })

  it('maps a request validation failure to gateway/bad-request instead of losing request/invalid', async () => {
    const { service, signal } = fixture({ client: {} })
    const error = await service.read({ workspaceRoot: anchor }, { path: 'a.txt' }, { offset: 0, limit: 1 }, signal).catch((e: unknown) => e)
    assert.equal(rc5RpcFailure(error).error.code, 'gateway/bad-request')
  })

  it('keeps the agent named not-regular-file with kind directory so the preview can hand the tab to the files tree', async () => {
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', type: 'directory' } },
      async fileBytes() { throw new Error('never read') },
    }
    const { service, signal } = fixture({ client })
    const error = await service.readBytes({ workspaceRoot: anchor }, { path: 'docs' }, {}, signal).catch((e: unknown) => e)
    const wire = rc5RpcFailure(error)
    assert.equal(wire.error.code, 'workspace-file/not-regular-file')
    assert.deepEqual(wire.error.details, { path: 'docs', kind: 'directory' })
  })

  it('maps an ASCII-only agent protocol failure for read to workspace-file/not-text', async () => {
    const client = {
      fileStat: async (path: string) => ({ absolutePath: path, version: 'v', type: 'file', bytes: 2 }),
      fileBytes: async () => { throw Object.assign(new Error('not UTF-8 text: /remote/a.bin'), { code: 'workspace-file/not-text', details: { path: '/remote/a.bin' } }) },
    }
    const { service, signal } = fixture({ client })
    const error = await service.read({ workspaceRoot: anchor }, { path: 'a.bin' }, {}, signal).catch((e: unknown) => e)
    assert.equal(rc5RpcFailure(error).error.code, 'workspace-file/not-text')
  })

  it('keeps an agent search-failed and maps blank queries to gateway/bad-request', async () => {
    const client = { async fileSearch() { throw Object.assign(new Error('rg missing'), { code: 'workspace-file/search-failed' }) } }
    const { service, signal } = fixture({ client })
    const failed = await service.search({ workspaceRoot: anchor }, { path: anchor }, { query: 'name', excludedPaths: [], includeHidden: false, respectGitignore: true }, signal).catch((e: unknown) => e)
    assert.equal(rc5RpcFailure(failed).error.code, 'workspace-file/search-failed')
    const blank = await service.search({ workspaceRoot: anchor }, { path: anchor }, { query: '   ', excludedPaths: [], includeHidden: false, respectGitignore: true }, signal).catch((e: unknown) => e)
    assert.equal(rc5RpcFailure(blank).error.code, 'gateway/bad-request')
  })

  it('keeps a list refusal named and an unknown transport failure internal with its cause recorded', async () => {
    const named = {
      async fileList() { throw Object.assign(new Error('is outside the workspace'), { code: 'workspace-file/outside-workspace', details: { path: '/etc' } }) },
    }
    const { service, signal } = fixture({ client: named })
    const refused = await service.list({ workspaceRoot: anchor }, { path: '/etc' }, signal).catch((e: unknown) => e)
    const wire = rc5RpcFailure(refused)
    assert.equal(wire.error.code, 'workspace-file/outside-workspace')
    assert.deepEqual(wire.error.details, { path: '/etc' })
    const broken = fixture({ client: { async fileList() { throw new Error('socket closed') } } })
    const internal = await broken.service.list({ workspaceRoot: anchor }, { path: '' }, broken.signal).catch((e: unknown) => e)
    const internalWire = rc5RpcFailure(internal)
    assert.equal(internalWire.error.code, 'gateway/internal')
    assert.equal(internalWire.error.message, 'socket closed')
  })

  it('reports an unsupported watch as workspace-file/watch-unsupported instead of retrying it forever', async () => {
    const client = {
      // eslint-disable-next-line require-yield
      async *followFileChanges() {
        throw Object.assign(new Error('cannot watch /remote'), { code: 'workspace-file/watch-unsupported', details: { path: '/remote' }, retryable: false })
      },
    }
    const { service, signal } = fixture({ client })
    const frames = service.changes({ workspaceRoot: anchor }, { path: '' }, signal)[Symbol.asyncIterator]()
    const error = await frames.next().then(() => undefined, (e: unknown) => e)
    const wire = rc5RpcFailure(error)
    assert.equal(wire.error.code, 'workspace-file/watch-unsupported')
    assert.deepEqual(wire.error.details, { path: '/remote' })
  })
})

describe('workspaceFiles routes by the scope Session id', () => {
  it('sends a mirrored Session to its own host even when the derived root is the remote cwd after /cd', async () => {
    const calls: string[] = []
    const client = {
      async fileStat(path: string) { calls.push(`stat:${path}`); return { absolutePath: path, version: 'v', type: 'file', bytes: 1 } },
      async fileBytes(path: string) { calls.push(`bytes:${path}`); return { absolutePath: path, version: 'v', bytes: 1, offset: 0, data: 'eA==', eof: true } },
      async fileList(path: string) { calls.push(`list:${path}`); return { path, entries: [{ name: 'a', type: 'file' as const }], truncated: false } },
    }
    const { service, signal } = fixture({
      client,
      bySession: id => id === 'mirror-1' ? { hostId: 'h', remoteRoot: '/srv/project', anchor } : undefined,
    })
    // The stock lookup built this scope from the replayed `workingDirectory`
    // projection: it names the remote absolute cwd, which is no local anchor.
    const scope = { sessionId: 'mirror-1', workspaceRoot: '/srv/project/sub' }
    const read = await service.read(scope, { path: 'a.txt' }, { offset: 1, limit: 1 }, signal)
    assert.equal(read.absolutePath, join(anchor, 'sub', 'a.txt'), 'a relative name is the scoped remote cwd, not the workspace root')
    const listed = await service.list(scope, { path: '' }, signal)
    assert.deepEqual({ path: listed.path, entries: listed.entries }, { path: 'sub', entries: [{ name: 'a', type: 'file' }] })
    assert.deepEqual(calls, ['bytes:/srv/project/sub/a.txt', 'list:/srv/project/sub'])
  })

  it('resolves a remote absolute path named in the scope against the mirror anchor', async () => {
    const calls: string[] = []
    const client = {
      async fileStat(path: string) { calls.push(path); return { absolutePath: path, version: 'v', type: 'file', bytes: 1 } },
    }
    const { service, signal } = fixture({
      client,
      bySession: id => id === 'mirror-1' ? { hostId: 'h', remoteRoot: '/srv/project', anchor } : undefined,
    })
    const stat = await service.stat({ sessionId: 'mirror-1', workspaceRoot: '/srv/project' }, { path: '' }, signal)
    assert.equal(stat.absolutePath, anchor)
    assert.deepEqual(calls, ['/srv/project'])
  })

  it('resolves baseFile by Session too, relative to the base file directory as rc5 does', async () => {
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', type: 'file', bytes: 2 } },
      async fileBytes(path: string, offset: number, length: number) {
        return { absolutePath: path, version: 'v', bytes: 2, offset, data: Buffer.from('ok').subarray(offset, offset + length).toString('base64'), eof: true }
      },
    }
    const { service, signal } = fixture({
      client,
      bySession: id => id === 'mirror-1' ? { hostId: 'h', remoteRoot: '/srv/project', anchor } : undefined,
    })
    const scope = { sessionId: 'mirror-1', workspaceRoot: '/srv/project' }
    const inside = await service.readBytes(scope, { path: 'pages/a.html' }, { baseFile: 'index.html' }, signal)
    assert.equal(inside.absolutePath, join(anchor, 'pages', 'a.html'))
    // rc5's relativePath does not confine `..` to the workspace; the request is
    // resolved in the host's syntax against the base file's directory.
    const outside = await service.readBytes(scope, { path: '../secret' }, { baseFile: 'index.html' }, signal)
    assert.equal(outside.absolutePath, join(anchor, '..', 'secret'))
  })

  it('keeps a local Session on the stock service', async () => {
    const { service, signal } = fixture({ bySession: () => undefined })
    await assert.rejects(() => service.stat({ sessionId: 'local-1', workspaceRoot: '/home/me/project' }, { path: 'a' }, signal), /stock stat/u)
  })

  it('answers a draft mirror whose record is known by Session id although its anchor is outside the lookup', async () => {
    const calls: string[] = []
    const client = { async fileStat(path: string) { calls.push(path); return { absolutePath: path, version: 'v', type: 'directory' } } }
    const { service, signal } = fixture({
      client,
      bySession: id => id === 'draft-1' ? { hostId: 'h', remoteRoot: '/srv/draft', anchor } : undefined,
      mirrorFor: id => id === 'draft-1' ? { hostId: 'h', remoteSessionId: '' } : undefined,
    })
    // A draft has no remote Session yet and no replayed cwd: rc5's lookup can
    // only answer with the deployment fallback, which is no anchor.
    const stat = await service.stat({ sessionId: 'draft-1', workspaceRoot: '/some/where' }, { path: 'sub' }, signal)
    assert.equal(stat.absolutePath, join(anchor, 'sub'))
    assert.deepEqual(calls, ['/srv/draft/sub'])
  })
})

describe('workspaceFiles read follows rc5 page semantics', () => {
  it('keeps a long single line whole instead of rewriting it as truncated', async () => {
    const long = 'x'.repeat(40_000)
    const { service, signal } = fixture({ client: textClient(Buffer.from(`head\n${long}\ntail\n`, 'utf8')) })
    const result = await service.read({ workspaceRoot: anchor }, { path: 'minified.js' }, { offset: 1, limit: 10 }, signal)
    assert.equal(result.lines, 3)
    assert.equal(result.text, `head\n${long}\ntail`)
    assert.equal(result.eof, true)
  })

  it('keeps CR bytes of CRLF lines', async () => {
    const { service, signal } = fixture({ client: textClient(Buffer.from('one\r\ntwo\r\n', 'utf8')) })
    const result = await service.read({ workspaceRoot: anchor }, { path: 'win.txt' }, { offset: 1, limit: 10 }, signal)
    assert.equal(result.text, 'one\r\ntwo\r')
    assert.equal(result.lines, 2)
  })

  it('refuses invalid UTF-8 and NUL bytes as workspace-file/not-text', async () => {
    const invalid = fixture({ client: textClient(Buffer.from([0x61, 0xff, 0x62])) })
    const invalidError = await invalid.service.read({ workspaceRoot: anchor }, { path: 'bad.bin' }, {}, invalid.signal).catch((e: unknown) => e)
    assert.equal(rc5RpcFailure(invalidError).error.code, 'workspace-file/not-text')
    const nul = fixture({ client: textClient(Buffer.from('a\0b')) })
    const nulError = await nul.service.read({ workspaceRoot: anchor }, { path: 'nul.bin' }, {}, nul.signal).catch((e: unknown) => e)
    assert.equal(rc5RpcFailure(nulError).error.code, 'workspace-file/not-text')
  })

  it('refuses a page over maxBytes with too-large instead of shortening it', async () => {
    const { service, signal } = fixture({ client: textClient(Buffer.alloc(2 * 1024 * 1024 + 10, 97)) })
    const error = await service.read({ workspaceRoot: anchor }, { path: 'huge.txt' }, { offset: 1, limit: 1 }, signal).catch((e: unknown) => e)
    const wire = rc5RpcFailure(error)
    assert.equal(wire.error.code, 'workspace-file/too-large')
    assert.deepEqual(wire.error.details, { path: 'huge.txt', limit: 2 * 1024 * 1024 })
  })

  it('reports eof only when the page reaches the last line, and zero lines past the end', async () => {
    const { service, signal } = fixture({ client: textClient(Buffer.from('l1\nl2\nl3\n', 'utf8')) })
    const first = await service.read({ workspaceRoot: anchor }, { path: 'a.txt' }, { offset: 1, limit: 2 }, signal)
    assert.deepEqual({ text: first.text, lines: first.lines, eof: first.eof }, { text: 'l1\nl2', lines: 2, eof: false })
    const past = await service.read({ workspaceRoot: anchor }, { path: 'a.txt' }, { offset: 9, limit: 2 }, signal)
    assert.deepEqual({ text: past.text, lines: past.lines, eof: past.eof, offset: past.offset }, { text: '', lines: 0, eof: true, offset: 9 })
  })

  it('does not leak the agent-only type field into rc5 stat or read results', async () => {
    const { service, signal } = fixture({ client: textClient(Buffer.from('a\n', 'utf8')) })
    const stat = await service.stat({ workspaceRoot: anchor }, { path: 'a.txt' }, signal)
    assert.deepEqual(Object.keys(stat).sort(), ['absolutePath', 'bytes', 'version'])
    const read = await service.read({ workspaceRoot: anchor }, { path: 'a.txt' }, {}, signal)
    assert.equal(Object.hasOwn(read, 'type'), false)
  })
})

describe('officeKit refuses mirrored Sessions with a named, actionable failure', () => {
  function officeFixture(mirrored: boolean) {
    const calls: string[] = []
    const service = {
      async render(scope: { sessionId: string }, path: string) {
        calls.push(`render:${scope.sessionId}:${path}`)
        return { ok: true }
      },
      generation: () => 'g1',
    }
    const ctx = { get: () => service }
    const mirrors = { mirrorFor: (id: string) => id === 'mirror-1' ? { hostId: 'h', remoteSessionId: 'r1' } : undefined }
    const restore = installRemoteOfficeKitRefusal(ctx as never, mirrors as never)
    return { service, calls, restore, mirrored }
  }

  it('answers render on a mirrored Session with document-render/failed reason unavailable, never touching the stock renderer', async () => {
    const { service, calls, restore } = officeFixture(true)
    const error = await service.render({ sessionId: 'mirror-1', workspaceRoot: '/srv/project' } as any, 'report.docx').catch((e: unknown) => e)
    const wire = rc5RpcFailure(error)
    assert.equal(wire.error.code, 'gateway/internal')
    assert.equal(wire.error.details.remoteCode, 'mirror/unsupported')
    assert.match(wire.error.message, /remote host/u)
    assert.deepEqual(calls, [], 'the stock renderer is not run — it would report a misleading source-changed')
    restore()
  })

  it('leaves a local Session and generation untouched, and restores render', async () => {
    const { service, calls, restore } = officeFixture(false)
    assert.deepEqual(await service.render({ sessionId: 'local-1', workspaceRoot: '/tmp' } as any, 'report.docx'), { ok: true })
    assert.equal(service.generation(), 'g1')
    restore()
    await service.render({ sessionId: 'mirror-1', workspaceRoot: '/srv' } as any, 'again.docx')
    assert.deepEqual(calls, ['render:local-1:report.docx', 'render:mirror-1:again.docx'], 'restore puts the stock renderer back')
  })

  it('is a no-op when the Host composes no officeKit', () => {
    const restore = installRemoteOfficeKitRefusal({ get: () => undefined } as never, { mirrorFor: () => undefined } as never)
    assert.equal(typeof restore, 'function')
    restore()
  })
})
