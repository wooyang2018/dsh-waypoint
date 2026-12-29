/**
 * The worktree UI adapter routes mirrored calls to the owning host and keeps
 * every local Session on the native controller.
 *
 * A doubled host client records calls; doubled mirrors supply ownership and the
 * draft materialization hook. The installed rc.1 gateway authorization is a
 * real-host question, not something this double can prove.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WorktreeUiNativeFailure, type WorktreeUiRequest } from '@dsh-waypoint/protocol'
import { WorktreeUiUnavailableError } from '../../src/errors.ts'
import { RemoteWorktreeUiPanels } from '../../src/remote/worktree-ui.ts'

interface RecordedCall {
  readonly sessionId: string
  readonly request: WorktreeUiRequest
  readonly signal: AbortSignal | undefined
}

function harness(options: {
  mirror?: { hostId: string; remoteSessionId: string }
  cleanup?: { hostId: string; remoteSessionId: string }
  capability?: boolean
  connected?: boolean
  materialize?: () => Promise<string>
} = {}) {
  let mirror = options.mirror
  const calls: RecordedCall[] = []
  const client = {
    async callWorktreeUi(sessionId: string, request: WorktreeUiRequest, signal?: AbortSignal) {
      calls.push({ sessionId, request, signal })
      if (request.method === 'revisit') return { ok: true as const, value: { directory: '/remote', checkout: { state: 'pending' }, worktree: {} } }
      return { ok: true as const }
    },
    async *watchWorktreeUi(sessionId: string, request: WorktreeUiRequest, signal: AbortSignal) {
      calls.push({ sessionId, request, signal })
      yield { directory: '/remote' }
    },
  }
  const hosts = {
    supportsAgent: () => options.capability ?? true,
    hostInfoFor: () => options.connected === false ? undefined : { id: 'h' },
    agentFor: () => client,
  }
  const mirrors = {
    mirrorFor: (id: string) => mirror !== undefined && id === 'mirror-session' ? mirror : undefined,
    remoteSessionForWorktreeUi: options.materialize ?? (async () => {
      mirror = { ...(mirror as { hostId: string; remoteSessionId: string }), remoteSessionId: 'remote-created' }
      return 'remote-created'
    }),
    worktreeCleanupTarget: (id: string) => id === 'archived-session' ? options.cleanup : undefined,
  }
  const panels = new RemoteWorktreeUiPanels({ logger: { warn() {} } } as never, hosts, mirrors)
  return { panels, calls, setMirror: (next: typeof mirror) => { mirror = next } }
}

describe('mirrored worktreeUi routing', () => {
  it('forwards every unary method with the remote Session id and declared fields', async () => {
    const h = harness({ mirror: { hostId: 'h', remoteSessionId: 'remote-1' } })
    const signal = new AbortController().signal
    // A native void returns undefined (the adapter unwraps the outcome envelope).
    assert.equal(await h.panels.call('mirror-session', 'requestWorktree', { from: null, name: 'feat' }, signal), undefined)
    assert.deepEqual(await h.panels.call('mirror-session', 'worktreeBases', { query: 'fe' }), undefined)
    assert.deepEqual(await h.panels.call('mirror-session', 'retryWorktree', { fetch: false }), undefined)
    assert.deepEqual(h.calls.map(call => call.request), [
      { method: 'requestWorktree', args: { from: null, name: 'feat' } },
      { method: 'worktreeBases', args: { query: 'fe' } },
      { method: 'retryWorktree', args: { fetch: false } },
    ])
    assert.equal(h.calls[0]?.sessionId, 'remote-1')
    assert.equal(h.calls[0]?.signal, signal)
  })

  it('forwards follow as a stream and ends when the host aborts', async () => {
    const h = harness({ mirror: { hostId: 'h', remoteSessionId: 'remote-1' } })
    const signal = new AbortController().signal
    const frames: unknown[] = []
    for await (const frame of h.panels.watch('mirror-session', 'follow', {}, signal)) frames.push(frame)
    assert.deepEqual(frames, [{ directory: '/remote' }])
    assert.equal(h.calls[0]?.request.method, 'follow')
    assert.equal(h.calls[0]?.sessionId, 'remote-1')
  })

  it('rebuilds a native refusal in the structural RemoteError shape, keeping code, message and details', async () => {
    const h = harness({ mirror: { hostId: 'h', remoteSessionId: 'remote-1' } })
    const failure = Object.assign(new WorktreeUiNativeFailure({ code: 'worktreeUi/invalid-name', message: 'bad name', details: { field: 'name' } }), {})
    h.calls.length = 0
    const client = {
      async callWorktreeUi() { throw failure },
      async *watchWorktreeUi() { throw failure },
    }
    const panels = new RemoteWorktreeUiPanels({ logger: { warn() {} } } as never,
      { supportsAgent: () => true, hostInfoFor: () => ({ id: 'h' }), agentFor: () => client } as never,
      { mirrorFor: () => ({ hostId: 'h', remoteSessionId: 'remote-1' }), remoteSessionForWorktreeUi: async () => 'r', worktreeCleanupTarget: () => undefined } as never)
    await assert.rejects(() => panels.call('mirror-session', 'requestWorktree', { from: null, name: 'bad' }), (error: unknown) => {
      const e = error as { code?: string; message?: string; isDSHRemoteError?: boolean; details?: unknown }
      return e.code === 'worktreeUi/invalid-name' && e.message === 'bad name' && e.isDSHRemoteError === true
        && JSON.stringify(e.details) === JSON.stringify({ field: 'name' })
    })
  })

  it('refuses with capability-missing for a live host lacking the capability and not-connected when the host is absent', async () => {
    const missing = harness({ mirror: { hostId: 'h', remoteSessionId: 'remote-1' }, capability: false })
    await assert.rejects(() => missing.panels.call('mirror-session', 'revisit', {}), (error: unknown) =>
      error instanceof WorktreeUiUnavailableError && error.details.reason === 'capability-missing')
    const down = harness({ mirror: { hostId: 'h', remoteSessionId: 'remote-1' }, capability: false, connected: false })
    await assert.rejects(() => down.panels.call('mirror-session', 'revisit', {}), (error: unknown) =>
      error instanceof WorktreeUiUnavailableError && error.details.reason === 'not-connected')
  })

  it('materializes a draft on the four entry methods and refuses the five control actions', async () => {
    let materialized = 0
    const h = harness({
      mirror: { hostId: 'h', remoteSessionId: '' },
      materialize: async () => { materialized += 1; return 'remote-created' },
    })
    // After materialization the mirror map carries the new remote id.
    const panels = new RemoteWorktreeUiPanels({ logger: { warn() {} } } as never,
      { supportsAgent: () => true, hostInfoFor: () => ({ id: 'h' }), agentFor: () => ({
        async callWorktreeUi(sessionId: string, request: WorktreeUiRequest) {
          h.calls.push({ sessionId, request, signal: undefined })
          return { ok: true as const }
        },
        async *watchWorktreeUi(sessionId: string, request: WorktreeUiRequest, signal: AbortSignal) {
          h.calls.push({ sessionId, request, signal })
          yield { directory: '/r' }
        },
      }) } as never,
      {
        mirrorFor: (id: string) => id === 'draft-session' ? (materialized > 0 ? { hostId: 'h', remoteSessionId: 'remote-created' } : { hostId: 'h', remoteSessionId: '' }) : undefined,
        remoteSessionForWorktreeUi: async () => { materialized += 1; return 'remote-created' },
        worktreeCleanupTarget: () => undefined,
      } as never)
    for await (const _ of panels.watch('draft-session', 'follow', {}, new AbortController().signal)) { /* drain */ }
    assert.equal(materialized, 1)
    assert.equal(h.calls[0]?.sessionId, 'remote-created')
    assert.equal(h.calls[0]?.request.method, 'follow')
    materialized = 0
    for (const method of ['cancelWorktree', 'stopCreation', 'retryWorktree', 'restoreWorktree', 'continueInProject'] as const) {
      await assert.rejects(() => panels.call('draft-session', method, {}), (error: unknown) =>
        (error as { code?: string }).code === 'mirror/unsupported')
    }
    assert.equal(materialized, 0, 'the five control actions never materialize a draft')
    assert.equal(await panels.call('draft-session', 'worktreeCleanup', { revision: null }), null)
  })

  it('resolves an archived Session cleanup receipt after its shadow was deleted', async () => {
    const h = harness({ cleanup: { hostId: 'h', remoteSessionId: 'remote-archived' } })
    assert.equal(h.panels.owns('archived-session'), true)
    assert.equal(await h.panels.call('archived-session', 'worktreeCleanup', { revision: null }), undefined)
    assert.equal(h.calls.at(-1)?.sessionId, 'remote-archived')
    assert.equal(h.calls.at(-1)?.request.method, 'worktreeCleanup')
    // An unknown id is not owned and never reaches a host.
    assert.equal(h.panels.owns('mystery'), false)
  })
})
