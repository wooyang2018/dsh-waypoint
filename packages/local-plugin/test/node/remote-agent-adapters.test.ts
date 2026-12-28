import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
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
        _scope: unknown, _location: unknown, _range?: unknown, _signal?: AbortSignal,
      ): Promise<{ absolutePath: string }> => { throw new Error('local read') },
      readBytes: async (
        _scope: unknown, _location: unknown, _options?: unknown, _signal?: AbortSignal,
      ): Promise<{ data: Buffer }> => { throw new Error('local bytes') },
      stat: async (
        _scope: unknown, _location: unknown, _signal?: AbortSignal,
      ): Promise<{ absolutePath: string }> => { throw new Error('local stat') },
      list: async (
        _scope: unknown, _location: unknown, _signal?: AbortSignal,
      ): Promise<{ path: string }> => { throw new Error('local list') },
      changes: async function* (_scope: unknown, _location: unknown, _signal?: AbortSignal) {
        yield { kind: 'ready' as const }
      },
      search: async (_scope: unknown, _location: unknown, _request?: unknown, _signal?: AbortSignal) => ({ matches: [] }),
    }
    const calls: string[] = []
    const client = {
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
    assert.equal((await service.read(scope, { path: 'a.txt' }, { offset: 1, limit: 2 }, new AbortController().signal)).absolutePath, join(anchor, 'a.txt'))
    assert.equal((await service.readBytes(scope, { path: 'a.txt' }, {}, new AbortController().signal)).data.toString(), 'x')
    assert.equal((await service.stat(scope, { path: 'a.txt' }, new AbortController().signal)).absolutePath, join(anchor, 'a.txt'))
    assert.equal((await service.list(scope, { path: '' }, new AbortController().signal)).path, '')
    // The agent always sees the remote POSIX root, never the local anchor.
    // `read` and `readBytes` each sweep the file through `fileBytes`; `stat`
    // and `list` are their own calls. A complete `readBytes` learns the file's
    // type and size from the first `fileBytes` page rather than a prior `stat`.
    assert.deepEqual(calls, ['bytes:/remote/a.txt', 'stat:/remote/a.txt', 'bytes:/remote/a.txt', 'stat:/remote/a.txt', 'list:/remote'])
    const controller = new AbortController()
    const frames = []
    for await (const frame of service.changes(scope, { path: 'a.txt' }, controller.signal)) {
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
      read: async (_scope: unknown, _location: unknown, _range?: unknown, _signal?: AbortSignal) => { throw new Error('local read') },
      readBytes: async (_scope: unknown, _location: unknown, _options?: unknown, _signal?: AbortSignal) => { throw new Error('local bytes') },
      stat: async (_scope: unknown, _location: unknown, _signal?: AbortSignal) => { throw new Error('local stat') },
      list: async (_scope: unknown, _location: unknown, _signal?: AbortSignal) => { throw new Error('local list') },
      changes: async function* (_scope: unknown, _location: unknown, _signal?: AbortSignal) { yield { kind: 'ready' as const } },
      search: async (_scope: unknown, _location: unknown, _request?: unknown, _signal?: AbortSignal) => ({ matches: [] }),
    }
    const client = {
      async fileStat(path: string) { return { absolutePath: path, version: 'v', bytes: 3, type: 'file' as const } },
      async fileBytes(path: string) { return { absolutePath: path, version: 'v', bytes: 3, offset: 0, data: Buffer.from('abc').toString('base64'), eof: true } },
    }
    const hosts = { supportsAgent: () => true, agentFor: () => client }
    const mirrors = mirrorsFor(anchor)
    installRemoteWorkspaceFiles({ get: () => service } as never, mirrors as never, hosts as never)
    const result = await (service.readBytes as Function)({ workspaceRoot: anchor }, { path: 'a.txt' }, {}, new AbortController().signal)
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
          _scope: unknown, _location: unknown, _range: unknown, _signal: AbortSignal,
        ) {
          stockReads += 1
          return { absolutePath: 'local', version: 'v', bytes: 1, offset: 1, lines: 1, text: 'local', eof: true }
        },
        async readBytes(_scope: unknown, _location: unknown, _options?: unknown, _signal?: AbortSignal) { throw new Error('unused') },
        async stat(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
        async list(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
        changes(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
        async search(_scope: unknown, _location: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } },
      }
      const calls: string[] = []
      const client = {
        async fileBytes(remote: string) {
          calls.push(`bytes:${remote}`)
          return { absolutePath: remote, version: 'v', bytes: 1, offset: 0, data: Buffer.from('remote').toString('base64'), eof: true }
        },
      }
      const hosts = { supportsAgent: () => true, agentFor: () => client }
      const mirrors = mirrorsFor(workspaceRoot)
      installRemoteWorkspaceFiles({ get: () => service } as never, mirrors as never, hosts as never, namespaces, namespaces.localPath === posix ? 'linux' : 'win32')
      await service.read(
        { workspaceRoot },
        { path },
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
    assert.deepEqual(linux.calls, [`bytes:/remote/${localOnly}`], 'the agent answers for the mirrored name')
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
      async read(_scope: unknown, location: { path: string }, _range?: unknown, _signal?: AbortSignal) {
        return { absolutePath: location.path }
      },
      async readBytes(_scope: unknown, _location: unknown, _options?: unknown, _signal?: AbortSignal) { throw new Error('unused') },
      async stat(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
      async list(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
      async *changes(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
      async search(_scope: unknown, _location: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } },
    }
    const client = {
      async fileBytes(remote: string) {
        calls.push(remote)
        return { absolutePath: remote, version: 'v', bytes: 1, offset: 0, data: 'eA==', eof: true }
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
      { path: `${posixAnchor}/sub/a.txt` },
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
      async read(_scope: unknown, _location: unknown, _range?: unknown, _signal?: AbortSignal) { return 'stock-read' }
      async readBytes(_scope: unknown, _location: unknown, _options?: unknown, _signal?: AbortSignal) { return 'stock-bytes' }
      async stat(_scope: unknown, _location: unknown, _signal?: AbortSignal) { return 'stock-stat' }
      async list(_scope: unknown, _location: unknown, _signal?: AbortSignal) { return 'stock-list' }
      async *changes(_scope: unknown, _location: unknown, _signal?: AbortSignal) { yield { kind: 'ready' as const } }
      async search(_scope: unknown, _location: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } }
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

const shellInfo = {
  id: 't1', title: 'bash', shell: { path: '/bin/bash', name: 'bash', args: [] },
  cwd: '/remote/work', cols: 80, rows: 24, state: 'running' as const, exitCode: null,
  origin: 'user' as const, control: 'user' as const,
}

const freshStateDir = (): string => mkdtempSync(join(tmpdir(), 'dsh-waypoint-terminal-state-'))

function terminalHarness() {
  const calls: string[] = []
  const client = {
    async createTerminal(sessionId: string, request: { id: string; cols: number; rows: number }) {
      calls.push(`create:${sessionId}:${request.id}`)
      return { ...shellInfo, id: request.id }
    },
    async listTerminals(sessionId: string) { calls.push(`list:${sessionId}`); return [shellInfo] },
    async terminalEnvironment(sessionId: string) {
      calls.push(`environment:${sessionId}`)
      return { cwd: '/remote/current', maxInputBytes: 2048, maxBufferedBytes: 4096, maxCols: 120, maxRows: 40, scrollback: 500 }
    },
    async terminalShells(sessionId: string) { calls.push(`shells:${sessionId}`); return [{ path: '/bin/zsh', name: 'zsh', args: [] }] },
    async *watchTerminals(sessionId: string) { calls.push(`watch:${sessionId}`); yield [shellInfo] },
    async terminalInput(sessionId: string, id: string, attachment: string, commands: { type: string }[]) {
      calls.push(`input:${sessionId}:${id}:${attachment}:${commands.map(command => command.type).join(',')}`)
    },
    async renameTerminal(sessionId: string, id: string, title: string) { calls.push(`rename:${sessionId}:${id}:${title}`) },
    async closeTerminal(sessionId: string, id: string) { calls.push(`close:${sessionId}:${id}`) },
    async *retainTerminal(sessionId: string, id: string) { calls.push(`retain:${sessionId}:${id}`); yield { type: 'retained' as const } },
    async *attachTerminal(sessionId: string, id: string, attachment: string) {
      calls.push(`attach:${sessionId}:${id}:${attachment}`)
      yield { type: 'snapshot' as const, sequence: 0, screen: '', info: shellInfo, writable: true }
      yield { type: 'ack' as const, sequence: 1 }
    },
    async readTerminalScreen(sessionId: string, id: string) {
      calls.push(`readScreen:${sessionId}:${id}`)
      return { text: 'hello', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
    },
    async terminalActivity(sessionId: string, id: string) { calls.push(`activity:${sessionId}:${id}`); return 'busy' as const },
    async terminalHandBack(sessionId: string, id: string, confirmed: boolean) {
      calls.push(`handBack:${sessionId}:${id}:${String(confirmed)}`)
      return 'returned' as const
    },
  }
  const hosts = {
    securityState: () => ({ effective: { allowRemoteTerminal: true } }),
    supportsAgent: (_hostId: string, capability: string) => capability === 'terminal.native' || capability === 'host.info',
    agentFor: () => client,
  }
  const mirrors = {
    mirrorFor: (localSessionId: string) => localSessionId === 's1' ? { hostId: 'h', remoteSessionId: 'remote-s1' } : undefined,
    remoteFileContext: () => ({ hostId: 'h', remoteRoot: '/remote/work' }),
  }
  const workingDirectory = { get: () => '/anchor/work' }
  const ctx = { get: (name: string) => name === 'workingDirectory' ? workingDirectory : undefined, logger: { debug() {} } }
  return {
    calls,
    terminals: new RemoteTerminals(ctx as never, hosts as never, mirrors as never, freshStateDir()),
    hosts,
    mirrors,
  }
}

describe('remote terminal over the agent', () => {
  it('routes every native terminal operation by mirrorFor and forwards native frames unchanged', async () => {
    const { calls, terminals } = terminalHarness()
    assert.deepEqual(await terminals.shells('s1'), [{ path: '/bin/zsh', name: 'zsh', args: [] }])
    const created = await terminals.create('s1', { id: 't1', cols: 80, rows: 24 })
    assert.equal(created.id, 't1')
    assert.equal(created.origin, 'user')
    assert.equal((await terminals.list('s1'))[0]?.id, 't1')
    const watched = []
    for await (const roster of terminals.watch('s1', new AbortController().signal)) watched.push(roster)
    assert.equal(watched[0]?.[0]?.id, 't1')
    const retained = []
    for await (const frame of terminals.retain('s1', 't1', new AbortController().signal)) retained.push(frame)
    assert.deepEqual(retained, [{ type: 'retained' }])
    assert.deepEqual(await terminals.readScreen('s1', 't1', { offset: 0, count: 10, maxBytes: 100 }), { text: 'hello', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false })
    assert.equal(await terminals.inspectActivity('s1', 't1'), 'busy')
    assert.equal(await terminals.handBack('s1', 't1', true), 'returned')
    await terminals.input('s1', 't1', 'att-1', [
      { type: 'write', sequence: 1, data: 'echo hi\n', typed: true } as never,
      { type: 'resize', sequence: 2, cols: 100, rows: 30 } as never,
    ])
    await terminals.rename('s1', 't1', 'renamed')
    const frames = []
    for await (const frame of terminals.attach('s1', 't1', 'att-1', new AbortController().signal)) frames.push(frame.type)
    assert.deepEqual(frames, ['snapshot', 'ack'], 'native acknowledgements pass through unchanged')
    await terminals.close('s1', 't1')
    assert.deepEqual(calls, [
      'shells:remote-s1',
      'create:remote-s1:t1',
      'list:remote-s1',
      'watch:remote-s1',
      'retain:remote-s1:t1',
      'readScreen:remote-s1:t1',
      'activity:remote-s1:t1',
      'handBack:remote-s1:t1:true',
      'input:remote-s1:t1:att-1:write,resize',
      'rename:remote-s1:t1:renamed',
      'attach:remote-s1:t1:att-1',
      'close:remote-s1:t1',
    ])
  })

  it('synthesizes a synchronous environment and refreshes it from the native controller', async () => {
    const { terminals } = terminalHarness()
    const agent = { id: 's1', session: { header: { cwd: '/anchor/work' } } }
    const first = terminals.environment(agent as never)
    assert.equal(first.cwd, '/remote/work')
    assert.equal(first.maxCols, 500, 'DSH native defaults before the first observation')
    await new Promise(resolve => setTimeout(resolve, 0))
    const refreshed = terminals.environment(agent as never)
    assert.equal(refreshed.cwd, '/remote/current')
    assert.equal(refreshed.maxInputBytes, 2048)
    assert.equal(refreshed.maxCols, 120)
    assert.equal(refreshed.scrollback, 500)
  })

  it('refuses a draft mirror and an agent without the native terminal capability', async () => {
    const { terminals: draft } = terminalHarness()
    assert.equal(draft.isMirrored('s1'), true)
    assert.equal(draft.isMirrored('local'), false)
    // A draft mirror has a host but no remote Session yet.
    const mirrors = { mirrorFor: () => ({ hostId: 'h', remoteSessionId: '' }), remoteFileContext: () => undefined }
    const ctx = { get: () => undefined, logger: { debug() {} } }
    const draftTerminals = new RemoteTerminals(ctx as never, { supportsAgent: () => true } as never, mirrors as never, freshStateDir())
    await assert.rejects(() => draftTerminals.list('draft'), (error: any) => error.code === 'terminal/unavailable')
    const oldCtx = { get: () => undefined, logger: { debug() {} } }
    const oldMirrors = { mirrorFor: () => ({ hostId: 'h', remoteSessionId: 'rs' }), remoteFileContext: () => undefined }
    const oldHosts = { securityState: () => ({ effective: { allowRemoteTerminal: true } }), supportsAgent: (_h: string, cap: string) => cap === 'host.info' }
    const oldTerminals = new RemoteTerminals(oldCtx as never, oldHosts as never, oldMirrors as never, freshStateDir())
    await assert.rejects(() => oldTerminals.list('s1'), (error: any) => error.code === 'agent/unavailable' && /does not offer native terminals/u.test(error.message))
  })

  it('closes only the terminals this process created when the security switch turns off', async () => {
    const { calls, terminals } = terminalHarness()
    await terminals.create('s1', { id: 'owned', cols: 80, rows: 24 })
    await terminals.closeOwned()
    assert.deepEqual(calls.filter(call => call.startsWith('close:')), ['close:remote-s1:owned'])
    calls.length = 0
    await terminals.dispose()
    assert.deepEqual(calls, [], 'plugin unload must not close native terminals')
  })

  it('passes remote Agent-owned native terminals through the roster unchanged', async () => {
    const agentTerminal = {
      ...shellInfo, id: 'agent-t1', origin: 'agent' as const, control: 'agent' as const, sandboxMode: 'workspace-write' as const,
    }
    const client = { async listTerminals() { return [agentTerminal] } }
    const hosts = {
      securityState: () => ({ effective: { allowRemoteTerminal: true } }),
      supportsAgent: (_hostId: string, capability: string) => capability === 'terminal.native',
      agentFor: () => client,
    }
    const mirrors = {
      mirrorFor: () => ({ hostId: 'h', remoteSessionId: 'remote-s1' }),
      remoteFileContext: () => undefined,
    }
    const ctx = { get: () => undefined, logger: { warn() {}, debug() {} } }
    const terminals = new RemoteTerminals(ctx as never, hosts as never, mirrors as never, freshStateDir())
    const listed = await terminals.list('s1')
    assert.deepEqual(listed, [agentTerminal], 'origin/control/sandboxMode must survive so the UI can offer takeover and hand-back')
  })
})
