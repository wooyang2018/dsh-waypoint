import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { describe, it } from 'node:test'
import { installRemoteWorkspaceFiles, type RemotePathNamespaces } from '../../src/remote/files.ts'
import { checkPatchContract, describePatchContract } from '../../src/remote/patch-contract.ts'
import { listRemoteDirectories } from '../../src/remote/directory.ts'

/**
 * A mirrored workspace has two path namespaces: the local anchor (this machine's
 * syntax) and the remote POSIX root. `scope.workspaceRoot` is the anchor, so the
 * fixture must build it with the platform's own path rules — a POSIX literal
 * here would be interpreted as a Windows drive-relative path.
 */
const anchor = join(tmpdir(), 'dsh-waypoint-anchor')

/**
 * A workspace table that answers the way the real one does.
 *
 * The real `remoteFileContext` answers for a path at or below a mirror's anchor and
 * for nothing else. A double that answers for *every* path is not a smaller model
 * of that contract but a different one: `classifyDirectory` asks it about each
 * candidate before deciding the namespace, so a table that claims everything
 * classified every path as anchor-owned and the "this path is not ours" branch
 * could not be reached at all.
 *
 * @param workspaceAnchor - the local anchor this workspace owns.
 * @param remoteRoot - the directory it stands in for.
 * @returns the attribution port, with the one method this adapter reads.
 */
function mirrorsFor(workspaceAnchor: string, remoteRoot = '/remote') {
  const base = workspaceAnchor.split('\\').join('/')
  return {
    remoteFileContext(path: string) {
      const normalized = path.split('\\').join('/')
      if (normalized !== base && !normalized.startsWith(`${base}/`)) return undefined
      return { hostId: 'h', remoteRoot, anchor: workspaceAnchor }
    },
  }
}

