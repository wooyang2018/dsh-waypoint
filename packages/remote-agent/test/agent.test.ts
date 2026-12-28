import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import { RemoteProtocolError } from '@dsh-waypoint/protocol'

import {
  isLoopbackAddress,
  isValidToken,
  mintToken,
  parseBearer,
  tokensEqual,
} from '../src/auth.ts'
import {
  CONFIG_FIELDS,
  Config as RemoteAgentConfig,
  resolveConfig,
  resolveDshHome,
  resolveUserPath,
} from '../src/config.ts'
import {
  findWorkspaceId,
  projectSession,
  projectWorkspace,
  takeTail,
  toWireEvent,
} from '../src/projection.ts'
import { AsyncQueue } from '../src/queue.ts'
import {
  forkForwardedSession,
  renameForwardedSession,
  setForwardedWorkingDirectory,
  setForwardedApprovalPolicy,
  startForwardedSubagent,
  observeForwardedSubagent,
  disposeForwardedSubagent,
} from '../src/service.ts'
import { SUBAGENT_RECEIPT_LIMIT, SubagentReceipts } from '../src/subagent-receipts.ts'
import { asPromptRequest, asSubagentStartRequest } from '../src/http-bodies.ts'
import {
  openState,
  pendingState,
  parseState,
  withListener,
  writeState,
} from '../src/state.ts'
import { AGENT_VERSION } from '../src/version.ts'

const PACKAGE_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version as string

const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-agent-'))
  tempDirs.push(dir)
  return dir
}

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

describe('version', () => {
  it('keeps the runtime constant aligned with the package manifest', () => {
    assert.equal(AGENT_VERSION, PACKAGE_VERSION)
  })
})

describe('auth', () => {
  it('mints a usable token and compares in constant time', () => {
    const token = mintToken()
    assert.equal(token.length, 64)
    assert.ok(isValidToken(token))
    assert.ok(tokensEqual(token, token))
    assert.equal(tokensEqual(token, `${token}x`), false)
  })

  it('parses bearer headers and recognizes loopback peers', () => {
    assert.equal(parseBearer('Bearer abc'), 'abc')
    assert.equal(parseBearer('bearer  abc '), 'abc')
    assert.equal(parseBearer(undefined), undefined)
    assert.equal(isLoopbackAddress('127.0.0.1'), true)
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
    assert.equal(isLoopbackAddress('10.0.0.2'), false)
  })
})

describe('config', () => {
  interface FieldView {
    readonly kind: string
    readonly defaultValue: unknown
    readonly min?: number
    readonly max?: number
    readonly values?: readonly string[]
  }

  const fields = CONFIG_FIELDS as unknown as Record<string, FieldView>

  it('honors DSH_HOME and expands tilde paths', () => {
    // DSH_HOME names a path on the machine running the agent, so its resolved
    // form follows that platform rather than a fixed POSIX spelling.
    assert.equal(resolveDshHome({ DSH_HOME: '/srv/dsh' }), resolve('/srv/dsh'))
    assert.equal(resolveUserPath('~/x', '/home/u'), join('/home/u', 'x'))
    assert.equal(resolveUserPath('', '/home/u'), join('/home/u', 'waypoint-agent', 'agent.json'))
    assert.equal(resolveUserPath('/abs/x', '/home/u'), '/abs/x')
  })

  it('clamps the default snapshot size to the maximum', () => {
    const resolved = resolveConfig({ defaultSnapshotEvents: 9_000, maxSnapshotEvents: 100 })
    assert.equal(resolved.defaultSnapshotEvents, 100)
    assert.equal(resolved.maxSnapshotEvents, 100)
  })

  it('keeps the loader schema and resolveConfig on every field of the one table', () => {
    const fromSchema = RemoteAgentConfig({} as never) as unknown as Record<string, unknown>
    const fromResolver = resolveConfig({}) as unknown as Record<string, unknown>
    const keys = Object.keys(CONFIG_FIELDS)
    assert.equal(keys.length, 9)
    assert.deepEqual(Object.keys(fromSchema).sort(), [...keys].sort(), 'schema covers every field')
    assert.deepEqual(Object.keys(fromResolver).sort(), [...keys].sort(), 'resolveConfig covers every field')
    for (const key of keys) {
      const field = fields[key]!
      assert.deepEqual(fromSchema[key], field.defaultValue, `schema default of ${key}`)
      const expected = key === 'stateFile'
        ? resolveUserPath(String(field.defaultValue), resolveDshHome())
        : field.defaultValue
      assert.deepEqual(fromResolver[key], expected, `resolveConfig default of ${key}`)
    }
  })

  it('rejects every numeric option outside its table range in both entry points', () => {
    for (const [key, field] of Object.entries(fields)) {
      if (field.kind !== 'number') continue
      const { min, max } = field
      if (typeof min !== 'number' || typeof max !== 'number') {
        assert.fail(`${key} must declare numeric bounds`)
      }
      for (const bad of [min - 1, max + 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1500']) {
        assert.throws(
          () => resolveConfig({ [key]: bad } as never),
          new RegExp(`invalid ${key}`),
          `${key}=${String(bad)} must be refused`,
        )
      }
      for (const bad of [min - 1, max + 1, '1500']) {
        assert.throws(
          () => RemoteAgentConfig({ [key]: bad } as never),
          new RegExp(`\\$\\.${key}`),
          `schema must refuse ${key}=${String(bad)}`,
        )
      }
      for (const good of [min, max, (min + max) / 2]) {
        const resolved = resolveConfig({ [key]: good } as never) as unknown as Record<string, unknown>
        const parsed = RemoteAgentConfig({ [key]: good } as never) as unknown as Record<string, unknown>
        const expected = key === 'defaultSnapshotEvents'
          ? Math.min(good, Number(fields.maxSnapshotEvents!.defaultValue))
          : good
        assert.equal(resolved[key], expected, `${key}=${String(good)} must be accepted`)
        assert.equal(parsed[key], good, `schema must accept ${key}=${String(good)}`)
      }
      for (const absent of [undefined, null]) {
        const resolved = resolveConfig({ [key]: absent } as never) as unknown as Record<string, unknown>
        assert.equal(
          resolved[key],
          expectedResolverDefault(key),
          `${key}=${String(absent)} falls back to its default`,
        )
      }
    }
  })

  it('normalizes the state file, token, and git command from the table', () => {
    const env = { DSH_HOME: '/srv/dsh' }
    assert.equal(
      resolveConfig({ stateFile: '~/agent/state.json' }, env).stateFile,
      join(resolveDshHome(env), 'agent', 'state.json'),
    )
    assert.equal(
      resolveConfig({}, env).stateFile,
      join(resolveDshHome(env), 'waypoint-agent', 'agent.json'),
    )
    assert.equal(resolveConfig({ token: '  secret  ' }).token, 'secret')
    assert.equal(resolveConfig({ gitCommand: '  /usr/bin/git  ' }).gitCommand, '/usr/bin/git')
    assert.equal(resolveConfig({ gitCommand: '   ' }).gitCommand, fields.gitCommand!.defaultValue)
  })

  it('rejects a wrong field type in both entry points by key', () => {
    assert.throws(() => resolveConfig({ token: 42 } as never), /invalid token/)
    assert.throws(() => resolveConfig({ loopbackOnly: 'true' } as never), /invalid loopbackOnly/)
    assert.throws(() => RemoteAgentConfig({ token: 42 } as never), /\$\.token/)
    assert.throws(() => RemoteAgentConfig({ loopbackOnly: 'true' } as never), /\$\.loopbackOnly/)
  })

  function expectedResolverDefault(key: string): unknown {
    return key === 'stateFile'
      ? resolveUserPath(String(fields.stateFile!.defaultValue), resolveDshHome())
      : fields[key]!.defaultValue
  }
})

describe('state file', () => {
  it('atomically writes a version-2 bound record with mode 0600 and reuses the token', async () => {
    const dir = await tempDir()
    const file = join(dir, 'agent.json')
    const opened = await openState(file, '')
    assert.equal(opened.fileExisted, false)
    assert.equal(opened.existing, undefined)
    const bound = withListener(pendingState({
      token: opened.token,
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
      agentVersion: AGENT_VERSION,
      dshVersion: '0.2.1-rc.2',
    }), { port: 41234, url: 'http://127.0.0.1:41234' })
    await writeState(file, bound)

    // Windows has no POSIX permission bits; chmod is a no-op there, so the
    // containment assertion only means something on a POSIX host.
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600)
    }
    const parsed = parseState(await readFile(file, 'utf8'))
    assert.equal(parsed.version, 2)
    assert.equal(parsed.token, opened.token)
    assert.equal(parsed.port, 41234)
    assert.equal('stoppedAt' in parsed, false)

    const reopened = await openState(file, '')
    assert.equal(reopened.token, opened.token)
    assert.equal(reopened.fileExisted, true)
    assert.equal(reopened.existing?.port, 41234)
  })

  it('honors an explicitly configured token', async () => {
    const dir = await tempDir()
    const file = join(dir, 'agent.json')
    const token = 'configured-token-1234'
    const opened = await openState(file, token)
    assert.equal(opened.token, token)
  })

  it('rejects malformed state instead of silently rotating the token', () => {
    assert.throws(() => parseState(`{"version":1,"token":"${'x'.repeat(32)}"}`), /unsupported state version/)
    assert.throws(() => parseState('{"version":2,"token":"x"}'), /token/)
    assert.throws(() => parseState('not json'), /valid JSON/)
  })

  it('treats old-version, stopped-marker and unreadable files as absent for openState', async () => {
    const dir = await tempDir()
    const oldToken = 'old-state-token-0123456789'
    const file = join(dir, 'agent.json')
    await writeFile(file, JSON.stringify({
      version: 1,
      token: oldToken,
      port: null,
      pid: 4242,
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:09.000Z',
      agentVersion: '2.2.3',
      dshVersion: '0.3.0-rc.2',
      url: null,
      stoppedAt: '2026-01-01T00:00:09.000Z',
    }), 'utf8')
    const fromOld = await openState(file, '')
    assert.equal(fromOld.existing, undefined)
    assert.equal(fromOld.fileExisted, true)
    assert.notEqual(fromOld.token, oldToken, 'an unreadable record is not a token source')

    await writeFile(file, '{ not json\n', 'utf8')
    const fromCorrupt = await openState(file, '')
    assert.equal(fromCorrupt.existing, undefined)
    assert.equal(fromCorrupt.fileExisted, true)

    const bound = withListener(pendingState({
      token: fromCorrupt.token,
      pid: process.pid,
      startedAt: '2026-01-01T00:01:00.000Z',
      agentVersion: AGENT_VERSION,
      dshVersion: '0.2.1-rc.2',
    }), { port: 41235, url: 'http://127.0.0.1:41235' })
    await writeState(file, bound)
    const parsed = parseState(await readFile(file, 'utf8'))
    assert.equal(parsed.port, 41235)
    assert.equal(parsed.token, fromCorrupt.token)
    assert.equal('stoppedAt' in parsed, false)
  })
})

