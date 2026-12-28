/**
 * Exercise the real installed DSH SessionTitleService and SessionStore Session.
 *
 * The guard is about facts a double cannot prove: the shipment's actual private
 * callback names and shapes, the fallback append, a provider call that runs only
 * after a request header, and append validation that rejects before mutating the
 * log. A narrow in-memory SessionDataService keeps the real Session construction
 * chain; the title service, projection registry, SessionStore and AgentRegistry
 * are the installed implementation, not look-alike methods.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import {
  ArraySessionData,
  SessionDataService,
  type ReadonlySessionData,
  type SessionData,
  type SessionDataCreateOptions,
  type SessionDataReadOptions,
  type SessionDataWriteOptions,
} from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionTitleService, type SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import { checkSessionLog, type Session, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { TitleOwnershipPort } from '../../src/mirror/contracts.ts'
import { TITLE_SERVICE_SIGNATURES } from '../../src/remote/title-service-guard.ts'

type RealSession = Session
type ProviderCall = { readonly sessionId: string; readonly messages: number[] }
type RecordedTitleService = {
  register(provider: {
    id: string
    automatic: 'first-prompt' | 'all-prompts'
    generate(request: {
      readonly session: RealSession
      readonly messages: readonly { readonly seq: number }[]
    }): Promise<{ title: string; messageSeqs: number[]; model?: { provider: string; model: string } }>
  }): () => Promise<void>
  get(session: RealSession): SessionTitleSnapshot | undefined
  rename(session: RealSession, title: string): SessionTitleSnapshot
  refresh(session: RealSession, signal?: AbortSignal): Promise<SessionTitleSnapshot | undefined>
  onUserMessage(session: RealSession, event: SessionEvent): Promise<void>
  onRequestHeader(session: RealSession, event: SessionEvent): void
  onMainRequest(options: { readonly sessionId?: unknown; readonly provider?: unknown; readonly model?: unknown }): void
  ensureFallback(session: RealSession): Promise<SessionTitleSnapshot | undefined>
}

/**
 * Writable in-memory storage behind the real SessionDataService contract.
 *
 * The DSH title testkit needs a concrete `sessionData` service because
 * SessionProjectionRegistry binds every registered projection to it. Creating
 * the real `ArraySessionData` from the real log validator is the smallest
 * substitute for on-disk persistence; no Session or projection logic is doubled.
 */
class MemorySessionData extends SessionDataService {
  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<SessionData> {
    const checked = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
    return new ArraySessionData(checked, this)
  }

  override open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  override open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  override async open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<SessionData> {
    throw new Error(`test storage has no persisted Session "${id}"`)
  }
}

/** Load the two packages the title implementation itself resolves that are not our direct peers. */
async function dshRuntime(): Promise<{
  readonly SessionProjectionRegistry: new (ctx: Context) => unknown
  readonly markAgentLoopRequest: <T>(request: T) => T
}> {
  const titleEntry = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session-title')
  const fromTitle = createRequire(titleEntry)
  const projectionEntry = fromTitle.resolve('@deepseek-ai/dsh-session-projection')
  const llmEntry = fromTitle.resolve('@deepseek-ai/dsh-llm')
  const projection = await import(pathToFileURL(projectionEntry).href) as {
    SessionProjectionRegistry: new (ctx: Context) => unknown
  }
  const llm = await import(pathToFileURL(llmEntry).href) as {
    markAgentLoopRequest: <T>(request: T) => T
  }
  return {
    SessionProjectionRegistry: projection.SessionProjectionRegistry,
    markAgentLoopRequest: llm.markAgentLoopRequest,
  }
}

const model = { provider: 'deepseek-official', model: 'deepseek-flash' }
const assistantModel = { provider: 'title-provider', model: 'title-model' }

