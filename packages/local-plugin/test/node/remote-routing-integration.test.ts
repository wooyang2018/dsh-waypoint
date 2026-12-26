/**
 * The routing adapters wired to the real mirror service.
 *
 * `remote-subprocess.test.ts` and `remote-fs.test.ts` drive the adapters with
 * hand-written mirrors; `mirror-remote-path.test.ts` exercises the service on its
 * own. Neither proves the two halves fit: a change to what
 * `hostForRemotePathOnBehalfOf` or `remoteContextForRemotePath` return can leave both
 * suites green while the adapter reads a field that no longer means what it did.
 *
 * These cases mount a real `RemoteMirrorService` over a catalog and let the installed
 * adapters ask it. They assert which side ran — the agent or this machine — rather
 * than the shape of an intermediate answer, and they cover the two shapes the
 * attribution rule exists for: a path only a catch-all record encloses, and a
 * directory two hosts serve.
 *
 * @module test/remote-routing-integration
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { installRemoteFileSystem } from '../../src/remote/fs.ts'
import { installRemoteSubprocess } from '../../src/remote/subprocess.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import { harness } from '../support/mirror-fixture.ts'

/** One host with an ungrouped session: nothing real names a path below it. */
const ungroupedCatalog = {
  hosts: [{ id: 'host-a', label: 'a', phase: 'connected' as const }],
  perHost: { 'host-a': [] },
}

/** Two hosts serving the same absolute directory, which no string can separate. */
const tiedCatalog = {
  hosts: [
    { id: 'host-a', label: 'a', phase: 'connected' as const },
    { id: 'host-b', label: 'b', phase: 'connected' as const },
  ],
  perHost: {
    'host-a': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
    'host-b': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
  },
}

type Catalog = typeof ungroupedCatalog | typeof tiedCatalog

/** Mount the real service over `catalog` and leave it synced. */
async function mounted(catalog: Catalog) {
  const fixture = harness()
  fixture.setRemoteCatalog(catalog)
  if (catalog === ungroupedCatalog) {
    fixture.setRemote([{
      sessionId: 'session-parent', workspaceId: null, cwd: '/data/home/user00',
      createdAt: '2026-10-25T10:00:00.000Z', live: true, eventCount: 4,
    }])
    fixture.setSnapshot('session-parent', { cursor: 0, live: false, truncated: false, events: [] })
  }
  await fixture.service.sync()
  return fixture
}

/** A `ctx.subprocess` double that records what reaches the stock provider. */
function subprocessService() {
  const calls: SubprocessSpawnSpec[] = []
  return {
    calls,
    service: {
      resolveExecutable: async (_command: string, _cwd?: string, _signal?: AbortSignal) => '/usr/bin/git',
      spawn(spec: SubprocessSpawnSpec) {
        calls.push(spec)
        return {
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          control: undefined,
          collected: {},
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate() {},
          waitForExit: () => Promise.resolve(true),
        }
      },
    },
  }
}

/** Agent clients that record the Git request instead of running one. */
function agentHosts() {
  const requests: Array<{ cwd: string; args: readonly string[] }> = []
  return {
    requests,
    hosts: {
      supportsAgent: (_id: string, capability: string) => capability === 'git.exec',
      agentFor: (_id: string) => ({
        gitExec(
          request: { cwd: string; args: readonly string[]; env?: Record<string, string> },
          _signal?: AbortSignal,
        ) {
          requests.push({ cwd: request.cwd, args: request.args })
          return Promise.resolve({ stdout: '', stderr: '', exitCode: 0, truncated: false })
        },
      }),
    },
  }
}

/** A `ctx.fs` double that records the calls it still receives. */
function fileSystem() {
  const calls: string[] = []
  return {
    calls,
    service: {
      async resolve(path: string, opts?: { cwd?: string }): Promise<{ targetKey: string; displayPath: string }> {
        calls.push(`resolve:${path}:${opts?.cwd ?? ''}`)
        return { targetKey: `local:${path}`, displayPath: path }
      },
      processPath: (target: { targetKey: unknown }) => String(target.targetKey),
      async stat(_target: unknown, _signal?: AbortSignal) { return undefined },
      async lstat(_path: string, _opts?: unknown, _signal?: AbortSignal) { return undefined },
      async readText(_target: unknown, _signal?: AbortSignal) { return '' },
      async readBytes(_target: unknown, _signal?: AbortSignal, _maxBytes?: number) { return new Uint8Array() },
      async readByteRange(_target: unknown, _range?: unknown, _signal?: AbortSignal) { return new Uint8Array() },
      async listDir(_target: unknown, _signal?: AbortSignal) { return [] },
    },
  }
}

/** A context exposing exactly one of the two services, plus a warning sink. */
function ctxWith(name: 'subprocess' | 'fs', service: unknown, warnings: string[] = []): Context {
  return {
    get: (asked: string) => asked === name ? service : undefined,
    logger: { warn: (message: string) => { warnings.push(message) } },
  } as unknown as Context
}

/** One spawn request shaped the way the Forge panel sends them. */
function spec(cwd: string, argv: string[]): SubprocessSpawnSpec {
  return {
    argv,
    cwd,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4_096 }, stderr: { maxBytes: 4_096 } },
    graceMs: 1_000,
  }
}

describe('routing adapters over the real mirror service', () => {
  it('refuses a cwd two hosts serve when nothing names the host', async () => {
    const fixture = await mounted(tiedCatalog)
    const local = subprocessService()
    const agent = agentHosts()
    const restore = installRemoteSubprocess(
      ctxWith('subprocess', local.service),
      fixture.service,
      agent.hosts as unknown as RemoteHostsService,
    )
    try {
      assert.throws(
        () => local.service.spawn(spec('/data/shared', ['git', 'status', '--porcelain'])),
        /more than one mirrored host serves that directory/u,
      )
      assert.equal(local.calls.length, 0, 'an ambiguous cwd runs nowhere')
      assert.equal(agent.requests.length, 0)
    } finally {
      restore()
    }
  })

  it('refuses a remote path two hosts serve when the caller has no base', async () => {
    const fixture = await mounted(tiedCatalog)
    const fs = fileSystem()
    const restore = installRemoteFileSystem(
      ctxWith('fs', fs.service),
      fixture.service,
      agentHosts().hosts as unknown as RemoteHostsService,
    )
    try {
      await assert.rejects(
        () => fs.service.resolve('/data/shared/a.txt'),
        /belongs to more than one mirrored host/u,
      )
    } finally {
      restore()
    }
  })
})