describe('projection', () => {
  it('projects workspaces and session summaries', () => {
    const workspace = projectWorkspace({
      id: 'w1',
      path: '/srv/project',
      title: 'project',
      sessionIds: ['s1'],
      archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
    assert.deepEqual(workspace, {
      workspaceId: 'w1',
      path: '/srv/project',
      title: 'project',
      sessionIds: ['s1'],
      archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
    assert.equal(findWorkspaceId([{ id: 'w1', sessionIds: ['s1'] }], 's1'), 'w1')

    const summary = projectSession({
      header: { id: 's1', createdAt: 1, cwd: '/srv/project' },
      live: true,
      eventCount: 3,
      workspaceId: 'w1',
    })
    assert.equal(summary.sessionId, 's1')
    assert.equal(summary.workspaceId, 'w1')
    assert.equal(summary.live, true)

    const subagent = projectSession({
      header: { id: 's2', createdAt: 2, cwd: '/srv/project', origin: 'subagent', parentSession: 's1' },
      live: true,
      eventCount: 1,
      workspaceId: 'w1',
    })
    assert.equal(subagent.origin, 'subagent')
    assert.equal(subagent.parentSession, 's1')
  })

  it('takes the newest tail and converts events without reshaping data', () => {
    assert.deepEqual(takeTail([1, 2, 3], 2), { items: [2, 3], truncated: true })
    assert.deepEqual(takeTail([1], 2), { items: [1], truncated: false })
    assert.deepEqual(toWireEvent({ seq: 4, type: 'turn/start', time: 10, data: { turn: 1 } }), {
      seq: 4,
      type: 'turn/start',
      time: 10,
      data: { turn: 1 },
    })
  })
})

describe('async queue', () => {
  it('delivers values and closes', async () => {
    const queue = new AsyncQueue<number>(2)
    queue.push(1)
    queue.push(2)
    assert.deepEqual(await queue.next(), { value: 1, done: false })
    assert.deepEqual(await queue.next(), { value: 2, done: false })
    queue.close()
    assert.deepEqual(await queue.next(), { value: undefined, done: true })
  })

  it('fails on overflow', async () => {
    const queue = new AsyncQueue<number>(1)
    queue.push(1)
    assert.equal(queue.push(2), false)
    await assert.rejects(queue.next(), /exceeded 1/)
  })
})

/**
 * A Host composed of exactly the two services a forwarded rename touches.
 *
 * `sessionController.rename` reproduces the shipped controller's body
 * (`dsh-api-session-controller`'s `commands.ts`): resolve the Agent, hand the
 * text to `sessionTitle.rename`, and narrow the title service's rejection onto a
 * `RemoteError`. Reproducing it rather than stubbing `renameSession` is what
 * makes these cases prove the text reaches `sessionTitle.rename` with the right
 * Session — the bug being fixed is a title stored on the wrong side of the
 * tunnel, and a stub could not observe that.
 *
 * The class is matched on `name`, not `instanceof`: the real narrowing is on a
 * class from a package this one deliberately does not depend on at runtime.
 */
function renameHost(options: {
  readonly accept?: (title: string) => string
  readonly refuse?: 'title-invalid' | 'not-found' | 'unknown'
}) {
  /** One call as the title service received it. */
  const titleCalls: Array<{ readonly sessionId: string; readonly title: string }> = []
  const sessionTitle = {
    rename(session: { id: string }, title: string) {
      titleCalls.push({ sessionId: session.id, title })
      if (options.refuse === 'title-invalid') {
        const error = new Error('session title must contain visible characters')
        error.name = 'SessionTitleInvalidError'
        throw error
      }
      if (options.refuse === 'unknown') throw new Error('session store is closed')
      return { title: (options.accept ?? (value => value.trim()))(title), eventSeq: 7 }
    },
  }
  const sessionController = {
    async rename(request: { sessionId: string; title: string }) {
      if (options.refuse === 'not-found') {
        throw Object.assign(new Error(`session "${request.sessionId}" was not found`), {
          name: 'RemoteError',
          code: 'session/not-found',
          isDSHRemoteError: true,
        })
      }
      const session = { id: request.sessionId }
      try {
        const accepted = sessionTitle.rename(session, request.title)
        return { title: accepted.title, seq: accepted.eventSeq }
      } catch (error) {
        if (error instanceof Error && error.name === 'SessionTitleInvalidError') {
          throw Object.assign(new Error(error.message), {
            name: 'RemoteError',
            code: 'session/title-invalid',
            isDSHRemoteError: true,
          })
        }
        throw error
      }
    },
  }
  return { ctx: { sessionController } as unknown as Context, titleCalls }
}

describe('forwarded session rename', () => {
  it('reaches the title service with the addressed Session and reports its accepted title', async () => {
    const host = renameHost({ accept: title => title.replace(/\s+/gu, ' ').trim() })
    const accepted = await renameForwardedSession(host.ctx, 'session-remote', '  Quarterly\nplan  ')
    assert.deepEqual(host.titleCalls, [{ sessionId: 'session-remote', title: '  Quarterly\nplan  ' }])
    // The remote's own normalization is what the caller must show: reporting the
    // raw text here would label the Session with a title the remote never stored.
    assert.equal(accepted.title, 'Quarterly plan')
    assert.deepEqual(Object.keys(accepted), ['title'], 'the wire must not carry the remote log seq')
  })

  it('maps a refused title onto session/title-invalid', async () => {
    const host = renameHost({ refuse: 'title-invalid' })
    await assert.rejects(renameForwardedSession(host.ctx, 'session-remote', '   '), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'session/title-invalid')
      assert.equal(error.httpStatus, 400)
      assert.deepEqual(error.details, { sessionId: 'session-remote' })
      return true
    })
  })

  it('maps an unknown Session onto session/not-found', async () => {
    const host = renameHost({ refuse: 'not-found' })
    await assert.rejects(renameForwardedSession(host.ctx, 'session-gone', 'Name'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'session/not-found')
      return true
    })
  })

  it('leaves a genuine fault untouched instead of relabelling it as a bad title', async () => {
    const host = renameHost({ refuse: 'unknown' })
    await assert.rejects(renameForwardedSession(host.ctx, 'session-remote', 'Name'), (error: unknown) => {
      assert.equal(error instanceof RemoteProtocolError, false)
      assert.match((error as Error).message, /session store is closed/u)
      return true
    })
  })
})

/**
 * A Host whose Session controller forks, or refuses the way DSH does.
 *
 * The doubles throw DSH's own structural RemoteError shape (marker plus `code`),
 * because that is what the real controller throws and what the translation reads.
 */
function forkHost(options: {
  readonly refuse?: 'fork-unavailable' | 'migration-required' | 'not-found' | 'unknown'
  readonly withoutController?: boolean
} = {}) {
  /** One fork as the controller received it. */
  const forkCalls: Array<{ sessionId: string; atSeq?: number; allowMigration?: boolean }> = []
  const refuseWith = (code: string, message: string): Error => Object.assign(new Error(message), {
    name: 'RemoteError',
    isDSHRemoteError: true,
    code,
    details: { sessionId: 'session-remote' },
  })
  const controller = options.withoutController === true
    ? {}
    : {
      async fork(request: { sessionId: string; atSeq?: number; allowMigration?: boolean }) {
        forkCalls.push({ ...request })
        if (options.refuse === 'fork-unavailable') {
          throw refuseWith('session/fork-unavailable', 'session "session-remote" has no completed turn to fork from')
        }
        if (options.refuse === 'migration-required') {
          throw refuseWith('session/migration-required', 'Open the source Session to complete migration before forking')
        }
        if (options.refuse === 'not-found') throw refuseWith('session/not-found', 'session "session-remote" not found')
        if (options.refuse === 'unknown') throw new Error('session store is closed')
        return { sessionId: 'session-child' }
      },
    }
  return { ctx: { sessionController: controller } as unknown as Context, forkCalls }
}

describe('forwarded session fork', () => {
  it('passes the boundary and migration permission to the owner and reports the child id', async () => {
    const host = forkHost()
    const created = await forkForwardedSession(host.ctx, 'session-remote', { atSeq: 7, allowMigration: false })
    assert.deepEqual(host.forkCalls, [{ sessionId: 'session-remote', atSeq: 7, allowMigration: false }])
    assert.equal(created.sessionId, 'session-child')
  })

  it('omits a boundary the caller did not name, so the host applies its own default', async () => {
    const host = forkHost()
    await forkForwardedSession(host.ctx, 'session-remote', {})
    // The host's default is the latest completed turn; forwarding an invented
    // number would make the child cut where the caller never asked.
    assert.deepEqual(host.forkCalls, [{ sessionId: 'session-remote' }])
  })

  it('keeps a refused cut and a required migration as the two distinct codes the browser branches on', async () => {
    const cases = [
      ['fork-unavailable', 'session/fork-unavailable'],
      ['migration-required', 'session/migration-required'],
    ] as const
    for (const [refuse, code] of cases) {
      const host = forkHost({ refuse })
      await assert.rejects(forkForwardedSession(host.ctx, 'session-remote', {}), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, code)
        assert.equal(error.httpStatus, 409)
        assert.deepEqual(error.details, { sessionId: 'session-remote' })
        return true
      })
    }
  })

  it('reports an unknown Session as session/not-found', async () => {
    const host = forkHost({ refuse: 'not-found' })
    await assert.rejects(forkForwardedSession(host.ctx, 'session-remote', {}), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'session/not-found')
      assert.equal(error.httpStatus, 404)
      return true
    })
  })

  it('reports a genuine fault as internal with its own message', async () => {
    const host = forkHost({ refuse: 'unknown' })
    await assert.rejects(forkForwardedSession(host.ctx, 'session-remote', {}), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'internal')
      assert.equal(error.message, 'session store is closed')
      return true
    })
  })

  it('refuses when this Host composes no controller method', async () => {
    const host = forkHost({ withoutController: true })
    await assert.rejects(forkForwardedSession(host.ctx, 'session-remote', {}), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'session/fork-unavailable')
      assert.match(error.message, /cannot fork a Session/u)
      return true
    })
    assert.deepEqual(host.forkCalls, [])
  })
})

