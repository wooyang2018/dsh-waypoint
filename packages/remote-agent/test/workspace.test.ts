/**
 * Remote workspace projections and the two registration mutations.
 *
 * A workspace title and a registration both live in this host's registry, so the
 * Settings page reads them from here and writes them here. Two facts are easy to
 * get wrong and are pinned below: the archived sessions keep their slot in the
 * registry, so they have to be subtracted from `sessionIds` *and* reported as a
 * count (otherwise a client cannot tell "one session" from "one visible, two
 * archived"), and removing a registration must leave the directory and every
 * session log untouched.
 *
 * @module test/workspace
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import {
  AGENT_ROUTES,
  PROTOCOL_VERSION,
  RemoteProtocolError,
  sessionArchivePath,
  sessionUnarchivePath,
  workspaceDeletePath,
  workspaceRenamePath,
  workspaceSessionsPath,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

interface FakeWorkspace {
  id: string
  readonly defaultEnvironmentId: string
  path: string
  title: string
  sessionIds: string[]
  readonly createdAt: string
  readonly updatedAt: string
  setTitle(title: string): Promise<void>
}

/**
 * The two registry refusals, in the shape DSH actually throws them.
 *
 * Neither carries a `code` property — `@deepseek-ai/dsh-workspace` sets only
 * `name`, `sessionId` and (for the active case) `activity`. That is the whole
 * reason the translator must match on `name`: a stub with a `code` would make
 * the untranslated path look like it worked.
 *
 * @param name - the class name the registry reports.
 * @param verb - the operation that named the Session.
 */
function namedRefusal(
  name: 'WorkspaceUnknownSessionError' | 'WorkspaceActiveSessionError',
  verb: 'archive' | 'unarchive',
): Error {
  const error = new Error(name === 'WorkspaceUnknownSessionError'
    ? `cannot ${verb} session 's1': live sessions and session persistence hold no such session`
    : 'cannot archive session \'s1\': the session is active (turn)')
  Object.defineProperty(error, 'name', { value: name, configurable: true })
  return error
}

/**
 * The minimum host these routes touch.
 *
 * `workspaceRegistry` is the real contract's shape rather than a mock of this
 * service: `list`/`get`/`delete` and the archive set are exactly what the agent
 * calls, so a drift in what it expects fails here.
 * @param options - sessions and archive set the host reports.
 */
function host(options: {
  workspaces: ReadonlyArray<{ path: string; title: string; sessionIds: readonly string[] }>
  archived?: readonly string[]
  headers?: ReadonlyArray<{ id: string; cwd: string; createdAt: number; origin?: string; parentSession?: string }>
  /** Persisted event logs used to resolve the newest `session/title`. */
  logs?: Readonly<Record<string, ReadonlyArray<{ type: string; data?: unknown }>>>
  /** Session ids whose archived log cannot be opened. */
  failingLogs?: readonly string[]
  /**
   * Makes `archiveSession`/`unarchiveSession` reject the way DSH's registry does.
   *
   * Both refusals are named errors with no `code` property, so a stub that
   * rejected a bare `Error` would exercise a shape the real registry never
   * produces and prove nothing about the translation under test.
   */
  refuseArchive?: 'WorkspaceUnknownSessionError' | 'WorkspaceActiveSessionError'
}) {
  const rows = new Map<string, FakeWorkspace>()
  const directories = new Map<string, string>()
  for (const [index, row] of options.workspaces.entries()) {
    const id = `workspace-${String(index)}`
    const environmentId = `environment-${String(index)}`
    directories.set(environmentId, row.path)
    rows.set(id, {
      id,
      defaultEnvironmentId: environmentId,
      path: row.path,
      title: row.title,
      sessionIds: [...row.sessionIds],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      async setTitle(title: string) { this.title = title },
    })
  }
  const archivedSessionIds = [...options.archived ?? []]
  const headers = options.headers ?? []
  /**
   * Register one more directory, recording the path the agent resolved.
   *
   * The real registry canonicalizes with `realpath`, so a stub that accepted any
   * string would let an unresolved `~` look like a success. Tests read
   * `created` to assert what actually reached this layer.
   */
  const created: string[] = []
  let nextId = rows.size
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const ctx = {
    webServer,
    workspaceRegistry: {
      list: () => [...rows.values()],
      get: (id: string) => rows.get(id),
      async create(path: string, title?: string) {
        created.push(path)
        const id = `workspace-${String(nextId++)}`
        const environmentId = `environment-${id}`
        directories.set(environmentId, path)
        const row: FakeWorkspace = {
          id,
          defaultEnvironmentId: environmentId,
          path,
          title: title ?? path,
          sessionIds: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          async setTitle(next: string) { this.title = next },
        }
        rows.set(id, row)
        return row
      },
      environments: {
        mainDirectory: (id: string) => directories.get(id) ?? '',
      },
      delete: async (id: string) => rows.delete(id),
      archivedSessionIds,
      async archiveSession() {
        if (options.refuseArchive !== undefined) throw namedRefusal(options.refuseArchive, 'archive')
      },
      async unarchiveSession() {
        if (options.refuseArchive !== undefined) throw namedRefusal(options.refuseArchive, 'unarchive')
      },
    },
    sessions: { get: () => undefined, list: () => [] },
    sessionPersistence: {
      async list() {
        return headers.map(header => ({ header, eventCount: 1 }))
      },
      async stat(id: string) {
        const header = headers.find(candidate => candidate.id === id)
        if (header === undefined) return undefined
        return { header, eventCount: options.logs?.[id]?.length ?? 0 }
      },
      async open(id: string) {
        if (options.failingLogs?.includes(id) === true) throw new Error('log unreadable')
        const events = options.logs?.[id] ?? []
        return {
          async read(offset = 0, length = events.length - offset) {
            return {
              events: events.slice(offset, offset + length).map((event, index) => ({
                seq: offset + index,
                time: 0,
                type: event.type,
                data: event.data ?? {},
              })),
            }
          },
          async close() {},
        }
      },
    },
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      const services = ctx as unknown as Record<string, unknown>
      if (key === 'webServer' || key === 'workspaceRegistry') return services[key]
      if (key === 'sessions' || key === 'sessionPersistence') return services[key]
      return undefined
    },
  }
  return { ctx, rows, archivedSessionIds, created }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-workspace-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(h.ctx as never, { stateFile: join(dir, 'agent.json') })
}