describe('remote workspace files over the agent', () => {
  it('routes read/stat/list/bytes/watch through the agent when capabilities exist', async () => {
    const service = {
      read: async (
        _scope: unknown, _path: string, _range?: unknown, _signal?: AbortSignal,
      ): Promise<{ absolutePath: string }> => { throw new Error('local read') },
      readBytes: async (
        _scope: unknown, _path: string, _options?: unknown, _signal?: AbortSignal,
      ): Promise<{ data: Buffer }> => { throw new Error('local bytes') },
      stat: async (
        _scope: unknown, _path: string, _signal?: AbortSignal,
      ): Promise<{ absolutePath: string }> => { throw new Error('local stat') },
      list: async (
        _scope: unknown, _path: string, _signal?: AbortSignal,
      ): Promise<{ path: string }> => { throw new Error('local list') },
      changes: async function* (_scope: unknown, _path: string, _signal?: AbortSignal) {
        yield { kind: 'ready' as const }
      },
      search: async (_scope: unknown, _request?: unknown, _signal?: AbortSignal) => ({ matches: [] }),
    }
    const calls: string[] = []
    const client = {
      async fileRead(path: string) { calls.push(`read:${path}`); return { absolutePath: path, version: 'v', bytes: 1, offset: 1, lines: 1, text: 'x', eof: true } },
      async fileBytes(path: string) { calls.push(`bytes:${path}`); return { absolutePath: path, version: 'v', bytes: 1, offset: 0, data: 'eA==', eof: true } },
      async fileStat(path: string) { calls.push(`stat:${path}`); return { absolutePath: path, version: 'v', bytes: 1, type: 'file' as const } },
      async fileList(path: string) { calls.push(`list:${path}`); return { path, entries: [{ name: 'a', type: 'file' as const, size: 1 }], truncated: false } },
      async *followFileChanges(path: string) {
        yield { kind: 'ready' as const }
        yield { kind: 'change' as const, change: { absolutePath: path, version: 'v2' } }
      },
    }
    const hosts = {
      supportsAgent: () => true,
      agentFor: () => client,
    }
    const mirrors = mirrorsFor(anchor)
    const ctx = { get: () => service }
    installRemoteWorkspaceFiles(ctx as never, mirrors as never, hosts as never)
    const scope = { workspaceRoot: anchor }
    assert.equal((await service.read(scope, 'a.txt', { offset: 1, limit: 2 }, new AbortController().signal)).absolutePath, join(anchor, 'a.txt'))
    assert.equal((await service.readBytes(scope, 'a.txt', {}, new AbortController().signal)).data.toString(), 'x')
    assert.equal((await service.stat(scope, 'a.txt', new AbortController().signal)).absolutePath, join(anchor, 'a.txt'))
    assert.equal((await service.list(scope, '', new AbortController().signal)).path, '')
    // The agent always sees the remote POSIX root, never the local anchor.
    assert.deepEqual(calls, ['read:/remote/a.txt', 'stat:/remote/a.txt', 'bytes:/remote/a.txt', 'stat:/remote/a.txt', 'list:/remote'])
    const controller = new AbortController()
    const frames = []
    for await (const frame of service.changes(scope, 'a.txt', controller.signal)) {
      frames.push(frame)
      if (frames.length === 2) {
        controller.abort()
        break
      }
    }
    assert.deepEqual(frames, [
      { kind: 'ready' },
      { kind: 'change', change: { absolutePath: join(anchor, 'a.txt'), version: 'v2' } },
    ])
  })

  it('hands readBytes callers native bytes, not the wire base64 string', async () => {
    // `WorkspaceFileBytes.data` is contractually a Uint8Array. The adapter is the
    // layer that decodes the agent's base64 into bytes, so a caller reaching it
    // through the Host's Gateway receives a Buffer. A browser-side proxy used to
    // sit in front of this and forward the raw wire JSON instead, which silently
    // put a string where every binary consumer expects bytes.
    const service: Record<string, unknown> = {
      read: async (_scope: unknown, _path: string, _range?: unknown, _signal?: AbortSignal) => { throw new Error('local read') },
      readBytes: async (_scope: unknown, _path: string, _options?: unknown, _signal?: AbortSignal) => { throw new Error('local bytes') },
      stat: async (_scope: unknown, _path: string, _signal?: AbortSignal) => { throw new Error('local stat') },
      list: async (_scope: unknown, _path: string, _signal?: AbortSignal) => { throw new Error('local list') },
      changes: async function* (_scope: unknown, _path: string, _signal?: AbortSignal) { yield { kind: 'ready' as const } },
      search: async (_scope: unknown, _request?: unknown, _signal?: AbortSignal) => ({ matches: [] }),
    }
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', bytes: 3, type: 'file' as const } },
      async fileBytes(path: string) { return { absolutePath: path, version: 'v', bytes: 3, offset: 0, data: Buffer.from('abc').toString('base64'), eof: true } },
    }
    const hosts = { supportsAgent: () => true, agentFor: () => client }
    const mirrors = mirrorsFor(anchor)
    installRemoteWorkspaceFiles({ get: () => service } as never, mirrors as never, hosts as never)
    const result = await (service.readBytes as Function)({ workspaceRoot: anchor }, 'a.txt', {}, new AbortController().signal)
    assert.ok(result.data instanceof Uint8Array, 'data must be a Uint8Array, not the base64 wire string')
    assert.equal(Buffer.from(result.data).toString(), 'abc')
    assert.equal(result.absolutePath, join(anchor, 'a.txt'))
  })

  it('decides a local-only absolute path in the namespaces it was installed with', async () => {
    // A mirrored Session's transcript can hold this machine's own absolute paths
    // (the Desktop composer references picked files by path). Such a path has no
    // remote counterpart, so the call must reach the stock service — not the
    // agent, which would name a file the remote does not have, and not a
    // refusal, which is what the sidebar showed as "读取失败" for a local path.
    //
    // Which spellings are "only this machine's" is a property of the client's path
    // namespace, so both arms are asserted here against an installed namespace
    // rather than against the machine running the suite: the Windows arm used to be
    // skipped everywhere but Windows, which in CI meant it never ran.
    /**
     * One adapter over a service that records whether the stock method answered.
     * @param namespaces - path namespaces the adapter was installed with.
     * @param workspaceRoot - anchor in that local namespace.
     * @param path - the path the caller spells.
     * @returns what answered, and in which namespace the agent was addressed.
     */
    async function decide(
      namespaces: RemotePathNamespaces,
      workspaceRoot: string,
      path: string,
    ): Promise<{ stockReads: number; calls: string[] }> {
      let stockReads = 0
      const service = {
        async read(
          _scope: unknown, _path: string, _range: unknown, _signal: AbortSignal,
        ) {
          stockReads += 1
          return { absolutePath: 'local', version: 'v', bytes: 1, offset: 1, lines: 1, text: 'local', eof: true }
        },
        async readBytes(_scope: unknown, _path: string, _options?: unknown, _signal?: AbortSignal) { throw new Error('unused') },
        async stat(_scope: unknown, _path: string, _signal?: AbortSignal) { throw new Error('unused') },
        async list(_scope: unknown, _path: string, _signal?: AbortSignal) { throw new Error('unused') },
        changes(_scope: unknown, _path: string, _signal?: AbortSignal) { throw new Error('unused') },
        async search(_scope: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } },
      }
      const calls: string[] = []
      const client = {
        async fileRead(remote: string) {
          calls.push(`read:${remote}`)
          return { absolutePath: remote, version: 'v', bytes: 1, offset: 1, lines: 1, text: 'remote', eof: true }
        },
      }
      const hosts = { supportsAgent: () => true, agentFor: () => client }
      const mirrors = mirrorsFor(workspaceRoot)
      installRemoteWorkspaceFiles({ get: () => service } as never, mirrors as never, hosts as never, namespaces, namespaces.localPath === posix ? 'linux' : 'win32')
      await service.read(
        { workspaceRoot },
        path,
        { offset: 1, limit: 2 },
        new AbortController().signal,
      )
      return { stockReads, calls }
    }

    const localOnly = String.raw`C:\Users\alice\appdata\plugin.json`

    // A Windows client: the drive letter is absolute there and nowhere else, so the
    // stock service answers and the agent is never addressed.
    const windows = await decide({ localPath: win32, remotePath: posix }, String.raw`C:\work\anchor`, localOnly)
    assert.equal(windows.stockReads, 1, 'the stock service answers a local-only path')
    assert.deepEqual(windows.calls, [], 'the agent is never asked for a path only this machine can spell')

    // A POSIX client: the same text is not absolute, so it is a name inside the
    // mirror and the agent answers — the branch a drive letter cannot reach.
    const linux = await decide({ localPath: posix, remotePath: posix }, '/work/anchor', localOnly)
    assert.equal(linux.stockReads, 0, 'the stock service is not consulted')
    assert.deepEqual(linux.calls, [`read:/remote/${localOnly}`], 'the agent answers for the mirrored name')
  })

  it('decides the namespace through classifyDirectory, not a POSIX-absolute test', async () => {
    // The defect: `targetOf` asked `remotePath.isAbsolute(path)` first and only
    // then tested containment against the remote root. On a POSIX client the local
    // anchor is *itself* POSIX-absolute, so that first branch always matched the
    // mirror's own anchor — and when the anchor happens to sit under the remote root
    // it also passed the containment test, so the anchor was read as a *remote*
    // directory. The sidebar's tree passes absolute anchor paths, so this is the
    // ordinary read path, not a corner: the file came back addressed as
    // `/tmp/anchors/home-ubuntu/sub/a.txt` (the anchor, in the host's world) with a
    // local path that had the anchor doubled onto itself.
    //
    // `classifyDirectory` matches the anchor first for exactly this reason, and every
    // other adapter already went through it. This asserts this one agrees with them.
    const posixAnchor = '/tmp/anchors/home-ubuntu'
    const calls: string[] = []
    const localPaths: string[] = []
    const service = {
      async read(_scope: unknown, path: string, _range?: unknown, _signal?: AbortSignal) {
        return { absolutePath: path }
      },
      async readBytes(_scope: unknown, _path: string, _options?: unknown, _signal?: AbortSignal) { throw new Error('unused') },
      async stat(_scope: unknown, _path: string, _signal?: AbortSignal) { throw new Error('unused') },
      async list(_scope: unknown, _path: string, _signal?: AbortSignal) { throw new Error('unused') },
      async *changes(_scope: unknown, _path: string, _signal?: AbortSignal) { throw new Error('unused') },
      async search(_scope: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } },
    }
    const client = {
      async fileRead(remote: string) {
        calls.push(remote)
        return { absolutePath: remote, version: 'v', bytes: 1, offset: 1, lines: 1, text: 'x', eof: true }
      },
    }
    const hosts = { supportsAgent: () => true, agentFor: () => client }
    installRemoteWorkspaceFiles(
      { get: () => service } as never,
      mirrorsFor(posixAnchor, '/tmp') as never,
      hosts as never,
      { localPath: posix, remotePath: posix },
      'linux',
    )

    // The tree addresses the file by its absolute local path. The host must be asked
    // for the same place in *its* world — one translation, not the anchor verbatim.
    const result = await service.read(
      { workspaceRoot: posixAnchor },
      `${posixAnchor}/sub/a.txt`,
      { offset: 1, limit: 2 },
      new AbortController().signal,
    )
    localPaths.push(result.absolutePath)
    assert.deepEqual(calls, ['/tmp/sub/a.txt'], 'the anchor is translated, not forwarded')
    assert.deepEqual(localPaths, [`${posixAnchor}/sub/a.txt`], 'and the local spelling stays the caller\'s')
  })

  it('restores prototype methods and leaves a foreign replacement alone', async () => {
    // Mirrors the stock shape: implementations live on the prototype, so the
    // service has no own property for them. Restoring must delete our own
    // property (revealing the prototype method again), not pin a bound copy.
    class StockService {
      async read(_scope: unknown, _path: string, _range?: unknown, _signal?: AbortSignal) { return 'stock-read' }
      async readBytes(_scope: unknown, _path: string, _options?: unknown, _signal?: AbortSignal) { return 'stock-bytes' }
      async stat(_scope: unknown, _path: string, _signal?: AbortSignal) { return 'stock-stat' }
      async list(_scope: unknown, _path: string, _signal?: AbortSignal) { return 'stock-list' }
      async *changes(_scope: unknown, _path: string, _signal?: AbortSignal) { yield { kind: 'ready' as const } }
      async search(_scope: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } }
    }
    const service = new StockService()
    assert.equal(Object.hasOwn(service, 'list'), false, 'precondition: stock methods are inherited')
    const stockList = service.list
    const hosts = { supportsAgent: () => false, agentFor: () => { throw new Error('unused') } }
    const mirrors = { remoteFileContext: () => undefined }
    const restore = installRemoteWorkspaceFiles({ get: () => service } as never, mirrors as never, hosts as never)
    assert.notEqual(service.list, stockList, 'install must replace the method')

    // A later adapter taking one slot must survive our restore.
    const foreign = async () => 'someone-else'
    service.read = foreign
    restore()
    assert.equal(service.list, stockList, 'an untouched slot falls back to the prototype method')
    assert.equal(service.read, foreign, 'a slot replaced after install is not clobbered')
    restore()
    assert.equal(service.list, stockList, 'restoring twice is a no-op')
  })
})

