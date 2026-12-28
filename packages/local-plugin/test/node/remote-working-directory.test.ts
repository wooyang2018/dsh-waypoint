import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteWorkingDirectory } from '../../src/remote/working-directory.ts'

const ANCHOR = '/home/dev/.dsh/waypoint/anchors/abc'
const REMOTE_ROOT = '/srv/project'
const REMOTE_CWD = '/srv/project/sub'

/**
 * One fake mirror service.
 *
 * @param options.ambiguous - report the remote path as claimed by two hosts but
 *   attributable to none, which is the shape the ambiguity guard has to see.
 * @param options.remoteSessionId - the remote Session id the mirror record
 *   answers; empty stands in for a draft that has none yet.
 */
function fakeMirrors(options: { ambiguous?: boolean; remoteSessionId?: string } = {}) {
  return {
    remoteFileContext(path: string) {
      if (path === ANCHOR || path.startsWith(`${ANCHOR}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    },
    resolveHostForRemotePath(path: string) {
      if (options.ambiguous === true) return undefined
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`) ? 'host-1' : undefined
    },
    ownsMirroredRemotePath(path: string) {
      if (options.ambiguous === true) return path.startsWith('/')
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)
    },
    hostForRemotePathOnBehalfOf(path: string, _sessionId?: string) {
      if (options.ambiguous === true) return undefined
      return this.resolveHostForRemotePath(path)
    },
    remotePathClaimants(path: string) {
      if (options.ambiguous === true) return ['host-a', 'host-b']
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`) ? ['host-1'] : []
    },
    remoteContextForSessionPath(_sessionId: string, path: string) {
      return this.remoteContextForRemotePath(path, 'host-1')
    },
    remoteContextForRemotePath(path: string, hostId: string) {
      if (hostId !== 'host-1') return undefined
      if (path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    },
    mirrorFor(localSessionId: string) {
      if (localSessionId !== 'mirror-1') return undefined
      return { hostId: 'host-1', remoteSessionId: options.remoteSessionId ?? 'remote-1' }
    },
  }
}

/**
 * One fake agent.
 *
 * @param options.kind - the type `file.stat` reports.
 * @param options.cwd - what `session.snapshot` reports as the remote Session's cwd.
 * @param options.failure - make `file.stat` reject with this error instead.
 * @param options.snapshotFailure - make `session.snapshot` reject with this error instead.
 * @param options.supports - what `supportsAgent` answers for any capability.
 * @param options.commit - canonicalize the path a forwarded `set` commits.
 * @param options.setFailure - make the forwarded `set` reject with this error.
 */
function fakeHosts(options: {
  kind?: 'file' | 'directory' | 'other'
  cwd?: string | null
  failure?: unknown
  snapshotFailure?: unknown
  supports?: boolean
  commit?: (path: string) => string
  setFailure?: unknown
} = {}) {
  const calls: Array<{ op: string; path?: string; sessionId?: string }> = []
  /** One forwarded directory change, as the hosts service received it. */
  const setCalls: Array<{ hostId: string; sessionId: string; path: string }> = []
  const kind = options.kind ?? 'directory'
  const hosts = {
    calls,
    setCalls,
    supportsAgent(_id: string, _capability?: string) { return options.supports ?? true },
    setWorkingDirectory(hostId: string, sessionId: string, path: string) {
      setCalls.push({ hostId, sessionId, path })
      if (options.setFailure !== undefined) return Promise.reject(options.setFailure)
      return Promise.resolve({ cwd: (options.commit ?? (value => value))(path) })
    },
    agentFor(_id: string) {
      return {
        fileStat(path: string) {
          calls.push({ op: 'stat', path })
          if (options.failure !== undefined) return Promise.reject(options.failure)
          return Promise.resolve({
            absolutePath: path,
            version: 'v1',
            type: kind,
            ...kind === 'file' ? { bytes: 3 } : {},
          })
        },
        snapshotSession(sessionId: string) {
          calls.push({ op: 'snapshot', sessionId })
          if (options.snapshotFailure !== undefined) return Promise.reject(options.snapshotFailure)
          return Promise.resolve({ hostId: 'host-1', sessionId, cwd: options.cwd ?? null, events: [], cursor: 0, live: true, workspaceId: null, truncated: false })
        },
      }
    },
  }
  return hosts
}

/** One fake `workingDirectory` service, which records whether the stock methods ran. */
function fakeWorkingDirectory(projection: string) {
  const calls: string[] = []
  const service: any = {
    calls,
    get(_session: unknown) {
      calls.push('get')
      return projection
    },
    async ensure(_agent: unknown, _signal?: AbortSignal) {
      calls.push('ensure')
      return 'local-cwd'
    },
    async set(_agent: unknown, path: string, _signal?: AbortSignal, host?: unknown) {
      calls.push(`set:${path}`)
      if (host !== undefined) calls.push(`host:${String((host as { id?: string } | null)?.id ?? host)}`)
      return path
    },
    async setHost(_agent: unknown, host: { readonly id: string; readonly cwd: string } | null, _signal?: AbortSignal) {
      calls.push(`setHost:${host?.id ?? 'local'}`)
    },
  }
  return service
}

/** The local filesystem, which the adapter must never consult for a mirror. */
function fakeFs() {
  const calls: string[] = []
  return {
    calls,
    async resolve(path: string) { calls.push(`resolve:${path}`); return { targetKey: `local:${path}`, displayPath: path } },
    async stat() { calls.push('stat'); return undefined },
  }
}

function install(service: any, mirrors: any, hosts: any) {
  const fs = fakeFs()
  const ctx = { get: (name: string) => name === 'workingDirectory' ? service : name === 'fs' ? fs : undefined } as any
  const restore = installRemoteWorkingDirectory(ctx, mirrors as any, hosts as any)
  return { restore, fs }
}

/** One mirrored Session: its header cwd is the local anchor by construction. */
function mirrorSession(id = 'mirror-1', cwd = ANCHOR): any {
  return { id, header: { cwd } }
}

/** One ordinary local Session. */
function localSession(): any {
  return { id: 'local-1', header: { cwd: 'C:\\work\\project' } }
}

function agentOf(session: any): any {
  return { session }
}

describe('remote working directory routing', () => {
  it('resolves a mirrored Session through the agent', async () => {
    // The projection is the remote absolute path, because the mirror replays the
    // remote's own `workspace-root/change`. Validating it locally is the whole
    // defect: `/srv/project` does not exist on this machine.
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    const { restore, fs } = install(service, fakeMirrors(), hosts)
    const resolved = await service.ensure(agentOf(mirrorSession()))
    assert.equal(resolved, REMOTE_CWD)
    assert.deepEqual(hosts.calls, [{ op: 'stat', path: REMOTE_CWD }])
    // No local filesystem call at all, and no projection write.
    assert.deepEqual(fs.calls, [])
    assert.deepEqual(service.calls, ['get'])
    restore()
  })

  it('asks the remote Session for its cwd while the projection is still the anchor', async () => {
    // A mirror that has never run a tool holds only its local anchor. The remote
    // Session knows the directory it was created in; the anchor does not.
    const service = fakeWorkingDirectory(ANCHOR)
    const hosts = fakeHosts({ cwd: REMOTE_CWD })
    const { restore } = install(service, fakeMirrors(), hosts)
    assert.equal(await service.ensure(agentOf(mirrorSession())), REMOTE_CWD)
    assert.deepEqual(hosts.calls.map(call => call.op), ['snapshot', 'stat'])
    restore()
  })

  it('caches the remote cwd until the projection changes', async () => {
    const service = fakeWorkingDirectory(ANCHOR)
    const hosts = fakeHosts({ cwd: REMOTE_CWD })
    const { restore } = install(service, fakeMirrors(), hosts)
    const agent = agentOf(mirrorSession())
    await service.ensure(agent)
    await service.ensure(agent)
    // The warm path is the snapshot answer, kept for this projection. The stat is
    // also kept, but only for `WORKING_DIRECTORY_STAT_TTL_MS` — see the TTL case
    // below, which is what pins that half.
    assert.deepEqual(hosts.calls.map(call => call.op), ['snapshot', 'stat'])
    restore()
  })

  it('re-stats once the short confirmation window has passed', async (t) => {
    // `ensure` runs before every tool execution, so a run of tools used to cost one
    // `file.stat` per tool over the same tunnel — the saturation `poll-gate.ts`
    // exists to prevent for polls, on a path with no gate. The TTL that fixes it
    // must not become a permanent "this directory is fine": the point of `ensure`
    // is to answer for *now*, so the answer goes stale on purpose.
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    const service = fakeWorkingDirectory(ANCHOR)
    const hosts = fakeHosts({ cwd: REMOTE_CWD })
    const { restore } = install(service, fakeMirrors(), hosts)
    try {
      const agent = agentOf(mirrorSession())
      await service.ensure(agent)
      await service.ensure(agent)
      assert.deepEqual(hosts.calls.map(call => call.op), ['snapshot', 'stat'], 'a burst of tools is one stat')

      t.mock.timers.tick(1_001)
      await service.ensure(agent)
      assert.deepEqual(
        hosts.calls.map(call => call.op),
        ['snapshot', 'stat', 'stat'],
        'and a second past the window asks the host again',
      )
    } finally { restore() }
  })

  it('delegates every method for a local Session', async () => {
    const service = fakeWorkingDirectory('C:\\work\\project')
    const hosts = fakeHosts()
    const { restore, fs } = install(service, fakeMirrors(), hosts)
    const agent = agentOf(localSession())
    assert.equal(await service.ensure(agent), 'local-cwd')
    assert.equal(service.get(agent.session), 'C:\\work\\project')
    assert.equal(await service.set(agent, 'sub'), 'sub')
    assert.deepEqual(hosts.calls, [])
    // The stock service does its own local I/O; nothing here intercepts it.
    assert.deepEqual(fs.calls, [])
    assert.deepEqual(service.calls, ['ensure', 'get', 'set:sub'])
    restore()
  })

  it('raises WORKING_DIRECTORY_UNAVAILABLE for an absent remote directory', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts({
      failure: Object.assign(new Error('not found: /srv/project/sub'), { code: 'workspace-file/not-found' }),
    })
    const { restore } = install(service, fakeMirrors(), hosts)
    await assert.rejects(
      () => service.ensure(agentOf(mirrorSession())),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.match(error.message, /\/srv\/project\/sub/)
        return true
      },
    )
    // Delegating would have validated the remote path against local disk and
    // committed a recovery that rewrites the projection.
    assert.deepEqual(service.calls, ['get'])
    restore()
  })

  it('reports a snapshot failure in the working-directory vocabulary', async () => {
    // `ensure()` already translates a failed `file.stat` into
    // `WORKING_DIRECTORY_UNAVAILABLE`; the snapshot it reads first was left
    // untranslated, so the hosts service's `host/not-connected` reached a caller
    // that branches on `WORKING_DIRECTORY_*` and fell down an unknown branch.
    const service = fakeWorkingDirectory(ANCHOR)
    const snapshotFailure = Object.assign(new Error('host is not connected'), { code: 'host/not-connected' })
    const hosts = fakeHosts({ snapshotFailure })
    const { restore } = install(service, fakeMirrors(), hosts)
    await assert.rejects(
      () => service.ensure(agentOf(mirrorSession())),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.equal(error.cause, snapshotFailure)
        assert.match(error.message, /not connected/)
        return true
      },
    )
    assert.deepEqual(hosts.calls.map(call => call.op), ['snapshot'])
    restore()
  })

  it('does not wrap a code this adapter already raised', async () => {
    // An agent that does not advertise `session.snapshot` raises
    // `WORKING_DIRECTORY_UNAVAILABLE` from `agentFor` itself. Wrapping it again
    // would stack two messages and point `cause` at the wrong error.
    const service = fakeWorkingDirectory(ANCHOR)
    const hosts = fakeHosts({ supports: false })
    const { restore } = install(service, fakeMirrors(), hosts)
    await assert.rejects(
      () => service.ensure(agentOf(mirrorSession())),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.match(error.message, /does not advertise session\.snapshot/u)
        assert.doesNotMatch(error.message, /could not read the remote working directory/u)
        assert.equal(error.cause, undefined)
        return true
      },
    )
    restore()
  })

  it('raises WORKING_DIRECTORY_UNAVAILABLE when the path is not a directory', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const { restore } = install(service, fakeMirrors(), fakeHosts({ kind: 'file' }))
    await assert.rejects(
      () => service.ensure(agentOf(mirrorSession())),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.match(error.message, /not a directory/)
        return true
      },
    )
    restore()
  })

  it('does not fall through to the local service when the host is unavailable', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const { restore } = install(service, fakeMirrors(), fakeHosts({ failure: new Error('ECONNREFUSED') }))
    await assert.rejects(
      () => service.ensure(agentOf(mirrorSession())),
      (error: any) => error.code === 'WORKING_DIRECTORY_UNAVAILABLE',
    )
    assert.deepEqual(service.calls, ['get'])
    restore()
  })

  it('refuses to guess between two hosts that claim the path', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    // A Session whose header cwd is already remote: the path identifies a host
    // only when exactly one mirrored workspace claims it.
    const { restore } = install(service, fakeMirrors({ ambiguous: true }), hosts)
    await assert.rejects(
      () => service.ensure(agentOf(mirrorSession('mirror-1', REMOTE_ROOT))),
      (error: any) => error.code === 'WORKING_DIRECTORY_UNAVAILABLE',
    )
    assert.deepEqual(hosts.calls, [])
    restore()
  })

  it('forwards set to the host that owns the Session and reports its committed directory', async () => {
    // The remote owns `/cd`. A local commit would rewrite this side's projection
    // while the remote Agent kept running elsewhere; the owner resolves and
    // validates the path and appends `workspace-root/change`, which the
    // mirror replays.
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts({ commit: path => `${path}/canonical` })
    const { restore } = install(service, fakeMirrors(), hosts)
    const committed = await service.set(agentOf(mirrorSession()), '/srv/project/new')
    assert.equal(committed, '/srv/project/new/canonical')
    assert.deepEqual(hosts.setCalls, [{ hostId: 'host-1', sessionId: 'remote-1', path: '/srv/project/new' }])
    // Nothing is written locally: the projection follows the replayed event.
    assert.deepEqual(service.calls, [])
    restore()
  })

  it('translates a directory named by its local anchor before forwarding', async () => {
    // A caller that read the Session's own header holds the anchor, and on POSIX
    // that spelling is absolute too. Forwarding it untranslated asked the host to
    // change into a directory that exists only on this machine.
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    const { restore } = install(service, fakeMirrors(), hosts)
    assert.equal(
      await service.set(agentOf(mirrorSession()), `${ANCHOR}/packages/app`),
      `${REMOTE_ROOT}/packages/app`,
    )
    assert.deepEqual(hosts.setCalls, [{ hostId: 'host-1', sessionId: 'remote-1', path: `${REMOTE_ROOT}/packages/app` }])
    restore()
  })

  it('refuses an anchor that belongs to another host', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    const mirrors = fakeMirrors()
    // A second workspace, so the anchor classifies to a host that is not this
    // Session's: the change would land on a machine the Session does not run on.
    mirrors.remoteFileContext = (path: string) => {
      if (path === '/other/anchor' || path.startsWith('/other/anchor/')) {
        return { hostId: 'host-2', remoteRoot: '/srv/other', anchor: '/other/anchor' }
      }
      if (path === ANCHOR || path.startsWith(`${ANCHOR}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: ANCHOR }
      }
      return undefined
    }
    const { restore } = install(service, mirrors, hosts)
    await assert.rejects(
      () => service.set(agentOf(mirrorSession()), '/other/anchor/w'),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.match(error.message, /host-2/u)
        return true
      },
    )
    assert.deepEqual(hosts.setCalls, [])
    restore()
  })

  it('forwards a relative or local-only spelling unchanged', async () => {
    // `cd sub` resolves on the host against its own cwd, and a drive letter cannot
    // name a remote directory at all: both travel verbatim and the host answers.
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    const { restore } = install(service, fakeMirrors(), hosts)
    await service.set(agentOf(mirrorSession()), 'sub')
    await service.set(agentOf(mirrorSession()), 'C:\\project')
    assert.deepEqual(hosts.setCalls.map(call => call.path), ['sub', 'C:\\project'])
    restore()
  })

  it('refuses set for a draft mirror, which has no remote Session to change', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    const { restore } = install(service, fakeMirrors({ remoteSessionId: '' }), hosts)
    await assert.rejects(
      () => service.set(agentOf(mirrorSession()), 'elsewhere'),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_REMOTE')
        assert.match(error.message, /no remote Session/iu)
        return true
      },
    )
    assert.deepEqual(hosts.setCalls, [])
    assert.deepEqual(service.calls, [])
    restore()
  })

  it('lets a Session under an anchor without a mirror record change its directory locally', async () => {
    // A local subagent of a mirrored parent has exactly this shape: its header
    // names the anchor, but this process owns its log. The stock service is the
    // right writer, and its validation still reaches the owning host because
    // `ctx.fs` routes a remote path there. Refusing instead is what reported a
    // subagent's own directory setup as "this draft has no remote Session".
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts()
    const { restore } = install(service, fakeMirrors(), hosts)
    const child = { id: 'child-1', header: { cwd: ANCHOR } }
    assert.equal(await service.set(agentOf(child), REMOTE_CWD), REMOTE_CWD)
    assert.deepEqual(hosts.setCalls, [], 'nothing is forwarded: no remote Session can be changed')
    assert.deepEqual(service.calls, [`set:${REMOTE_CWD}`], 'the stock writer committed it')
    restore()
  })

  it('refuses set when the agent predates the route instead of falling back locally', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts({ supports: false })
    const { restore } = install(service, fakeMirrors(), hosts)
    await assert.rejects(
      () => service.set(agentOf(mirrorSession()), '/srv/project/new'),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.match(error.message, /reinstall/iu)
        return true
      },
    )
    assert.deepEqual(hosts.setCalls, [])
    assert.deepEqual(service.calls, [])
    restore()
  })

  it('maps the host\'s not-found refusal onto WORKING_DIRECTORY_NOT_FOUND', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts({
      setFailure: Object.assign(
        new Error('remote agent: working-directory: directory does not exist: "/srv/gone"'),
        { details: { remoteCode: 'working-directory/not-found' } },
      ),
    })
    const { restore } = install(service, fakeMirrors(), hosts)
    await assert.rejects(
      () => service.set(agentOf(mirrorSession()), '/srv/gone'),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_NOT_FOUND')
        assert.match(error.message, /does not exist/)
        return true
      },
    )
    restore()
  })

  it('maps an unrecognised forwarding failure onto WORKING_DIRECTORY_UNAVAILABLE', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const hosts = fakeHosts({ setFailure: new Error('host-1 is not connected') })
    const { restore } = install(service, fakeMirrors(), hosts)
    await assert.rejects(
      () => service.set(agentOf(mirrorSession()), '/srv/project/new'),
      (error: any) => {
        assert.equal(error.code, 'WORKING_DIRECTORY_UNAVAILABLE')
        assert.match(error.message, /not connected/)
        return true
      },
    )
    restore()
  })

  it('drops the cached remote cwd after a committed change', async () => {
    const service = fakeWorkingDirectory(ANCHOR)
    const hosts = fakeHosts({ cwd: REMOTE_CWD })
    const { restore } = install(service, fakeMirrors(), hosts)
    const agent = agentOf(mirrorSession())
    await service.ensure(agent)
    await service.set(agent, '/srv/project/new')
    // The projection has not changed yet (the replayed event has not arrived),
    // so without dropping the cache this would answer the old remote cwd.
    await service.ensure(agent)
    assert.deepEqual(hosts.calls.map(call => call.op), ['snapshot', 'stat', 'snapshot', 'stat'])
    restore()
  })

  it('re-stats a directory the Session returns to, instead of trusting the first visit', async (t) => {
    // The confirmation cache is keyed by Session *and* remote path, so coming back to
    // a directory within the TTL would answer from the stat taken before the Session
    // ever left it — a fact about a directory the Session has since changed away
    // from and back to, and one a host can have made unusable in between. `set`
    // therefore drops every confirmation for that Session, not just the current key.
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    const service = fakeWorkingDirectory(ANCHOR)
    const hosts = fakeHosts({ cwd: REMOTE_CWD })
    const { restore } = install(service, fakeMirrors(), hosts)
    try {
      const agent = agentOf(mirrorSession())
      await service.ensure(agent)
      await service.set(agent, '/srv/project/other')
      await service.set(agent, REMOTE_CWD)
      await service.ensure(agent)
      assert.deepEqual(
        hosts.calls.map(call => call.op),
        ['snapshot', 'stat', 'snapshot', 'stat'],
        'the second visit to /srv/project/sub asked the host again',
      )
    } finally { restore() }
  })

  it('leaves the projection read untouched', () => {
    // `get` is a pure projection read. Rewriting it here would be the second
    // writer the module header rules out.
    const service = fakeWorkingDirectory(ANCHOR)
    const { restore } = install(service, fakeMirrors(), fakeHosts())
    assert.equal(service.get(mirrorSession()), ANCHOR)
    assert.deepEqual(service.calls, ['get'])
    restore()
  })

  it('restores every replaced method', async () => {
    const service = fakeWorkingDirectory(REMOTE_CWD)
    const before = { get: service.get, ensure: service.ensure, set: service.set }
    const { restore } = install(service, fakeMirrors(), fakeHosts())
    assert.notEqual(service.ensure, before.ensure)
    restore()
    restore()
    assert.equal(service.get, before.get)
    assert.equal(service.ensure, before.ensure)
    assert.equal(service.set, before.set)
  })
})
