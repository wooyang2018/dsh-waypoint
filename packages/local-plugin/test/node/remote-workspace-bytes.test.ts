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
    changes: async function* (_s: unknown, _p: unknown, _sig: unknown) {},
    search: async (_s: unknown, _r: unknown, _sig: unknown) => ({ matches: [] }),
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
    const result = await service.readBytes(scope, 'styles.css', { baseFile: 'pages/index.html' }, signal)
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
    const result = await service.readBytes(scope, 'big.bin', {}, signal)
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
    const result = await service.readBytes(scope, 'big.bin', { range: { offset: 10, length: 6_000_000 } }, signal)
    assert.equal(result.offset, 10)
    assert.equal(result.data.length, 6_000_000)
    assert.equal(result.eof, false)
    assert.deepEqual(calls, [[10, 5_000_000], [5_000_010, 1_000_000]])
  })

  it('refuses an oversized complete read instead of returning its first page', async () => {
    let read = false
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', type: 'file', bytes: 32 * 1024 * 1024 + 1 } },
      async fileBytes() { read = true; throw new Error('unexpected read') },
    }
    const { service, scope, signal } = fixture(client)
    await assert.rejects(
      () => service.readBytes(scope, 'huge.bin', {}, signal),
      (error: any) => error.code === 'workspace-file/too-large',
    )
    assert.equal(read, false)
  })

  it('assembles a large text page across the agent line cap', async () => {
    const calls: Array<[number, number]> = []
    const client = {
      async fileRead(_path: string, offset: number, limit: number) {
        calls.push([offset, limit])
        const lines = Math.min(limit, 4_500 - offset + 1 <= 0 ? 0 : 4_500 - offset + 1)
        const bounded = Math.min(limit, Math.max(0, lines))
        return {
          absolutePath: '/remote/a.txt',
          version: 'v',
          bytes: 1,
          offset,
          lines: bounded,
          text: Array.from({ length: bounded }, (_, index) => `line-${offset + index}`).join('\n'),
          eof: offset + bounded >= 4_500,
        }
      },
    }
    const { service, scope, signal } = fixture(client)
    const result = await service.read(scope, 'a.txt', { offset: 1, limit: 4_500 }, signal)
    assert.equal(result.lines, 4_500)
    assert.equal(result.eof, true)
    assert.equal(result.text.split('\n').length, 4_500)
    assert.deepEqual(calls, [[1, 2_000], [2_001, 2_000], [4_001, 500]])
  })
})