async function serve(service: RemoteAgentService, ctx: unknown): Promise<{ stop: () => Promise<void>; base: string }> {
  const server = createServer((req, res) => {
    void handleAgentRequest(ctx as never, service, req, res).catch((error: unknown) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  const port = await listenReachable(server)
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => { await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    }) },
  }
}

/** POST one route, with the protocol and bearer headers the client always sends. */
async function post(base: string, path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
    body: JSON.stringify(body),
  })
}

describe('workspace projection', () => {
  it('reports archived sessions as a count instead of dropping them silently', async () => {
    const h = host({
      workspaces: [
        { path: '/srv/project', title: 'project', sessionIds: ['s1', 's2', 's3'] },
        { path: '/srv/other', title: 'other', sessionIds: ['s4'] },
      ],
      archived: ['s2', 's3'],
    })
    const service = await agentFor(h)
    const [project, other] = service.listWorkspaces().workspaces
    // The grouping surface sees only the unarchived account...
    assert.deepEqual(project?.sessionIds, ['s1'])
    // ...and the difference travels beside it, because "1 session" and "1 visible
    // out of 3, two archived" are different answers to the same question.
    assert.equal(project?.archivedSessionCount, 2)
    assert.equal(other?.archivedSessionCount, 0)
    assert.deepEqual(other?.sessionIds, ['s4'])
  })

  it('keeps the archive set beside the session list and out of it', async () => {
    const h = host({
      workspaces: [{ path: '/srv/project', title: 'project', sessionIds: ['s1', 's2'] }],
      archived: ['s2'],
      headers: [
        { id: 's1', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:00:00.000Z') },
        { id: 's2', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:01:00.000Z') },
      ],
    })
    const service = await agentFor(h)
    const result = await service.listSessions()
    assert.deepEqual(result.sessions.map(summary => summary.sessionId), ['s1'])
    // The ids travel so a mirror already holding s2 can learn it is archived
    // rather than gone; the grouping list itself still leaves it out.
    assert.deepEqual(result.archivedSessionIds, ['s2'])
  })

  it('normalizes workspace attribution for subagent Sessions in the unfiltered list only', async () => {
    const h = host({
      workspaces: [{ path: '/srv/project', title: 'project', sessionIds: ['s1', 'child-attributed'] }],
      headers: [
        { id: 's1', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:00:00.000Z') },
        {
          id: 'child-attributed',
          cwd: '/srv/project',
          createdAt: Date.parse('2026-01-01T00:01:00.000Z'),
          origin: 'subagent',
          parentSession: 's1',
        },
      ],
    })
    const service = await agentFor(h)
    const result = await service.listSessions()
    const child = result.sessions.find(summary => summary.sessionId === 'child-attributed')
    assert.ok(child !== undefined)
    assert.equal(child.origin, 'subagent')
    assert.equal(child.parentSession, 's1')
    assert.equal(child.workspaceId, null, 'a child is never attributed to a workspace on the wire')
    assert.equal(result.sessions.find(summary => summary.sessionId === 's1')?.workspaceId, 'workspace-0')
    // Filtering by a workspace excludes subagents even when upstream bootstrap
    // listed them in its sessionIds; only the parent belongs to the group.
    const filtered = await service.listSessions('workspace-0')
    assert.deepEqual(filtered.sessions.map(summary => summary.sessionId), ['s1'])
    // The Settings browser keeps the origin facts it uses to label a row.
    const settings = await service.listWorkspaceSessions('workspace-0')
    const settingsChild = settings.sessions.find(session => session.sessionId === 'child-attributed')
    assert.equal(settingsChild?.origin, 'subagent')
    assert.equal(settingsChild?.parentSession, 's1')
  })

  it('lists active and archived sessions by workspace with the newest title, and degrades unreadable rows', async () => {
    const h = host({
      workspaces: [
        { path: '/srv/project', title: 'project', sessionIds: ['s1', 's2', 's3'] },
        { path: '/srv/other', title: 'other', sessionIds: ['s4', 's5'] },
      ],
      archived: ['s2', 's3', 's5', 'ungrouped-archived'],
      headers: [
        { id: 's1', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:00:00.000Z') },
        { id: 's2', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:01:00.000Z') },
        { id: 's3', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:02:00.000Z') },
        { id: 's4', cwd: '/srv/other', createdAt: Date.parse('2026-01-01T00:04:00.000Z') },
        { id: 's5', cwd: '/srv/other', createdAt: Date.parse('2026-01-01T00:03:00.000Z') },
      ],
      logs: {
        s1: [{ type: 'session/title', data: { title: 'active title' } }],
        s2: [
          { type: 'session/title', data: { title: 'first title' } },
          { type: 'turn/end', data: {} },
          { type: 'session/title', data: { title: 'newest title' } },
          { type: 'session/title', data: { title: '' } },
        ],
        s5: [{ type: 'session/title', data: { title: 'other title' } }],
      },
      failingLogs: ['s3'],
    })
    const service = await agentFor(h)
    const project = await service.listWorkspaceSessions('workspace-0')
    assert.equal(project.workspaceId, 'workspace-0')
    assert.equal(project.path, '/srv/project')
    assert.equal(project.title, 'project')
    // Active first, then archived; each group newest first.
    assert.deepEqual(project.sessions.map(session => session.sessionId), ['s1', 's3', 's2'])
    assert.deepEqual(project.sessions.map(session => session.archived), [false, true, true])
    const s1 = project.sessions.find(session => session.sessionId === 's1')!
    assert.equal(s1.title, 'active title')
    const s2 = project.sessions.find(session => session.sessionId === 's2')!
    assert.equal(s2.title, 'newest title')
    assert.equal(s2.createdAt, '2026-01-01T00:01:00.000Z')
    assert.equal(s2.cwd, '/srv/project')
    const s3 = project.sessions.find(session => session.sessionId === 's3')!
    assert.equal(s3.title, undefined, 'an unreadable title degrades only that row')
    const other = await service.listWorkspaceSessions('workspace-1')
    assert.deepEqual(other.sessions.map(session => session.sessionId), ['s4', 's5'])
    assert.equal(other.sessions[1]!.title, 'other title')
    assert.equal(other.sessions[1]!.archived, true)
  })

  it('keeps a session with no persisted header as a row with omitted metadata and refuses an unknown workspace', async () => {
    const h = host({
      workspaces: [{ path: '/srv/project', title: 'project', sessionIds: ['s-gone'] }],
      archived: ['s-gone'],
    })
    const service = await agentFor(h)
    const result = await service.listWorkspaceSessions('workspace-0')
    assert.deepEqual(result.sessions, [{ sessionId: 's-gone', cwd: null, archived: true }])
    await assert.rejects(service.listWorkspaceSessions('nope'), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'workspace/not-found')
      return true
    })
  })
})

describe('workspace rename', () => {
  it('writes the title on the registry that owns it and echoes the accepted one', async () => {
    const h = host({ workspaces: [{ path: '/srv/project', title: 'project', sessionIds: [] }] })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, workspaceRenamePath('workspace-0'), { title: '  renamed  ' }, service.token)
      assert.equal(response.status, 200)
      const body = await response.json() as { data: { workspaceId: string; title: string } }
      assert.deepEqual(body.data, { workspaceId: 'workspace-0', title: 'renamed' })
      assert.equal(h.rows.get('workspace-0')?.title, 'renamed')
    } finally { await stop() }
  })

  it('refuses an unknown id, a blank title, and an over-long title', async () => {
    const h = host({ workspaces: [{ path: '/srv/project', title: 'project', sessionIds: [] }] })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const missing = await post(base, workspaceRenamePath('nope'), { title: 'renamed' }, service.token)
      assert.equal(missing.status, 404)
      const missingBody = await missing.json() as { error: { code: string } }
      assert.equal(missingBody.error.code, 'workspace/not-found')

      const blank = await post(base, workspaceRenamePath('workspace-0'), { title: '   ' }, service.token)
      assert.equal(blank.status, 400)
      assert.equal(((await blank.json()) as { error: { code: string } }).error.code, 'request/invalid')

      const long = await post(base, workspaceRenamePath('workspace-0'), { title: 'x'.repeat(201) }, service.token)
      assert.equal(long.status, 400)
      assert.equal(((await long.json()) as { error: { code: string } }).error.code, 'request/invalid')
      // Nothing was written by either rejection.
      assert.equal(h.rows.get('workspace-0')?.title, 'project')
    } finally { await stop() }
  })

  it('answers 405 for a GET on the rename route', async () => {
    const h = host({ workspaces: [{ path: '/srv/project', title: 'project', sessionIds: [] }] })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await fetch(`${base}${workspaceRenamePath('workspace-0')}`, {
        headers: { authorization: `Bearer ${service.token}`, 'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION) },
      })
      assert.equal(response.status, 405)
    } finally { await stop() }
  })
})

describe('workspace delete', () => {
  it('removes only the registration and is idempotent', async () => {
    const h = host({
      workspaces: [{ path: '/srv/project', title: 'project', sessionIds: ['s1'] }],
      headers: [{ id: 's1', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:00:00.000Z') }],
    })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const first = await post(base, workspaceDeletePath('workspace-0'), {}, service.token)
      assert.equal(first.status, 200)
      assert.deepEqual((await first.json() as { data: unknown }).data, { deleted: true })
      assert.equal(h.rows.size, 0)
      // The session log survives the registration: the host still lists it, now
      // unattributed, which is DSH's own "remove from the workspace list".
      const after = await service.listSessions()
      assert.deepEqual(after.sessions.map(summary => summary.sessionId), ['s1'])
      assert.equal(after.sessions[0]?.workspaceId, null)

      const again = await post(base, workspaceDeletePath('workspace-0'), {}, service.token)
      assert.equal(again.status, 200)
      assert.deepEqual((await again.json() as { data: unknown }).data, { deleted: false })
    } finally { await stop() }
  })

  it('keeps the session-scoped listing route intact next to the new routes', () => {
    // The three paths share a prefix; a matcher that changed shape would answer a
    // rename with a session list, so the existing route is pinned here too.
    assert.equal(workspaceSessionsPath('workspace-0').endsWith('/workspace-0/sessions'), true)
  })
})

describe('a registry refusal on the archive routes', () => {
  // The defect these cases pin: both refusals used to arrive as `internal` at
  // HTTP 409, and `isRetryableCode('internal')` is true, so the mirror retried
  // an archive that could never succeed while the user was shown the registry's
  // own sentence as if it were a fault in this plugin.
  for (const name of ['WorkspaceUnknownSessionError', 'WorkspaceActiveSessionError'] as const) {
    it(`reports ${name} as a 404 session/not-found that is not retryable`, async () => {
      const h = host({ workspaces: [], refuseArchive: name })
      const service = await agentFor(h)
      const { base, stop } = await serve(service, h.ctx)
      try {
        const response = await post(base, sessionArchivePath('s1'), { stopActivity: true }, service.token)
        assert.equal(response.status, 404, 'an undeterminable Session is a miss, not a 409 fault')
        const body = await response.json() as {
          error: { code: string; retryable: boolean; details?: { sessionId?: string } }
        }
        assert.equal(body.error.code, 'session/not-found')
        // The half that cost real time: `internal` advertises `retryable: true`,
        // so this assertion is the one that makes a retry loop impossible.
        assert.equal(body.error.retryable, false)
        assert.equal(body.error.details?.sessionId, 's1')
      } finally { await stop() }
    })
  }

  it('translates the same refusal on the unarchive route', async () => {
    const h = host({ workspaces: [], refuseArchive: 'WorkspaceActiveSessionError' })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, sessionUnarchivePath('s1'), {}, service.token)
      assert.equal(response.status, 404)
      const body = await response.json() as { error: { code: string; retryable: boolean } }
      assert.equal(body.error.code, 'session/not-found')
      assert.equal(body.error.retryable, false)
    } finally { await stop() }
  })

  it('leaves a genuine registry fault as internal, marked retryable', async () => {
    // The other direction: a storage fault is not a missing Session, so it must
    // keep the code that says "this host broke" rather than being relabelled.
    const h = host({ workspaces: [] })
    h.ctx.workspaceRegistry.archiveSession = async () => {
      throw new Error('disk on fire')
    }
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, sessionArchivePath('s1'), {}, service.token)
      assert.equal(response.status, 500)
      const body = await response.json() as { error: { code: string; retryable: boolean } }
      assert.equal(body.error.code, 'internal')
      assert.equal(body.error.retryable, true)
    } finally { await stop() }
  })
})

