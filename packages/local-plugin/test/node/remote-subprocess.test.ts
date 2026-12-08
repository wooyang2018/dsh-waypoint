import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

import { installRemoteSubprocess } from '../../src/remote/subprocess.ts'

const MIRROR_ANCHOR = '/home/dev/.dsh/waypoint/anchors/abc'
const REMOTE_ROOT = '/srv/project'

function fakeMirrors() {
  return {
    remoteFileContext(path: string) {
      if (path === MIRROR_ANCHOR || path.startsWith(`${MIRROR_ANCHOR}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: MIRROR_ANCHOR }
      }
      return undefined
    },
    // One host, so any remote path it encloses narrows to it unambiguously.
    resolveHostForRemotePath(path: string) {
      if (path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)) return 'host-1'
      return undefined
    },
    ownsMirroredRemotePath(path: string) {
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)
    },
    remotePathClaimants(path: string) {
      return path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`) ? ['host-1'] : []
    },
    lastResolvedSession() { return undefined },
    // Nothing has produced this path yet, so provenance never answers.
    mintedContextForPath(_path: string) { return undefined },
  /**
   * What a Session may offer. The real service answers only for its own host or a
   * tie it is part of; this double mirrors that by delegating to the same
   * claimant/context table.
   */
  remoteContextForSessionPath(sessionId: string, path: string) {
    const host = this.hostForRemotePathOnBehalfOf(path, sessionId)
    return host === undefined ? undefined : this.remoteContextForRemotePath(path, host)
  },
    hostForRemotePathOnBehalfOf(path: string, _sessionId?: string) {
      return this.resolveHostForRemotePath(path)
    },
    remoteContextForRemotePath(path: string, hostId: string) {
      if (hostId !== 'host-1') return undefined
      if (path === REMOTE_ROOT || path.startsWith(`${REMOTE_ROOT}/`)) {
        return { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor: MIRROR_ANCHOR }
      }
      return undefined
    },
    // No catch-all record in this fake: the layers name a host only when a real
    // workspace does.
  }
}

function fakeHosts(result: { stdout?: string; stderr?: string; exitCode?: number | null; truncated?: boolean; timedOut?: boolean; failure?: Error } = {}) {
  const calls: Array<{ cwd: string; args: readonly string[]; env?: Record<string, string> }> = []
  const hosts = {
    calls,
    supportsAgent(_id: string, capability: string) { return capability === 'git.exec' },
    agentFor(_id: string) {
      return {
        gitExec(request: { cwd: string; args: readonly string[]; env?: Record<string, string> }) {
          calls.push(request)
          if (result.failure !== undefined) return Promise.reject(result.failure)
          return Promise.resolve({
            stdout: result.stdout ?? 'top\n',
            stderr: result.stderr ?? '',
            exitCode: result.exitCode === undefined ? 0 : result.exitCode,
            truncated: result.truncated ?? false,
            // An agent that predates the field sends no `timedOut` at all, so
            // `undefined` here is the old-agent shape after validation.
            ...result.timedOut === undefined ? {} : { timedOut: result.timedOut },
          })
        },
      }
    },
  }
  return hosts
}

function fakeSubprocess() {
  const calls: Array<{ kind: string; cwd?: string; argv?: readonly string[] }> = []
  const service = {
    calls,
    resolveExecutable: async (command: string) => `/usr/bin/${command}`,
    spawn(spec: any): SubprocessHandle {
      calls.push({ kind: 'local', cwd: spec.cwd, argv: spec.argv })
      return {
        stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
        collected: {},
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        waitForExit: () => Promise.resolve(true),
      }
    },
  }
  return service
}

function spec(cwd: string, argv: string[]) {
  return {
    argv,
    cwd,
    stdio: {
      stdin: 'ignore' as const,
      stdout: { maxBytes: 4096 },
      stderr: { maxBytes: 4096 },
    },
    graceMs: 1_000,
  }
}

describe('remote subprocess routing', () => {
  it('routes a git command in a mirrored workspace to the agent', async () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: `${REMOTE_ROOT}\n` })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const handle = service.spawn(spec(MIRROR_ANCHOR, ['/usr/bin/git', 'rev-parse', '--show-toplevel']))
    const outcome = await handle.done

    assert.equal(outcome.exitCode, 0)
    assert.equal(hosts.calls.length, 1)
    // The anchor is replaced by the remote root, and the executable is dropped
    // from argv because the agent runs its own.
    assert.equal(hosts.calls[0]?.cwd, REMOTE_ROOT)
    assert.deepEqual(hosts.calls[0]?.args, ['rev-parse', '--show-toplevel'])
    assert.equal(service.calls.length, 0, 'the local provider must not be used')
    restore()
  })

  it('maps a subdirectory of the anchor under the remote root', async () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    await service.spawn(spec(`${MIRROR_ANCHOR}/src`, ['git', 'status'])).done
    assert.equal(hosts.calls[0]?.cwd, `${REMOTE_ROOT}/src`)
    restore()
  })

  it('leaves a local working directory on the stock provider', () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    service.spawn(spec('/home/dev/local-project', ['git', 'status']))
    assert.equal(service.calls.length, 1)
    assert.equal(hosts.calls.length, 0)
    restore()
  })

  it('routes a spec whose cwd is already the remote root', async () => {
    // `inspectCheckout` canonicalizes Git's printed top-level and binds the
    // runner to that value, so every later command arrives with a remote cwd.
    // Treating it as local made the panel report "not a checkout".
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    await service.spawn(spec(REMOTE_ROOT, ['git', 'rev-parse', '--show-toplevel'])).done
    assert.equal(service.calls.length, 0, 'the local provider must not be used')
    assert.equal(hosts.calls[0]?.cwd, REMOTE_ROOT, 'the prefix must not be duplicated')
    assert.deepEqual(hosts.calls[0]?.args, ['rev-parse', '--show-toplevel'])
    restore()
  })

  it('maps a remote subdirectory without duplicating the prefix', async () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    await service.spawn(spec(`${REMOTE_ROOT}/src`, ['git', 'status'])).done
    assert.equal(hosts.calls[0]?.cwd, `${REMOTE_ROOT}/src`)
    restore()
  })

  it('forwards the global options the Forge panel prefixes', async () => {
    // The panel never sends a bare subcommand: gitIn() prepends
    // GIT_PREFIX, and its diff argv adds -c core.quotePath=false. The agent
    // validates those, so they must survive the hop unchanged.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const prefix = ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
    await service.spawn(spec(REMOTE_ROOT, ['git', ...prefix, 'rev-parse', '--show-toplevel'])).done
    // The executable is dropped, and everything after it is forwarded verbatim.
    assert.deepEqual(hosts.calls[0]?.args, [...prefix, 'rev-parse', '--show-toplevel'])
    restore()
  })

  it('refuses a non-git program in a mirrored workspace', () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const warnings: string[] = []
    const ctx = { logger: { warn: (m: string) => { warnings.push(m) } }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    assert.throws(
      () => service.spawn(spec(MIRROR_ANCHOR, ['/bin/bash', '-lc', 'rm -rf /'])),
      /only git is routed/,
    )
    assert.equal(hosts.calls.length, 0)
    assert.equal(warnings.length, 1)
    restore()
  })

  it('reports an unsettled read as lossy, so "no output yet" is not "no output"', async () => {
    // The reader is synchronous by contract, so it has to answer before the payload
    // lands. It used to answer `{ text: '', nextOffset: 0, lossy: false }` — byte for
    // byte what a command that ran and produced nothing answers. A caller that read
    // before awaiting `done` could not tell the two apart, and the contract saying
    // "read after `done`" is not the same as the difference being visible. `lossy`
    // already means "this value is not the whole stream", which is exactly what an
    // unsettled read is.
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: 'abc\n' })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)
    try {
      const handle = service.spawn(spec(MIRROR_ANCHOR, ['git', 'status']))
      const early = handle.collected.stdout!.readFrom(0)
      assert.deepEqual(
        { text: early.text, nextOffset: early.nextOffset, lossy: early.lossy },
        { text: '', nextOffset: 0, lossy: true },
        'an empty read before settlement is flagged, not presented as a complete empty stream',
      )

      // After settlement the same call answers the real thing, and stops claiming to
      // be lossy — otherwise the flag would be permanently useless.
      await handle.done
      const settled = handle.collected.stdout!.readFrom(0)
      assert.equal(settled.text, 'abc\n')
      assert.equal(settled.lossy, false)
    } finally { restore() }
  })

  it('flags an unsettled read even when the request later fails', async () => {
    // A rejected request leaves both streams empty. Before settlement that is still
    // "unknown"; after it, the emptiness is final and `done` carries the failure.
    // Only the pre-settlement half is this flag's business.
    const service = fakeSubprocess()
    const hosts = fakeHosts({ failure: Object.assign(new Error('agent gone'), { code: 'internal' }) })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)
    try {
      const handle = service.spawn(spec(MIRROR_ANCHOR, ['git', 'status']))
      assert.equal(handle.collected.stdout!.readFrom(0).lossy, true, 'unknown before the answer')
      await assert.rejects(() => handle.done)
      assert.equal(
        handle.collected.stdout!.readFrom(0).lossy,
        false,
        'empty because the call failed is a complete answer, and `done` says which',
      )
    } finally { restore() }
  })

  it('serves collected output and reports truncation as lossy', async () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: 'abc\n', truncated: true })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const handle = service.spawn(spec(MIRROR_ANCHOR, ['git', 'status']))
    await handle.done
    const read = handle.collected.stdout?.readFrom(0)
    assert.equal(read?.text, 'abc\n')
    assert.equal(read?.lossy, true)
    restore()
  })

  it('counts the stream cap in bytes, not UTF-16 units', async () => {
    // 2 000 CJK characters are 2 000 UTF-16 units but 6 000 bytes, so a cap of
    // 3 000 has to cut them in half even though `text.length` says the stream
    // fits. A character budget kept the whole string and called it complete.
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: '中'.repeat(2_000) })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const request = spec(MIRROR_ANCHOR, ['git', 'status'])
    const handle = service.spawn({ ...request, stdio: { ...request.stdio, stdout: { maxBytes: 3_000 } } } as any)
    await handle.done
    const read = handle.collected.stdout!.readFrom(0)
    assert.equal(read.text.length, 1_000, 'the tail holds 3 000 bytes, i.e. 1 000 characters')
    assert.equal(Buffer.byteLength(read.text), 3_000)
    assert.equal(read.lossy, true, 'bytes were dropped, so the read is not the whole stream')
    restore()
  })

  it('resumes from a byte offset rather than a character offset', async () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: '中文abc' })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const handle = service.spawn(spec(MIRROR_ANCHOR, ['git', 'status']))
    await handle.done
    const first = handle.collected.stdout!.readFrom(0)
    assert.equal(first.text, '中文abc')
    assert.equal(first.nextOffset, 9, 'the offset is whole-stream bytes')
    const resumed = handle.collected.stdout!.readFrom(3)
    assert.equal(resumed.text, '文abc', 'a byte offset lands on a character boundary here')
    restore()
  })

  it('names a timeout in the collected stderr instead of a silent kill', async () => {
    // `SubprocessOutcome` has no place to say "timed out": a killed child is
    // `{ exitCode: null, signal: 'SIGKILL' }` whether the remote agent timed it
    // out, the caller terminated it, or the process was signalled for its own
    // reasons. The wire carries the reason, and stderr is where a reader looks.
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: '', exitCode: null, timedOut: true })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const handle = service.spawn(spec(MIRROR_ANCHOR, ['git', 'status']))
    const outcome = await handle.done
    assert.deepEqual(outcome, { exitCode: null, signal: 'SIGKILL' })
    const read = handle.collected.stderr!.readFrom(0)
    assert.match(read.text, /timed out/u, 'the panel must be able to say why the output is empty')
    restore()
  })

  it('keeps an older agent\'s bare exit working, without inventing a timeout', async () => {
    // `timedOut` is optional on the wire. An agent one release behind does not
    // send it, and the local side must behave exactly as it did before the field
    // existed: the outcome is unchanged and stderr stays empty.
    const service = fakeSubprocess()
    const hosts = fakeHosts({ stdout: 'partial\n', exitCode: null })
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const handle = service.spawn(spec(MIRROR_ANCHOR, ['git', 'status']))
    assert.deepEqual(await handle.done, { exitCode: null, signal: 'SIGKILL' })
    assert.equal(handle.collected.stderr!.readFrom(0).text, '')
    restore()
  })

  it('forwards only git environment entries', async () => {
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, hosts as any)

    const request = spec(MIRROR_ANCHOR, ['git', 'diff'])
    await service.spawn({
      ...request,
      env: { GIT_CONFIG_COUNT: '1', LC_ALL: 'C', PATH: '/evil', HOME: '/evil' },
    } as any).done
    assert.deepEqual(hosts.calls[0]?.env, { GIT_CONFIG_COUNT: '1', LC_ALL: 'C' })
    restore()
  })

  it('restores the stock method and is idempotent', () => {
    // Only `spawn` is replaced: `resolveExecutable` takes no working directory, so
    // its result cannot be attributed to a mirror, and a pass-through replacement
    // would be one more slot to restore for no behaviour at all.
    const service = fakeSubprocess()
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const before = {
      spawn: service.spawn,
      resolveExecutable: service.resolveExecutable,
    }
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, fakeHosts() as any)
    assert.notEqual(service.spawn, before.spawn)
    assert.equal(service.resolveExecutable, before.resolveExecutable, 'the resolver is left alone')
    restore()
    restore()
    // The original object is back, not a hole: a `delete`-based restore would
    // leave `undefined` here because the method lives on the object itself.
    assert.equal(service.spawn, before.spawn)
  })

  it('restores a prototype-declared method by removing the own override', () => {
    // Real services expose their methods on the prototype; cordis' own
    // `Service` subclasses do this. The restorer must delete the own override so
    // lookup falls through again, rather than leaving an own `undefined`.
    class Stock {
      spawn() { return 'stock' }
      resolveExecutable() { return Promise.resolve('stock') }
    }
    const service = new Stock()
    assert.ok(!Object.hasOwn(service, 'spawn'))
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, fakeHosts() as any)
    assert.ok(Object.hasOwn(service, 'spawn'), 'installing shadows the prototype')
    restore()
    assert.ok(!Object.hasOwn(service, 'spawn'), 'restoring removes the override')
    assert.equal(service.spawn(), 'stock')
  })

  it('keeps an own property that existed before installation', () => {
    // A service that already carries its implementation as an own property must
    // get that property back, not lose it to a `delete`.
    const original = function spawn() { return 'original' }
    const service: Record<string, unknown> = { spawn: original, resolveExecutable() { return Promise.resolve('x') } }
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    const restore = installRemoteSubprocess(ctx, fakeMirrors() as any, fakeHosts() as any)
    assert.notEqual(service.spawn, original)
    restore()
    assert.equal(service.spawn, original)
  })

  it('refuses a cwd that two hosts both serve, instead of running it locally', () => {
    // The failure this guards: an ambiguous remote cwd used to fall through to
    // the local provider, which ran the command against the empty anchor. Git
    // then answered "not a git repository" and the Forge panel showed no
    // changed files, so the real cause -- "I could not tell which host" -- was
    // invisible. The routing layer must say so instead.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ambiguous = {
      remoteFileContext() { return undefined },
      ownsMirroredRemotePath() { return true },
      // Two real workspaces claim the same directory, and no Session has been
      // seen that could break the tie.
      resolveHostForRemotePath() { return undefined },
      remotePathClaimants() { return ['host-a', 'host-b'] },
      lastResolvedSession() { return undefined },
      mintedContextForPath() { return undefined },
      hostForRemotePathOnBehalfOf() { return undefined },
      remoteContextForRemotePath() { return undefined },
    }
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    installRemoteSubprocess(ctx, ambiguous as any, hosts as any)

    assert.throws(
      () => service.spawn(spec(REMOTE_ROOT, ['git', 'rev-parse', '--show-toplevel']) as any),
      /more than one mirrored host serves that directory/,
    )
    // Nothing reached the local provider: the command did not run anywhere.
    assert.equal(service.calls.length, 0, 'an ambiguous cwd must not spawn locally')
    assert.equal(hosts.calls.length, 0, 'an ambiguous cwd must not reach an agent either')
  })

  it('routes a tied cwd to the Session that asked for it', () => {
    // Two hosts serve the same directory, so the path cannot decide. The
    // Session can: its anchor names one host, and Forge resolves that Session's
    // policy immediately before binding the runner whose commands these are.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const tied = {
      remoteFileContext() { return undefined },
      ownsMirroredRemotePath() { return true },
      resolveHostForRemotePath() { return undefined },
      remotePathClaimants() { return ['host-a', 'host-b'] },
      lastResolvedSession() { return 'session-on-b' },
      mintedContextForPath() { return undefined },
      hostForRemotePathOnBehalfOf(_path: string, sessionId?: string) {
        return sessionId === 'session-on-b' ? 'host-b' : undefined
      },
      remoteContextForSessionPath(_sessionId: string, path: string) {
        return this.remoteContextForRemotePath(path, 'host-b')
      },
      remoteContextForRemotePath(_path: string, hostId: string) {
        return hostId === 'host-b'
          ? { hostId: 'host-b', remoteRoot: REMOTE_ROOT, anchor: '/home/dev/.dsh/anchors/b' }
          : undefined
      },
    }
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    installRemoteSubprocess(ctx, tied as any, hosts as any)

    const child = service.spawn(spec(REMOTE_ROOT, ['git', 'rev-parse', '--show-toplevel']) as any)
    assert.ok(child !== undefined)
    // The command travelled, so the tie no longer stops the panel.
    assert.equal(service.calls.length, 0, 'a tied cwd with a Session runs remotely, not locally')
    assert.equal(hosts.calls.length, 1, 'the Session that asked decides the host')
    assert.equal(hosts.calls[0]!.cwd, REMOTE_ROOT)
  })

  it('lets a path only an ungrouped root encloses run locally instead of refusing it', () => {
    // No real workspace names the path, so it is not a tie: refusing it named
    // hosts that were not in conflict. A Session's own host answers this shape at
    // the layer above; with no Session either, it is simply unattributed — and the
    // fallback must not be silent, because the same absolute path may be a real
    // directory on this machine.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const ungroupedOnly = {
      remoteFileContext() { return undefined },
      remotePathClaimants() { return [] },
      ownsMirroredRemotePath() { return true },
      resolveHostForRemotePath() { return undefined },
      lastResolvedSession() { return undefined },
      mintedContextForPath() { return undefined },
      hostForRemotePathOnBehalfOf() { return undefined },
      remoteContextForRemotePath() { return undefined },
    }
    const warnings: string[] = []
    const ctx = {
      logger: { warn(message: string) { warnings.push(message) } },
      get: (name: string) => name === 'subprocess' ? service : undefined,
    } as any
    installRemoteSubprocess(ctx, ungroupedOnly as any, hosts as any)

    const child = service.spawn(spec('/data/home/user00/other', ['git', 'status', '--porcelain']) as any)
    assert.ok(child !== undefined, 'the command is not refused')
    assert.equal(service.calls.length, 1, 'the local provider runs it')
    assert.equal(hosts.calls.length, 0, 'no agent is asked')
    assert.equal(warnings.length, 1, 'the fallback is reported')
    assert.match(warnings[0]!, /no Session attributed it to a host/u)

    // A Git refresh spawns several commands for the same directory; one line is
    // enough, so the report is per path rather than per spawn.
    service.spawn(spec('/data/home/user00/other', ['git', 'rev-parse', 'HEAD']) as any)
    assert.equal(warnings.length, 1, 'and only once per path')

    // The remembered set is bounded, so a path that reappears after enough others
    // earns one more line instead of staying suppressed for the process lifetime.
    const beforeBulk = warnings.length
    for (let index = 0; index < 400; index += 1) {
      service.spawn(spec(`/data/home/user00/bulk-${index}`, ['git', 'status']) as any)
    }
    assert.equal(warnings.length, beforeBulk + 400, 'each new path is reported')
    service.spawn(spec('/data/home/user00/other', ['git', 'status']) as any)
    assert.equal(warnings.length, beforeBulk + 401, 'the evicted path is reported again')
  })

  it('does not report a path no mirror claims', () => {
    // The warning describes "mirrored but unattributable". A directory nothing
    // mirrors is simply local, and reporting it would make every ordinary command
    // noisy.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const plainLocal = {
      remoteFileContext() { return undefined },
      remotePathClaimants() { return [] },
      ownsMirroredRemotePath() { return false },
      resolveHostForRemotePath() { return undefined },
      lastResolvedSession() { return undefined },
      mintedContextForPath() { return undefined },
      hostForRemotePathOnBehalfOf() { return undefined },
      remoteContextForRemotePath() { return undefined },
    }
    const warnings: string[] = []
    const ctx = {
      logger: { warn(message: string) { warnings.push(message) } },
      get: (name: string) => name === 'subprocess' ? service : undefined,
    } as any
    installRemoteSubprocess(ctx, plainLocal as any, hosts as any)

    service.spawn(spec('/srv/local-only', ['git', 'status', '--porcelain']) as any)
    assert.deepEqual(warnings, [])
    assert.equal(service.calls.length, 1)
  })

  it('settles a tie with the host that produced the path, without a Session', () => {
    // Two hosts serve the same directory and no policy resolve happened recently,
    // so neither the string nor the Session can decide. What remains is evidence:
    // this exact path was canonicalized while `fs` knew which workspace it came
    // from, and that fact is keyed on the path rather than on a moment in time.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const produced = {
      remoteFileContext() { return undefined },
      ownsMirroredRemotePath() { return true },
      resolveHostForRemotePath() { return undefined },
      remotePathClaimants() { return ['host-a', 'host-b'] },
      lastResolvedSession() { return undefined },
      mintedContextForPath() {
        return { hostId: 'host-b', remoteRoot: REMOTE_ROOT, anchor: '/home/dev/.dsh/anchors/b' }
      },
      hostForRemotePathOnBehalfOf() { return undefined },
      remoteContextForRemotePath() { return undefined },
    }
    const ctx = { logger: { warn() {} }, get: (name: string) => name === 'subprocess' ? service : undefined } as any
    installRemoteSubprocess(ctx, produced as any, hosts as any)

    assert.ok(service.spawn(spec(REMOTE_ROOT, ['git', 'status', '--porcelain']) as any) !== undefined)
    assert.equal(service.calls.length, 0, 'a settled tie must not fall back to the local provider')
    assert.equal(hosts.calls.length, 1, 'the producing host runs it')
    assert.equal(hosts.calls[0]!.cwd, REMOTE_ROOT)
  })

  it('runs a path only a catch-all record encloses on the session\'s host', () => {
    // `hostForRemotePathOnBehalfOf` names the Session's host for a path only an
    // `ungrouped` root encloses, but the real-workspace lookup that followed found
    // nothing — so the command ran against the empty anchor and Git answered "not a
    // git repository" for a checkout that does exist on the host.
    const service = fakeSubprocess()
    const hosts = fakeHosts()
    const catchAll = {
      remoteFileContext() { return undefined },
      ownsMirroredRemotePath() { return true },
      resolveHostForRemotePath() { return undefined },
      remotePathClaimants() { return [] },
      lastResolvedSession() { return 'session-on-a' },
      mintedContextForPath() { return undefined },
      hostForRemotePathOnBehalfOf(_path: string, sessionId?: string) {
        return sessionId === 'session-on-a' ? 'host-a' : undefined
      },
      remoteContextForRemotePath() { return undefined },
      // The Session's own record covers the path; it is an `ungrouped` one, which is
      // why the real-workspace lookup above answers nothing.
      remoteContextForSessionPath(sessionId: string, path: string) {
        return sessionId === 'session-on-a' && path === '/data/home/user00/other'
          ? { hostId: 'host-a', remoteRoot: '/data/home/user00', anchor: '/local/a' }
          : undefined
      },
    }
    const warnings: string[] = []
    const ctx = {
      logger: { warn(message: string) { warnings.push(message) } },
      get: (name: string) => name === 'subprocess' ? service : undefined,
    } as any
    installRemoteSubprocess(ctx, catchAll as any, hosts as any)

    service.spawn(spec('/data/home/user00/other', ['git', 'status', '--porcelain']) as any)
    assert.equal(service.calls.length, 0, 'the empty anchor must not be used')
    assert.equal(hosts.calls.length, 1, 'the session host runs it')
    assert.equal(hosts.calls[0]!.cwd, '/data/home/user00/other')
    assert.deepEqual(warnings, [], 'nothing was unattributed')
  })
})
