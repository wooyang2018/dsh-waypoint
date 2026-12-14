/**
 * `startBlankSession` answers only once the browser can actually open the Session.
 *
 * The host's `host/session/blank` answer and the browser's Session list are two
 * deliveries of two events. `openSession` resolves the target through
 * `sessions.retain`, which throws `sessions.retain: unknown session <id>` for an id
 * the list has not published, so every caller of this wrapper used to race its own
 * notification — and the loss looked like a creation failure, because the click's
 * handler reported whatever it caught.
 *
 * These cases drive the real wrapper over a stubbed `fetch`, so what is asserted is
 * the ordering the callers depend on rather than a copy of it: the answer arrives
 * after the list carries the id, and a list that never carries it does not turn a
 * created Session into a rejected creation.
 *
 * @module test/client/blank-start-visibility
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { createHostsApi } from '../../src/client/api.ts'

/** The JSON envelope the host API answers with. */
function reply(value: unknown): Response {
  return {
    ok: true,
    status: 200,
    async json() { return { ok: true, value } },
  } as unknown as Response
}

/** The original globals a case may replace. */
const original = {
  fetch: globalThis.fetch,
  document: (globalThis as { document?: unknown }).document,
  window: (globalThis as { window?: unknown }).window,
}

afterEach(() => {
  globalThis.fetch = original.fetch
  Object.defineProperty(globalThis, 'document', { value: original.document, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: original.window, configurable: true })
})

/**
 * A client context carrying the two services the wrapper needs.
 *
 * `uiWorkspace` is what `openSession` reaches; `sessions` is what the wait reads,
 * and it is injected through `get` exactly as `api.ts` reads it — the service is not
 * in this plugin's `inject` list, so a direct property read would throw.
 */
function context(sessions: unknown): { ctx: unknown; opened: string[]; ui: { openSession(id: string): void } } {
  const opened: string[] = []
  const uiWorkspace = { openSession: (id: string) => { opened.push(id) } }
  const services: Record<string, unknown> = { uiWorkspace, sessions }
  const ctx = { get: (key: string) => services[key], uiWorkspace }
  return { ctx, opened, ui: uiWorkspace }
}

/** A Session list that publishes ids a case names, with a refresh hook. */
function sessionList(options: { onRefresh?: () => void; publish?: readonly string[] } = {}) {
  const byId: Record<string, unknown> = {}
  for (const id of options.publish ?? []) byId[id] = { id }
  const listeners = new Set<() => void>()
  let refreshes = 0
  return {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    async refresh() {
      refreshes += 1
      options.onRefresh?.()
      for (const listener of listeners) listener()
    },
    publish(id: string) {
      byId[id] = { id }
      for (const listener of listeners) listener()
    },
    get refreshes() { return refreshes },
  }
}

/** Answer `host/session/blank` and nothing else. */
function blankRoute(localSessionId = 'session-new'): void {
  globalThis.fetch = (async () => reply({ localSessionId })) as unknown as typeof fetch
}

describe('starting a blank Session', () => {
  it('answers only once the Session list carries the id', async () => {
    // The whole point of the wait: at the moment this promise resolves, the id is
    // addressable, so the caller's `openSession` cannot throw `unknown session`.
    // The list here learns the id on its third pull, and the assertion is the state
    // the answer leaves behind — a wrapper that answered on the host's reply alone
    // would resolve with an empty list, which is exactly the race.
    blankRoute('session-new')
    const sessions = sessionList()
    const { ctx } = context(sessions)
    const api = createHostsApi(ctx as never)
    const originalRefresh = sessions.refresh.bind(sessions)
    sessions.refresh = async () => {
      await originalRefresh()
      if (sessions.refreshes >= 3) sessions.publish('session-new')
    }

    const created = await api.startBlankSession('remote-host', { localWorkspaceId: 'local-workspace' })

    assert.equal(created.localSessionId, 'session-new')
    assert.equal(sessions.refreshes >= 3, true, `the answer waited for the third pull: ${String(sessions.refreshes)}`)
    assert.equal(
      sessions.list.getSnapshot().byId['session-new'] !== undefined,
      true,
      'the id is addressable when this resolves',
    )
  })

  it('keeps the created id when the list never carries it', async () => {
    // A lost notification must not turn a created Session into a rejected creation:
    // the id is real, the caller keeps the draft, and the row can be opened by hand.
    blankRoute('session-new')
    const sessions = sessionList()
    const { ctx } = context(sessions)
    const api = createHostsApi(ctx as never)
    const created = await api.startBlankSession('remote-host', { localWorkspaceId: 'local-workspace' })
    assert.equal(created.localSessionId, 'session-new')
    assert.equal(sessions.refreshes > 0, true, 'the wait did try to pull the list')
  })

  it('does not wait when this composition has no Session list', async () => {
    blankRoute('session-new')
    const { ctx, opened } = context(undefined)
    const api = createHostsApi(ctx as never)
    const created = await api.startBlankSession('remote-host', { localWorkspaceId: 'local-workspace' })
    assert.equal(created.localSessionId, 'session-new')
    // And the id is still what the caller opens.
    api.openSession(created.localSessionId)
    assert.deepEqual(opened, ['session-new'])
  })
})