describe('patch contract', () => {
  it('reports every missing method by name instead of failing silently', () => {
    const complete = {
      read() {}, readBytes() {}, stat() {}, list() {}, search() {}, changes() {},
    }
    assert.deepEqual(checkPatchContract(complete), { active: true, missing: [] })

    const partial = { read() {}, stat() {}, list() {} }
    const report = checkPatchContract(partial)
    assert.equal(report.active, false)
    assert.deepEqual(report.missing.map(item => `${item.method}:${item.reason}`), [
      'readBytes:absent',
      'search:absent',
      'changes:absent',
    ])
    assert.match(describePatchContract(report), /readBytes: absent/u)
  })

  it('treats a non-callable slot as a contract failure', () => {
    const service = { read() {}, readBytes() {}, stat() {}, list() {}, search() {}, changes: 'nope' }
    assert.deepEqual(checkPatchContract(service).missing, [{ method: 'changes', reason: 'not-callable' }])
  })
})

describe('remote directory picker over the agent', () => {
  it('uses the agent listing when directory.list is advertised', async () => {
    const hosts = {
      supportsAgent: () => true,
      agentFor: () => ({ listDirectories: async (path: string) => ({ path, parent: '/', entries: [{ name: 'p', path: '/p' }], truncated: false }) }),
    }
    const listing = await listRemoteDirectories(hosts as never, 'h', '/p')
    assert.deepEqual(listing.entries, [{ name: 'p', path: '/p' }])
  })
})

