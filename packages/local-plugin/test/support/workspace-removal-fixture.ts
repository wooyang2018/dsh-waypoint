import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import type { RemoteApprovalRequest, RemoteQuestionOutcome, RemoteQuestionRequest, RemoteSessionEvent, RemoteSessionSummary, RemoteWorkspace, SessionSnapshot } from '@dsh-waypoint/protocol'
import type { ResolvedConfig } from '../../src/config.ts'
import { LocalError } from '../../src/errors.ts'
import { RemoteMirrorService, type MirrorClock } from '../../src/mirror/service.ts'
import type { MirrorRecordWriter } from '../../src/mirror/events.ts'
import { installRemoteSessionArchive } from '../../src/remote/archive.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import { recordArchived, recordUnarchived } from './archive-bookkeeping.ts'

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

/**
 * A snapshot a case may grow between polls, as the remote log itself grows.
 *
 * The protocol's `SessionSnapshot` is a wire value and therefore readonly; the
 * fixture hands out the very object its fake agent serves, so a case that appends an
 * event is describing the remote's next poll rather than patching a copy.
 */
export interface MutableSnapshot extends Omit<SessionSnapshot, 'events' | 'cursor' | 'live'> {
  events: RemoteSessionEvent[]
  cursor: number
  live: boolean
}