describe('workspace capabilities', () => {  it('advertises both registration mutations and the archive list', async () => {
    const h = host({ workspaces: [] })
    const service = await agentFor(h)
    const capabilities = service.hostInfo('h').capabilities
    assert.ok(capabilities.includes('workspace.rename'))
      assert.ok(capabilities.includes('workspace.delete'))
      assert.ok(capabilities.includes('session.archive-list'))
      assert.ok(capabilities.includes('session.workspace-sessions'))
  })
})

/**
 * Creating a workspace is the one registration path a person drives by hand, and
 * the directory it names usually does not exist yet.
 *
 * Every case below is one that reached the registry as a plain `Error` before
 * `prepareWorkspacePath` existed, so the route answered `internal` and the
 * Settings page said the remote agent was unavailable. The point of the harness
 * is the resolved path the stub recorded: an unresolved `~` or a relative
 * spelling would still "pass" a stub that accepted any string.
 */
describe('workspace creation resolves its directory first', () => {
  it('creates a directory that does not exist and registers the absolute path', async () => {
    const h = host({ workspaces: [] })
    const service = await agentFor(h)
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-new-ws-'))
    tempDirs.push(dir)
    const target = join(dir, 'nested', 'project')
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, AGENT_ROUTES.workspaces, { path: target, title: 'project' }, service.token)
      assert.equal(response.status, 200, await response.clone().text())
      assert.deepEqual(h.created, [target])
      // The directory really is there now: the agent, not the caller, made it.
      assert.equal((await stat(target)).isDirectory(), true)
    } finally { await stop() }
  })

  it('expands a leading ~ against the account home rather than rejecting it', async () => {
    const h = host({ workspaces: [] })
    const service = await agentFor(h)
    const leaf = `dsh-waypoint-home-${String(Date.now())}`
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, AGENT_ROUTES.workspaces, { path: `~/${leaf}` }, service.token)
      assert.equal(response.status, 200, await response.clone().text())
      const resolved = h.created[0]
      assert.equal(resolved?.includes('~'), false, 'the registry must never see a literal ~')
      assert.equal(resolved, join(homedir(), leaf))
    } finally {
      await stop()
      await rm(join(homedir(), leaf), { recursive: true, force: true })
    }
  })

  it('refuses a file with workspace/not-a-directory instead of internal', async () => {
    const h = host({ workspaces: [] })
    const service = await agentFor(h)
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-file-ws-'))
    tempDirs.push(dir)
    const file = join(dir, 'notes.txt')
    await writeFile(file, 'x')
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, AGENT_ROUTES.workspaces, { path: file }, service.token)
      assert.equal(response.status, 404)
      const body = await response.json() as { error: { code: string; retryable: boolean; details?: { path?: string } } }
      assert.equal(body.error.code, 'workspace/not-a-directory')
      assert.equal(body.error.retryable, false, 'a file never becomes a directory on retry')
      assert.equal(body.error.details?.path, file)
    } finally { await stop() }
  })
})
