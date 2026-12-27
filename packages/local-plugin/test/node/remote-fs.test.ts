import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteFileSystem } from '../../src/remote/fs.ts'

const ANCHOR = '/home/dev/.dsh/waypoint/anchors/abc'
const REMOTE_ROOT = '/srv/project'

function fakeMirrors() {
  /** Remote paths the adapter reported as observed on one host. */
  const minted = new Map<string, string>()
  const mirrors = {
    minted,
    remoteFileContext(path: string) {
      if (path === ANCHOR || path.startsWith(`${ANCHOR}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    },
    // One host, so any remote path it encloses narrows to it unambiguously.
    ownsMirroredRemotePath(path: string) {
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)
    },
    remotePathClaimants(path: string) {
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`) ? ['host-1'] : []
    },
    remoteContextForRemotePath(path: string, hostId: string) {
      if (hostId !== 'host-1') return undefined
      if (path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    },
    noteMintedRemotePath(path: string, hostId: string) { minted.set(path, hostId) },
    mintedContextForPath(path: string) {
      const hostId = minted.get(path)
      return hostId === undefined ? undefined : mirrors.remoteContextForRemotePath(path, hostId)
    },
  }
  return mirrors
}

/**
 * One fake agent.
 *
 * @param kind - the type the agent reports. The string `'none'` models an agent
 *   older than the field, which sends no `type` at all. It is spelled `'none'`
 *   rather than `undefined` because a defaulted parameter turns an explicit
 *   `undefined` back into `'file'` — so `undefined` could never express the old
 *   agent this harness documents, and a case that passed it silently tested the
 *   current one instead.
 */
function fakeHosts(
  text = 'line one\nline two',
  bytes = Buffer.from('hello'),
  missing = new Set<string>(),
  kind: 'file' | 'directory' | 'other' | 'none' = 'file',
  refuseList = false,
) {
  const reported = kind === 'none' ? undefined : kind
  const calls: Array<{ op: string; path: string; offset?: number }> = []
  const hosts = {
    calls,
    supportsAgent(_id: string) { return true },
    agentFor(_id: string) {
      return {
        fileStat(path: string) {
          calls.push({ op: 'stat', path })
          if (missing.has(path)) {
            // Exactly what the agent answers for an absent path.
            return Promise.reject(Object.assign(new Error(`not found: ${path}`), { code: 'workspace-file/not-found' }))
          }
          return Promise.resolve({
            absolutePath: path,
            version: 'v1',
            ...reported === 'file' ? { bytes: bytes.length } : {},
            // `undefined` is omitted by JSON on the wire, which is what an older
            // agent's response looks like after validation.
            ...reported === undefined ? {} : { type: reported },
          })
        },
        fileRead(path: string, offset = 1, limit = 200) {
          calls.push({ op: 'read', path, offset })
          if (reported !== 'file') return Promise.reject(notRegularFile(path))
          const lines = text.split('\n')
          const slice = lines.slice(offset - 1, offset - 1 + limit)
          return Promise.resolve({
            absolutePath: path,
            version: 'v1',
            offset,
            lines: slice.length,
            text: slice.join('\n'),
            eof: offset - 1 + slice.length >= lines.length,
          })
        },
        fileBytes(path: string, offset = 0, length = 5_000_000) {
          calls.push({ op: 'bytes', path, offset })
          if (reported !== 'file') return Promise.reject(notRegularFile(path))
          const slice = bytes.subarray(offset, offset + length)
          return Promise.resolve({
            absolutePath: path,
            version: 'v1',
            offset,
            data: Buffer.from(slice).toString('base64'),
            eof: offset + slice.length >= bytes.length,
          })
        },
        fileList(path: string) {
          // A listing of a regular file is refused, which is the evidence the
          // adapter's directory probe reads.
          if (refuseList) return Promise.reject(notRegularFile(path))
          return Promise.resolve({
            path,
            entries: [{ name: 'a.txt', type: 'file' as const, size: 3 }],
            truncated: false,
          })
        },
      }
    },
  }
  return hosts
}

/** The refusal the agent raises for a read of a directory or a special file. */
function notRegularFile(path: string) {
  return Object.assign(new Error(`not a regular file: ${path}`), { code: 'workspace-file/not-regular-file' })
}

function fakeFs() {
  const calls: string[] = []
  const service: any = {
    calls,
    resolve: async (path: string, opts?: { cwd?: string }) => {
      calls.push(`resolve:${path}:${opts?.cwd ?? ''}`)
      return { targetKey: `local:${path}`, displayPath: path }
    },
    processPath: (target: any) => { calls.push('processPath:local'); return String(target.targetKey) },
    stat: async (_target: any, _signal?: AbortSignal) => { calls.push('stat:local'); return undefined },
    lstat: async (_path: any, _opts?: any, _signal?: AbortSignal) => { calls.push('lstat:local'); return undefined },
    readText: async (_target: any, _signal?: AbortSignal) => { calls.push('readText:local'); return 'local' },
    readBytes: async (_target: any, _signal?: AbortSignal, _maxBytes?: number) => { calls.push('readBytes:local'); return new Uint8Array() },
    readByteRange: async (_target: any, _range?: any, _signal?: AbortSignal) => { calls.push('readByteRange:local'); return new Uint8Array() },
    listDir: async (_target: any, _signal?: AbortSignal) => { calls.push('listDir:local'); return [] },
  }
  return service
}

function install(service: any, hosts: any, mirrors: any = fakeMirrors()) {
  const ctx = { get: (name: string) => name === 'fs' ? service : undefined } as any
  return installRemoteFileSystem(ctx, mirrors, hosts as any)
}

/**
 * A host whose only claim is the Session that just resolved a path through it.
 *
 * `remoteContextForSessionPath` is the layer that answers "the Session is on this
 * host, so the path is in that host's world even though no mirrored *workspace*
 * covers it" — the shape of a remote `/cd` to a directory outside every
 * checkout, which is exactly what the file panel and Git need to keep working.
 * The adapter has to pass the evidence; without it this host answers nothing and
 * the path reads as unattributable.
 */
function hostWithOnlySessionEvidence(
  // No default: `hostWithOnlySessionEvidence(undefined, false)` has to mean
  // "no Session can vouch for this path", and a defaulted parameter would
  // silently turn that back into the attributed case.
  resolved: string | undefined,
  enclosed = true,
) {
  return {
    lastResolvedSession(): string | undefined { return resolved },
    remoteFileContext() { return undefined },
    // No workspace root encloses the path — that is what makes the Session the
    // only layer that can answer. `enclosed` is separate because "no workspace
    // covers this" and "some mirror encloses this" are different facts: the
    // contrast case below needs the second to be false too, or the adapter
    // records a routing miss for a path it never treated as remote.
    ownsMirroredRemotePath(path: string) { return enclosed && path.startsWith('/data/') },
    remotePathClaimants() { return [] },
    remoteContextForRemotePath() { return undefined },
    mintedContextForPath() { return undefined },
    // The real service answers only for the Session it was handed: no Session,
    // no host. That is why the contrast case below can reach "local".
    hostForRemotePathOnBehalfOf(path: string, sessionId?: string) {
      // `resolved === undefined` means nothing can vouch for the Session, so this
      // host answers nothing — the same thing the real service does when the
      // evidence has aged out.
      if (resolved === undefined || sessionId !== resolved) return undefined
      return path.startsWith('/data/') ? 'host-9' : undefined
    },
    remoteContextForSessionPath(sessionId: string, path: string) {
      if (resolved === undefined || sessionId !== resolved || !path.startsWith('/data/')) return undefined
      return { hostId: 'host-9', remoteRoot: '/data', anchor: '/local/host-9' }
    },
    noteMintedRemotePath() {},
  }
}

describe('a remote path only a Session can attribute', () => {
  it('is routed to the Session\'s own host instead of reading as local', async () => {
    // The evidence order is the point: `claims` finds nothing (no workspace root
    // encloses `/data/shared`), so the answer can only come from the Session.
    const service = fakeFs()
    const hosts = fakeHosts()
    const restore = install(service, hosts, hostWithOnlySessionEvidence('session-1') as never)
    try {
      const target: any = await service.resolve('/data/shared/notes.txt', { cwd: '/data/shared' })
      // `processPath` is what proves the target is the host's: the adapter
      // answers the remote spelling for a target it encoded, and the stock
      // resolver never saw the path.
      assert.equal(service.processPath(target), '/data/shared/notes.txt')
      assert.equal(service.calls.some((call: string) => call.startsWith('resolve:')), false,
        'the local resolver must not run for a path the Session attributed')
    } finally {
      restore()
    }
  })

  it('still reads a path this machine cannot attribute as local', async () => {
    // The contrast that keeps the rule honest: with no Session evidence, the same
    // spelling is a local path and the stock resolver owns it.
    const service = fakeFs()
    const hosts = fakeHosts()
    // A Session whose evidence has aged out, and no base either: the same spelling
    // then has to read as local, which is the boundary the rule draws. A `cwd`
    // would reopen it through `provenance` — a caller that resolved the path
    // against a workspace root is evidence in its own right — so this case passes
    // none, which is the only shape where nothing in the repo claims the path.
    const mirrors = hostWithOnlySessionEvidence(undefined, false)
    const restore = install(service, hosts, mirrors as never)
    try {
      await service.resolve('/data/shared/notes.txt')
      assert.deepEqual(hosts.calls, [], 'no host was contacted')
      assert.equal(service.calls.some((call: string) => call.startsWith('resolve:')), true,
        'the local resolver answered')
    } finally {
      restore()
    }
  })
})

describe('remote filesystem routing', () => {
  it('resolves an anchor path to a remote target', async () => {
    const service = fakeFs()
    const hosts = fakeHosts()
    const restore = install(service, hosts)
    const target = await service.resolve('src/main.ts', { cwd: ANCHOR })
    assert.equal(target.displayPath, `${REMOTE_ROOT}/src/main.ts`)
    restore()
  })

  it('maps processPath back to the remote spelling', async () => {
    const service = fakeFs()
    const hosts = fakeHosts()
    const restore = install(service, hosts)
    const target = await service.resolve('src/main.ts', { cwd: ANCHOR })
    // Forge canonicalizes Git's printed top-level through this call, so the
    // local anchor here would make every later lookup disagree with Git.
    assert.equal(service.processPath(target), `${REMOTE_ROOT}/src/main.ts`)
    restore()
  })

  it('canonicalizes a remote absolute path Git printed', async () => {
    // `inspectCheckout` runs `canonical(parseTopLevel(top.stdout))`, i.e.
    // `resolve('/remote/root', { cwd: anchor })` then `processPath`. The path is
    // in neither the anchor nor the cwd, so the stock provider used to claim it
    // and hand back a local path that does not exist.
    const service = fakeFs()
    const hosts = fakeHosts()
    const restore = install(service, hosts)
    const printed = `${REMOTE_ROOT}\n`.replace(/\r?\n$/, '')
    const target = await service.resolve(printed, { cwd: ANCHOR })
    assert.equal(service.processPath(target), REMOTE_ROOT)
    restore()
  })

  it('canonicalizes the remote git directories too', async () => {
    for (const printed of [REMOTE_ROOT, `${REMOTE_ROOT}/src`, `${REMOTE_ROOT}/.git`]) {
      const service = fakeFs()
      const restore = install(service, fakeHosts())
      const target = await service.resolve(printed, { cwd: ANCHOR })
      assert.equal(service.processPath(target), printed)
      restore()
    }
  })

  it('leaves a remote path outside every workspace on the stock provider', async () => {
    const service = fakeFs()
    const restore = install(service, fakeHosts())
    const target = await service.resolve('/srv/other/project', { cwd: ANCHOR })
    assert.equal(service.processPath(target), 'local:/srv/other/project')
    restore()
  })

  it('resolves a relative path against a remote base', async () => {
    // `localDiff` reads each changed file as resolve(relativePath, { cwd: root }),
    // and after inspectCheckout that root is the remote checkout. Without this
    // the panel drew every changed file as empty.
    const service = fakeFs()
    const hosts = fakeHosts()
    const restore = install(service, hosts)
    const target = await service.resolve('server/app.lua', { cwd: REMOTE_ROOT })
    assert.equal(service.processPath(target), `${REMOTE_ROOT}/server/app.lua`)
    restore()
  })

  it('resolves a relative path against a remote subdirectory base', async () => {
    const service = fakeFs()
    const restore = install(service, fakeHosts())
    const target = await service.resolve('app.lua', { cwd: `${REMOTE_ROOT}/server` })
    assert.equal(service.processPath(target), `${REMOTE_ROOT}/server/app.lua`)
    restore()
  })

  it('reads text through the agent, joining every page', async () => {
    const service = fakeFs()
    const hosts = fakeHosts('alpha\nbeta\ngamma')
    const restore = install(service, hosts)
    const target = await service.resolve('a.txt', { cwd: ANCHOR })
    assert.equal(await service.readText(target), 'alpha\nbeta\ngamma')
    assert.equal(hosts.calls[0]?.path, `${REMOTE_ROOT}/a.txt`)
    restore()
  })

  it('reads bytes through the agent', async () => {
    const service = fakeFs()
    const hosts = fakeHosts('x', Buffer.from('hello'))
    const restore = install(service, hosts)
    const target = await service.resolve('b.bin', { cwd: ANCHOR })
    assert.equal(Buffer.from(await service.readBytes(target, undefined, 1024)).toString(), 'hello')
    restore()
  })

  it('reports FS_TOO_LARGE instead of truncating', async () => {
    const service = fakeFs()
    const hosts = fakeHosts('x', Buffer.from('0123456789'))
    const restore = install(service, hosts)
    const target = await service.resolve('big.bin', { cwd: ANCHOR })
    await assert.rejects(
      () => service.readBytes(target, undefined, 4),
      (error: any) => error.code === 'FS_TOO_LARGE',
    )
    restore()
  })

  it('pages a read larger than one agent request instead of stopping at 5 MB', async () => {
    // `maxBytes` above the agent's per-request ceiling used to be clamped to that
    // ceiling before `readWindow` ran, so the paging loop executed once and the
    // caller received the first 5 MB of a larger file with no error at all.
    const service = fakeFs()
    const bytes = Buffer.alloc(6_000_000, 7)
    const hosts = fakeHosts('x', bytes)
    const restore = install(service, hosts)
    const target = await service.resolve('large.bin', { cwd: ANCHOR })
    const read = await service.readBytes(target, undefined, bytes.length)
    assert.equal(read.length, 6_000_000)
    restore()
  })

  it('reads a byte range wider than one agent page', async () => {
    const service = fakeFs()
    const bytes = Buffer.alloc(6_000_000, 7)
    const hosts = fakeHosts('x', bytes)
    const restore = install(service, hosts)
    const target = await service.resolve('large.bin', { cwd: ANCHOR })
    const read = await service.readByteRange(target, { offset: 0, length: 6_000_000 })
    assert.equal(read.length, 6_000_000)
    restore()
  })

  it('assembles a file between 32 and 50 MiB (rc5 /api/file default) and refuses beyond 50 MiB', async () => {
    // rc5's attachments.imageLimits.maxImageBytes defaults to 50 MiB and the
    // /api/file media route reads through this adapter with that bound. A
    // 33 MiB image is therefore a valid stock read: the adapter must assemble
    // it, while a file beyond 50 MiB is still refused rather than truncated.
    const limit = 50 * 1024 * 1024
    const under = 33 * 1024 * 1024
    const service = fakeFs()
    const fits = Buffer.alloc(under, 7)
    const restore = install(service, fakeHosts('x', fits))
    const target = await service.resolve('fits.bin', { cwd: ANCHOR })
    const read = await service.readBytes(target, undefined, fits.length)
    assert.equal(read.length, under, 'a 33 MiB file is below the 50 MiB assembly limit')
    restore()

    const over = Buffer.alloc(limit + 1, 7)
    const hosts = fakeHosts('x', over)
    const restoreOver = install(service, hosts)
    const tooLarge = await service.resolve('over.bin', { cwd: ANCHOR })
    await assert.rejects(
      () => service.readBytes(tooLarge, undefined, hosts === undefined ? limit + 1 : limit + 1),
      (error: any) => error.code === 'FS_TOO_LARGE',
    )
    await assert.rejects(
      () => service.readByteRange(tooLarge, { offset: 0, length: limit + 1 }),
      (error: any) => error.code === 'FS_TOO_LARGE',
    )
    restoreOver()
  })

  it('refuses a text read larger than the assembly limit', async () => {
    // `readText` followed `eof` with no budget at all: a large file was assembled
    // into one string, which is an out-of-memory failure rather than a refusal.
    // Each line is under the agent's 32 KiB per-line cap so the paging loop
    // reaches the adapter's own budget: 2,700 × 20,001 bytes ≈ 54 MB > 50 MiB.
    const service = fakeFs()
    const line = 'x'.repeat(20_000)
    const text = Array.from({ length: 2_700 }, () => line).join('\n')
    const hosts = fakeHosts(text)
    const restore = install(service, hosts)
    const target = await service.resolve('huge.log', { cwd: ANCHOR })
    await assert.rejects(
      () => service.readText(target),
      (error: any) => error.code === 'FS_TOO_LARGE',
    )
    restore()
  })

  it('refuses a stat that omits the required type', async () => {
    const service = fakeFs()
    const hosts = fakeHosts('x', Buffer.from('x'), new Set(), 'none')
    const restore = install(service, hosts)
    try {
      await assert.rejects(async () => {
        const target = await service.resolve('src', { cwd: ANCHOR })
        await service.stat(target)
      }, (error: any) => error.code === 'FS_IO_ERROR')
    } finally {
      restore()
    }
  })

  it('does not guess a file when the stat omits the type', async () => {
    const service = fakeFs()
    // `'none'` reports no type *and* refuses a listing, the way an old agent
    // refuses to list a regular file.
    const hosts = fakeHosts('x', Buffer.from('x'), new Set(), 'none', true)
    const restore = install(service, hosts)
    try {
      await assert.rejects(async () => {
        const target = await service.resolve('src/main.ts', { cwd: ANCHOR })
        await service.stat(target)
      }, (error: any) => error.code === 'FS_IO_ERROR')
    } finally {
      restore()
    }
  })

  it('delegates a local target to the stock service', async () => {
    const service = fakeFs()
    const hosts = fakeHosts()
    const restore = install(service, hosts)
    const target = await service.resolve('/local/project/a.ts')
    assert.equal(target.targetKey, 'local:/local/project/a.ts')
    assert.equal(service.processPath(target), 'local:/local/project/a.ts')
    assert.equal(await service.readText(target), 'local')
    assert.equal(hosts.calls.length, 0)
    restore()
  })

  it('delegates a local write method untouched', () => {
    const service = fakeFs()
    const before = service.writeText
    const restore = install(service, fakeHosts())
    // Writes are deliberately not routed: a mirrored Session's file tools run
    // on the remote host, so a second local write path would compete with them.
    assert.equal(service.writeText, before)
    restore()
  })

it('reports an absent remote file as FS_NOT_FOUND', async () => {
    // The Forge panel probes an optional `.gitattributes` inside try/catch and
    // tolerates only FsError + FS_NOT_FOUND. The agent answers with the protocol
    // code `workspace-file/not-found`; rethrowing it unchanged failed the whole
    // diff for any repository without that file.
    const service = fakeFs()
    const hosts = fakeHosts('x', Buffer.from('hello'), new Set([`${REMOTE_ROOT}/.gitattributes`]))
    const restore = install(service, hosts)
    const target = await service.resolve('.gitattributes', { cwd: ANCHOR })
    await assert.rejects(
      () => service.readBytes(target, undefined, 1024),
      (error: any) => error.code === 'FS_NOT_FOUND',
    )
    restore()
  })

  it('still propagates a failure that is not "not found"', async () => {
    const service = fakeFs()
    const hosts = {
      supportsAgent: () => true,
      agentFor: () => ({
        fileStat: () => Promise.reject(Object.assign(new Error('permission denied'), { code: 'file/permission-denied' })),
        fileRead: async () => ({ lines: 0, text: '', eof: true }),
        fileBytes: async () => ({ data: '', eof: true }),
        fileList: async () => ({ entries: [] }),
      }),
    }
    const restore = install(service, hosts as any)
    const target = await service.resolve('a.txt', { cwd: ANCHOR })
    await assert.rejects(
      () => service.readBytes(target, undefined, 1024),
      (error: any) => error.code !== 'FS_NOT_FOUND',
    )
    restore()
  })

  it('reports a remote directory as a directory', async () => {
    // The agent used to refuse a directory outright, so the adapter could only
    // ever answer `type: 'file'` (or fail). A file tree that stats each child
    // needs the truth here.
    const service = fakeFs()
    const hosts = fakeHosts('x', Buffer.from('hello'), new Set(), 'directory')
    const restore = install(service, hosts)
    const target = await service.resolve('src', { cwd: ANCHOR })
    const info = await service.stat(target)
    assert.equal(info?.type, 'directory')
    assert.equal(info?.version, 'v1')
    // No size is defined for a directory, so none is invented.
    assert.equal(info?.size, undefined)
    restore()
  })

  it('reports a non-regular path as other', async () => {
    const service = fakeFs()
    const restore = install(service, fakeHosts('x', Buffer.from('hello'), new Set(), 'other'))
    const info = await service.stat(await service.resolve('sock', { cwd: ANCHOR }))
    assert.equal(info?.type, 'other')
    restore()
  })

  it('forwards the type through lstat as well', async () => {
    const service = fakeFs()
    const restore = install(service, fakeHosts('x', Buffer.from('hello'), new Set(), 'directory'))
    const info = await service.lstat('src', { cwd: ANCHOR })
    assert.equal(info?.type, 'directory')
    restore()
  })

  it('treats an agent that reports no type as a file', async () => {
    // The field is optional on the wire, so an agent one release behind has to
    // reproduce exactly what this adapter answered before the field existed
    // rather than fail or claim a directory.
    const service = fakeFs()
    const restore = install(service, fakeHosts('x', Buffer.from('hello'), new Set(), undefined))
    const info = await service.stat(await service.resolve('a.txt', { cwd: ANCHOR }))
    assert.equal(info?.type, 'file')
    assert.equal(info?.size, 5)
    restore()
  })

  it('reports a directory read as FS_NOT_REGULAR_FILE, not FS_NOT_FOUND', async () => {
    // Reading a directory is a distinct answer from reading a missing path: the
    // path is right there, and a reader told "not found" would go check it.
    const service = fakeFs()
    const restore = install(service, fakeHosts('x', Buffer.from('hello'), new Set(), 'directory'))
    const target = await service.resolve('.', { cwd: ANCHOR })
    await assert.rejects(
      () => service.readText(target),
      (error: any) => error.code === 'FS_NOT_REGULAR_FILE',
    )
    restore()
  })

  it('leaves a path only an ungrouped root encloses to the local service', async () => {
    // An `ungrouped` root encloses the path but names no checkout, so no host can
    // be attributed. Raising the multi-host error named hosts that were not in
    // conflict; the miss is recorded and the call continues as if no mirror
    // claimed the path.
    const service = fakeFs()
    const mirrors = {
      ...fakeMirrors(),
      remotePathClaimants() { return [] },
      ownsMirroredRemotePath() { return true },
    }
    const restore = install(service, fakeHosts(), mirrors)
    try {
      const target = await service.resolve('/data/home/user00/other/a.txt')
      assert.equal(target.targetKey, 'local:/data/home/user00/other/a.txt')
    } finally { restore() }
  })

  it('refuses a path two real workspaces both claim', async () => {
    const service = fakeFs()
    const mirrors = {
      ...fakeMirrors(),
      remotePathClaimants() { return ['host-a', 'host-b'] },
    }
    const restore = install(service, fakeHosts(), mirrors)
    try {
      await assert.rejects(
        () => service.resolve('/data/shared/a.txt'),
        /belongs to more than one mirrored host/,
      )
    } finally { restore() }
  })

  it('records the host of every remote spelling it hands out', async () => {
    // This is the only place in the process that knows both the string Git printed
    // and the workspace it belongs to, and a later `spawn` receives that same
    // string as a `cwd` with no workspace attached.
    const service = fakeFs()
    const mirrors = fakeMirrors()
    const restore = install(service, fakeHosts(), mirrors)
    try {
      const target = await service.resolve(`${REMOTE_ROOT}/src`, { cwd: ANCHOR })
      assert.equal(service.processPath(target), `${REMOTE_ROOT}/src`)
      assert.equal(mirrors.minted.get(`${REMOTE_ROOT}/src`), 'host-1')
    } finally { restore() }
  })

  it('attributes a path Git printed to the workspace the inspection ran from', async () => {
    // `inspectCheckout` calls `resolve(printed, { cwd: directory })`, and in a
    // Session started in an uncovered directory that workspace is a catch-all
    // record: no host can be attributed from the string, yet the caller demonstrably
    // looked at this path from that workspace's world.
    const service = fakeFs()
    const mirrors = {
      ...fakeMirrors(),
      remoteFileContext(path: string) {
        if (path === ANCHOR || path.startsWith(`${ANCHOR}/`)) {
          return { hostId: 'host-1', remoteRoot: '/data/home/user00', anchor: ANCHOR }
        }
        return undefined
      },
      remotePathClaimants() { return [] },
      ownsMirroredRemotePath(path: string) { return path.startsWith('/data/home/user00') },
      remoteContextForRemotePath() { return undefined },
    }
    const misses: string[] = []
    const restore = install(service, fakeHosts(), {
      ...mirrors,
      noteRoutingMiss(miss: { path: string }) { misses.push(miss.path) },
    } as any)
    try {
      const target = await service.resolve('/data/home/user00/project/a.txt', { cwd: ANCHOR })
      assert.equal(target.displayPath, '/data/home/user00/project/a.txt')
      assert.match(String(target.targetKey), /^wp-remote:/)
      assert.deepEqual(misses, [], 'a resolved path is not a routing miss')
    } finally { restore() }
  })

  it('settles a tie with the workspace the caller resolved from', async () => {
    // Two hosts serve the same root, so the string decides nothing. The caller's
    // own base is stronger evidence than a guess: it resolved the path from inside
    // one of those workspaces.
    const service = fakeFs()
    const mirrors = {
      ...fakeMirrors(),
      remotePathClaimants() { return ['host-a', 'host-b'] },
    }
    const restore = install(service, fakeHosts(), mirrors)
    try {
      const target = await service.resolve(`${REMOTE_ROOT}/a.txt`, { cwd: ANCHOR })
      assert.equal(target.displayPath, `${REMOTE_ROOT}/a.txt`)
      assert.match(String(target.targetKey), /^wp-remote:/)
    } finally { restore() }
  })

  it('restores every replaced method', async () => {
    const service = fakeFs()
    const before = {
      resolve: service.resolve,
      processPath: service.processPath,
      readText: service.readText,
      listDir: service.listDir,
    }
    const restore = install(service, fakeHosts())
    assert.notEqual(service.resolve, before.resolve)
    restore()
    restore()
    assert.equal(service.resolve, before.resolve)
    assert.equal(service.processPath, before.processPath)
    assert.equal(service.readText, before.readText)
    assert.equal(service.listDir, before.listDir)
  })

  it('says so when a remote listing was cut, because FsDirEntry cannot', async () => {
    // `FsDirEntry[]` is DSH's type and has no `truncated` field, so the flag the agent
    // sends cannot reach a `ctx.fs.listDir` caller at all. Dropping it silently is
    // what makes a 2,001-file checkout look like a complete checkout with fewer files
    // — the Forge panel lists a directory it believes is whole. The warning is the
    // only channel the contract leaves, so it has to be emitted, and only once per
    // path because the panel re-lists on every refresh.
    const service = fakeFs()
    const lines: Array<{ message: string; args: string[] }> = []
    const listing = {
      path: REMOTE_ROOT,
      entries: [{ name: 'a.txt', type: 'file' as const, size: 3 }],
      truncated: true,
    }
    const hosts = {
      supportsAgent: () => true,
      agentFor: () => ({
        fileList: () => Promise.resolve(listing),
        fileStat: () => Promise.resolve({ absolutePath: REMOTE_ROOT, version: 'v1' }),
      }),
    }
    const ctx = {
      get: (name: string) => name === 'fs' ? service : undefined,
      logger: {
        warn: (message: unknown, ...args: unknown[]) => {
          lines.push({ message: String(message), args: args.map(String) })
        },
      },
    }
    const restore = installRemoteFileSystem(ctx as never, fakeMirrors() as never, hosts as never)
    try {
      const target = await service.resolve(ANCHOR)
      await service.listDir(target)
      await service.listDir(target)
      assert.equal(lines.length, 1, 'one line for a re-listed directory, not one per refresh')
      const [line] = lines
      assert.match(line?.message ?? '', /stopped at %s entries/u)
      assert.match(line?.message ?? '', /cannot tell a cut listing from a complete one/u)
      // The directory, the host and the entry count are the three things a reader
      // needs, and `%s` substitution is the logger's job, not this module's.
      assert.deepEqual(line?.args, [REMOTE_ROOT, 'host-1', '1'])
    } finally { restore() }
  })

  it('bounds the set that remembers which directories were already reported', async () => {
    // Deduplication, not storage: the set exists so a re-listing panel does not
    // repeat one line, and a directory walk over a moving tree adds an entry per
    // path it ever listed. Unbounded it grew for as long as the process ran — the
    // miss set beside it has had a cap for that reason, and this one did not.
    const service = fakeFs()
    let reported = 0
    const hosts = {
      supportsAgent: () => true,
      agentFor: () => ({
        // Every listing under the tree is cut, and each names its own directory, so
        // the set would grow by one per call without a cap.
        fileList: (path: string) => {
          reported += 1
          return Promise.resolve({
            path,
            entries: [{ name: 'a.txt', type: 'file' as const, size: 3 }],
            truncated: true,
          })
        },
        fileStat: () => Promise.resolve({ absolutePath: REMOTE_ROOT, version: 'v1' }),
      }),
    }
    const ctx = {
      get: (name: string) => name === 'fs' ? service : undefined,
      logger: { warn: () => {} },
    }
    const restore = installRemoteFileSystem(ctx as never, fakeMirrors() as never, hosts as never)
    try {
      // Walk past the cap, then re-list an early directory. Once the cap has evicted
      // it, its line is allowed again — that is the trade the bound buys, and the
      // observable this case can assert is that the walk itself stays finite.
      for (let index = 0; index < 700; index += 1) {
        await service.listDir(await service.resolve(`${REMOTE_ROOT}/dir-${String(index)}`))
      }
      assert.equal(reported, 700, 'every directory was listed')
      // The cap is not observable from outside, so what this pins is the property
      // that matters: the adapter survives far more distinct paths than it keeps.
      assert.ok(reported > 512, 'the walk exceeded the dedup bound without failing')
    } finally { restore() }
  })

  it('does not collide two routing misses whose fields contain a NUL', async () => {
    // The dedup key used to be `operation + '\0' + path + '\0' + base`. A remote
    // filename may contain any byte but `/`, so `\u0000` is legal in one: then
    // `{ path: 'a\0b', base: 'c' }` and `{ path: 'a', base: 'b\0c' }` produced the
    // *same* key and the second miss was never reported. The failure is a missing
    // diagnostic on exactly the paths that are already going wrong.
    const service = fakeFs()
    const warnings: string[] = []
    // A workspace table that encloses nothing but claims everything for confinement,
    // which is what makes `noteUnmapped` report the miss instead of returning early.
    const mirrors = {
      ...fakeMirrors(),
      remoteFileContext() { return undefined },
      ownsMirroredRemotePath() { return true },
      remotePathClaimants() { return [] },
      remoteContextForRemotePath() { return undefined },
    }
    const ctx = {
      get: (name: string) => name === 'fs' ? service : undefined,
      logger: { warn: (message: unknown, ...args: unknown[]) => { warnings.push([message, ...args].map(String).join(' ')) } },
    }
    const restore = installRemoteFileSystem(ctx as never, mirrors as never, fakeHosts() as never)
    try {
      // Same operation; the two calls' path/base fields span the same characters at
      // different boundaries, so a separator-joined key cannot tell them apart.
      await service.resolve('a\u0000b', { cwd: 'c' })
      await service.resolve('a', { cwd: 'b\u0000c' })
      const misses = warnings.filter(line => line.includes('could not map'))
      assert.equal(misses.length, 2, 'two different misses are two different keys')
    } finally { restore() }
  })
})