import { RemoteTerminals } from '../../src/remote/terminal.ts'

describe('remote terminal over the agent', () => {
  it('creates, lists, inputs, attaches, and closes through the agent client', async () => {
    const calls: string[] = []
    const info = {
      id: 't1',
      title: 'T',
      shell: { path: '/bin/bash', name: 'bash', args: [] },
      cwd: '/remote/work',
      cols: 80,
      rows: 24,
      state: 'running' as const,
      exitCode: null,
    }
    const client = {
      async createTerminal(request: { id?: string }) { calls.push(`create:${request.id ?? ''}`); return info },
      async listTerminals() { return [info] },
      async terminalInput(id: string, input: { type: string }) { calls.push(`input:${id}:${input.type}`) },
      async renameTerminal(id: string, title: string) { calls.push(`rename:${id}:${title}`) },
      async closeTerminal(id: string) { calls.push(`close:${id}`) },
      async *attachTerminal() {
        yield { type: 'snapshot' as const, sequence: 0, screen: '', info, writable: true }
        yield { type: 'output' as const, sequence: 1, data: 'hello' }
      },
    }
    const hosts = {
      supportsAgent: () => true,
      agentFor: () => client,
      hostInfoFor: () => ({ loginShell: '/bin/zsh' }),
    }
    const sessions = { get: () => ({ header: { cwd: '/anchor/work' } }) }
    const ctx = { get: (name: string) => name === 'sessions' ? sessions : undefined }
    const mirrors = { remoteFileContext: () => ({ hostId: 'h', remoteRoot: '/remote/work' }) }
    const terminals = new RemoteTerminals(ctx as never, hosts as never, mirrors as never)
    assert.equal(terminals.shells('s1')[0]?.path, '/bin/zsh')
    const created = await terminals.create('s1', { id: 't1' })
    assert.equal(created.id, 't1')
    assert.equal(created.origin, 'user')
    assert.equal(created.control, 'user')
    const listed = (await terminals.list('s1'))[0]
    assert.equal(listed?.id, 't1')
    assert.equal(listed?.origin, 'user')
    assert.equal(listed?.control, 'user')
    await terminals.input('t1', { type: 'write', sequence: 1, data: 'echo hi\n' })
    await terminals.rename('t1', 'new')
    const frames = []
    for await (const frame of terminals.attach('t1', new AbortController().signal)) frames.push(frame.type)
    assert.deepEqual(frames, ['snapshot', 'output'])
    await terminals.close('t1')
    assert.deepEqual(calls, ['create:t1', 'input:t1:write', 'rename:t1:new', 'close:t1'])
  })

  it('asks the agent again when a reused id belongs to a finished terminal', async () => {
    // The agent keeps a finished terminal for a refresh, so this side can hold a
    // record whose shell is gone. Returning it made `create` answer with a dead
    // terminal, and the caller's next `input` failed against it.
    const calls: string[] = []
    const infoFor = (state: 'running' | 'exited') => ({
      id: 't1',
      title: 'T',
      shell: { path: '/bin/bash', name: 'bash', args: [] },
      cwd: '/remote/work',
      cols: 80,
      rows: 24,
      state,
      exitCode: null,
    })
    const client = {
      async createTerminal(request: { id?: string }) {
        calls.push(`create:${request.id ?? ''}`)
        return infoFor(calls.length === 1 ? 'exited' : 'running')
      },
      async listTerminals() { return [] },
    }
    const hosts = { supportsAgent: () => true, agentFor: () => client, hostInfoFor: () => undefined }
    const sessions = { get: () => ({ header: { cwd: '/anchor/work' } }) }
    const ctx = { get: (name: string) => name === 'sessions' ? sessions : undefined }
    const mirrors = { remoteFileContext: () => ({ hostId: 'h', remoteRoot: '/remote/work' }) }
    const terminals = new RemoteTerminals(ctx as never, hosts as never, mirrors as never)
    assert.equal((await terminals.create('s1', { id: 't1' })).state, 'exited')
    assert.equal((await terminals.create('s1', { id: 't1' })).state, 'running')
    assert.deepEqual(calls, ['create:t1', 'create:t1'])
  })

  it('prunes one host\'s roster without touching another host\'s terminals', async () => {
    // `listTerminals` answers one host's whole roster, so only that host's
    // records may be judged by it. Pruning every key is what emptied the other
    // host's list the moment this one polled, and the reload loop only refreshes
    // survivors, so nothing ever put them back.
    const calls: string[] = []
    const infoFor = (host: string, id: string) => ({
      id,
      title: `${host} ${id}`,
      shell: { path: '/bin/bash', name: 'bash', args: [] },
      cwd: `/remote/${host}`,
      cols: 80,
      rows: 24,
      state: 'running' as const,
      exitCode: null,
    })
    const clients: Record<string, unknown> = {
      'host-a': {
        async createTerminal(request: { id?: string }) {
          calls.push(`a:create:${request.id ?? ''}`)
          return infoFor('host-a', request.id ?? '')
        },
        async listTerminals() { calls.push('a:list'); return [infoFor('host-a', 'a1')] },
        async terminalInput(id: string) { calls.push(`a:input:${id}`) },
        async closeTerminal(id: string) { calls.push(`a:close:${id}`) },
      },
      'host-b': {
        async createTerminal(request: { id?: string }) {
          calls.push(`b:create:${request.id ?? ''}`)
          return infoFor('host-b', request.id ?? '')
        },
        async listTerminals() { calls.push('b:list'); return [infoFor('host-b', 'b1')] },
        async terminalInput(id: string) { calls.push(`b:input:${id}`) },
        async closeTerminal(id: string) { calls.push(`b:close:${id}`) },
      },
    }
    const sessions = { get: (id: string) => ({ header: { cwd: `/anchor/${id}` } }) }
    const ctx = { get: (name: string) => name === 'sessions' ? sessions : undefined }
    const mirrors = {
      remoteFileContext: (cwd: string) => cwd.endsWith('s-a')
        ? { hostId: 'host-a', remoteRoot: '/remote/host-a', anchor: '/anchor/s-a' }
        : { hostId: 'host-b', remoteRoot: '/remote/host-b', anchor: '/anchor/s-b' },
    }
    const hosts = {
      supportsAgent: () => true,
      agentFor: (hostId: string) => clients[hostId],
      hostInfoFor: () => ({ loginShell: '/bin/bash' }),
    }
    const terminals = new RemoteTerminals(ctx as never, hosts as never, mirrors as never)
    await terminals.create('s-a', { id: 'a1' })
    await terminals.create('s-b', { id: 'b1' })

    const listed = await terminals.list('s-a')
    assert.deepEqual(listed.map(item => item.id), ['a1'], 'only this Session\'s roster is returned')
    assert.ok(!listed.some(item => item.id === 'b1'), 'another host\'s terminal never leaks into the answer')

    // The other host's record survived the prune, so its PTY is still addressable
    // even though its Session is not the one asking.
    await terminals.input('b1', { type: 'write', sequence: 2, data: 'echo hi\n' })
    assert.ok(calls.includes('b:input:b1'), 'the surviving record still routes input')
  })
})
