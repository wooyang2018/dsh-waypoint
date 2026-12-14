/**
 * A cold Session can be followed, and only when somebody asked.
 *
 * "Cold" is the normal state after a remote `dsh web` restart: the durable log is
 * on disk, no Agent has loaded it, and `ctx.sessions` does not know the id. The
 * follow route used to refuse with `session/not-live`, justified as "resume is a
 * Phase 2 capability". The cost was that an already-mirrored Session could never
 * be followed again — its history stayed readable so the mirror kept polling it
 * forever, and the one thing a user does with an old Session, open it and watch
 * it work, was the only thing unavailable.
 *
 * The other half matters as much as the resume: resolving is not free (it replays
 * a log), so the *caller* decides when. `assertCanFollow` must therefore not
 * resume on its own initiative beyond what one request asks for — this file pins
 * the one-request-one-resume shape, and the mirror's visible-Session gate is what
 * keeps a sidebar of forty rows from becoming forty Agents.
 *
 * @module test/cold-session-follow
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { RemoteAgentService } from '../src/service.ts'

/** The smallest session shape `assertCanFollow` reads. */
function session(seq: number) {
  return { id: 'session-cold', seq, append() {}, header: { cwd: '/srv/project' } }
}

/**
 * A service whose `sessions` starts empty and whose resume publishes a Session.
 *
 * `resumes` is the assertion counter: the whole point is *how many times* resume
 * ran, not merely that it did.
 */
function host(options: { readonly resumable?: boolean } = {}) {
  const resumes: string[] = []
  const sessions = new Map<string, unknown>()
  const live = session(3)
  const ctx = {
    get: (key: string) => key === 'sessionController' && options.resumable !== false
      ? {
          async resolveAgent(id: string) {
            resumes.push(id)
            // Resuming is what makes the Session visible to `ctx.sessions`; a
            // resume that returned an Agent without publishing the Session would
            // leave the follow route exactly where it started.
            sessions.set(id, live)
            return { agent: { id, session: live } }
          },
        }
      : undefined,
    sessions: { get: (id: string) => sessions.get(id) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  return { ctx, resumes, live }
}

/**
 * Build the service without running its start-up graph.
 *
 * The constructor is private because `create` also opens the state file, binds
 * the listener and probes the PTY — none of which this file is about. It still
 * wants the state record those steps would have produced, so the stub is the
 * minimum `AgentState` the identity fields read.
 */
function serviceFor(ctx: unknown): RemoteAgentService {
  const state = {
    version: 1,
    token: 'test-token-0123456789',
    port: 40_001,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    agentVersion: '0.0.0-test',
    dshVersion: '0.3.0-rc.2',
    url: 'http://127.0.0.1:40001',
  }
  return new (RemoteAgentService as unknown as {
    new (ctx: unknown, config: unknown, state: unknown, token: string, dshVersion: string): RemoteAgentService
  })(ctx, {
    defaultSnapshotEvents: 500,
    maxSnapshotEvents: 2_000,
    heartbeatMs: 15_000,
  }, state, state.token, state.dshVersion)
}

describe('following a cold Session', () => {
  it('resumes it once and answers the Session it resumed', async () => {
    const h = host()
    const service = serviceFor(h.ctx)
    const followed = await service.assertCanFollow('session-cold', 0)
    assert.equal(followed.seq, 3, 'the answer is the resumed Session')
    assert.deepEqual(h.resumes, ['session-cold'], 'resume ran exactly once for one request')
  })

  it('does not resume a Session that is already live', async () => {
    // The cheap path has to stay cheap: a hot Session must not pay for a replay
    // every time a client attaches to it.
    const h = host()
    h.ctx.sessions.get = () => h.live
    const service = serviceFor(h.ctx)
    await service.assertCanFollow('session-cold', 0)
    assert.deepEqual(h.resumes, [], 'a live Session is never resumed')
  })

  it('reports not-live when the Session exists neither live nor resumable', async () => {
    // The refusal survives for the case it was written for: an id this host does
    // not have. Losing it would turn a typo into a hung stream.
    const h = host()
    const service = serviceFor({ ...h.ctx, get: () => undefined })
    await assert.rejects(
      async () => await service.assertCanFollow('session-missing', 0),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'session/not-live')
        assert.match((error as Error).message, /could not be resumed/u)
        return true
      },
    )
  })

  it('still refuses a cursor past the end after resuming', async () => {
    // Resuming changes which Session is in hand, not what a cursor may say: a
    // frame at a position that does not exist is still a client bug.
    const h = host()
    const service = serviceFor(h.ctx)
    await assert.rejects(
      async () => await service.assertCanFollow('session-cold', 99),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'request/invalid')
        return true
      },
    )
  })
})
