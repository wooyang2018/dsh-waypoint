import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { listenReachable } from '../../../scripts/test/listen.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  AGENT_PROMPT_BODY_BYTES,
  AGENT_REQUEST_BODY_BYTES,
  AGENT_ROUTES,
  RemoteAgentClient,
  matchAgentRoute,
  isAttachmentReadResult,
  sessionArchivePath,
  sessionEventsPath,
  sessionCancelPath,
  sessionResumeQueuePath,
  sessionForkPath,
  sessionGoalsPath,
  sessionProjectionsPath,
  sessionModelPath,
  sessionPromptPath,
  sessionPath,
  sessionRenamePath,
  sessionSubagentStartPath,
  sessionSubagentDisposePath,
  sessionSubagentPromptPath,
  sessionSubagentInterruptPath,
  sessionSubagentModelPath,
  sessionMessageFeedbackPath,
  sessionMessageFeedbackDeletePath,
  sessionFeedbackPath,
  sessionTeamPath,
  sessionPendingPath,
  sessionQueuePath,
  sessionUnarchivePath,
  sessionWorkingDirectoryPath,
  RemoteProtocolError,
  terminalAttachPath,
  terminalActivityPath,
  terminalClosePath,
  terminalEnvironmentPath,
  terminalHandBackPath,
  terminalInputPath,
  terminalListPath,
  terminalReadScreenPath,
  terminalRenamePath,
  terminalRetainPath,
  terminalShellsPath,
  terminalWatchPath,
  bundlesEnsurePath,
  forgePanelCallPath,
  forgePanelWatchPath,
  worktreeUiCallPath,
  worktreeUiWatchPath,
  workspaceDeletePath,
  workspaceEnvironmentPath,
  workspaceResourcesCheckPath,
  workspaceRenamePath,
} from '@dsh-waypoint/protocol'
import type { AgentRoute } from '@dsh-waypoint/protocol'
import { asGoalRequest } from '../src/http-bodies.ts'
import { handleAgentRequest, writeStreamEnd } from '../src/http.ts'
import type { RemoteAgentService } from '../src/service.ts'

/** Minimal in-memory native-terminal double for the HTTP route contract. */
function createFakeTerminals() {
  interface FakeCommand { type: 'write' | 'resize'; sequence: number; data?: string; cols?: number; rows?: number }
  interface FakeAttachment { sessionId: string; terminalId: string; queue: FakeQueue; open: boolean }
  class FakeQueue implements AsyncIterable<FakeCommand> {
    readonly items: FakeCommand[] = []
    readonly waiters: ((result: IteratorResult<FakeCommand>) => void)[] = []
    closed = false
    push(value: FakeCommand): void {
      if (this.closed) return
      const waiter = this.waiters.shift()
      if (waiter !== undefined) waiter({ value, done: false })
      else this.items.push(value)
    }
    close(): void {
      if (this.closed) return
      this.closed = true
      for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
    }
    next(): Promise<IteratorResult<FakeCommand>> {
      const item = this.items.shift()
      if (item !== undefined) return Promise.resolve({ value: item, done: false })
      if (this.closed) return Promise.resolve({ value: undefined, done: true })
      return new Promise(resolve => { this.waiters.push(resolve) })
    }
    [Symbol.asyncIterator](): AsyncIterator<FakeCommand> { return this }
  }
  const shell = { path: '/bin/bash', name: 'bash', args: [] as string[] }
  const records = new Map<string, { sessionId: string; info: Record<string, any> }>()
  const attachments = new Map<string, FakeAttachment>()
  const keyOf = (sessionId: string, id: string): string => `${sessionId}\u0000${id}`
  const require = (sessionId: string, id: string) => {
    const record = records.get(keyOf(sessionId, id))
    if (record === undefined) {
      throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `terminal ${id} is unavailable` })
    }
    return record
  }
  const hold = (signal: AbortSignal): Promise<void> => new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  return {
    available: () => true,
    async list(sessionId: string) {
      return [...records.values()].filter(record => record.sessionId === sessionId).map(record => record.info)
    },
    async environment(_sessionId: string) {
      return { cwd: '/x', maxInputBytes: 1024, maxBufferedBytes: 4096, maxCols: 80, maxRows: 24, scrollback: 10 }
    },
    async shells(_sessionId: string) { return [shell] },
    async create(sessionId: string, request: { id: string; cols: number; rows: number }) {
      const key = keyOf(sessionId, request.id)
      const existing = records.get(key)
      if (existing !== undefined) return existing.info
      const info = {
        id: request.id, title: 'bash', shell, cwd: '/x', cols: request.cols, rows: request.rows,
        state: 'running', exitCode: null, origin: 'user', control: 'user',
      }
      records.set(key, { sessionId, info })
      return info
    },
    async rename(sessionId: string, id: string, title: string) {
      require(sessionId, id).info = { ...require(sessionId, id).info, title }
    },
    async close(sessionId: string, id: string) {
      records.delete(keyOf(sessionId, id))
      for (const [attachmentId, attachment] of attachments) {
        if (attachment.sessionId === sessionId && attachment.terminalId === id) {
          attachment.open = false
          attachment.queue.close()
          attachments.delete(attachmentId)
        }
      }
    },
    async *watch(sessionId: string, signal: AbortSignal) {
      yield await this.list(sessionId)
      await hold(signal)
    },
    async *retain(sessionId: string, id: string, signal: AbortSignal) {
      require(sessionId, id)
      yield { type: 'retained' as const }
      await hold(signal)
    },
    async *attach(params: {
      sessionId: string; terminalId: string; attachmentId: string; signal: AbortSignal
    }) {
      let record
      try { record = require(params.sessionId, params.terminalId) } catch (error) { throw error }
      const queue = new FakeQueue()
      const attachment: FakeAttachment = {
        sessionId: params.sessionId, terminalId: params.terminalId, queue, open: true,
      }
      attachments.set(params.attachmentId, attachment)
      let outputSequence = 0
      try {
        yield { type: 'snapshot' as const, sequence: 0, screen: '', info: record.info, writable: true }
        for await (const command of queue) {
          yield { type: 'ack' as const, sequence: command.sequence }
          if (command.type === 'write') {
            outputSequence += 1
            yield { type: 'output' as const, sequence: outputSequence, data: command.data ?? '' }
          } else {
            record.info = { ...record.info, cols: command.cols, rows: command.rows }
            yield { type: 'state' as const, info: record.info, writable: true }
          }
        }
      } finally {
        attachment.open = false
        queue.close()
        if (attachments.get(params.attachmentId) === attachment) attachments.delete(params.attachmentId)
      }
    },
    input(sessionId: string, terminalId: string, attachmentId: string, commands: readonly FakeCommand[]) {
      const attachment = attachments.get(attachmentId)
      if (attachment === undefined || !attachment.open
        || attachment.sessionId !== sessionId || attachment.terminalId !== terminalId) {
        throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `attachment ${attachmentId} is unavailable` })
      }
      for (const command of commands) attachment.queue.push(command)
    },
    async readScreen(_sessionId: string, _id: string) {
      return { text: 'screen', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
    },
    async inspectActivity(_sessionId: string, _id: string) { return 'idle' as const },
    async handBack(_sessionId: string, _id: string, _confirmed: boolean) { return 'returned' as const },
    dispose() {
      for (const attachment of attachments.values()) { attachment.open = false; attachment.queue.close() }
      attachments.clear()
      records.clear()
    },
  }
}

