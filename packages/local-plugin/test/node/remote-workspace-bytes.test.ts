import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { installRemoteWorkspaceFiles } from '../../src/remote/files.ts'

const anchor = join(tmpdir(), 'dsh-waypoint-bytes-anchor')

function fixture(client: Record<string, unknown>, serviceOverrides: Record<string, unknown> = {}) {
  const service: any = {
    read: async (_s: unknown, _p: unknown, _r: unknown, _sig: unknown) => { throw new Error('unused') },
    readBytes: async (_s: unknown, _p: unknown, _o: unknown, _sig: unknown) => { throw new Error('unused') },
    stat: async (_s: unknown, _p: unknown, _sig: unknown) => { throw new Error('unused') },
    list: async (_s: unknown, _p: unknown, _sig: unknown) => { throw new Error('unused') },
    changes: async function* (_s: unknown, _l: unknown, _sig: unknown) {},
    search: async (_s: unknown, _l: unknown, _r: unknown, _sig: unknown) => ({ matches: [] }),
    ...serviceOverrides,
  }
  const normalized = anchor.split('\\').join('/')
  const mirrors = {
    remoteFileContext: (path: string) => {
      const value = path.split('\\').join('/')
      return value === normalized || value.startsWith(`${normalized}/`)
        ? { hostId: 'h', remoteRoot: '/remote', anchor }
        : undefined
    },
  }
  installRemoteWorkspaceFiles(
    { get: () => service } as never,
    mirrors as never,
    { supportsAgent: () => true, agentFor: () => client } as never,
  )
  return { service, scope: { workspaceRoot: anchor }, signal: new AbortController().signal }
}

function bytesPage(path: string, bytes: number) {
  return (offset: number, length: number) => {
    const count = Math.max(0, Math.min(length, bytes - offset))
    return Promise.resolve({
      absolutePath: path,
      version: 'v1',
      bytes,
      offset,
      data: Buffer.alloc(count, 7).toString('base64'),
      eof: offset + count >= bytes,
    })
  }
}

/** Page one literal body the way the agent's `fileBytes` pages a file. */
function bytesPageOver(body: string) {
  const encoded = Buffer.from(body, 'utf8')
  return (path: string, offset: number, length: number) => {
    const end = Math.min(encoded.length, offset + length)
    return Promise.resolve({
      absolutePath: path,
      version: 'v1',
      bytes: encoded.length,
      offset,
      data: encoded.subarray(offset, end).toString('base64'),
      eof: end >= encoded.length,
    })
  }
}

describe('remote workspace file reads', () => {
  it('resolves a relative read against baseFile on the remote side', async () => {
    const calls: string[] = []
    const client = {
      async fileStat(path: string) { calls.push(`stat:${path}`); return { absolutePath: path, version: 'v', type: 'file', bytes: 1 } },
      async fileBytes(path: string, offset: number, length: number) {
        calls.push(`bytes:${path}:${offset}:${length}`)
        return { absolutePath: path, version: 'v', bytes: 1, offset, data: 'eA==', eof: true }
      },
    }
    const { service, scope, signal } = fixture(client)
    const result = await service.readBytes(scope, { path: 'styles.css' }, { baseFile: 'pages/index.html' }, signal)
    assert.equal(result.absolutePath, join(anchor, 'pages', 'styles.css'))
    assert.deepEqual(calls, [
      'stat:/remote/pages/index.html',
      'stat:/remote/pages/styles.css',
      'bytes:/remote/pages/styles.css:0:1',
    ])
  })

  it('reads a complete file across agent pages and reports EOF', async () => {
    const total = 12_000_001
    const lengths: number[] = []
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', type: 'file', bytes: total } },
      async fileBytes(path: string, offset: number, length: number) {
        lengths.push(length)
        return bytesPage(path, total)(offset, length)
      },
    }
    const { service, scope, signal } = fixture(client)
    const result = await service.readBytes(scope, { path: 'big.bin' }, {}, signal)
    assert.equal(result.eof, true)
    assert.equal(result.offset, 0)
    assert.equal(result.data.length, total)
    assert.deepEqual(lengths, [5_000_000, 5_000_000, 2_000_001])
  })

  it('pages an explicit range and does not turn it into a complete read', async () => {
    const total = 9_000_000
    const calls: Array<[number, number]> = []
    const client = {
      async fileBytes(path: string, offset: number, length: number) {
        calls.push([offset, length])
        return bytesPage(path, total)(offset, length)
      },
    }
    const { service, scope, signal } = fixture(client)
    // One agent page (5 MB) fits under rc5's default maxBytes window of 2 MiB only
    // after paging: an explicit range is still assembled across agent pages, but
    // it cannot ask for more than rc5's byte-window cap.
    const result = await service.readBytes(scope, { path: 'big.bin' }, { range: { offset: 10, length: 1_000_000 } }, signal)
    assert.equal(result.offset, 10)
    assert.equal(result.data.length, 1_000_000)
    assert.equal(result.eof, false)
    assert.deepEqual(calls, [[10, 1_000_000]])
  })

  it('refuses an explicit range larger than rc5 maxBytes instead of silently reading it', async () => {
    let read = false
    const client = {
      async fileBytes() { read = true; throw new Error('unexpected read') },
    }
    const { service, scope, signal } = fixture(client)
    await assert.rejects(
      () => service.readBytes(scope, { path: 'big.bin' }, { range: { offset: 0, length: 2 * 1024 * 1024 + 1 } }, signal),
      (error: any) => error.isDSHRemoteError === true
        && error.code === 'workspace-file/too-large'
        && error.details.limit === 2 * 1024 * 1024,
    )
    assert.equal(read, false)
  })

  it('refuses an oversized complete read instead of returning its first page', async () => {
    let read = false
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', type: 'file', bytes: 32 * 1024 * 1024 + 1 } },
      async fileBytes() { read = true; throw new Error('unexpected read') },
    }
    const { service, scope, signal } = fixture(client)
    await assert.rejects(
      () => service.readBytes(scope, { path: 'huge.bin' }, {}, signal),
      (error: any) => error.code === 'workspace-file/too-large',
    )
    assert.equal(read, false)
  })

  it('assembles a large text page across the agent byte pages', async () => {
    const lines = Array.from({ length: 4_500 }, (_, index) => `line-${index + 1}`)
    const body = lines.join('\n')
    const calls: Array<[number, number]> = []
    const client = {
      async fileBytes(path: string, offset: number, length: number) {
        calls.push([offset, length])
        return bytesPageOver(body)(path, offset, length)
      },
    }
    const { service, scope, signal } = fixture(client)
    const result = await service.read(scope, { path: 'a.txt' }, { offset: 1, limit: 4_500 }, signal)
    assert.equal(result.lines, 4_500)
    assert.equal(result.eof, true)
    assert.equal(result.text.split('\n').length, 4_500)
    assert.equal(result.text, body)
    assert.deepEqual(calls, [[0, 5_000_000]])
  })
})