/**
 * A Host composed of exactly the services a forwarded directory change touches.
 *
 * The working-directory double records the path it received and answers like
 * the real service: the canonical directory, or one of its stable refusal
 * codes. `sessionController.resolveAgent` stands in for the controller's
 * cold-Session resume, which is where `session/not-found` and
 * `session/not-live` come from.
 */
function workingDirectoryHost(options: {
  readonly commit?: (path: string) => string
  readonly refuse?: 'invalid' | 'not-found' | 'unavailable' | 'unknown'
  readonly resolution?: { readonly agent?: unknown; readonly error?: { readonly code: string } }
} = {}) {
  /** One call as the working-directory service received it. */
  const setCalls: Array<{ readonly agent: unknown; readonly path: string }> = []
  const workingDirectory = {
    async set(agent: unknown, path: string) {
      setCalls.push({ agent, path })
      if (options.refuse === 'invalid') {
        throw Object.assign(new Error('working-directory: cd must not be empty'), {
          code: 'WORKING_DIRECTORY_INVALID',
        })
      }
      if (options.refuse === 'not-found') {
        throw Object.assign(new Error(`working-directory: directory does not exist: ${JSON.stringify(path)}`), {
          code: 'WORKING_DIRECTORY_NOT_FOUND',
        })
      }
      if (options.refuse === 'unavailable') {
        throw Object.assign(new Error('working-directory service disposed'), {
          code: 'WORKING_DIRECTORY_UNAVAILABLE',
        })
      }
      if (options.refuse === 'unknown') throw new Error('directory store is closed')
      return (options.commit ?? (value => value))(path)
    },
  }
  const services = new Map<string, unknown>([
    ['workingDirectory', workingDirectory],
    ['sessionController', {
      resolveAgent: async () => options.resolution ?? { agent: { id: 'agent-remote' } },
    }],
  ])
  return { ctx: { get: (name: string) => services.get(name) } as unknown as Context, setCalls }
}