describe('agent HTTP file and terminal surface', () => {
  let server: Server
  let baseUrl: string
  let dir: string
  const manager = createFakeTerminals()
  const token = 'http-test-token'
  const archiveCalls: Array<{ sessionId: string; stopActivity: boolean }> = []
  const unarchiveCalls: Array<{ sessionId: string }> = []
  const renameCalls: Array<{ sessionId: string; title: string }> = []
  const forkCalls: Array<{ sessionId: string; atSeq?: number; allowMigration?: boolean }> = []
  /** Snapshot page parameters as the route forwarded them. */
  const snapshotCalls: Array<{ sessionId: string; limit?: number; from?: number }> = []
  /** One subagent start as the route forwarded it to the service. */
  const subagentStarts: Array<Record<string, unknown>> = []
  /** Children whose activation the observation route asked about. */
  const subagentObserved: string[] = []
  /** Children whose activation the dispose route closed. */
  const subagentDisposed: string[] = []
  /** One prompt or continuation as the route delivered it. */
  const prompts: Array<{ sessionId: string; request: Record<string, unknown> }> = []
  /** One approval policy as the route delivered it. */
  const approvalPolicies: Array<{ sessionId: string; policy: string }> = []
  /** A fork refusal the fake service answers instead of a child. */
  let forkFailure: RemoteProtocolError | undefined
  const questionAnswers: Array<{ id: string; outcome: unknown }> = []
  let questionListener: ((request: unknown) => void) | undefined
  /**
   * Every attached expiry subscriber.
   *
   * A set rather than one slot: each `followQuestions` call subscribes, and a
   * stream that has not finished closing yet must not swallow the frame the next
   * case is waiting for.
   */
  const expiryListeners = new Set<(id: string, reason: string) => void>()
  const expiryReplay: Array<{ id: string; reason: string }> = []
  /** The one question this fake agent has pending, replayed on every connect. */
  const replayedQuestion = { id: 'replayed-1', sessionId: 's1', questions: [{ id: 'q1', question: 'Replayed?' }] }
  /** Pending questions the stream replays; a case may empty this to model a restart. */
  const replayRequests = [replayedQuestion]
  const service = {
    admitsPeer: () => true,
    token,
    terminals: manager,
    // The route layer reads this for every stream's keepalive, so a double without
    // it arms a timer with `undefined`. Naming a value here rather than relying on a
    // production default is the point: this fake is what proves the route uses the
    // configured number.
    config: { heartbeatMs: 15_000, maxSnapshotEvents: 2_000 },
    async snapshotSession(_hostId: string, sessionId: string, limit?: number, from?: number) {
      snapshotCalls.push({ sessionId, limit, from })
      return {
        hostId: 'host-test',
        sessionId,
        cursor: 0,
        live: true,
        workspaceId: null,
        cwd: null,
        events: [],
        truncated: false,
      }
    },
    async archiveSession(sessionId: string, stopActivity: boolean) {
      archiveCalls.push({ sessionId, stopActivity })
      return { accepted: true }
    },
    async unarchiveSession(sessionId: string) {
      unarchiveCalls.push({ sessionId })
      return { accepted: true }
    },
    async renameSession(sessionId: string, request: { title: string }) {
      renameCalls.push({ sessionId, title: request.title })
      return { title: request.title.trim() }
    },
    async forkSession(sessionId: string, request: { atSeq?: number; allowMigration?: boolean }) {
      forkCalls.push({
        sessionId,
        ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
        ...request.allowMigration === undefined ? {} : { allowMigration: request.allowMigration },
      })
      if (forkFailure !== undefined) throw forkFailure
      return { sessionId: `${sessionId}-fork` }
    },
    async startSubagent(sessionId: string, request: Record<string, unknown>) {
      subagentStarts.push({ sessionId, ...request })
      return { childId: `${sessionId}-child`, name: 'agent-1' }
    },
    observeSubagent(sessionId: string, childId: string) {
      subagentObserved.push(childId)
      if (childId !== `${sessionId}-child`) {
        throw new RemoteProtocolError({
          code: 'subagent/unknown-child',
          message: 'this host holds no activation for that child',
          details: { sessionId, childId },
        })
      }
      return { state: 'running' as const }
    },
    async disposeSubagent(_sessionId: string, childId: string) {
      subagentDisposed.push(childId)
    },
    /** One prompt or continuation as the route delivered it. */
    async promptSession(sessionId: string, request: Record<string, unknown>) {
      prompts.push({ sessionId, request })
      return { accepted: true }
    },
    /** One approval policy as the route delivered it. */
    async setApprovalPolicy(sessionId: string, policy: string) {
      approvalPolicies.push({ sessionId, policy })
      return { accepted: true }
    },
    attachQuestionStream: () => () => {},
    questionRequests: () => replayRequests,
    onQuestionRequest(listener: (request: unknown) => void) {
      questionListener = listener
      return () => { questionListener = undefined }
    },
    questionExpiries: () => expiryReplay,
    onQuestionExpired(listener: (id: string, reason: string) => void) {
      expiryListeners.add(listener)
      return () => { expiryListeners.delete(listener) }
    },
    answerQuestion(id: string, outcome: unknown) {
      questionAnswers.push({ id, outcome })
      return { accepted: true }
    },
  } as unknown as RemoteAgentService

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-agent-http-'))
    await writeFile(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
    server = createServer((req, res) => {
      void handleAgentRequest({ logger: { warn() {} } } as never, service, req, res)
    })
    await listenReachable(server)
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await manager.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })

  it('serves file, directory, and watch requests', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const file = join(dir, 'a.txt')
    assert.equal((await client.fileStat(file)).bytes, 14)
    assert.equal((await client.fileRead(file, 2, 1)).text, 'two')
    assert.equal((await client.fileList(dir)).entries[0]?.name, 'a.txt')
    assert.equal((await client.listDirectories(dir)).entries.length, 0)
    const controller = new AbortController()
    const iterator = client.followFileChanges(file, controller.signal)[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value?.kind, 'ready')
    await writeFile(file, 'changed\n')
    assert.equal((await iterator.next()).value?.kind, 'change')
    controller.abort()
    await iterator.return?.(undefined)
  })

  it('archives a session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.archiveSession('s1')
    assert.deepEqual(archiveCalls, [{ sessionId: 's1', stopActivity: true }])
  })

  it('passes the incremental snapshot cursor through the session route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.snapshotSession('s1', { limit: 100, from: 42 })
    assert.deepEqual(snapshotCalls, [{ sessionId: 's1', limit: 100, from: 42 }])
  })

  it('rejects GET on the archive route', async () => {
    const response = await fetch(`${baseUrl}${sessionArchivePath('s1')}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
      },
    })
    assert.equal(response.status, 405)
  })

  it('unarchives a session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.unarchiveSession('s1')
    assert.deepEqual(unarchiveCalls, [{ sessionId: 's1' }])
  })

  it('forks a session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const created = await client.forkSession('s1', { atSeq: 3 })
    assert.equal(created.sessionId, 's1-fork')
    assert.deepEqual(forkCalls, [{ sessionId: 's1', atSeq: 3 }])
  })

  it('starts a subagent through the agent route and returns its child id', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const started = await client.startSubagent('s1', {
      provider: 'fork',
      label: 'Handoff document',
      prompt: [{ type: 'text', text: 'write the handoff document' }],
      delivery: 'caller',
    })
    assert.deepEqual(started, { childId: 's1-child', name: 'agent-1' })
    assert.deepEqual(subagentStarts, [{
      sessionId: 's1',
      provider: 'fork',
      label: 'Handoff document',
      prompt: [{ type: 'text', text: 'write the handoff document' }],
      delivery: 'caller',
    }])
  })

  it('sends a continuation as a continuation, with no text attached', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.promptSession('s1', { continuation: true })
    assert.deepEqual(prompts.at(-1), { sessionId: 's1', request: { continuation: true } })
  })

  it('forwards an approval policy through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.setApprovalPolicy('s1', { policy: 'never' })
    assert.deepEqual(approvalPolicies, [{ sessionId: 's1', policy: 'never' }])
  })

  it('refuses an approval policy outside the union before it reaches the host', async () => {
    const before = approvalPolicies.length
    const response = await fetch(`${baseUrl}${sessionPath('s1')}/approval`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ policy: 'sometimes' }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json() as { error?: { code?: string } }).error?.code, 'request/invalid')
    assert.equal(approvalPolicies.length, before, 'nothing reached the host')
  })

  it('observes and closes a forwarded child through the agent routes', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    assert.deepEqual(await client.observeSubagent('s1', 's1-child'), { state: 'running' })
    assert.deepEqual(subagentObserved, ['s1-child'])
    await client.disposeSubagent('s1', 's1-child')
    assert.deepEqual(subagentDisposed, ['s1-child'])
  })

  it('answers unknown-child for an activation this host does not hold', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await assert.rejects(client.observeSubagent('s1', 'session-nowhere'), (error: unknown) => {
      // Not a 404 route miss: the route exists and the host answered with the code
      // that says this activation is simply not here.
      assert.equal((error as { code?: string }).code, 'subagent/unknown-child')
      return true
    })
  })

  it('answers 405 for a GET on the dispose route', async () => {
    const response = await fetch(`${baseUrl}${sessionSubagentDisposePath('s1', 's1-child')}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
      },
    })
    assert.equal(response.status, 405)
  })

  it('refuses a file part whose bytes are not a decodable payload', async () => {
    // A start *does* admit a file now — the child's first content block cites the
    // content-addressed reference the upload stored. What is still malformed is a
    // `file` part with no usable bytes, and it must fail before the host is asked
    // to start anything: a child seeded with an empty attachment is worse than a
    // refusal, because nothing later reports it.
    const before = subagentStarts.length
    const response = await fetch(`${baseUrl}${sessionSubagentStartPath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        provider: 'fork',
        label: 'Handoff',
        prompt: [{ type: 'file' }],
        delivery: 'caller',
      }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json() as { error?: { code?: string } }).error?.code, 'request/invalid')
    assert.equal(subagentStarts.length, before, 'nothing reached the host')
  })

  it('refuses a fork boundary that is not an event seq', async () => {
    const before = forkCalls.length
    const response = await fetch(`${baseUrl}${sessionForkPath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ atSeq: 1.5 }),
    })
    // Framing, not policy: a non-integer can never name an event, and this agent
    // must not hand it to the host's own fork as if it could.
    assert.equal(response.status, 400)
    assert.equal((await response.json() as { error?: { code?: string } }).error?.code, 'request/invalid')
    assert.equal(forkCalls.length, before, 'nothing reached the host')
  })

  it('rejects GET on the fork route', async () => {
    const response = await fetch(`${baseUrl}${sessionForkPath('s1')}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
      },
    })
    assert.equal(response.status, 405)
  })

  it('answers a required migration with its own code and status', async () => {
    forkFailure = new RemoteProtocolError({
      code: 'session/migration-required',
      message: 'Open the source Session to complete migration before forking',
    })
    try {
      const response = await fetch(`${baseUrl}${sessionForkPath('s1')}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'application/json',
        },
        body: '{}',
      })
      // The browser offers "open the source Session, then fork" for this code and
      // only reports a missing completed turn for the other, so the route must not
      // flatten the two into one failure.
      assert.equal(response.status, 409)
      const body = await response.json() as { error?: { code?: string } }
      assert.equal(body.error?.code, 'session/migration-required')
    } finally {
      forkFailure = undefined
    }
  })

  it('replays a pending question when the stream connects', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const controller = new AbortController()
    const frames = []
    for await (const frame of client.followQuestions(controller.signal)) {
      frames.push(frame)
      if (frames.length >= 2) {
        controller.abort()
        break
      }
    }
    assert.equal(frames[0]?.type, 'ready')
    assert.ok(frames[1]?.type === 'request')
    assert.equal(frames[1].request.id, 'replayed-1')
  })

  /**
   * Read question frames until `stop` holds, bounded so a missing frame fails the
   * case instead of hanging it: the stream stays open by design, so an absent frame
   * would otherwise wait on the 15 s heartbeat forever.
   */
  async function readUntilSnapshot(): Promise<Array<{ type?: string; pending?: readonly string[] }>> {
    const client = new RemoteAgentClient({ baseUrl, token })
    const controller = new AbortController()
    const frames: Array<{ type?: string; pending?: readonly string[] }> = []
    const deadline = setTimeout(() => { controller.abort() }, 2_000)
    try {
      for await (const frame of client.followQuestions(controller.signal)) {
        frames.push(frame as never)
        if (frames.some(candidate => candidate.type === 'snapshot')) {
          controller.abort()
          break
        }
      }
    } catch {
      // Aborting is how this test ends the stream; the frames read so far are enough.
    } finally {
      clearTimeout(deadline)
    }
    return frames
  }

  it('closes the replay with a snapshot naming what this host still holds', async () => {
    // The frame is the only way a reconnecting bridge can tell "this question is
    // gone" from "this question is still mine": the pending table and the expiry
    // tombstones are both in memory, so a restart empties them together.
    const frames = await readUntilSnapshot()
    assert.deepEqual(frames.map(frame => frame.type), ['ready', 'request', 'snapshot'])
    assert.deepEqual(frames[2]?.pending, ['replayed-1'])
  })

  it('sends an empty snapshot when this host holds nothing', async () => {
    // The state a restart leaves behind, and the one case the frame exists for:
    // an empty list is the answer, so the frame must be written rather than skipped.
    replayRequests.length = 0
    try {
      const frames = await readUntilSnapshot()
      assert.deepEqual(frames.map(frame => frame.type), ['ready', 'snapshot'])
      assert.deepEqual(frames[1]?.pending, [])
    } finally {
      replayRequests.push(replayedQuestion)
    }
  })

  it('forwards live questions published after the stream opened', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const controller = new AbortController()
    const frames: unknown[] = []
    const consuming = (async () => {
      try {
        for await (const frame of client.followQuestions(controller.signal)) {
          frames.push(frame)
          if (frames.length >= 2) controller.abort()
        }
      } catch {
        // Aborting the stream is how this test ends it; the frames are already read.
      }
    })()
    // The replay frame arrives first; publish once the listener is registered.
    for (let attempt = 0; attempt < 50 && questionListener === undefined; attempt += 1) {
      await new Promise(done => setTimeout(done, 5))
    }
    questionListener?.({ id: 'live-1', sessionId: 's1', questions: [{ id: 'q1', question: 'Live?' }] })
    await consuming
    assert.ok(frames.length >= 2)
  })

  it('replays an expiry so a reconnecting card can close', async () => {
    // The expiry is a one-shot event and its pending record is deleted with it, so
    // a bridge that was disconnected at that moment learns about it only here.
    expiryReplay.push({ id: 'expired-1', reason: 'the window closed' })
    try {
      const client = new RemoteAgentClient({ baseUrl, token })
      const controller = new AbortController()
      const frames: Array<{ type?: string; id?: string; reason?: string }> = []
      for await (const frame of client.followQuestions(controller.signal)) {
        frames.push(frame as never)
        if (frames.some(candidate => candidate.type === 'expired')) {
          controller.abort()
          break
        }
      }
      const expired = frames.find(candidate => candidate.type === 'expired')
      assert.equal(expired?.id, 'expired-1')
      assert.equal(expired?.reason, 'the window closed')
    } finally {
      expiryReplay.length = 0
    }
  })

  it('forwards an expiry published after the stream opened', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const controller = new AbortController()
    const frames: Array<{ type?: string; id?: string; reason?: string }> = []
    // A stream from an earlier case may still be closing, and its disposer would
    // otherwise run after this one subscribes — the count would go up and back down
    // again. Dropping the leftovers makes the count below describe this stream only.
    expiryListeners.clear()
    const attachedBefore = expiryListeners.size
    const consuming = (async () => {
      try {
        for await (const frame of client.followQuestions(controller.signal)) {
          frames.push(frame as never)
          if (frames.some(candidate => candidate.type === 'expired')) controller.abort()
        }
      } catch {
        // Aborting the stream is how this test ends it; the frames are read.
      }
    })()
    try {
      for (let attempt = 0; attempt < 100 && expiryListeners.size <= attachedBefore; attempt += 1) {
        await new Promise(done => setTimeout(done, 5))
      }
      assert.ok(expiryListeners.size > attachedBefore, 'this stream subscribed')
      for (const listener of [...expiryListeners]) listener('live-expired', 'closed')
      await consuming
      const expired = frames.find(candidate => candidate.type === 'expired')
      assert.equal(expired?.id, 'live-expired')
      assert.equal(expired?.reason, 'closed')
    } finally {
      // A failing assertion must not leave the SSE connection open: the suite's
      // `after` hook waits for the server to close.
      controller.abort()
    }
  })

  it('accepts a delegated question outcome', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.answerQuestion('q-1', { kind: 'delegated' })
    assert.deepEqual(questionAnswers.at(-1), { id: 'q-1', outcome: { kind: 'delegated' } })
  })

  it('accepts an answer batch and a cancel outcome', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.answerQuestion('q-2', {
      kind: 'answer',
      answers: [{ id: 'q1', selected: ['fast'], custom: 'why not' }],
    })
    assert.deepEqual(questionAnswers.at(-1), {
      id: 'q-2',
      outcome: { kind: 'answer', answers: [{ id: 'q1', selected: ['fast'], custom: 'why not' }] },
    })
    await client.answerQuestion('q-3', { kind: 'cancelled' })
    assert.deepEqual(questionAnswers.at(-1), { id: 'q-3', outcome: { kind: 'cancelled' } })
  })

  it('rejects a malformed question outcome instead of forwarding it', async () => {
    const response = await fetch(`${baseUrl}${AGENT_ROUTES.questionAnswer}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 'q-4', outcome: { kind: 'answer', answers: [] } }),
    })
    assert.equal(response.status, 400)
  })

  it('rejects GET on the question answer route', async () => {
    const response = await fetch(`${baseUrl}${AGENT_ROUTES.questionAnswer}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
      },
    })
    assert.equal(response.status, 405)
  })

  it('renames a session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const accepted = await client.renameSession('s1', '  Renamed  ')
    assert.deepEqual(renameCalls.at(-1), { sessionId: 's1', title: '  Renamed  ' })
    // The route answers with whatever the title service accepted, so the caller
    // can label the Session without waiting for the replayed event.
    assert.equal(accepted.title, 'Renamed')
  })

  it('rejects a blank rename body before it reaches the title service', async () => {
    const calls = renameCalls.length
    const response = await fetch(`${baseUrl}${sessionRenamePath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: '   ' }),
    })
    assert.equal(response.status, 400)
    assert.equal(renameCalls.length, calls, 'a titleless request must not reach the host')
  })

  it('rejects GET on the unarchive route', async () => {    const response = await fetch(`${baseUrl}${sessionUnarchivePath('s1')}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
      },
    })
    assert.equal(response.status, 405)
  })

  it('answers a GET on every POST-only route instead of hanging', async () => {
    // The whole POST-only set, not the subset the GET switch happened to name:
    // the policy lives in `POST_ONLY_KINDS` and is checked before the GET switch,
    // so this list is the test's copy of that contract. Before the set existed the
    // two lists had drifted and a kind missing from both fell through to the GET
    // default with a different sentence than the POST one.
    const paths = [
      workspaceRenamePath('w1'),
      workspaceDeletePath('w1'),
      sessionModelPath('s1'),
      sessionSubagentModelPath('s1', 's1-child'),
      sessionPromptPath('s1'),
      sessionCancelPath('s1'),
      sessionArchivePath('s1'),
      sessionUnarchivePath('s1'),
      sessionRenamePath('s1'),
      sessionWorkingDirectoryPath('s1'),
      sessionGoalsPath('s1'),
      sessionTeamPath('s1'),
      terminalInputPath('s1', 't1', 'att-1'),
      terminalRenamePath('s1', 't1'),
      terminalClosePath('s1', 't1'),
      terminalReadScreenPath('s1', 't1'),
      terminalActivityPath('s1', 't1'),
      terminalHandBackPath('s1', 't1'),
      AGENT_ROUTES.fileStat,
      AGENT_ROUTES.fileList,
      AGENT_ROUTES.fileRead,
      AGENT_ROUTES.fileBytes,
      AGENT_ROUTES.gitExec,
      AGENT_ROUTES.changesSummary,
      AGENT_ROUTES.changesDiff,
      AGENT_ROUTES.fileSearch,
      AGENT_ROUTES.fileReferences,
      AGENT_ROUTES.attachmentRead,
      AGENT_ROUTES.catalogCommands,
      AGENT_ROUTES.catalogSkills,
      AGENT_ROUTES.commandExecute,
      AGENT_ROUTES.approvalAnswer,
      AGENT_ROUTES.questionAnswer,
    ]
    for (const path of paths) {
      const response = await fetch(`${baseUrl}${path}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-dsh-waypoint-protocol': '2',
        },
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(response.status, 405, `${path} must answer 405, not hang`)
      const body = await response.json() as { error?: { code?: string } }
      assert.equal(body.error?.code, 'request/invalid', `${path} must name the failure`)
    }
  })

  it('requires sessionId on terminal routes and scopes rosters by Session', async () => {
    const missing = await fetch(`${baseUrl}${AGENT_ROUTES.terminals}`, {
      headers: { authorization: `Bearer ${token}`, 'x-dsh-waypoint-protocol': '2' },
    })
    assert.equal(missing.status, 400)
    const body = await missing.json() as { error?: { code?: string, message?: string } }
    assert.equal(body.error?.code, 'request/invalid')
    assert.match(body.error?.message ?? '', /sessionId/u)
    const client = new RemoteAgentClient({ baseUrl, token })
    assert.deepEqual(await client.listTerminals('s1'), [])
    assert.deepEqual(await client.listTerminals('s2'), [])
  })

  it('refuses an unknown terminal attachment with the protocol error, not a broken stream', async () => {
    // The attach stream opens its own response, so an id the agent does not know
    // used to be reported after the SSE headers had gone out: the client saw a
    // 200 with one `event: error` frame, which is not a frame any terminal guard
    // accepts, and a refusal it could act on (`terminal/unavailable`) arrived as
    // "remote agent sent an unknown terminal frame".
    const client = new RemoteAgentClient({ baseUrl, token })
    await assert.rejects(
      async () => {
        for await (const frame of client.attachTerminal('s1', 'not-a-terminal', 'att-missing', new AbortController().signal)) {
          assert.fail(`an unknown terminal streamed ${JSON.stringify(frame)}`)
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError, `expected a protocol error, got ${String(error)}`)
        assert.equal(error.code, 'terminal/unavailable')
        return true
      },
    )
  })

  // The terminal surface forks a POSIX login shell, so it cannot run on Windows.
  // Skip rather than weaken: the assertions only mean something on a host that
  // can actually allocate a pty.
  it('rejects a POST body that is not announced as JSON', async () => {
    // `text/plain`, `application/x-www-form-urlencoded` and `multipart/form-data`
    // are the three a browser sends without a CORS preflight, so parsing them as
    // JSON is what would turn every write route into a CSRF target the moment a
    // cookie or ambient credential joined the bearer token. The check costs one
    // header read and the client only ever sends `application/json`.
    const before = archiveCalls.length
    const response = await fetch(`${baseUrl}${sessionArchivePath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'text/plain',
      },
      body: JSON.stringify({ stopActivity: true }),
    })
    assert.equal(response.status, 400)
    const body = await response.json() as { error?: { code?: string; message?: string } }
    assert.equal(body.error?.code, 'request/invalid')
    assert.match(body.error?.message ?? '', /application\/json/u)
    assert.equal(archiveCalls.length, before, 'nothing reached the service')
  })

  it('checks content-type before the declared body size', async () => {
    const outcome = await new Promise<{ status: number; code: string | undefined }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path: sessionArchivePath('s1'),
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'text/plain',
          'content-length': String(AGENT_REQUEST_BODY_BYTES + 1),
        },
      }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => {
          const body = JSON.parse(text) as { error?: { code?: string } }
          resolve({ status: res.statusCode ?? 0, code: body.error?.code })
        })
      })
      req.on('error', reject)
      req.write('{')
    })
    assert.equal(outcome.status, 400)
    assert.equal(outcome.code, 'request/invalid')
  })

  it('accepts a JSON content type with a charset parameter', async () => {
    const response = await fetch(`${baseUrl}${sessionArchivePath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ stopActivity: true }),
    })
    assert.equal(response.status, 200)
  })

  it('refuses an over-limit declared body before reading it', async () => {
    const before = archiveCalls.length
    const outcome = await new Promise<{ status: number; code: string | undefined }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path: sessionArchivePath('s1'),
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'application/json',
          'content-length': String(AGENT_REQUEST_BODY_BYTES + 1),
        },
      }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => {
          const body = JSON.parse(text) as { error?: { code?: string } }
          resolve({ status: res.statusCode ?? 0, code: body.error?.code })
        })
      })
      req.on('error', reject)
      // Never finish the body. A server that waits for it never answers, and
      // the case times out rather than turning that into a false pass.
      req.write('{')
    })
    assert.equal(outcome.status, 413)
    assert.equal(outcome.code, 'request/too-large')
    assert.equal(archiveCalls.length, before, 'the handler must not run')
  })

  it('refuses a chunked body at the ceiling without waiting for its end', async () => {
    const before = archiveCalls.length
    const outcome = await new Promise<{ status: number; code: string | undefined }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path: sessionArchivePath('s1'),
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
      }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => {
          const body = JSON.parse(text) as { error?: { code?: string } }
          resolve({ status: res.statusCode ?? 0, code: body.error?.code })
        })
      })
      req.on('error', reject)
      req.write(`{"padding":"${'a'.repeat(AGENT_REQUEST_BODY_BYTES + 1)}`)
      // Deliberately no req.end(): the refusal has to come from the bytes
      // already read, not from the end of the upload.
    })
    assert.equal(outcome.status, 413)
    assert.equal(outcome.code, 'request/too-large')
    assert.equal(archiveCalls.length, before)
  })

  it('enforces the default ceiling exactly, and the prompt route keeps its own', async () => {
    const head = '{"stopActivity":true,"padding":"'
    const tail = '"}'
    const padding = 'a'.repeat(AGENT_REQUEST_BODY_BYTES - Buffer.byteLength(head) - Buffer.byteLength(tail))
    const exact = `${head}${padding}${tail}`
    assert.equal(Buffer.byteLength(exact), AGENT_REQUEST_BODY_BYTES)
    const before = archiveCalls.length
    const accepted = await fetch(`${baseUrl}${sessionArchivePath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: exact,
    })
    assert.equal(accepted.status, 200)
    assert.equal(archiveCalls.length, before + 1)

    const tooLarge = await fetch(`${baseUrl}${sessionArchivePath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: `${exact} `,
    })
    assert.equal(tooLarge.status, 413)
    assert.equal(archiveCalls.length, before + 1)

    const promptBody = JSON.stringify({ text: 'x'.repeat(AGENT_REQUEST_BODY_BYTES + 1024) })
    const promptBefore = prompts.length
    const prompt = await fetch(`${baseUrl}${sessionPromptPath('s1')}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '2',
        'content-type': 'application/json',
      },
      body: promptBody,
    })
    assert.equal(prompt.status, 200)
    assert.equal(prompts.length, promptBefore + 1)

    // A declared length is enough: sending the actual 12 MiB body would race the
    // early 413 against the upload and can surface as a reset instead of the
    // protocol error this case is about.
    const promptTooLarge = await new Promise<{ status: number; code: string | undefined }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path: sessionPromptPath('s1'),
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-dsh-waypoint-protocol': '2',
          'content-type': 'application/json',
          'content-length': String(AGENT_PROMPT_BODY_BYTES + 1),
        },
      }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => {
          const body = JSON.parse(text) as { error?: { code?: string } }
          resolve({ status: res.statusCode ?? 0, code: body.error?.code })
        })
      })
      req.on('error', reject)
      req.write('{')
    })
    assert.equal(promptTooLarge.status, 413)
    assert.equal(promptTooLarge.code, 'request/too-large')
    assert.equal(prompts.length, promptBefore + 1)
  })

  it('accepts a bodiless POST with no content type at all', async () => {
    // `workspace-delete` and `session-unarchive` carry their whole request in the
    // path. `fetch` sends neither a body nor a content type for them, so a check
    // that required the header would break two routes that never needed it.
    const response = await fetch(`${baseUrl}${sessionUnarchivePath('s1')}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-dsh-waypoint-protocol': '2' },
    })
    assert.equal(response.status, 200)
  })

  it('refuses an attachment read whose declared length is a truncation', async () => {
    // The guard used to be one-sided (`encoded >= data.length`), so `bytes: 1000`
    // with a 4-character payload passed — a truncation reported as consistent.
    const guard = isAttachmentReadResult
    assert.equal(guard({ data: 'AAAA', bytes: 1000 }), false, 'a short payload is a truncation')
    assert.equal(guard({ data: 'AAAA', bytes: 3 }), true, 'the exact framing is accepted')
    assert.equal(guard({ data: 'AAAAAA==', bytes: 4 }), true, 'padded base64 is accepted')
    assert.equal(guard({ data: '', bytes: 0 }), true, 'an empty payload is its own framing')
    assert.equal(guard({ data: 'AAAAAAAAAA', bytes: 3 }), false, 'a long payload is refused too')
  })

  it('serves terminal create, attach, batched input, environment, shells, read-screen, activity, hand-back, list, rename, and close', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const environment = await client.terminalEnvironment('s1')
    assert.equal(environment.cwd, '/x')
    assert.deepEqual(await client.terminalShells('s1'), [{ path: '/bin/bash', name: 'bash', args: [] }])
    const info = await client.createTerminal('s1', { id: 'http-t1', cols: 80, rows: 24 })
    assert.equal(info.state, 'running')
    assert.equal(info.origin, 'user')
    const controller = new AbortController()
    const output: string[] = []
    const acks: number[] = []
    const reader = (async () => {
      for await (const frame of client.attachTerminal('s1', 'http-t1', 'att-http', controller.signal, { maxBytes: 1024, frameOverheadBytes: 12 })) {
        if (frame.type === 'output') output.push(frame.data)
        if (frame.type === 'ack') acks.push(frame.sequence)
      }
    })()
    await new Promise(resolve => setTimeout(resolve, 300))
    await client.terminalInput('s1', 'http-t1', 'att-http', [
      { type: 'write', sequence: 1, data: 'agent-http-ok', typed: true },
    ])
    await new Promise(resolve => setTimeout(resolve, 700))
    assert.ok(output.join('').includes('agent-http-ok'))
    assert.deepEqual(acks, [1])
    assert.equal((await client.listTerminals('s1'))[0]?.id, 'http-t1')
    assert.equal(await client.terminalActivity('s1', 'http-t1'), 'idle')
    assert.equal((await client.readTerminalScreen('s1', 'http-t1', { offset: 0, count: 10, maxBytes: 1024 })).text, 'screen')
    assert.equal(await client.terminalHandBack('s1', 'http-t1', true), 'returned')
    await client.renameTerminal('s1', 'http-t1', 'renamed')
    assert.equal((await client.listTerminals('s1'))[0]?.title, 'renamed')
    await client.closeTerminal('s1', 'http-t1')
    await reader
  })
})