export async function removalFixture(
  nativeRegistry?: (ctx: Context) => Promise<void>,
  options: { readonly mirrorRemote?: boolean; readonly clock?: MirrorClock } = {},
) {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-removal-'))
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-waypoint-removal-dsh-'))
  const ctx = new Context()
  // Mirror fixtures stand for a Host with an owner Client attached. A case that
  // exercises the headless path replaces `hasLiveClient` on this same object.
  ctx.provide('typertGateway' as never, { hasLiveClient: () => true } as never)
  const warnings: unknown[] = []
  ctx.logger.warn = (...args: unknown[]) => { warnings.push(args) }
  const rows = new Map<string, ReturnType<typeof makeRow>>()
  const sessions = new Map<string, ReturnType<typeof makeSession>>()
  /** Sessions the mirror announced, in order — the half `prepare` alone does not do. */
  const announced: string[] = []
  const agents = new Map<string, { id: string; cancel(): void; send(message: unknown): void }>()
  const effects = { cancellations: 0, prompts: 0, snapshots: 0, archives: 0, unarchives: 0, starts: 0, aborts: 0 }
  /** Durable archive set, as the real registry keeps it. */
  const archivedSessionIds: string[] = []
  let flushGate: Promise<void> | undefined
  let flushEntered: (() => void) | undefined
  let rowSeq = 0
  /** rc.1 keeps each workspace's directory and last change on its default environment. */
  const environments = new Map<string, { readonly id: string; readonly path: string; readonly updatedAt: string; readonly createdAt: string }>()
  const makeRow = (path: string, title: string) => {
    const id = `workspace-${++rowSeq}`
    const environmentId = `environment-${rowSeq}`
    const at = '2026-01-01T00:00:00.000Z'
    environments.set(environmentId, { id: environmentId, path, updatedAt: at, createdAt: at })
    return {
      id,
      defaultEnvironmentId: environmentId,
      path,
      title,
      createdAt: at,
      updatedAt: at,
    sessionIds: new Set<string>(),
    async attachSession(id: string) { this.sessionIds.add(id) },
    // The real entity exposes this; a remote rename stops at the host and the
    // mirror then writes the accepted title through the same call.
    async setTitle(next: string) { this.title = next },
    }
  }
  const makeSession = (id: string, options: { seed?: SessionSnapshot['events']; meta?: Record<string, unknown> }) => {
    const events: Array<{ seq: number; type: string; data?: unknown; ignorable?: boolean }> = (options.seed ?? []).map(event => ({ ...event }))
    return {
      id, header: { id, version: 4, createdAt: Date.now(), isSeeded: false, ...options.meta }, seq: events.length,
      snapshotEvents: () => events,
      append(type: string, data: unknown) { const seq = events.length; events.push({ seq, type, data }); this.seq++; return seq },
      appendRecord(type: string, data: unknown) {
        const seq = events.length
        events.push({ seq, type, data, ignorable: true })
        this.seq++
        return seq
      },
    }
  }
  const registry = {
    get: (id: string) => rows.get(id),
    environments: {
      mainDirectory: (id: string) => environments.get(id)?.path ?? '',
      require: (id: string) => environments.get(id),
    },
    async create(path: string, title: string) {
      const existing = [...rows.values()].find(row => row.path === path)
      if (existing !== undefined) return existing
      const row = makeRow(path, title)
      rows.set(row.id, row)
      return row
    },
    async delete(id: string) {
      const existed = rows.delete(id)
      if (existed) ctx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: id, operation: 'deleted' })
      return existed
    },
    /**
     * The registry-global archive set.
     *
     * Real DSH keeps this durably and the mirror reads it on every sync pass to
     * leave archived mirrors alone, so the fake has to carry it too — otherwise
     * the restart case cannot distinguish "recreated" from "never recreated".
     */
    archivedSessionIds: archivedSessionIds as readonly string[],
    // Same shape as the stock method: `(sessionId, options = {}) => Promise<void>`.
    // The default parameter is what makes this report arity 1 — which is the number
    // `checkStockShape` compares — while still accepting the `{ stopActivity }` the
    // sidebar passes. A rest parameter or a required second argument would report a
    // different arity and quietly stop the interposer from installing.
    async archiveSession(id: string, _options: { stopActivity?: boolean } = {}) {
      effects.archives++
      recordArchived(archivedSessionIds, id)
    },
    async unarchiveSession(id: string) {
      effects.unarchives++
      recordUnarchived(archivedSessionIds, id)
    },
  }
  ctx.provide('sessions', {
    get: (id: string) => sessions.get(id),
    list: () => [...sessions.values()],
    /**
     * `sessions.prepare`, not `create`.
     *
     * Construction is split in two: `sessionData.create` owns the storage handle
     * and its seed, and `prepare` builds the store-owned Session over it. The
     * mirror calls both, so this fixture provides both halves.
     */
    prepare(data: { id: string; meta?: Record<string, unknown>; seed?: SessionSnapshot['events'] }) {
      assert.equal(sessions.has(data.id), false, 'local history must not be duplicated')
      const session = makeSession(data.id, { ...data.meta === undefined ? {} : { meta: data.meta }, ...data.seed === undefined ? {} : { seed: data.seed } })
      sessions.set(data.id, session)
      return session
    },
    /**
     * `sessions.announce`, the second half of the construction pair.
     *
     * `enter`/`prepare` alone leaves the Session entered but unpublished: nothing
     * emits `session/created`, so no client list learns the id and every append
     * refuses with "cannot append before session/created completes". The mirror
     * announces each Session it creates, so the double has to accept that call and
     * could not otherwise prove it happened.
     */
    announce(session: { id: string }) {
      assert.equal(sessions.get(session.id), session, 'a Session must be prepared before it is announced')
      announced.push(session.id)
    },
    async flush() { flushEntered?.(); if (flushGate !== undefined) await flushGate },
  } as never)
  /** `sessionData.create`, answering a handle `prepare` consumes unchanged. */
  ctx.provide('sessionData', {
    async create(id: string, meta: Record<string, unknown> = {}, options: { seed?: SessionSnapshot['events'] } = {}) {
      return { id, meta, ...options.seed === undefined ? {} : { seed: options.seed } }
    },
  } as never)
  ctx.provide('agents', {
    enter(agent: { id: string; cancel(): void; send(message: unknown): void }) {
      assert.equal(agents.has(agent.id), false)
      agents.set(agent.id, agent)
      return () => { agents.delete(agent.id) }
    },
  } as never)
  if (nativeRegistry === undefined) ctx.provide('workspaceRegistry', registry as never)
  else await nativeRegistry(ctx)
  const host = { id: 'host-a', label: 'Host A', phase: 'connected' }
  const hostB = { id: 'host-b', label: 'Host B', phase: 'connected' }
  const workspace: RemoteWorkspace = {
    workspaceId: 'remote-project',
    path: '/srv/project',
    title: 'project',
    sessionIds: ['remote-session'],
    archivedSessionCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  let workspaces = [workspace]
  let catalog: RemoteSessionSummary[] = [{
    sessionId: 'remote-session', workspaceId: workspace.workspaceId, cwd: workspace.path,
    createdAt: '2026-01-01T00:00:00.000Z', live: true, eventCount: 1,
  }]
  const snapshots = new Map<string, MutableSnapshot>()
  const initialSnapshot: MutableSnapshot = {
    hostId: host.id, sessionId: 'remote-session', workspaceId: workspace.workspaceId, cwd: workspace.path,
    cursor: 1, live: true, truncated: false,
    events: [{ seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } }],
  }
  snapshots.set('remote-session', initialSnapshot)
  let snapshotGate: Promise<void> | undefined
  let snapshotEntered: (() => void) | undefined
  /** Remote Sessions whose snapshot must reject, keyed by remote Session id. */
  const snapshotFailures = new Map<string, Error>()
  let eventGate: Promise<void> | undefined
  const approvals = new Map<string, ReturnType<typeof deferred<RemoteApprovalRequest>>>()
  const nextApproval = (hostId: string) => {
    let pending = approvals.get(hostId)
    if (pending === undefined) { pending = deferred<RemoteApprovalRequest>(); approvals.set(hostId, pending) }
    return pending
  }
  const answers: Array<{ hostId: string; requestId: string; outcome: string }> = []
  /**
   * Question-stream frames the fake agent will hand its follower, keyed by host.
   *
   * A frame rather than a request because the real agent writes three kinds on
   * this route, and two of them exist only for reconnects: `expired` closes a card
   * whose window shut, and `snapshot` closes the ones the remote forgot across a
   * restart. A request-only fake cannot express either.
   */
  type FakeQuestionFrame =
    | { readonly type: 'ready' }
    | { readonly type: 'request'; readonly request: RemoteQuestionRequest }
    | { readonly type: 'expired'; readonly id: string; readonly reason: string }
    | { readonly type: 'snapshot'; readonly pending: readonly string[] }
  const questionFrames = new Map<string, Array<ReturnType<typeof deferred<FakeQuestionFrame>>>>()
  const nextQuestionFrame = (hostId: string) => {
    const queued = questionFrames.get(hostId) ?? []
    questionFrames.set(hostId, queued)
    let pending = queued[0]
    if (pending === undefined) { pending = deferred<FakeQuestionFrame>(); queued.push(pending) }
    return pending
  }
  /** Outcomes the plugin reported back for a bridged question. */
  const questionOutcomes: Array<{ hostId: string; questionId: string; outcome: RemoteQuestionOutcome }> = []
  /** Remote Sessions the plugin archived through the host service. */
  const remoteArchived: Array<{ hostId: string; sessionId: string }> = []
  /** Remote Sessions the plugin unarchived through the host service. */
  const remoteUnarchived: Array<{ hostId: string; sessionId: string }> = []
  /**
   * Workspace registrations renamed through the host service.
   *
   * The rename interposer (`remote/workspace-rename.ts`) is the only caller of
   * `renameWorkspace` here, so this doubles as the record of what reached the
   * owning host — and of what did not, which is the assertion the refusal cases
   * turn on.
   */
  const remoteRenamedWorkspaces: Array<{ hostId: string; workspaceId: string; title: string }> = []
  /** When set, a remote workspace rename fails so the remote-first path is observable. */
  let failRename: Error | undefined
  /**
   * The host's own archive set, as the agent reports it beside the list.
   *
   * `session.list` leaves archived Sessions out of `sessions` (the fixture's
   * `catalog` is the caller's choice), and the ids travel separately — which is
   * what lets a case model "the mirror still exists, the host archived it".
   */
  const remoteArchivedSessionIds: string[] = []
  /**
   * Capabilities the fake agents advertise.
   *
   * The archive pair is the interesting one: a host missing either half must
   * keep the plugin from touching the remote at all, because a remote archived
   * without a way back cannot run a model step.
   */
  const capabilities = new Set<string>([
    'session.archive', 'session.unarchive',
    'approval.follow', 'approval.answer', 'question.follow', 'question.answer',
  ])
  /** When set, a remote unarchive fails so the fail-closed path is observable. */
  let failUnarchive: Error | undefined
  /** When set, a remote archive fails so the fail-open path is observable. */
  let failArchive: Error | undefined
  /** When set, every question stream this host opens fails with this message. */
  let questionStreamFailure: string | undefined
  async function* follow(signal: AbortSignal, event?: unknown) {
    effects.starts++
    const aborted = deferred<void>()
    signal.addEventListener('abort', () => { effects.aborts++; aborted.resolve() }, { once: true })
    if (eventGate !== undefined) { await eventGate; if (event !== undefined) yield event }
    await aborted.promise
  }
  // Mutable so a case can model a host leaving the registry: `HostsService.remove`
  // drops it from `list()`, and the mirror is expected to reconcile against that.
  let roster: Array<typeof host> = [host, hostB]
  /**
   * The host an archive call is about to reach, or the failure `#withClient` raises.
   *
   * Both phases live on the mutable `host` / `hostB` objects, so a case that sets
   * `f.host.phase = 'disconnected'` is modelling the product's own state rather than
   * a fake's opinion of it.
   * @param hostId - which host the call names.
   * @returns the host record, when it is connected.
   */
  function archiveTarget(hostId: string) {
    const target = [host, hostB].find(item => item.id === hostId)
    if (target === undefined) throw new Error(`unknown host ${hostId}`)
    if (target.phase !== 'connected') {
      throw new LocalError('host/not-connected', `host ${hostId} is not connected; connect it first`)
    }
    return target
  }
  const hosts = {
    list: () => roster,
    workspaces: async () => workspaces,
    sessions: async () => ({ sessions: catalog, archivedSessionIds: [...remoteArchivedSessionIds] }),
    snapshot: async (hostId: string, id: string) => {
      effects.snapshots++
      const failure = snapshotFailures.get(id)
      if (failure !== undefined) throw failure
      snapshotEntered?.()
      if (snapshotGate !== undefined) await snapshotGate
      return { ...snapshots.get(id)!, hostId }
    },
    followApprovals: async function* (hostId: string, signal: AbortSignal) {
      const aborted = deferred<undefined>()
      signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true })
      while (!signal.aborted) {
        const request = await Promise.race([nextApproval(hostId).promise, aborted.promise])
        if (request === undefined) return
        approvals.delete(hostId)
        yield { type: 'request', request }
      }
    },
    async answerApproval(hostId: string, requestId: string, outcome: string) { answers.push({ hostId, requestId, outcome }) },
    followQuestions: async function* (hostId: string, signal: AbortSignal) {
      // The real agent opens the stream with `ready` before replaying anything, and
      // the mirror treats that first frame as proof the stream opened. Failing here
      // is how a case models an agent that cannot speak this route at all.
      if (questionStreamFailure !== undefined) throw new Error(questionStreamFailure)
      yield { type: 'ready' as const }
      const aborted = deferred<undefined>()
      signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true })
      while (!signal.aborted) {
        const frame = await Promise.race([nextQuestionFrame(hostId).promise, aborted.promise])
        if (frame === undefined) return
        // Consume the delivered entry so the next call waits for a new frame.
        const queued = questionFrames.get(hostId)
        if (queued !== undefined && queued.length > 0) queued.shift()
        yield frame
      }
    },
    async answerQuestion(hostId: string, questionId: string, outcome: RemoteQuestionOutcome) {
      questionOutcomes.push({ hostId, questionId, outcome })
      return { accepted: true }
    },
    followSessionEvents: (_host: string, _id: string, _after: number, signal: AbortSignal) =>
      follow(signal, { type: 'event', event: { seq: 1, type: 'turn/end', data: { turn: 1 } } }),
    followAssistantFrames: (_host: string, _id: string, signal: AbortSignal) => follow(signal),
    async cancelSession() { effects.cancellations++ },
    async promptSession() { effects.prompts++ },
    /**
     * The capability question, answered the way the product answers it.
     *
     * `RemoteHostsService.supportsAgent` reads `hostInfoFor(id)?.capabilities`, and a
     * disconnected host has no health document — which is why the old boolean
     * predicate could not tell "down" from "too old". The fake has to reproduce that
     * or the distinction under test cannot be reproduced: a case that disconnects the
     * host and still sees a capability list is testing a host the product cannot
     * produce.
     */
    supportsAgent(hostId: string, capability: string) {
      const owner = [host, hostB].find(item => item.id === hostId)
      if (owner === undefined || owner.phase !== 'connected') return false
      return capabilities.has(capability)
    },
    /**
     * The health document, or `undefined` for a host that is not there to ask.
     *
     * Paired with `supportsAgent` above for the same reason the product pairs them:
     * the capability list lives in this document, so a host with no document answers
     * "no capability" whatever it advertises. Adapters that must not confuse the two
     * read this one first — `remote/workspace-rename.ts` does — and a fake that
     * handed back a document for a disconnected host would make that check pass
     * against a host the product cannot produce.
     */
    hostInfoFor(hostId: string) {
      const owner = [host, hostB].find(item => item.id === hostId)
      if (owner === undefined || owner.phase !== 'connected') return undefined
      return { agentVersion: '1.5.1', capabilities: [...capabilities] }
    },
    /**
     * The host's own archive calls, refusing a host that is not connected.
     *
     * `RemoteHostsService.archiveSession` goes through `#withClient`, so a
     * disconnected host answers `host/not-connected` before any capability is
     * looked at. The fake has to do the same: without it, a case that disconnects
     * the host would watch the archive "succeed" over a tunnel the product does not
     * have, and the refusal the interposer is supposed to forward would never
     * happen.
     */
    async archiveSession(hostId: string, sessionId: string) {
      archiveTarget(hostId)
      if (failArchive !== undefined) throw failArchive
      remoteArchived.push({ hostId, sessionId })
    },
    async unarchiveSession(hostId: string, sessionId: string) {
      archiveTarget(hostId)
      if (failUnarchive !== undefined) throw failUnarchive
      remoteUnarchived.push({ hostId, sessionId })
    },
    async modelCatalog() {
      return {
        default: { provider: 'deepseek-official', model: 'deepseek-flash' },
        routableProviders: ['deepseek-official'],
        groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'flash' }] }],
        failures: [],
      }
    },
    /**
     * Rename one workspace registration, as the host that owns it would.
     *
     * The refusals are the two `RemoteHostsService.renameWorkspace` raises before
     * it ever reaches the wire: a disconnected host and an agent that predates
     * `workspace.rename`. Both are what the interposer's refusal cases assert on,
     * so they are produced here rather than faked by the caller.
     */
    async renameWorkspace(hostId: string, workspaceId: string, title: string) {
      if (failRename !== undefined) throw failRename
      const target = [host, hostB].find(item => item.id === hostId)
      if (target === undefined) throw new Error(`unknown host ${hostId}`)
      // `#requireClient` reaches this before the capability guard, so a
      // disconnected host is the retryable answer even when its agent could rename.
      if (target.phase !== 'connected') {
        throw new LocalError('host/not-connected', `host ${hostId} is not connected; connect it first`)
      }
      if (!capabilities.has('workspace.rename')) {
        throw new LocalError('agent/unavailable', 'remote agent does not advertise workspace.rename; reinstall it', {
          retryable: false,
          ui: { key: 'error.workspaceRenameUnsupported' },
        })
      }
      const remoteTitle = title.trim()
      // Replace the registration rather than mutate it: `RemoteWorkspace` is a wire
      // record whose fields are readonly, and the next `workspaces()` read has to
      // report the accepted title the way the host's own catalog would.
      workspaces = workspaces.map(item =>
        item.workspaceId === workspaceId ? { ...item, title: remoteTitle } : item)
      remoteRenamedWorkspaces.push({ hostId, workspaceId, title: remoteTitle })
      return { workspaceId, title: remoteTitle }
    },
  } as unknown as RemoteHostsService
  const config = {
    stateDir,
    mirrorMaxEvents: 2000,
    mirrorPollMs: 500,
    mirrorRemote: options.mirrorRemote ?? true,
  } as ResolvedConfig
  /**
    * Build a local Session over this fixture's store.
    *
    * The real chain is `sessionData.create` + `Session.fromData` + `sessions.enter`,
    * which needs services a double does not carry; the mirror takes a factory so the
    * double can end in the store's own `create`.
    */
  const sessionFactory = {
    async create(id: SessionId, meta: SessionHeaderMeta, seed?: readonly SessionEvent[]) {
      // Reuse the store's own construction so the double keeps one create path; the
      // mirror only needs the Session it returns. The seed arrives as a real
      // `SessionEvent[]` and this store seeds from the wire shape, so the two
      // vocabularies meet here and the cast stays on one line.
      const created = makeSession(id, {
        ...seed === undefined ? {} : { seed: seed as unknown as SessionSnapshot['events'] },
        meta: meta as unknown as Record<string, unknown>,      })
      sessions.set(id, created)
      return { session: created as never, detach: () => { sessions.delete(id) } }
    },
  }

  const recordWriter: MirrorRecordWriter = {
    append(session, type, data) {
      (session as unknown as { appendRecord(type: string, data: unknown): number }).appendRecord(type, data)
    },
  }
  let service = new RemoteMirrorService(ctx, hosts, config, options.clock, undefined, sessionFactory, process.platform, recordWriter, dshHome)
  /**
   * Install the real archive interposer over the fake registry.
   *
   * The suite drives the same `workspaceRegistry.archiveSession` /
   * `unarchiveSession` calls DSH's sidebar makes, so installing the shipped
   * interposer is what makes these cases cover the production path instead of a
   * test-only shortcut. It is reinstalled after each `restart()`, because a new
   * mirror service has to answer for the new instance.
   */
  let uninstallArchive = installRemoteSessionArchive(ctx, service)
  return {
    ctx, host, hostB, workspace, stateDir, dshHome, rows, sessions, agents, registry, effects, warnings, snapshots, answers,
    /** Replace the host registry's contents, as removing a host does. */
    setRoster(next: Array<typeof host>) { roster = next },
    hosts,
    archivedSessionIds,
    remoteArchived,
    remoteUnarchived,
    remoteRenamedWorkspaces,
    /** Make the next remote workspace rename reject with this error. */
    setFailRename(error: Error | undefined) { failRename = error },
    /** Advertise exactly these agent capabilities from now on. */
    setCapabilities(next: readonly string[]) {
      capabilities.clear()
      for (const capability of next) capabilities.add(capability)
    },
    /** Make the next remote unarchive reject with this error. */
    setFailUnarchive(error: Error | undefined) { failUnarchive = error },
    /** Make the next remote archive reject with this error. */
    setFailArchive(error: Error | undefined) { failArchive = error },
    /**
     * Make every question stream this host opens fail, as an agent that cannot speak
     * the route would. `undefined` restores a working stream.
     */
    failQuestionStream(message: string | undefined) { questionStreamFailure = message },
    /**
     * Make one remote Session's snapshot reject.
     *
     * The pass-level containment in `#syncHost` is only observable when exactly
     * one Session in a host's catalog is unreadable, so the injector is keyed by
     * remote Session id rather than being a single global switch.
     */
    failSnapshot(remoteSessionId: string, error: Error | undefined) {
      if (error === undefined) snapshotFailures.delete(remoteSessionId)
      else snapshotFailures.set(remoteSessionId, error)
    },
    async requestApproval(hostId: string, request: RemoteApprovalRequest) {
      nextApproval(hostId).resolve(request)
      await new Promise(done => setImmediate(done))
    },
    questionOutcomes,
    async requestQuestion(hostId: string, request: RemoteQuestionRequest) {
      await this.pushQuestionFrame(hostId, { type: 'request', request })
    },
    /**
     * Hand one question-stream frame to a host's open bridge.
     *
     * The bridge is long-lived, so a frame pushed here arrives as the real
     * agent's next write would: live, on the stream this host already has.
     * @param hostId - host whose follower receives it.
     * @param frame - the frame to write.
     */
    async pushQuestionFrame(hostId: string, frame: FakeQuestionFrame) {
      nextQuestionFrame(hostId).resolve(frame)
      await new Promise(done => setImmediate(done))
    },
    get service() { return service },
    setCatalog(next: RemoteSessionSummary[]) { catalog = next },
    setWorkspaces(next: RemoteWorkspace[]) { workspaces = next },
    gateSnapshots(gate: Promise<void>, entered: () => void) { snapshotGate = gate; snapshotEntered = entered },
    releaseSnapshots() { snapshotGate = undefined; snapshotEntered = undefined },
    gateFlush(gate: Promise<void>, entered: () => void) { flushGate = gate; flushEntered = entered },
    /** Sessions this fixture was asked to announce, in order. */
    announced,
    gateEvents(gate: Promise<void>) { eventGate = gate },
    async state() {
      let durable: Record<string, unknown> = { version: 3, workspaces: {}, testHidden: [] }
      try {
        durable = JSON.parse(await readFile(join(stateDir, 'mirrors.json'), 'utf8')) as Record<string, unknown>
      } catch {
        // A profile that never mirrored a workspace has no durable record yet.
      }
      const sessions = Object.fromEntries(service.mirrorRecords().map(record =>
        [`${record.hostId}:${record.remoteSessionId}`, record]))
      return { ...durable, sessions } as {
        version: number
        workspaces: Record<string, { anchor: string; removed?: boolean; title?: string; remoteTitle?: string }>
        testHidden: string[]
        sessions: Record<string, import('../../src/mirror/types.ts').MirrorRecord>
      }
    },
    /**
     * Report these remote Session ids as archived on the host.
     *
     * `session.list` still serves every Session in `catalog`: the real agent
     * filters them out, and these cases want the mirror to already hold the
     * Session, so the flag is what matters here.
     * @param ids - remote Session ids the host archives.
     */
    setRemoteArchivedSessionIds(ids: readonly string[]) {
      remoteArchivedSessionIds.splice(0, remoteArchivedSessionIds.length, ...ids)
    },
    async restart(beforeStart?: () => Promise<void>) {
      await service.dispose()
      await beforeStart?.()
      service = new RemoteMirrorService(ctx, hosts, config, options.clock, undefined, sessionFactory, process.platform, recordWriter, dshHome)
      uninstallArchive()
      uninstallArchive = installRemoteSessionArchive(ctx, service)
      await service.start()
    },
    async add(hostId = host.id, remote = workspace) { await ctx.parallel('dsh-waypoint/workspace-added', hostId, remote) },
    async close() {
      uninstallArchive()
      await service.dispose()
      await rm(stateDir, { recursive: true, force: true })
    },
  }
}