describe('forwarded working-directory change', () => {
  it('reaches the owning service with the live Agent and reports the committed directory', async () => {
    const host = workingDirectoryHost({ commit: path => `${path}/canonical` })
    const result = await setForwardedWorkingDirectory(host.ctx, 'session-remote', '/srv/project/new')
    assert.deepEqual(host.setCalls, [{ agent: { id: 'agent-remote' }, path: '/srv/project/new' }])
    // The owner's canonical answer is what the caller shows; the mirrored copy
    // of the log follows through the replayed event, not through this value.
    assert.deepEqual(result, { cwd: '/srv/project/new/canonical' })
  })

  it('forwards a relative path verbatim instead of resolving it here', async () => {
    const host = workingDirectoryHost()
    await setForwardedWorkingDirectory(host.ctx, 'session-remote', 'sub')
    assert.deepEqual(host.setCalls, [{ agent: { id: 'agent-remote' }, path: 'sub' }])
  })

  it('maps a malformed path onto working-directory/invalid', async () => {
    const host = workingDirectoryHost({ refuse: 'invalid' })
    await assert.rejects(setForwardedWorkingDirectory(host.ctx, 'session-remote', ''), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'working-directory/invalid')
      assert.equal(error.httpStatus, 400)
      assert.deepEqual(error.details, { sessionId: 'session-remote', path: '' })
      return true
    })
  })

  it('maps a missing directory onto working-directory/not-found', async () => {
    const host = workingDirectoryHost({ refuse: 'not-found' })
    await assert.rejects(setForwardedWorkingDirectory(host.ctx, 'session-remote', '/srv/gone'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'working-directory/not-found')
      assert.equal(error.httpStatus, 404)
      assert.deepEqual(error.details, { sessionId: 'session-remote', path: '/srv/gone' })
      return true
    })
  })

  it('leaves an unavailable service and a genuine fault to their own reporting', async () => {
    const unavailable = workingDirectoryHost({ refuse: 'unavailable' })
    await assert.rejects(setForwardedWorkingDirectory(unavailable.ctx, 'session-remote', '/srv'), (error: unknown) => {
      assert.equal(error instanceof RemoteProtocolError, false)
      assert.match((error as Error).message, /disposed/u)
      return true
    })
    const unknown = workingDirectoryHost({ refuse: 'unknown' })
    await assert.rejects(setForwardedWorkingDirectory(unknown.ctx, 'session-remote', '/srv'), (error: unknown) => {
      assert.equal(error instanceof RemoteProtocolError, false)
      assert.match((error as Error).message, /store is closed/u)
      return true
    })
  })

  it('reports a Session the host cannot resolve instead of changing anything', async () => {
    const missing = workingDirectoryHost({ resolution: { error: { code: 'session/not-found' } } })
    await assert.rejects(setForwardedWorkingDirectory(missing.ctx, 'session-gone', '/srv'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'session/not-found')
      return true
    })
    assert.deepEqual(missing.setCalls, [], 'an unresolvable Session never reaches the directory service')

    const cold = workingDirectoryHost({ resolution: { error: { code: 'session/not-live' } } })
    await assert.rejects(setForwardedWorkingDirectory(cold.ctx, 'session-cold', '/srv'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'session/not-live')
      return true
    })
  })

  it('refuses a host that composes no working-directory service', async () => {
    const ctx = {
      get: (name: string) => (name === 'sessionController'
        ? { resolveAgent: async () => ({ agent: { id: 'agent-remote' } }) }
        : undefined),
    } as unknown as Context
    await assert.rejects(setForwardedWorkingDirectory(ctx, 'session-remote', '/srv'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      return true
    })
  })
})

/**
 * A Host whose subagent runtime starts a child, or refuses the way DSH does.
 *
 * The doubles throw DSH's own structural RemoteError shape (marker plus `code`),
 * because that is what the real runtime throws and what the translation reads.
 */