/**
 * The goal route's body guard.
 *
 * `maxGoalRounds` and `ref.revision` used to be checked with `typeof ===
 * 'number'` alone, so a negative or fractional value was forwarded verbatim and
 * the host's own goal service rejected it — or, worse for a round budget, did
 * not. The legal domain is the one the service enforces: a positive safe integer.
 */
describe('forwarded goal request validation', () => {
  it('refuses a round budget that is not a positive safe integer', () => {
    for (const maxGoalRounds of [0, -1, 3.7, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => asGoalRequest({ op: 'create', objective: 'ship it', maxGoalRounds }),
        (error: any) => error.code === 'request/invalid',
        `maxGoalRounds ${String(maxGoalRounds)} must be refused`,
      )
    }
  })

  it('refuses a revision that is not a positive integer', () => {
    for (const revision of [0, -2, 2.5, Number.NaN]) {
      assert.throws(
        () => asGoalRequest({ op: 'resume', ref: { id: 'goal-1', revision } }),
        (error: any) => error.code === 'request/invalid',
        `revision ${String(revision)} must be refused`,
      )
    }
  })

  it('accepts the goal read, which carries nothing but its operation', () => {
    // `get` exists so a mirrored Session can ask the process that owns the goal
    // what it actually holds. A mirror's own fold can freeze — DSH latches the
    // first event it cannot place — and only this answer can repair it.
    assert.deepEqual(asGoalRequest({ op: 'get' }), { op: 'get' })
  })

  it('refuses a goal read that carries a write', () => {
    // An operation that *looks* like a write would either be forwarded and
    // refused, or accepted and ignored; either way the caller could not tell that
    // the thing it asked for never happened. So the shape is checked here rather
    // than dropped downstream.
    for (const body of [
      { op: 'get', objective: 'ship it' },
      { op: 'get', maxGoalRounds: 4 },
      { op: 'get', ref: { id: 'goal-1', revision: 1 } },
      { op: 'get', reason: { code: 'x', message: 'y' } },
    ]) {
      assert.throws(
        () => asGoalRequest(body),
        (error: any) => error.code === 'request/invalid' && /carries no/u.test(error.message),
        `get ${JSON.stringify(body)} must be refused`,
      )
    }
  })

  it('carries the legal values through unchanged', () => {
    // No artificial upper bound: the goal tool itself only asks for a positive
    // safe integer, and a 100-round budget is a legitimate forward.
    const created = asGoalRequest({ op: 'create', objective: 'ship it', maxGoalRounds: 100 })
    assert.equal(created.maxGoalRounds, 100)
    const resumed = asGoalRequest({ op: 'resume', ref: { id: 'goal-1', revision: 7 } })
    assert.deepEqual(resumed.ref, { id: 'goal-1', revision: 7 })
    // Omission stays legal: absent means "the service's own default".
    assert.equal(asGoalRequest({ op: 'create', objective: 'ship it' }).maxGoalRounds, undefined)
  })

  it('refuses create without an objective instead of failing at the goal service', () => {
    // The symptom this prevents is a 500: the service used to substitute `''`,
    // the remote goal service raised its own `GOAL_*` error, and the HTTP layer
    // flattened that into `internal` with `retryable: true` — a client bug
    // reported as a retryable server fault.
    for (const body of [
      { op: 'create' },
      { op: 'create', objective: '' },
      { op: 'create', objective: '   ' },
      { op: 'create', objective: 42 },
    ]) {
      assert.throws(
        () => asGoalRequest(body),
        (error: any) => error.code === 'request/invalid' && /objective/u.test(error.message),
        `create ${JSON.stringify(body)} must be refused as a malformed request`,
      )
    }
  })

  it('still allows edit without an objective, which may change only the budget', () => {
    const edited = asGoalRequest({ op: 'edit', ref: { id: 'goal-1', revision: 2 }, maxGoalRounds: 5 })
    assert.equal(edited.op, 'edit')
    assert.equal(edited.maxGoalRounds, 5)
    assert.equal(edited.objective, undefined)
  })
})