function userMessage(text: string, id: string): {
  id: string; role: 'user'; content: { type: 'text'; text: string }[]; source: { kind: 'user' }
} {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function textOf(session: RealSession): SessionEvent[] {
  return session.snapshotEvents().filter((event) => {
    const type: string = event.type
    return type === 'session/title' || type === 'session/title-llm-request'
  })
}

function titleSourceOf(event: SessionEvent | undefined): string | undefined {
  if (event === undefined) return undefined
  return (event.data as { readonly source?: { readonly kind?: string } }).source?.kind
}

async function settle(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/**
 * One composed DSH runtime with real Sessions and the installed title service.
 *
 * The ownership port is deliberately narrow: this suite decides which real
 * Session instances are mirror-owned, then drives the production service guard
 * against those exact objects. End-to-end ownership from the plugin service is
 * covered by the mirror integration tests; keeping this port explicit means a
 * failure here names the title adapter, not a fixture or a registry lookup.
 */
async function realTitleRuntime() {
  const { SessionProjectionRegistry, markAgentLoopRequest } = await dshRuntime()
  const ctx = new Context()
  const warnings: string[] = []
  ctx.logger.warn = (message: unknown, ...args: unknown[]) => { warnings.push([message, ...args].map(String).join(' ')) }
  const register = ctx.plugin.bind(ctx) as unknown as (plugin: unknown, config?: unknown) => Promise<unknown>
  await register(MemorySessionData)
  await register(SessionProjectionRegistry)
  await register(SessionStore)
  await register(AgentRegistry)
  await register(SessionTitleService, {
    fallbackMaxWords: 4,
    fallbackMaxBytes: 64,
    maxTitleBytes: 128,
  })
  const sessions = ctx.sessions
  assert.ok(sessions !== undefined, 'real SessionStore is required')
  const title = ctx.get('sessionTitle') as unknown as RecordedTitleService
  const providers: ProviderCall[] = []
  title.register({
    id: 'recorded-title-provider',
    automatic: 'all-prompts',
    async generate(request) {
      const first = request.messages[0]
      assert.ok(first !== undefined)
      providers.push({ sessionId: String(request.session.id), messages: request.messages.map(item => item.seq) })
      return { title: `Provider for ${String(request.session.id)}`, messageSeqs: [first.seq], model: assistantModel }
    },
  })
  const createdIds: string[] = []
  async function session(id: string | SessionId, meta: { cwd?: string } = {}): Promise<RealSession> {
    const data = await ctx.sessionData.create(id as SessionId, { cwd: '/srv/title-test', ...meta })
    const sessionValue = sessions.prepare(data, { mode: 'create' })
    sessions.enter(sessionValue)
    sessions.announce(sessionValue)
    createdIds.push(String(id))
    return sessionValue
  }
  function ownership(mirrored: ReadonlySet<RealSession>, ownedIds: ReadonlySet<string>): TitleOwnershipPort {
    return {
      titleOwnedSession: candidate => mirrored.has(candidate),
      titleOwnedSessionId: id => ownedIds.has(id),
      titleOwnedNativeDraft: candidate => mirrored.has(candidate),
    }
  }
  return {
    ctx,
    sessions,
    title,
    providers,
    warnings,
    markAgentLoopRequest,
    session,
    ownership,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
    },
  }
}

describe('DSH SessionTitleService the guard is written against', () => {
  it('matches the shipped private method shapes the guard relies on', async () => {
    const prototype = SessionTitleService.prototype as unknown as Record<string, { length: number; constructor: { name: string } } | undefined>
    for (const [method, expected] of Object.entries(TITLE_SERVICE_SIGNATURES)) {
      const value = prototype[method]
      assert.ok(value !== undefined, `DSH prototype still exposes ${method}`)
      assert.equal(value.length, expected.arity, `DSH retains ${method}'s arity`)
      if (expected.returnsPromise !== undefined) {
        assert.equal(value.constructor.name === 'AsyncFunction', expected.returnsPromise, `DSH retains ${method}'s async keyword`)
      }
    }
  })
})

describe('real Session title write boundary', () => {
  it('refuses direct title and title model request appends before log or notifications change', async () => {
    const runtime = await realTitleRuntime()
    try {
      const session = await runtime.session('real-mirror-direct')
      const { installTitleWriteGuard } = await import('../../src/mirror/title-write-guard.ts')
      const dispose = installTitleWriteGuard(session as never)
      const notifications: SessionEvent[] = []
      runtime.ctx.on('session/event', (_session, event) => { notifications.push(event) })
      const before = session.snapshotEvents()
      const rejection = /mirrored Session refuses a local title write \(session\/title/u
      assert.throws(
        () => session.append('session/title', { title: 'Local pin', messageSeqs: [], source: { kind: 'user' } }),
        rejection,
        'single append of session/title is rejected',
      )
      assert.throws(
        () => (session.append as (type: string, data: unknown) => unknown)('session/title-llm-request', {}),
        /session\/title-llm-request/u,
        'single append of session/title-llm-request is rejected',
      )
      assert.equal(session.seq, before.length, 'neither refused append advanced the real log')
      assert.deepEqual(session.snapshotEvents(), before, 'events are byte-identical after both refusals')
      assert.deepEqual(notifications, [], 'no session/event observer saw a refused append')
      assert.equal(runtime.title.get(session), undefined, 'the real title projection stayed empty')
      dispose()
    } finally {
      await runtime.close()
    }
  })

  it('refuses a batch with a title anywhere while passing an ordinary real batch unchanged', async () => {
    const runtime = await realTitleRuntime()
    try {
      const session = await runtime.session('real-mirror-batch')
      const { installTitleWriteGuard } = await import('../../src/mirror/title-write-guard.ts')
      const dispose = installTitleWriteGuard(session as never)
      const notifications: SessionEvent[] = []
      runtime.ctx.on('session/event', (_session, event) => { notifications.push(event) })
      const user = userMessage('hello from user', 'm-batch') as never
      assert.throws(
        () => session.append([
          ['user/message', user, { surfaceOp: 'append' }] as never,
          ['session/title', { title: 'Mixed batch', messageSeqs: [], source: { kind: 'user' } }] as never,
        ]),
        /mirrored Session refuses a local title write \(session\/title/u,
        'an ordinary event before the title does not let the batch commit',
      )
      assert.throws(
        () => session.append([
          ['session/title-llm-request', {} as never] as never,
          ['turn/start', { turn: 1 }] as never,
        ]),
        /session\/title-llm-request/u,
        'a title model request at the front is rejected too',
      )
      assert.equal(session.seq, 0, 'a rejected mixed batch leaves the log at its previous length')
      assert.deepEqual(notifications, [], 'no member of a rejected batch is observed')

      const ordinary = session.append([['turn/start', { turn: 1 }] as never, ['turn/end', { turn: 1, reason: { kind: 'completed' } }] as never])
      assert.ok(Array.isArray(ordinary), 'an ordinary real batch still returns the committed array')
      assert.deepEqual(ordinary.map(event => event.type), ['turn/start', 'turn/end'])
      assert.equal(ordinary[0]?.seq, 0)
      assert.equal(ordinary[1]?.seq, 1)
      assert.equal(session.seq, 2)
      dispose()
      // DSH's Session validates the event shape, not whether a title is
      // meaningful: that check belongs to SessionTitleService. Once waypoint's
      // wrapper is gone, the bare real Session accepts the event again.
      const afterDispose = session.append('session/title', { title: 'After dispose', messageSeqs: [], source: { kind: 'user' } })
      assert.equal(afterDispose.type, 'session/title')
      assert.equal(afterDispose.seq, 2)
      session.append('user/message', user, { surfaceOp: 'append' })
      assert.equal(session.seq, 4, 'after disposal the real Session accepts ordinary appends again')
    } finally {
      await runtime.close()
    }
  })

  it('allows only the mirror remote replay grant, once and only for the named type', async () => {
    const runtime = await realTitleRuntime()
    try {
      const session = await runtime.session('real-mirror-replay')
      const { installTitleWriteGuard, withRemoteTitleReplay } = await import('../../src/mirror/title-write-guard.ts')
      const dispose = installTitleWriteGuard(session as never)
      assert.throws(
        () => withRemoteTitleReplay(session as never, ['session/title'], () => (session.append as (type: string, data: unknown) => unknown)('session/title-llm-request', {})),
        /session\/title-llm-request/u,
        'a grant for session/title never permits session/title-llm-request',
      )
      assert.throws(
        () => withRemoteTitleReplay(session as never, ['turn/start'], () => session.append('session/title', { title: 'Not granted', messageSeqs: [], source: { kind: 'user' } })),
        /session\/title/u,
        'a non-title string in the grant list is ignored',
      )
      assert.throws(
        () => session.append('session/title', { trusted: true, title: 'Payload cannot grant', messageSeqs: [], source: { kind: 'user' } } as never),
        /session\/title/u,
        'an event payload field cannot manufacture the private Session grant',
      )
      const accepted = withRemoteTitleReplay(session as never, ['session/title'], () =>
        session.append('session/title', { title: 'Remote title', messageSeqs: [], source: { kind: 'user', trusted: true } as never }))
      assert.equal(accepted.type, 'session/title')
      assert.equal(accepted.seq, 0)
      assert.equal(runtime.title.get(session)?.title, 'Remote title')
      assert.throws(
        () => session.append('session/title', { title: 'Second local write', messageSeqs: [], source: { kind: 'user' } }),
        /session\/title/u,
        'the grant expires as soon as its callback returns',
      )
      assert.throws(
        () => withRemoteTitleReplay(session as never, ['session/title'], () => {
          session.append([['session/title', { title: 'Batch in grant', messageSeqs: [], source: { kind: 'user' } }] as never])
          throw new Error('callback failed after append')
        }),
        /callback failed after append/u,
      )
      assert.throws(
        () => session.append('session/title', { title: 'After thrown callback', messageSeqs: [], source: { kind: 'user' } }),
        /session\/title/u,
        'a throwing callback still revokes the grant in finally',
      )
      assert.equal(session.seq, 2, 'only the one granted single append and the granted batch reached the real log')
      assert.equal(runtime.title.get(session)?.title, 'Batch in grant')
      dispose()
    } finally {
      await runtime.close()
    }
  })

  it('installs before announce and forwards ordinary events with return value and synchronous throw unchanged', async () => {
    const { SessionStore, Session } = await import('@deepseek-ai/dsh-session-store')
    const runtime = await realTitleRuntime()
    try {
      const { installTitleWriteGuard } = await import('../../src/mirror/title-write-guard.ts')
      const plain = await runtime.session('real-ordinary')
      const beforeDirect = plain.append('turn/start', { turn: 1 })
      assert.equal(beforeDirect.type, 'turn/start')
      assert.equal(beforeDirect.seq, 0)
      assert.notEqual(beforeDirect, undefined)
      assert.ok(!(plain.append as unknown as { then?: unknown }).then)

      const data = await runtime.ctx.sessionData.create('real-mirror-cleared' as SessionId, { cwd: '/srv/title-test' })
      assert.ok(runtime.sessions !== undefined)
      const pending = runtime.sessions.prepare(data, { mode: 'create' })
      const unguard = installTitleWriteGuard(pending as never)
      const detach = runtime.sessions.enter(pending)
      runtime.sessions.announce(pending)
      assert.ok(pending instanceof Session, 'this is a real DSH Session, not a shaped double')
      assert.equal(runtime.sessions.get(pending.id), pending)
      const start = pending.append('turn/start', { turn: 1 })
      assert.equal(start.seq, 0)
      assert.equal(start.type, 'turn/start')
      assert.throws(
        () => pending.append('user/message', userMessage('missing surface marker', 'm-bad') as never, undefined as never),
        /surfaceOp marker/u,
        'ordinary DSH validation throws synchronously through the wrapper',
      )
      assert.throws(
        () => pending.append([['turn/start', { turn: 2 }] as never, null as never]),
        /array|object|batch member|not/u,
        'malformed ordinary batch errors remain the real Session errors',
      )
      assert.equal(pending.seq, 1)
      unguard()
      assert.equal(SessionStore.name, 'SessionStore')
      assert.equal(detach instanceof Function, true)
      detach()
    } finally {
      await runtime.close()
    }
  })

  it('fails closed when append cannot be guarded and refuses double protection', async () => {
    const runtime = await realTitleRuntime()
    try {
      const { installTitleWriteGuard } = await import('../../src/mirror/title-write-guard.ts')
      assert.throws(() => installTitleWriteGuard({} as never), /does not expose append/u)
      const frozen = Object.freeze({ append: () => 0 })
      assert.throws(() => installTitleWriteGuard(frozen), /not writable/u)
      const lying = new Proxy({ append: () => 0 }, { set: () => true })
      assert.throws(() => installTitleWriteGuard(lying), /did not accept title protection/u)
      const real = await runtime.session('real-double-guard')
      const dispose = installTitleWriteGuard(real as never)
      assert.throws(() => installTitleWriteGuard(real as never), /already protected/u)
      dispose()
      dispose()
      assert.doesNotThrow(() => installTitleWriteGuard(real as never))
    } finally {
      await runtime.close()
    }
  })
})

describe('real SessionTitleService guard', () => {
  it('early-exits every guarded entry point for a mirror-owned Session while ordinary Session titles still work', async () => {
    const runtime = await realTitleRuntime()
    try {
      const { installRemoteTitleServiceGuard } = await import('../../src/remote/title-service-guard.ts')
      const mirror = await runtime.session('real-title-mirror')
      const mirrorId = mirror.id
      const ordinary = await runtime.session('real-title-ordinary')
      const owned = runtime.ownership(new Set([mirror]), new Set([String(mirrorId)]))
      const installed = installRemoteTitleServiceGuard(runtime.ctx, owned)
      assert.equal(installed.report.active, true, 'the guard installed on the shipped real service')
      try {
        // A direct call, even before a provider, must neither pin nor validate a title as a local input.
        assert.throws(
          () => runtime.title.rename(mirror, '  Local pin  '),
          /local title rename is unavailable for a mirrored Session/u,
        )
        assert.throws(
          () => runtime.title.rename(mirror, '   '),
          /local title rename is unavailable for a mirrored Session/u,
          'the guard returns its own refusal before stock input normalization',
        )
        assert.equal(await runtime.title.refresh(mirror), undefined, 'explicit refresh returns without a result')
        assert.equal(await runtime.title.refresh(mirror, new AbortController().signal), undefined)
        runtime.title.onRequestHeader(mirror, { type: 'request/header', seq: 1, time: 1, data: { header: { config: model }, reason: 'initial' } } as never)
        runtime.title.onMainRequest(runtime.markAgentLoopRequest<{ sessionId: string; provider: string; model: string }>({ sessionId: String(mirrorId), ...model }))
        assert.equal(textOf(mirror).length, 0, 'rename, refresh, request header and main request wrote no title event')
        assert.equal(mirror.seq, 0, 'none of the early exits appended to the mirror')
        assert.equal(runtime.title.get(mirror), undefined)
        assert.deepEqual(runtime.providers, [], 'no title provider ran')
        assert.equal(await runtime.title.onUserMessage(mirror, { type: 'user/message', seq: 0, time: 1, data: userMessage('mirror message', 'm-mirror') } as never), undefined)
        assert.equal(await runtime.title.ensureFallback(mirror), undefined, 'the deferred fallback method is guarded too')
        assert.equal(textOf(mirror).length, 0)

        // One ordinary peer in the same store takes the stock path and a real model provider call.
        const beforeOrdinary = ordinary.seq
        const pinned = runtime.title.rename(ordinary, '  Local pin  ')
        assert.equal(pinned.title, 'Local pin', 'stock rename normalizes and returns the accepted snapshot')
        assert.equal(runtime.title.get(ordinary)?.title, 'Local pin')
        const local = await runtime.session('real-title-local-auto')
        local.append('request/header', { header: { config: model }, reason: 'initial' })
        local.append('turn/start', { turn: 1 })
        local.append('step/start', { turn: 1, step: 1 })
        local.append('user/message', userMessage('a local conversation about indexes', 'm-local') as never, { surfaceOp: 'append' })
        await settle(() => textOf(local).some(event => titleSourceOf(event) === 'fallback'), 'the local fallback title')
        assert.equal(runtime.title.get(local)?.title, 'a local conversation about', 'ordinary real sessions still derive their fallback')
        local.append('user/message', userMessage('second local message', 'm-local-2') as never, { surfaceOp: 'append' })
        const localRequest = runtime.markAgentLoopRequest<{ sessionId: string; provider: string; model: string }>({ sessionId: String(local.id), ...model })
        const stream = runtime.ctx.waterfall as unknown as (event: string, options: unknown, next: () => string) => Promise<string>
        assert.equal(await stream('llm/stream', localRequest, () => 'next'), 'next')
        await settle(() => runtime.providers.some(call => call.sessionId === String(local.id)), 'the real provider generate call')
        assert.ok(runtime.providers.length === 1, 'one provider call for the local Session only')
        assert.deepEqual(runtime.providers[0], { sessionId: String(local.id), messages: [3, 5] },
          'real user-message seqs (turn/start and step/start precede them) are the provider inputs')
        await settle(() => runtime.title.get(local)?.source.kind === 'provider', 'the provider title accepted')
        assert.equal(runtime.title.get(local)?.title, `Provider for ${String(local.id)}`)
        assert.equal(ordinary.seq, beforeOrdinary + 1, 'the ordinary pinned Session keeps its real rename result')
        assert.equal(textOf(mirror).length, 0)
        assert.equal(runtime.title.get(mirror), undefined)
      } finally {
        installed.restore()
      }
      const restored = runtime.title.rename(mirror, 'Restored local')
      assert.equal(restored.title, 'Restored local', 'restore puts the original stock methods back on the live service')
    } finally {
      await runtime.close()
    }
  })

  it('keeps a real queued provider call and a pre-existing deferral away from a mirror, without touching a local peer', async () => {
    const runtime = await realTitleRuntime()
    try {
      const { installRemoteTitleServiceGuard } = await import('../../src/remote/title-service-guard.ts')
      const mirror = await runtime.session('real-queued-mirror')
      const local = await runtime.session('real-queued-local')
      const owned = runtime.ownership(new Set([mirror]), new Set([String(mirror.id)]))
      // Schedule with stock code BEFORE the guard exists: this is the real pending
      // provider state a release-order bug would leave behind.
      mirror.append('request/header', { header: { config: model }, reason: 'initial' })
      mirror.append('user/message', userMessage('already queued on a mirror', 'm-queue-mirror') as never, { surfaceOp: 'append' })
      assert.equal(runtime.providers.length, 0, 'provider waits for the main request')
      const installed = installRemoteTitleServiceGuard(runtime.ctx, owned)
      assert.equal(installed.report.active, true)
      try {
        // The exact marked request reaches onMainRequest. Its owned-id gate must
        // stop it before stock code can consume the pending work.
        assert.doesNotThrow(() => runtime.title.onMainRequest(runtime.markAgentLoopRequest<{ sessionId: string; provider: string; model: string }>({ sessionId: String(mirror.id), ...model })))
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.equal(runtime.providers.length, 0, 'the queued mirror request never ran provider.generate')
        assert.equal(textOf(mirror).filter(event => (event.type as string) === 'session/title-llm-request').length, 0)
        // The queued provider never ran, and the stock pre-install deferral's
        // ensureFallback is now intercepted; nothing about the mirror's title
        // changed after installation.
        assert.equal(textOf(mirror).some(event => (event.type as string) === 'session/title'), false)
        assert.equal(runtime.title.get(mirror), undefined)

        // A new local peer after the guard is installed goes all the way from a
        // real user message through request/header, turn boundary and provider.
        const localBefore = local.seq
        local.append('request/header', { header: { config: model }, reason: 'initial' })
        local.append('turn/start', { turn: 1 })
        local.append('step/start', { turn: 1, step: 1 })
        local.append('user/message', userMessage('fresh local message after guard', 'm-queue-local') as never, { surfaceOp: 'append' })
        const localRequest = runtime.markAgentLoopRequest<{ sessionId: string; provider: string; model: string }>({ sessionId: String(local.id), ...model })
        const stream = runtime.ctx.waterfall as unknown as (event: string, options: unknown, next: () => string) => Promise<string>
        assert.equal(await stream('llm/stream', localRequest, () => 'next'), 'next')
        await settle(() => runtime.providers.some(call => call.sessionId === String(local.id)), 'the post-install local provider call')
        await settle(() => runtime.title.get(local)?.source.kind === 'provider', 'local provider title applied')
        assert.equal(runtime.providers.filter(call => call.sessionId === String(local.id)).length, 1)
        assert.ok(local.seq > localBefore)
        assert.equal(runtime.providers.filter(call => call.sessionId === String(mirror.id)).length, 0)
      } finally {
        installed.restore()
      }
    } finally {
      await runtime.close()
    }
  })

  it('refuses a service whose shape moved without modifying it and reports the reason', async () => {
    const { installRemoteTitleServiceGuard, checkTitleServiceContract } = await import('../../src/remote/title-service-guard.ts')
    const runtime = await realTitleRuntime()
    try {
      const service = runtime.title as unknown as Record<string, unknown>
      assert.equal(checkTitleServiceContract(service).active, true)
      // Replace one real prototype-owned method with an own-property version of
      // the wrong async shape. The installer must check before touching anything.
      const original = Object.getOwnPropertyDescriptor(runtime.title as unknown as object, 'refresh')
      Object.defineProperty(runtime.title as unknown as object, 'refresh', {
        configurable: true,
        writable: true,
        value: function refresh(_session: RealSession, _signal?: AbortSignal): unknown { return Promise.resolve(undefined) },
      })
      // Cordis may expose service properties through an accessor that requires
      // injection, so keep the prototype's own actual identity/descriptors.
      const before = Reflect.ownKeys(runtime.title as unknown as object).map(key => [key, Object.getOwnPropertyDescriptor(runtime.title as unknown as object, key)])
      const refused = installRemoteTitleServiceGuard(runtime.ctx, runtime.ownership(new Set(), new Set()))
      assert.equal(refused.report.active, false)
      assert.deepEqual(refused.report.missing.map(item => item.method), ['refresh'])
      assert.equal(refused.report.missing[0]?.reason, 'shape')
      assert.deepEqual(Reflect.ownKeys(runtime.title as unknown as object).map(key => [key, Object.getOwnPropertyDescriptor(runtime.title as unknown as object, key)]), before, 'refused service is untouched')
      refused.restore()
      if (original === undefined) delete service.refresh
      else Object.defineProperty(runtime.title as unknown as object, 'refresh', original)
      assert.equal(checkTitleServiceContract(service).active, true)
    } finally {
      await runtime.close()
    }
  })
})