function subagentHost(options: {
  readonly withoutService?: boolean
  /** Name the registry reports as absent; the runtime is otherwise present. */
  readonly missingProvider?: string
  /** Drop `getProvider`, as a release that predates the registry lookup would. */
  readonly withoutRegistry?: boolean
  readonly refuse?: 'DUPLICATE_CHILD' | 'UNAUTHORIZED' | 'UNSUPPORTED_CAPABILITY' | 'PROVIDER_CHANGED'
    | 'NO_PROVIDER' | 'WORKING_DIRECTORY_NOT_FOUND' | 'WORKING_DIRECTORY_INVALID'
    | 'MODEL_DOES_NOT_SUPPORT_IMAGES'
    | 'unknown'
  readonly parent?: unknown
} = {}) {
  /** One activation as the runtime received it. */
  const starts: Array<Record<string, unknown>> = []
  const parent = options.parent ?? { id: 'agent-remote', session: { id: 'session-remote' } }
  const refuseWith = (code: string, message: string): Error => Object.assign(new Error(message), {
    name: 'RemoteError',
    isDSHRemoteError: true,
    code,
  })
  const runtime = {
    ...options.withoutRegistry === true ? {} : {
      getProvider: (name: string) => (name === options.missingProvider ? undefined : { name }),
    },
    async startActivation(spec: Record<string, unknown>) {
      starts.push(spec)
      if (options.refuse === 'unknown') throw new Error('model backend is closed')
      if (options.refuse !== undefined) {
        throw refuseWith(options.refuse, `runtime refused: ${options.refuse}`)
      }
      // A real runtime answers with the whole activation, not just its identity:
      // `result` and `dispose` are what the caller reaches over the wire.
      return {
        childId: 'session-child',
        name: 'agent-1',
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  }
  const services = new Map<string, unknown>([
    ['sessionController', { resolveAgent: async () => ({ agent: parent }) }],
  ])
  if (options.withoutService !== true) services.set('subagents', runtime)
  const ctx = { get: (name: string) => services.get(name) } as unknown as Context
  return { ctx, starts, parent }
}

const SUBAGENT_REQUEST = {
  provider: 'fork',
  label: 'Handoff document',
  prompt: [{ type: 'text' as const, text: 'write the handoff document' }],
  delivery: 'caller' as const,
}

describe('forwarded subagent start', () => {
  /** One registry per case, so a handle cannot leak between them. */
  const receipts = new SubagentReceipts()
  const start = (ctx: Context, request: Parameters<typeof startForwardedSubagent>[2]) =>
    startForwardedSubagent(ctx, 'session-remote', request, receipts)

  it('starts the child under the resolved live parent and reports its id and name', async () => {
    const host = subagentHost()
    const started = await start(host.ctx, {
      ...SUBAGENT_REQUEST,
      cwd: '/srv/project',
      maxDepth: 2,
    })
    assert.equal(started.childId, 'session-child')
    assert.equal(started.name, 'agent-1')
    assert.equal(host.starts.length, 1)
    const spec = host.starts[0] as Record<string, unknown>
    // The live parent is this host's own instance: DSH rejects a start whose
    // parent is not the registry's live Agent, so forwarding an id would fail.
    assert.deepEqual(spec.parent, host.parent)
    assert.equal(spec.provider, 'fork')
    assert.equal(spec.label, 'Handoff document')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.cwd, '/srv/project')
    assert.equal(spec.maxDepth, 2)
    assert.ok(spec.signal instanceof AbortSignal)
    assert.deepEqual(spec.prompt, [{ type: 'text', text: 'write the handoff document' }])
  })

  it('omits the options the caller did not set instead of forwarding undefined', async () => {
    const host = subagentHost()
    await start(host.ctx, SUBAGENT_REQUEST)
    const spec = host.starts[0] as Record<string, unknown>
    for (const key of ['cwd', 'name', 'agentPreset', 'maxDepth', 'outputSchema']) {
      assert.equal(key in spec, false, key)
    }
  })

  it('names a backend this host never composed', async () => {
    const host = subagentHost({ missingProvider: 'fork' })
    await assert.rejects(start(host.ctx, SUBAGENT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unknown-provider')
      assert.equal(error.httpStatus, 404)
      assert.deepEqual(error.details, { sessionId: 'session-remote', provider: 'fork' })
      return true
    })
    assert.deepEqual(host.starts, [])
  })

  it('turns the runtime\u2019s own NO_PROVIDER into the same code when the registry cannot answer', async () => {
    const host = subagentHost({ withoutRegistry: true, refuse: 'NO_PROVIDER' })
    await assert.rejects(start(host.ctx, SUBAGENT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unknown-provider')
      return true
    })
  })

  it('refuses a host that composes no subagent runtime', async () => {
    const host = subagentHost({ withoutService: true })
    await assert.rejects(start(host.ctx, SUBAGENT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unsupported')
      assert.equal(error.httpStatus, 501)
      return true
    })
  })

  it('keeps the limits DSH refused as subagent/refused, with its own reason', async () => {
    for (const reason of ['DUPLICATE_CHILD', 'UNAUTHORIZED', 'UNSUPPORTED_CAPABILITY', 'PROVIDER_CHANGED'] as const) {
      const host = subagentHost({ refuse: reason })
      await assert.rejects(start(host.ctx, SUBAGENT_REQUEST), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'subagent/refused')
        assert.equal(error.httpStatus, 409)
        assert.deepEqual(error.details, { sessionId: 'session-remote', provider: 'fork', reason })
        return true
      })
    }
  })

  it('reports a child directory this host does not have in the working-directory vocabulary', async () => {
    const missing = subagentHost({ refuse: 'WORKING_DIRECTORY_NOT_FOUND' })
    await assert.rejects(start(missing.ctx, SUBAGENT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'working-directory/not-found')
      return true
    })
    const invalid = subagentHost({ refuse: 'WORKING_DIRECTORY_INVALID' })
    await assert.rejects(start(invalid.ctx, SUBAGENT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'working-directory/invalid')
      return true
    })
  })

  it('reports a genuine fault as internal with its own message', async () => {
    const host = subagentHost({ refuse: 'unknown' })
    await assert.rejects(start(host.ctx, SUBAGENT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'internal')
      assert.equal(error.message, 'model backend is closed')
      return true
    })
  })

  it('admits every image as one batch and cites the normalized references in order', async () => {
    const host = subagentHost()
    const admitted: unknown[][] = []
    const started = await startForwardedSubagent(
      host.ctx,
      'session-remote',
      {
        ...SUBAGENT_REQUEST,
        prompt: [
          { type: 'text', text: 'describe the screenshots' },
          { type: 'image', data: 'QUJD', mediaType: 'image/png', name: 'one.png' },
          { type: 'image', data: 'REVG', mediaType: 'image/jpeg' },
        ],
      },
      receipts,
      undefined,
      async (_sessionId, images) => {
        admitted.push(images.map(image => ({ ...image })))
        return images.map((image, index) => ({
          attachmentId: `sha256:${String(index).repeat(64)}`,
          mediaType: image.mediaType,
          bytes: Buffer.from(image.data, 'base64').byteLength,
          width: 1,
          height: 1,
        }))
      },
    )
    assert.equal(started.childId, 'session-child')
    assert.deepEqual(admitted, [[
      { data: 'QUJD', mediaType: 'image/png', name: 'one.png' },
      { data: 'REVG', mediaType: 'image/jpeg' },
    ]], 'all images travel in one admission call, with their media types and names')
    const spec = host.starts[0] as Record<string, unknown>
    const prompt = spec.prompt as Array<Record<string, unknown>>
    assert.deepEqual(prompt.map(block => block.type), ['text', 'image', 'image'])
    assert.deepEqual(prompt[1], {
      type: 'image',
      attachment: {
        attachmentId: `sha256:${'0'.repeat(64)}`,
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
      },
    }, 'the child cites the normalized reference, never the base64 bytes')
    assert.equal(prompt[2]?.attachment instanceof Object, true)
  })

  it('refuses an image when the caller supplies no image admission', async () => {
    const host = subagentHost()
    await assert.rejects(start(host.ctx, {
      ...SUBAGENT_REQUEST,
      prompt: [{ type: 'image', data: 'QUJD', mediaType: 'image/png' }],
    }), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unsupported')
      assert.match(error.message, /cannot admit a forwarded image/u)
      return true
    })
    assert.deepEqual(host.starts, [], 'nothing is started without an admission path')
  })

  it('refuses image admission that answers the wrong number of references', async () => {
    const host = subagentHost()
    await assert.rejects(startForwardedSubagent(
      host.ctx,
      'session-remote',
      {
        ...SUBAGENT_REQUEST,
        prompt: [{ type: 'image', data: 'QUJD', mediaType: 'image/png' }],
      },
      receipts,
      undefined,
      async () => [],
    ), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'internal')
      return true
    })
    assert.deepEqual(host.starts, [])
  })

  it('keeps a model that cannot read images as a named subagent refusal', async () => {
    const host = subagentHost({ refuse: 'MODEL_DOES_NOT_SUPPORT_IMAGES' })
    await assert.rejects(startForwardedSubagent(
      host.ctx,
      'session-remote',
      {
        ...SUBAGENT_REQUEST,
        prompt: [{ type: 'image', data: 'QUJD', mediaType: 'image/png' }],
      },
      receipts,
      undefined,
      async (_sessionId, images) => images.map(() => ({ attachmentId: 'sha256:x' })),
    ), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/refused')
      assert.match(error.message, /MODEL_DOES_NOT_SUPPORT_IMAGES/u)
      return true
    })
  })
})