/**
 * Every route answers the method it advertises.
 *
 * This is the case the two `switch`es could not provide: a new `AgentRoute['kind']`
 * fell through both `default:` branches and went live as
 * "<kind> does not accept POST" — the same sentence a genuinely wrong method
 * produces, so the log could not tell a missing handler from a client mistake.
 *
 * The probe below asks each kind for a path and the method its handler expects,
 * sends exactly that, and asserts the answer is not 405. It accepts any other
 * outcome — including a 500 from a double that does not implement the service
 * method — because the property under test is "this route is dispatched", not
 * "this route succeeds". A 405 is the one answer that proves the table lost the
 * kind.
 *
 * The path and method come from `ROUTE_PROBES`, which is checked against
 * `AgentRoute['kind']` with `satisfies`: renaming a kind in `routes.ts` makes
 * this list a compile error rather than letting the probe quietly test a kind
 * that no longer exists.
 */
describe('every agent route answers its own method', () => {
  /**
   * One request per kind, spelling the path the matcher expects.
   *
   * `matchAgentRoute` is asserted against the path, so a probe that drifted from
   * the router fails loudly instead of testing a 404 and calling it a pass.
   */
  const ROUTE_PROBES = {
    health: { path: AGENT_ROUTES.health, method: 'GET' },
    host: { path: AGENT_ROUTES.host, method: 'GET' },
    workspaces: { path: AGENT_ROUTES.workspaces, method: 'GET' },
    sessions: { path: AGENT_ROUTES.sessions, method: 'GET' },
    'workspace-sessions-all': { path: `${AGENT_ROUTES.workspaces}/w1/sessions/all`, method: 'GET' },
    session: { path: sessionPath('s1'), method: 'GET' },
    'session-events': { path: `${sessionPath('s1')}/events`, method: 'GET' },
    'session-assistant-events': { path: `${sessionPath('s1')}/assistant-events`, method: 'GET' },
    'session-model': { path: sessionModelPath('s1'), method: 'POST' },
    'session-approval': { path: `${sessionPath('s1')}/approval`, method: 'POST' },
    'session-preset': { path: `${sessionPath('s1')}/preset`, method: 'POST' },
    'session-event-page': { path: `${sessionPath('s1')}/event-page?from=0&count=1`, method: 'GET' },
    'session-job-kill': { path: `${sessionPath('s1')}/jobs/${'bash-1'}/kill`, method: 'POST' },
    'session-prompt': { path: sessionPromptPath('s1'), method: 'POST' },
    'session-cancel': { path: sessionCancelPath('s1'), method: 'POST' },
    'session-resume-queue': { path: sessionResumeQueuePath('s1'), method: 'POST' },
    'session-fork': { path: sessionForkPath('s1'), method: 'POST' },
    'session-subagents': { path: sessionSubagentStartPath('s1'), method: 'POST' },
    'session-subagent': { path: `${sessionPath('s1')}/subagents/s1-child`, method: 'GET' },
    'session-subagent-dispose': { path: sessionSubagentDisposePath('s1', 's1-child'), method: 'POST' },
    'session-subagent-prompt': { path: sessionSubagentPromptPath('s1', 's1-child'), method: 'POST' },
    'session-subagent-interrupt': { path: sessionSubagentInterruptPath('s1', 's1-child'), method: 'POST' },
    'session-subagent-model': { path: sessionSubagentModelPath('s1', 's1-child'), method: 'POST' },
    'session-message-feedback': { path: sessionMessageFeedbackPath('s1'), method: 'POST' },
    'session-message-feedback-delete': { path: sessionMessageFeedbackDeletePath('s1'), method: 'POST' },
    'session-feedback': { path: sessionFeedbackPath('s1'), method: 'POST' },
    'session-archive': { path: sessionArchivePath('s1'), method: 'POST' },
    'session-unarchive': { path: sessionUnarchivePath('s1'), method: 'POST' },
    'session-rename': { path: sessionRenamePath('s1'), method: 'POST' },
    'session-working-directory': { path: sessionWorkingDirectoryPath('s1'), method: 'POST' },
    'session-goals': { path: sessionGoalsPath('s1'), method: 'POST' },
    'session-team': { path: sessionTeamPath('s1'), method: 'POST' },
    'session-pending': { path: sessionPendingPath('s1'), method: 'GET' },
    'session-projections': { path: sessionProjectionsPath('s1'), method: 'GET' },
    'session-queue': { path: sessionQueuePath('s1'), method: 'POST' },
    'session-jobs': { path: `${sessionPath('s1')}/jobs`, method: 'GET' },
    'session-job-follow': { path: `${sessionPath('s1')}/jobs/job-1`, method: 'GET' },
    'workspace-sessions': { path: `${AGENT_ROUTES.workspaces}/w1/sessions`, method: 'GET' },
    'workspace-rename': { path: workspaceRenamePath('w1'), method: 'POST' },
    'workspace-delete': { path: workspaceDeletePath('w1'), method: 'POST' },
    'workspace-environment': { path: workspaceEnvironmentPath('w1'), method: 'GET' },
    'workspace-resources-check': { path: workspaceResourcesCheckPath(), method: 'POST' },
    'web-url': { path: AGENT_ROUTES.webUrl, method: 'GET' },
    'approval-events': { path: AGENT_ROUTES.approvalEvents, method: 'GET' },
    'approval-answer': { path: AGENT_ROUTES.approvalAnswer, method: 'POST' },
    'question-events': { path: AGENT_ROUTES.questionEvents, method: 'GET' },
    'question-answer': { path: AGENT_ROUTES.questionAnswer, method: 'POST' },
    'file-stat': { path: AGENT_ROUTES.fileStat, method: 'POST' },
    'file-list': { path: AGENT_ROUTES.fileList, method: 'POST' },
    'file-read': { path: AGENT_ROUTES.fileRead, method: 'POST' },
    'file-bytes': { path: AGENT_ROUTES.fileBytes, method: 'POST' },
    'file-watch': { path: AGENT_ROUTES.fileWatch, method: 'GET' },
    'file-search': { path: AGENT_ROUTES.fileSearch, method: 'POST' },
    'file-references': { path: AGENT_ROUTES.fileReferences, method: 'POST' },
    'directory-list': { path: AGENT_ROUTES.directories, method: 'GET' },
    'git-exec': { path: AGENT_ROUTES.gitExec, method: 'POST' },
    'changes-summary': { path: AGENT_ROUTES.changesSummary, method: 'POST' },
    'changes-diff': { path: AGENT_ROUTES.changesDiff, method: 'POST' },
    'model-catalog': { path: AGENT_ROUTES.modelCatalog, method: 'GET' },
    'attachment-read': { path: AGENT_ROUTES.attachmentRead, method: 'POST' },
    'catalog-commands': { path: AGENT_ROUTES.catalogCommands, method: 'POST' },
    'catalog-skills': { path: AGENT_ROUTES.catalogSkills, method: 'POST' },
    'catalog-events': { path: AGENT_ROUTES.catalogEvents, method: 'GET' },
    'goal-activation-events': { path: AGENT_ROUTES.goalActivationEvents, method: 'GET' },
    'command-execute': { path: AGENT_ROUTES.commandExecute, method: 'POST' },
    terminals: { path: terminalListPath('s1'), method: 'GET' },
    'terminal-environment': { path: terminalEnvironmentPath('s1'), method: 'GET' },
    'terminal-shells': { path: terminalShellsPath('s1'), method: 'GET' },
    'terminal-watch': { path: terminalWatchPath('s1'), method: 'GET' },
    'terminal-attach': { path: terminalAttachPath('s1', 't1', 'att-1'), method: 'GET' },
    'terminal-input': { path: terminalInputPath('s1', 't1', 'att-1'), method: 'POST' },
    'terminal-retain': { path: terminalRetainPath('s1', 't1'), method: 'GET' },
    'terminal-rename': { path: terminalRenamePath('s1', 't1'), method: 'POST' },
    'terminal-close': { path: terminalClosePath('s1', 't1'), method: 'POST' },
    'terminal-read-screen': { path: terminalReadScreenPath('s1', 't1'), method: 'POST' },
    'terminal-activity': { path: terminalActivityPath('s1', 't1'), method: 'POST' },
    'terminal-hand-back': { path: terminalHandBackPath('s1', 't1'), method: 'POST' },
    'schedule-catalog': { path: AGENT_ROUTES.scheduleCatalog, method: 'GET' },
    'schedule-list': { path: AGENT_ROUTES.scheduleList, method: 'POST' },
    'schedule-view': { path: AGENT_ROUTES.scheduleView, method: 'POST' },
    'schedule-history': { path: AGENT_ROUTES.scheduleHistory, method: 'POST' },
    'schedule-create': { path: AGENT_ROUTES.scheduleCreate, method: 'POST' },
    'schedule-edit': { path: AGENT_ROUTES.scheduleEdit, method: 'POST' },
    'schedule-run': { path: AGENT_ROUTES.scheduleRun, method: 'POST' },
    'schedule-delete-inactive': { path: AGENT_ROUTES.scheduleDeleteInactive, method: 'POST' },
    'schedule-delivery-limits': { path: AGENT_ROUTES.scheduleDeliveryLimits, method: 'GET' },
    'schedule-events': { path: AGENT_ROUTES.scheduleEvents, method: 'GET' },
    'timeline-edit': { path: AGENT_ROUTES.timelineEdit, method: 'POST' },
    'session-reference-candidates': { path: AGENT_ROUTES.sessionReferenceCandidates, method: 'POST' },
    'forge-panel-call': { path: forgePanelCallPath('s1'), method: 'POST' },
    'forge-panel-watch': { path: forgePanelWatchPath('s1'), method: 'POST' },
    'worktree-ui-call': { path: worktreeUiCallPath('s1'), method: 'POST' },
    'worktree-ui-watch': { path: worktreeUiWatchPath('s1'), method: 'POST' },
    'bundles-ensure': { path: bundlesEnsurePath(), method: 'POST' },
  } satisfies Readonly<Record<AgentRoute['kind'], { path: string, method: 'GET' | 'POST' }>>

  /** The narrowest host that survives every handler being dispatched. */
  const probeToken = 'route-probe-token'
  /**
   * A host where every service call answers, so a probe cannot pass by failing.
   *
   * A double that threw would turn "was this route dispatched?" into "did this
   * route not 405 before throwing?", which a handler that throws early could
   * satisfy without being reachable at all.
   */
  function probeService(): RemoteAgentService {
    const accepted = async () => ({ accepted: true as const })
    const handler = {
      admitsPeer: () => true,
      token: probeToken,
      config: { heartbeatMs: 60_000, maxSnapshotEvents: 10, gitCommand: 'git' },
      terminals: {
        available: () => true,
        list: async () => [],
        environment: async () => ({ cwd: '/x', maxInputBytes: 1024, maxBufferedBytes: 4096, maxCols: 80, maxRows: 24, scrollback: 10 }),
        shells: async () => [],
        create: async () => { throw new RemoteProtocolError({ code: 'terminal/error', message: 'not this test' }) },
        input: () => {},
        rename: async () => {},
        close: async () => {},
        async *watch(_sessionId: string, signal: AbortSignal) {
          yield []
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        },
        async *retain(_sessionId: string, _id: string, signal: AbortSignal) {
          yield { type: 'retained' as const }
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        },
        async *attach(params: { signal: AbortSignal }) {
          yield {
            type: 'snapshot' as const, sequence: 0, screen: '', writable: true,
            info: {
              id: 't1', title: 'bash', shell: { path: '/bin/bash', name: 'bash', args: [] }, cwd: '/x',
              cols: 80, rows: 24, state: 'running' as const, exitCode: null, origin: 'user' as const, control: 'user' as const,
            },
          }
          await new Promise<void>(resolve => params.signal.addEventListener('abort', () => resolve(), { once: true }))
        },
        readScreen: async () => ({ text: '', totalLines: 0, lineBegin: 0, lineEnd: 0, truncated: false }),
        inspectActivity: async () => 'idle' as const,
        handBack: async () => 'returned' as const,
        dispose: () => {},
      },
      catalog: { commands: accepted, skills: accepted, execute: accepted },
      forge: {
        ensureBundle: async () => ({ status: 'ready' as const, changed: false }),
        call: async () => ({ ok: true as const }),
        async watch() {
          return {
            kind: 'frames',
            frames: (async function* () { yield { directory: '/x' }; await new Promise<void>(() => {}) })(),
          }
        },
      },
      worktreeUi: {
        call: async () => ({ ok: true as const }),
        async watch() {
          return {
            kind: 'frames',
            frames: (async function* () { yield { directory: '/x', checkout: { state: 'pending' }, worktree: {} }; await new Promise<void>(() => {}) })(),
          }
        },
      },
      hostInfo: () => ({}),
      listWorkspaces: () => ({ workspaces: [] }),
      listSessions: async () => ({ sessions: [], archivedSessionIds: [] }),
      listWorkspaceSessions: async () => ({ workspaceId: 'w1', path: '/srv/w1', title: 'w1', sessions: [] }),
      snapshotSession: async () => ({ events: [], cursor: 0 }),
      webUrl: () => 'http://127.0.0.1:0',
      modelCatalog: async () => ({ models: [] }),
      observeSubagent: () => ({ state: 'running' as const }),
      createWorkspace: async () => ({}),
      renameWorkspace: async () => ({ workspaceId: 'w1', title: 't' }),
      deleteWorkspace: async () => ({ deleted: true }),
      workspaceEnvironment: () => ({
        workspaceId: 'w1',
        title: 'w1',
        environment: { environmentId: 'e1', resources: [{ kind: 'dir', path: '/srv/w1' }], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      }),
      updateWorkspaceEnvironment: async (_workspaceId: string, request: { resources: { kind: 'dir'; path: string }[] }) => ({
        environment: { environmentId: 'e1', resources: request.resources, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      }),
      checkWorkspaceResources: async () => ({ unavailable: [] }),
      createSession: async () => ({ sessionId: 's1' }),
      selectModel: async () => ({ selected: { provider: 'p1', model: 'm1' } }),
      setApprovalPolicy: accepted,
      promptSession: accepted,
      cancelSession: async () => {},
      resumeQueueSession: accepted,
      forkSession: async () => ({ sessionId: 's-fork' }),
      startSubagent: async () => ({ childId: 'c1', name: 'agent-1' }),
      disposeSubagent: async () => {},
      promptSubagent: async () => ({ messageId: 'm1' }),
      interruptSubagent: async () => ({ accepted: true as const }),
      selectSubagentModel: async () => ({ selected: { provider: 'p1', model: 'm1' } }),
      putMessageFeedback: async () => ({ ok: true as const, value: {} }),
      deleteMessageFeedback: async () => ({ ok: true as const, value: { absent: true as const } }),
      recordSessionFeedback: async () => ({ ok: true as const, value: { recorded: true as const } }),
      goalOperation: async () => ({ kind: 'cleared' }),
      setTeamMode: async () => ({ enabled: true }),
      pendingState: async () => ({ queue: { 'next-turn': [], 'next-step': [] }, plan: { active: false } }),
      sessionProjections: async () => ({ kind: 'sequenced' as const, asOfSeq: 0, values: {} }),
      timelineEdit: async () => ({ ok: true as const, value: { action: 'priority' } }),
      sessionReferenceCandidates: async () => ({ candidates: [] }),
      // A recognition probe, not a behaviour one: any `accepted` receipt proves the
      // route dispatched. What makes `updateQueue` worth recognizing is that the
      // real one forwards to the Host's own controller, so a rename there must not
      // silently leave this route answering `accepted` on its own.
      updateQueue: accepted,
      archiveSession: accepted,
      unarchiveSession: accepted,
      renameSession: async () => ({ title: 't' }),
      setWorkingDirectory: accepted,
      readAttachment: async () => ({}),
      attachQuestionStream: () => () => {},
      questionRequests: () => [],
      onQuestionRequest: () => () => {},
      questionExpiries: () => [],
      onQuestionExpired: () => () => {},
      answerQuestion: accepted,
      attachApprovalStream: () => () => {},
      approvalRequests: () => [],
      onApprovalRequest: () => () => {},
      answerApproval: accepted,
      followLiveSession: () => ({ from: () => ({}), close() {} }),
      assertCanFollow: () => {},
      jobs: { list: () => [], follow: () => ({ from: () => ({}), close() {} }) },
    }
    return handler as unknown as RemoteAgentService
  }

  it('closes a failing session stream at the position it reached, not at 0', async () => {
    // The end frame's `cursor` is "next sequence number the client should
    // expect" — `docs/internals/protocol.md` says so, and the replay path already
    // reports it that way. The failure path used to hardcode `0`, which on a
    // Session at seq 900 tells a client implementing the documented contract to
    // replay the entire log. The two consumers today return on `type === 'end'`
    // without reading it, which is why the wrong value was invisible.
    const frames = [
      { type: 'ready' as const, cursor: 900, sessionId: 's1', hostId: 'local', live: true },
      { type: 'event' as const, cursor: 901, event: { seq: 900, type: 'turn/start', time: 1, data: {} } },
    ]
    const failing = createServer((req, res) => {
      void handleAgentRequest({ logger: { warn() {} } } as never, {
        ...probeService(),
        token: probeToken,
        assertCanFollow: () => {},
        async *followSession() {
          for (const frame of frames) yield frame
          throw new Error('the replay source died mid-stream')
        },
      } as unknown as RemoteAgentService, req, res)
    })
    await listenReachable(failing)
    const base = `http://127.0.0.1:${(failing.address() as AddressInfo).port}`
    try {
      const response = await fetch(`${base}${sessionEventsPath('s1')}`, {
        headers: { authorization: `Bearer ${probeToken}`, 'x-dsh-waypoint-protocol': '2' },
      })
      const text = await response.text()
      const endFrame = text.split('\n\n')
        .map(block => block.split('\n').find(line => line.startsWith('data: ')))
        .filter((line): line is string => line !== undefined)
        .map(line => JSON.parse(line.slice('data: '.length)) as { type?: string; cursor?: number; reason?: string })
        .find(frame => frame.type === 'end')
      assert.equal(endFrame?.reason, 'error', 'the failure closes the stream with reason "error"')
      assert.equal(endFrame?.cursor, 901, 'the end frame reports the last position the stream reached')
    } finally {
      await new Promise<void>(resolve => failing.close(() => resolve()))
    }
  })

  it('closes a failing stream without inventing a position, when it cannot state one', async () => {
    // `writeStreamEnd` refuses to fabricate a cursor, so its signature no longer
    // has a `number`-only third argument: the outer handler passes `null` because
    // it knows only where the stream was opened. This pins the frame shape a client
    // must handle — `cursor: null` means "re-read the snapshot", never "start at 0",
    // which on a Session at seq 900 would replay the whole log.
    const frames: string[] = []
    // Exercise the writer directly with the value the outer handler passes. The
    // response is a recorder, so this asserts the bytes rather than a behaviour
    // that would need a socket to fail at exactly the right moment.
    const recorded = {
      writableEnded: false,
      write(chunk: string) { frames.push(chunk); return true },
    } as unknown as Parameters<typeof writeStreamEnd>[0]
    writeStreamEnd(recorded, 'error', null)
    const payload = frames.join('')
    assert.match(payload, /"cursor":null/u, 'an unstateable position is null')
    assert.doesNotMatch(payload, /"cursor":0/u, 'zero would claim the stream reached the start')
  })

  it('probes one request per kind and never sees 405', async () => {
    const schedule = {
      catalog: async () => [],
      view: async () => ({ id: 's1', code: 'schedule_not_found' as const }),
      remoteList: async () => ({ items: [], shown: 0, total: 0, limit: 100, offset: 0 }),
      remoteHistory: async () => ({ id: 's1', code: 'schedule_not_found' as const }),
      remoteCreate: async () => ({ id: 's1' }),
      remoteEdit: async () => ({ id: 's1', deleted: true as const }),
      run: async () => ({ id: 's1', code: 'schedule_not_found' as const }),
      deleteInactive: async () => ({ deleted: 0 }),
      deliveryLimits: () => ({ newSessionIntervalSeconds: 1 }),
    }
    const server = createServer((req, res) => {
      void handleAgentRequest(
        { logger: { warn() {} }, get: (key: string) => key === 'schedule' ? schedule : undefined } as never,
        probeService(), req, res,
      )
    })
    await listenReachable(server)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      for (const [kind, probe] of Object.entries(ROUTE_PROBES)) {
        // The probe must reach the kind it names, or the case below proves
        // nothing about that kind.
        assert.equal(matchAgentRoute(new URL(probe.path, 'http://127.0.0.1').pathname)?.kind, kind,
          `${kind}: ${probe.path} is the path the matcher answers for it`)

        const response = await fetch(`${base}${probe.path}`, {
          method: probe.method,
          headers: {
            authorization: `Bearer ${probeToken}`,
            'x-dsh-waypoint-protocol': '2',
            'content-type': 'application/json',
            // Attribution: an unknown workspace id is a 404 answer, not a route
            // miss, which keeps a read probe from succeeding for the wrong reason.
            'x-dsh-waypoint-host': 'host-a',
          },
          ...probe.method === 'POST' ? { body: '{}' } : {},
          // A stream probe would otherwise hang on its own keepalive.
          signal: AbortSignal.timeout(2_000),
        })
        // Aborting a stream is itself the expected outcome for the seven frame
        // streams; only a 405 is a failure of the table under test.
        assert.equal(response.status === 405, false,
          `${kind} must be dispatched by its ${probe.method} handler, not refused as a wrong method `
            + `(status ${String(response.status)})`)
        await response.body?.cancel().catch(() => {})
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