describe('subagent start body', () => {
  it('accepts the text prompt a caller sends and drops absent options', () => {
    assert.deepEqual(asSubagentStartRequest({
      provider: 'fork',
      label: ' Handoff ',
      prompt: [{ type: 'text', text: 'write it' }],
      delivery: 'caller',
    }), {
      provider: 'fork',
      label: ' Handoff ',
      prompt: [{ type: 'text', text: 'write it' }],
      delivery: 'caller',
    })
  })

  it('accepts an image part with the bytes, media type and name', () => {
    assert.deepEqual(asSubagentStartRequest({
      provider: 'fork',
      label: 'Handoff',
      prompt: [{ type: 'image', data: 'QUJD', mediaType: 'image/png', name: 'shot.png' }],
      delivery: 'caller',
    }).prompt, [{ type: 'image', data: 'QUJD', mediaType: 'image/png', name: 'shot.png' }])
  })

  it('refuses an image with an unsupported media type or malformed bytes', () => {
    assert.throws(() => asSubagentStartRequest({
      provider: 'fork',
      label: 'Handoff',
      prompt: [{ type: 'image', data: 'QUJD', mediaType: 'image/svg+xml' }],
      delivery: 'caller',
    }), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      assert.match(error.message, /image\/png, image\/jpeg, image\/webp or image\/gif/u)
      return true
    })
    assert.throws(() => asSubagentStartRequest({
      provider: 'fork',
      label: 'Handoff',
      prompt: [{ type: 'image', data: '', mediaType: 'image/png' }],
      delivery: 'caller',
    }), /image part is invalid/u)
  })

  it('refuses an unknown prompt part type by name', () => {
    assert.throws(() => asSubagentStartRequest({
      provider: 'fork',
      label: 'Handoff',
      prompt: [{ type: 'audio', data: 'QUJD' }],
      delivery: 'caller',
    }), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      assert.match(error.message, /text, file and image parts only/u)
      return true
    })
  })

  it('accepts a file part and forwards its bytes and name', () => {
    assert.deepEqual(asSubagentStartRequest({
      provider: 'fork',
      label: 'Handoff',
      prompt: [
        { type: 'text', text: 'read it' },
        { type: 'file', data: 'QUJD', name: 'notes.txt' },
      ],
      delivery: 'caller',
    }).prompt, [
      { type: 'text', text: 'read it' },
      { type: 'file', data: 'QUJD', name: 'notes.txt' },
    ])
  })

  it('refuses a prompt with no visible text', () => {
    assert.throws(() => asSubagentStartRequest({
      provider: 'fork',
      label: 'Handoff',
      prompt: [{ type: 'text', text: '   ' }],
      delivery: 'caller',
    }), /visible text/u)
  })

  it('refuses a name, directory or depth DSH would reject anyway', () => {
    const base = {
      provider: 'fork',
      label: 'Handoff',
      prompt: [{ type: 'text', text: 'write it' }],
      delivery: 'caller',
    }
    assert.throws(() => asSubagentStartRequest({ ...base, name: 'lead' }), /other than "lead"/u)
    assert.throws(() => asSubagentStartRequest({ ...base, name: 'Agent-1' }), /lower-case/u)
    assert.throws(() => asSubagentStartRequest({ ...base, cwd: 'relative/dir' }), /absolute path/u)
    assert.throws(() => asSubagentStartRequest({ ...base, maxDepth: -1 }), /non-negative/u)
    assert.throws(() => asSubagentStartRequest({ ...base, provider: 'not a name' }), /registered backend name/u)
    assert.throws(() => asSubagentStartRequest({ ...base, delivery: 'parentish' }), /parent or caller/u)
  })
})

/**
 * A Host whose approval service records the policy it was asked for.
 *
 * The double answers through `resolveAgent` so a cold Session reaches the same
 * resolution every other session-scoped write uses.
 */
function approvalHost(options: { readonly withoutService?: boolean } = {}) {
  const policies: Array<{ agentId: string; policy: string }> = []
  const services = new Map<string, unknown>([
    ['sessionController', { resolveAgent: async () => ({ agent: { id: 'agent-remote' } }) }],
  ])
  if (options.withoutService !== true) {
    services.set('approval', {
      setPolicy(agent: { id?: unknown }, policy: string) {
        policies.push({ agentId: String(agent.id), policy })
      },
    })
  }
  return { ctx: { get: (name: string) => services.get(name) } as unknown as Context, policies }
}

describe('forwarded approval policy', () => {
  it('records the policy on the Agent the Session resolves to', async () => {
    const host = approvalHost()
    await setForwardedApprovalPolicy(host.ctx, 'session-remote', 'never')
    assert.deepEqual(host.policies, [{ agentId: 'agent-remote', policy: 'never' }])
  })

  it('refuses a host that composes no approval service', async () => {
    const host = approvalHost({ withoutService: true })
    await assert.rejects(setForwardedApprovalPolicy(host.ctx, 'session-remote', 'ask'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      assert.match(error.message, /no approval service/u)
      return true
    })
    assert.deepEqual(host.policies, [])
  })

  it('looks the service up as `approval`, which is the name DSH registers it under', async () => {
    // The package is `@deepseek-ai/dsh-user-approval`, and the service it registers
    // is `approval`. Looking up the package name answers `undefined`, which reads
    // here as "this host composes no approval service" — so a rename would turn
    // every forwarded policy into a refusal that blames the host's composition.
    // Asserted by asking a context that knows only the registered name.
    const seen: string[] = []
    const policies: Array<{ agentId: string; policy: string }> = []
    const ctx = {
      get: (name: string) => {
        seen.push(name)
        if (name === 'sessionController') return { resolveAgent: async () => ({ agent: { id: 'agent-remote' } }) }
        if (name === 'approval') {
          return {
            setPolicy(agent: { id?: unknown }, policy: string) {
              policies.push({ agentId: String(agent.id), policy })
            },
          }
        }
        return undefined
      },
    } as unknown as Context
    await setForwardedApprovalPolicy(ctx, 'session-remote', 'never')
    assert.deepEqual(policies, [{ agentId: 'agent-remote', policy: 'never' }])
    assert.equal(seen.includes('approval'), true, 'the registered name is what was asked for')
  })
})

describe('prompt body continuations', () => {
  it('accepts an empty continuation and rejects one that carries text or parts', () => {
    assert.deepEqual(asPromptRequest({ continuation: true }), { continuation: true })
    assert.deepEqual(asPromptRequest({ continuation: true, mode: 'queue' }), { continuation: true, mode: 'queue' })
    assert.throws(() => asPromptRequest({ continuation: true, text: 'hi' }), /carries no text/u)
    assert.throws(
      () => asPromptRequest({ continuation: true, content: [{ type: 'text', text: 'hi' }] }),
      /carries no content/u,
    )
  })

  it('still requires text or an attachment for an ordinary prompt', () => {
    assert.throws(() => asPromptRequest({ text: '   ' }), /non-empty string/u)
    assert.deepEqual(asPromptRequest({ text: 'hello' }), { text: 'hello' })
  })

  it('refuses a prompt that names a model selection', () => {
    // A prompt is a message; the model it runs under is the Session's own state,
    // changed through the session-model route. Accepting these on a prompt would
    // make every message a second writer of that state — which is how a
    // conversation whose model was changed elsewhere went back to the old one on
    // its next message. Refused rather than ignored: a caller that still sends
    // them would otherwise believe the pick had been applied.
    for (const selection of [
      { provider: 'deepseek-official' },
      { model: 'deepseek-reasoner' },
      { provider: 'deepseek-official', model: 'deepseek-reasoner' },
      { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    ]) {
      assert.throws(
        () => asPromptRequest({ text: 'hello', ...selection }),
        /carries no model selection/u,
        `${Object.keys(selection).join('+')} must be refused on a prompt`,
      )
    }
  })
})

/**
 * A host whose start answers an activation this test can settle and close.
 *
 * The double is structural exactly like the real one: a `result` promise that
 * settles later, and a `dispose` that records itself. That is what the registry
 * has to keep alive across requests.
 */
function receiptHost(options: { readonly childId?: string; readonly refuseDispose?: boolean } = {}) {
  let settle!: (value: unknown) => void
  let fail!: (error: unknown) => void
  const disposed: string[] = []
  const starts: unknown[] = []
  const childId = options.childId ?? 'session-child'
  const activation = {
    childId,
    name: 'agent-1',
    messageId: 'message-1',
    result: new Promise<unknown>((resolve, reject) => { settle = resolve; fail = reject }),
    async dispose() {
      if (options.refuseDispose === true) {
        throw Object.assign(new Error('subagent teardown failed for 1 activation(s): model backend is closed'), {
          name: 'RemoteError',
          isDSHRemoteError: true,
          code: 'ACTIVATION_TEARDOWN_FAILED',
        })
      }
      disposed.push(childId)
    },
  }
  const services = new Map<string, unknown>([
    ['sessionController', { resolveAgent: async () => ({ agent: { id: 'agent-remote', session: { id: 'session-remote' } } }) }],
    ['subagents', {
      getProvider: () => ({}),
      startActivation: async (spec: unknown) => { starts.push(spec); return activation },
    }],
  ])
  const ctx = { get: (name: string) => services.get(name) } as unknown as Context
  return { ctx, settle, fail, disposed, starts }
}

const RECEIPT_REQUEST = {
  provider: 'fork',
  label: 'Handoff document',
  prompt: [{ type: 'text' as const, text: 'write the handoff document' }],
  delivery: 'caller' as const,
}

describe('a forwarded subagent activation', () => {
  it('reports running until the host settled it, then DSH\u2019s own result', async () => {
    const host = receiptHost()
    const receipts = new SubagentReceipts()
    const started = await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    assert.equal(started.childId, 'session-child')
    // The inbox id travels too, so the local activation can be faithful.
    assert.equal(started.messageId, 'message-1')
    assert.deepEqual(observeForwardedSubagent(receipts, 'session-remote', 'session-child'), { state: 'running' })

    host.settle({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed', structured: { ok: true } })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(observeForwardedSubagent(receipts, 'session-remote', 'session-child'), {
      state: 'settled',
      result: { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed', structured: { ok: true } },
    })
  })

  it('reports a capture failure instead of inventing a result', async () => {
    const host = receiptHost()
    const receipts = new SubagentReceipts()
    await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    host.fail(new Error('the run could not be captured'))
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(observeForwardedSubagent(receipts, 'session-remote', 'session-child'), {
      state: 'failed',
      message: 'the run could not be captured',
    })
  })

  it('treats a stop reason this release cannot carry as a capture failure', async () => {
    const host = receiptHost()
    const receipts = new SubagentReceipts()
    await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    host.settle({ output: [], stopReason: 'teleported' })
    await new Promise(resolve => setTimeout(resolve, 0))
    const observation = observeForwardedSubagent(receipts, 'session-remote', 'session-child')
    // Never `error` by default: that would report a completed child as a failure.
    assert.equal(observation.state, 'failed')
    assert.match((observation as { message: string }).message, /cannot carry: teleported/u)
  })

  it('closes the activation itself, and keeps the receipt readable afterwards', async () => {
    const host = receiptHost()
    const receipts = new SubagentReceipts()
    await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    host.settle({ output: [], stopReason: 'aborted' })
    await new Promise(resolve => setTimeout(resolve, 0))
    await disposeForwardedSubagent(receipts, 'session-remote', 'session-child')
    assert.deepEqual(host.disposed, ['session-child'])
    // Closing a finished activation is legal, and its result stays readable: a
    // caller often disposes first and collects afterwards.
    assert.deepEqual(observeForwardedSubagent(receipts, 'session-remote', 'session-child'), {
      state: 'settled',
      result: { output: [], stopReason: 'aborted' },
    })
  })

  it('reports a teardown failure rather than pretending the child stopped', async () => {
    const host = receiptHost({ refuseDispose: true })
    const receipts = new SubagentReceipts()
    await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    await assert.rejects(disposeForwardedSubagent(receipts, 'session-remote', 'session-child'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/refused')
      assert.equal(error.httpStatus, 409)
      assert.match(error.message, /teardown failed/u)
      return true
    })
  })

  it('answers unknown-child for a child addressed through another Session', async () => {
    const host = receiptHost()
    const receipts = new SubagentReceipts()
    await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    assert.throws(() => observeForwardedSubagent(receipts, 'session-other', 'session-child'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/unknown-child')
      assert.equal(error.httpStatus, 404)
      return true
    })
    await assert.rejects(disposeForwardedSubagent(receipts, 'session-other', 'session-child'), (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, 'subagent/unknown-child')
      return true
    })
    assert.deepEqual(host.disposed, [], 'another Session cannot close this activation')
  })

  it('answers unknown-child after a restart, because the handles died with the process', async () => {
    const host = receiptHost()
    const before = new SubagentReceipts()
    await startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, before)
    const restarted = new SubagentReceipts()
    assert.throws(() => observeForwardedSubagent(restarted, 'session-remote', 'session-child'), (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, 'subagent/unknown-child')
      return true
    })
  })

  it('never evicts a running handle to make room for a new one', async () => {
    const receipts = new SubagentReceipts()
    const activation = (childId: string) => ({
      childId,
      name: childId,
      result: new Promise<unknown>(() => {}),
      dispose: async () => {},
    })
    const first = 'child-first'
    receipts.record('session-remote', activation(first))
    for (let index = 0; index < SUBAGENT_RECEIPT_LIMIT - 1; index += 1) {
      receipts.record('session-remote', activation(`child-${String(index)}`))
    }
    assert.deepEqual(receipts.observe('session-remote', first), { state: 'running' })
    assert.throws(
      () => receipts.record('session-remote', activation('child-overflow')),
      /256 unreleased subagent activations/u,
    )
    assert.deepEqual(receipts.observe('session-remote', first), { state: 'running' }, 'the oldest running handle stays held')
    assert.deepEqual(receipts.observe('session-remote', 'child-overflow'), undefined, 'no receipt exists for a refused record')
  })

  it('evicts only terminal receipts and remembers them as terminal tombstones', async () => {
    const receipts = new SubagentReceipts()
    const settled = (childId: string) => ({
      childId,
      name: childId,
      result: Promise.resolve({ output: [], stopReason: 'completed' }),
      dispose: async () => {},
    })
    const running = (childId: string) => ({
      childId,
      name: childId,
      result: new Promise<unknown>(() => {}),
      dispose: async () => {},
    })
    receipts.record('session-remote', settled('child-settled'))
    receipts.record('session-remote', running('child-running'))
    await new Promise(resolve => setTimeout(resolve, 0))
    for (let index = 0; index < SUBAGENT_RECEIPT_LIMIT - 2; index += 1) {
      receipts.record('session-remote', running(`child-${String(index)}`))
    }
    receipts.record('session-remote', running('child-last'))
    assert.equal(receipts.observe('session-remote', 'child-settled'), undefined, 'oldest terminal handle was evicted')
    assert.deepEqual(receipts.observe('session-remote', 'child-running'), { state: 'running' })
    assert.equal(await receipts.closeActivation('session-remote', 'child-settled'), 'terminal')
    assert.equal(await receipts.closeActivation('session-remote', 'child-unknown'), 'unknown')
    assert.throws(
      () => { receipts.record('session-remote', running('child-extra')) },
      /256 unreleased subagent activations/u,
    )
  })

  it('refuses a start at the receipt limit before the runtime creates an activation', async () => {
    const host = receiptHost()
    const receipts = new SubagentReceipts()
    for (let index = 0; index < SUBAGENT_RECEIPT_LIMIT; index += 1) {
      receipts.record('session-remote', {
        childId: `child-${String(index)}`,
        name: `child-${String(index)}`,
        result: new Promise<unknown>(() => {}),
        dispose: async () => {},
      })
    }
    await assert.rejects(startForwardedSubagent(host.ctx, 'session-remote', RECEIPT_REQUEST, receipts), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/refused')
      assert.equal(error.details?.reason, 'RECEIPT_LIMIT_REACHED')
      return true
    })
    assert.deepEqual(host.starts, [], 'the host runtime was never asked to create a child')
  })

  it('releases the reservation when the runtime refuses to start, then accepts the next real activation', async () => {
    const failing = subagentHost({ refuse: 'DUPLICATE_CHILD' })
    const receipts = new SubagentReceipts()
    for (let index = 0; index < SUBAGENT_RECEIPT_LIMIT - 1; index += 1) {
      receipts.record('session-remote', {
        childId: `child-${String(index)}`,
        name: `child-${String(index)}`,
        result: new Promise<unknown>(() => {}),
        dispose: async () => {},
      })
    }
    await assert.rejects(startForwardedSubagent(failing.ctx, 'session-remote', RECEIPT_REQUEST, receipts), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/refused')
      assert.equal(error.details?.reason, 'DUPLICATE_CHILD')
      return true
    })
    assert.equal(failing.starts.length, 1, 'the runtime was asked once and refused')
    // The only free slot was the failed start's reservation. Releasing it means
    // the next start can obtain the slot and keep its own still-running handle;
    // retaining the failed ticket would refuse this start at the bound forever.
    const live = receiptHost()
    const started = await startForwardedSubagent(live.ctx, 'session-remote', RECEIPT_REQUEST, receipts)
    assert.equal(started.childId, 'session-child')
    assert.deepEqual(observeForwardedSubagent(receipts, 'session-remote', started.childId), { state: 'running' })
    assert.deepEqual(live.starts.length, 1)
  })

  it('keeps the table bounded when the runtime rejects during a start that already holds a full table', async () => {
    const failing = subagentHost({ refuse: 'UNSUPPORTED_CAPABILITY' })
    const receipts = new SubagentReceipts()
    for (let index = 0; index < SUBAGENT_RECEIPT_LIMIT; index += 1) {
      receipts.record('session-remote', {
        childId: `child-${String(index)}`,
        name: `child-${String(index)}`,
        result: new Promise<unknown>(() => {}),
        dispose: async () => {},
      })
    }
    await assert.rejects(startForwardedSubagent(failing.ctx, 'session-remote', RECEIPT_REQUEST, receipts), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'subagent/refused')
      assert.equal(error.details?.reason, 'RECEIPT_LIMIT_REACHED')
      return true
    })
    assert.deepEqual(failing.starts, [], 'a full table with only running receipts never reaches the runtime')
  })
})
