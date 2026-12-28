import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import {
  DISCOVERY_STATE_VERSION,
  EventCursor,
  PROTOCOL_VERSION,
  RemoteAgentClient,
  RemoteProtocolError,
  isAgentDiscoveryState,
  isWebUrlResult,
  isRemoteQuestionFrame,
  isSubagentObservation,
  negotiateProtocol,
  parseSseStream,
} from '../src/index.ts'
// Routes are imported from their module rather than the package index: this file
// also exercises `SESSION_ROUTE_SUFFIXES` and the matcher, which are
// implementation details the index does not publish.
import {
  AGENT_ROUTES,
  SESSION_ROUTE_SUFFIXES,
  matchAgentRoute,
  sessionArchivePath,
  sessionAssistantEventsPath,
  sessionCancelPath,
  sessionResumeQueuePath,
  sessionEventPagePath,
  sessionEventsPath,
  sessionForkPath,
  sessionGoalsPath,
  sessionProjectionsPath,
  sessionJobsPath,
  sessionModelPath,
  sessionPath,
  sessionPresetPath,
  sessionPromptPath,
  sessionRenamePath,
  sessionSubagentStartPath,
  sessionSubagentPath,
  sessionSubagentDisposePath,
  sessionFeedbackPath,
  sessionMessageFeedbackPath,
  sessionTeamPath,
  sessionPendingPath,
  sessionQueuePath,
  sessionUnarchivePath,
  sessionWorkingDirectoryPath,
  workspaceSessionsPath,
} from '../src/routes.ts'
import { httpStatusForCode, isRetryableCode } from '../src/errors.ts'
import { interfaceFields } from './interface-fields.ts'

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(payload)
}

function readAuth(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  return header?.startsWith('Bearer ') === true ? header.slice('Bearer '.length) : undefined
}

/** Collect one request body so a test can assert exactly what the client sent. */
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? undefined : JSON.parse(text)
}

describe('version negotiation', () => {
  it('accepts the current revision', () => {
    assert.deepEqual(negotiateProtocol(PROTOCOL_VERSION), { ok: true, version: PROTOCOL_VERSION })
  })

  it('rejects a missing, malformed, or unknown revision', () => {
    assert.equal(negotiateProtocol(undefined).ok, false)
    assert.equal(negotiateProtocol(Number.NaN).ok, false)
    assert.equal(negotiateProtocol(PROTOCOL_VERSION + 1).ok, false)
    const unsupported = negotiateProtocol(PROTOCOL_VERSION + 1)
    assert.equal(unsupported.ok, false)
    if (!unsupported.ok) {
      assert.equal(unsupported.reason, 'unsupported')
      assert.deepEqual(unsupported.supported, [PROTOCOL_VERSION])
    }
  })
})

describe('route table', () => {
  it('matches fixed routes', () => {
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.health), { kind: 'health' })
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.workspaces), { kind: 'workspaces' })
  })

  it('decodes session and workspace ids', () => {
    assert.deepEqual(matchAgentRoute(sessionPath('session-1')), { kind: 'session', sessionId: 'session-1' })
    assert.deepEqual(matchAgentRoute(sessionEventsPath('session-1', 3).split('?')[0] ?? ''), {
      kind: 'session-events',
      sessionId: 'session-1',
    })
    assert.deepEqual(matchAgentRoute(sessionAssistantEventsPath('session-1')), {
      kind: 'session-assistant-events',
      sessionId: 'session-1',
    })
    assert.deepEqual(matchAgentRoute(sessionArchivePath('session-1')), {
      kind: 'session-archive',
      sessionId: 'session-1',
    })
    assert.deepEqual(matchAgentRoute(workspaceSessionsPath('workspace/a')), {
      kind: 'workspace-sessions',
      workspaceId: 'workspace/a',
    })
    // A forwarded child's activation is addressed under the parent Session that
    // owns it, and its close is one segment deeper.
    assert.deepEqual(matchAgentRoute(sessionSubagentPath('session-1', 'child-1')), {
      kind: 'session-subagent',
      sessionId: 'session-1',
      childId: 'child-1',
    })
    assert.deepEqual(matchAgentRoute(sessionSubagentDisposePath('session-1', 'child-1')), {
      kind: 'session-subagent-dispose',
      sessionId: 'session-1',
      childId: 'child-1',
    })
    assert.equal(matchAgentRoute(`${sessionSubagentStartPath('session-1')}/child-1/other`), undefined)
  })

  it('rejects unknown paths and malformed escapes', () => {
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/nope'), undefined)
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/sessions/%E0%A4%A'), undefined)
  })

  it('every Session suffix has a builder the matcher maps back to its kind', () => {
    // The table is exhaustive by type; this loop proves each builder is wired to
    // the matcher for its own suffix. A builder and a matcher that name the same
    // route separately is how a route can build correctly and 404 when called.
    const builders: Record<keyof typeof SESSION_ROUTE_SUFFIXES, (id: string) => string> = {
      events: id => sessionEventsPath(id),
      'assistant-events': id => sessionAssistantEventsPath(id),
      model: id => sessionModelPath(id),
      approval: id => `${sessionPath(id)}/approval`,
      'event-page': id => sessionEventPagePath(id, 0, 1) as string,
      preset: id => sessionPresetPath(id),
      prompt: id => sessionPromptPath(id),
      cancel: id => sessionCancelPath(id),
      'resume-queue': id => sessionResumeQueuePath(id),
      fork: id => sessionForkPath(id),
      subagents: id => sessionSubagentStartPath(id),
      'message-feedback': id => sessionMessageFeedbackPath(id),
      feedback: id => sessionFeedbackPath(id),
      archive: id => sessionArchivePath(id),
      unarchive: id => sessionUnarchivePath(id),
      rename: id => sessionRenamePath(id),
      'working-directory': id => sessionWorkingDirectoryPath(id),
      goals: id => sessionGoalsPath(id),
      projections: id => sessionProjectionsPath(id),
      team: id => sessionTeamPath(id),
      jobs: id => sessionJobsPath(id),
      pending: id => sessionPendingPath(id),
      queue: id => sessionQueuePath(id),
    }
    for (const suffix of Object.keys(SESSION_ROUTE_SUFFIXES) as Array<keyof typeof SESSION_ROUTE_SUFFIXES>) {
      const path = builders[suffix]('s-1').split('?')[0] ?? ''
      assert.deepEqual(matchAgentRoute(path), { kind: SESSION_ROUTE_SUFFIXES[suffix], sessionId: 's-1' }, suffix)
    }
  })
})

/**
 * A subagent start fails for reasons a caller has to tell apart: a backend the
 * host never composed, a host that cannot start one at all, and the host's own
 * refusal. Each gets its own status so a proxy log and the panel agree.
 */
describe('subagent error taxonomy', () => {
  it('only accepts a web URL with one non-empty launch token', () => {
    assert.equal(isWebUrlResult({ path: '/?token=abc' }), true)
    for (const path of ['/', '/?token=', '/?token=a&token=b', '/docs?token=a', 'http://host/?token=a']) {
      assert.equal(isWebUrlResult({ path }), false, path)
    }
    assert.equal(httpStatusForCode('web/launch-url-unavailable'), 503)
    assert.equal(isRetryableCode('web/launch-url-unavailable'), false)
  })

  it('separates an unknown backend from an incapable host and a refusal', () => {
    assert.equal(httpStatusForCode('subagent/unknown-provider'), 404)
    assert.equal(httpStatusForCode('subagent/unsupported'), 501)
    assert.equal(httpStatusForCode('subagent/refused'), 409)
    assert.equal(isRetryableCode('subagent/unknown-provider'), false)
    assert.equal(isRetryableCode('subagent/refused'), false)
    // The activation is gone, not the backend: the caller must stop asking.
    assert.equal(httpStatusForCode('subagent/unknown-child'), 404)
  })
})

describe('subagent observation guard', () => {
  it('accepts the two states and rejects anything else', () => {
    assert.equal(isSubagentObservation({ state: 'running' }), true)
    assert.equal(isSubagentObservation({ state: 'settled', result: { output: [], stopReason: 'aborted' } }), true)
    assert.equal(isSubagentObservation({ state: 'settled', result: { output: [], stopReason: 'nope' } }), false)
    assert.equal(isSubagentObservation({ state: 'settled', result: { output: 'text', stopReason: 'error' } }), false)
    assert.equal(isSubagentObservation({ state: 'running', result: {} }), true, 'the running arm carries no result')
    assert.equal(isSubagentObservation({ state: 'failed', message: 'capture failed' }), true)
    assert.equal(isSubagentObservation({ state: 'failed' }), false)
    assert.equal(isSubagentObservation({}), false)
  })
})

describe('event cursor', () => {
  it('applies contiguous events and reports duplicates and gaps', () => {
    const cursor = new EventCursor(2)
    assert.equal(cursor.accept({ seq: 2 }), 'applied')
    assert.equal(cursor.next, 3)
    assert.equal(cursor.accept({ seq: 2 }), 'duplicate')
    assert.equal(cursor.accept({ seq: 5 }), 'gap')
    assert.equal(cursor.next, 3)
    cursor.reset(5)
    assert.equal(cursor.next, 5)
  })
})

describe('SSE parser', () => {
  it('dispatches events and ignores comments', async () => {
    const payload = ': hello\n\nevent: ready\ndata: {"a":1}\n\nid: 7\ndata: line1\ndata: line2\n\n'
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    })
    const messages = []
    for await (const message of parseSseStream(stream)) messages.push(message)
    assert.deepEqual(messages, [
      { event: 'ready', data: '{"a":1}', id: undefined },
      { event: 'message', data: 'line1\nline2', id: '7' },
    ])
  })

  it('reads a final field that arrives without a trailing newline', async () => {
    // The tail used to be parsed by its own three `startsWith` checks, so a field
    // rule could exist in the loop and not in the tail. Going through the same
    // consumer is what keeps `id:` and `event:` working at the end of a stream.
    const payload = 'event: ready\ndata: {"a":1}\nid: 9'
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    })
    const messages = []
    for await (const message of parseSseStream(stream)) messages.push(message)
    assert.deepEqual(messages, [{ event: 'ready', data: '{"a":1}', id: '9' }])
  })
})

describe('question frame guard', () => {
  const base = {
    type: 'request',
    request: { id: 'q-1', sessionId: 's1', questions: [{ id: 'a', question: 'Pick one' }] },
  }

  it('accepts a minimal request and the ready frame', () => {
    assert.equal(isRemoteQuestionFrame(base), true)
    assert.equal(isRemoteQuestionFrame({ type: 'ready' }), true)
  })

  it('rejects a request with no questions', () => {
    assert.equal(isRemoteQuestionFrame({ ...base, request: { id: 'q-1', sessionId: 's1', questions: [] } }), false)
  })

  it('rejects a malformed question item', () => {
    const bad = { ...base, request: { ...base.request, questions: [{ question: 'no id' }] } }
    assert.equal(isRemoteQuestionFrame(bad), false)
  })

  it('accepts an unknown intent tag instead of rejecting the frame', () => {
    // A newer Host may declare a presentation this client has never seen. DSH's
    // rule is that an unknown tag renders as the generic option list, so the
    // guard must not turn version skew into a dropped question.
    const withIntent = {
      ...base,
      request: { ...base.request, questions: [{ id: 'a', question: 'Pick one', intent: { kind: 'brand-new' } }] },
    }
    assert.equal(isRemoteQuestionFrame(withIntent), true)
  })
})

describe('RemoteAgentClient', () => {
  let server: Server
  let baseUrl: string
  let archivedPath: string | undefined
  let unarchivedPath: string | undefined
  let answeredQuestion: unknown
  let startedSubagentPath: string | undefined
  let startedSubagentBody: unknown
  /** Bodies captured from the three routes whose body is the request interface. */
  let promptSessionBody: unknown
  let forkSessionBody: unknown
  let observedSubagentPath: string | undefined
  let disposedSubagentPath: string | undefined
  /** What the fake observation route answers next; a case may make it settled. */
  let observation: unknown = { state: 'running' }
  const token = 'test-token'

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.headers[`x-dsh-waypoint-protocol`] === undefined) {
        json(res, 409, {
          ok: false,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          error: { code: 'protocol/version-mismatch', message: 'missing version', retryable: false },
        })
        return
      }
      if (readAuth(req) !== token) {
        json(res, 401, {
          ok: false,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          error: { code: 'auth/invalid', message: 'bad token', retryable: false },
        })
        return
      }
      if (url.pathname === AGENT_ROUTES.health) {
        json(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data: {
            hostId: 'host-a',
            hostname: 'remote',
            platform: 'linux',
            arch: 'arm64',
            dshVersion: '0.2.1-rc.2',
            agentVersion: '0.1.0',
            home: '/home/user',
            startedAt: new Date().toISOString(),
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['health', 'workspace.list'],
            workspaceCount: 1,
            modelRouteIds: [],
          },
        })
        return
      }
      if (url.pathname === AGENT_ROUTES.workspaces) {
        json(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data: {
            workspaces: [{
              workspaceId: 'w1',
              path: '/srv/project',
              title: 'project',
              sessionIds: ['s1'],
              archivedSessionCount: 0,
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            }],
          },
        })
        return
      }
      if (url.pathname === sessionArchivePath('s1')) {
        archivedPath = url.pathname
        json(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data: { accepted: true },
        })
        return
      }
      if (url.pathname === sessionUnarchivePath('s1')) {
        unarchivedPath = url.pathname
        json(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data: { accepted: true },
        })
        return
      }
      if (url.pathname === sessionPromptPath('s1')) {
        void readBody(req).then(body => {
          promptSessionBody = body
          json(res, 200, {
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            serverTime: new Date().toISOString(),
            data: { accepted: true },
          })
        })
        return
      }
      if (url.pathname === sessionForkPath('s1')) {
        void readBody(req).then(body => {
          forkSessionBody = body
          json(res, 200, {
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            serverTime: new Date().toISOString(),
            data: { sessionId: 'forked-1' },
          })
        })
        return
      }
      if (url.pathname === sessionSubagentStartPath('s1')) {
        startedSubagentPath = url.pathname
        void readBody(req).then(body => {
          startedSubagentBody = body
          json(res, 200, {
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            serverTime: new Date().toISOString(),
            data: { childId: 'child-remote-1', name: 'agent-1' },
          })
        })
        return
      }
      if (url.pathname === sessionSubagentPath('s1', 'child-remote-1')) {
        observedSubagentPath = url.pathname
        json(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data: observation,
        })
        return
      }
      if (url.pathname === sessionSubagentDisposePath('s1', 'child-remote-1')) {
        disposedSubagentPath = url.pathname
        json(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data: { accepted: true },
        })
        return
      }
      if (url.pathname === sessionEventsPath('s1').split('?')[0]) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': hi\n\n')
        res.write(`event: ready\ndata: ${JSON.stringify({ type: 'ready', hostId: 'host-a', sessionId: 's1', cursor: 0, live: true })}\n\n`)
        res.write(`event: event\ndata: ${JSON.stringify({ type: 'event', cursor: 1, event: { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } } })}\n\n`)
        res.end()
        return
      }
      if (url.pathname === AGENT_ROUTES.approvalEvents) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: ready\ndata: ${JSON.stringify({ type: 'ready' })}\n\n`)
        // The agent pings this stream every 15 s; the ping carries no approval frame.
        res.write('event: heartbeat\ndata: {}\n\n')
        res.write(`event: request\ndata: ${JSON.stringify({
          type: 'request',
          request: { id: 'approval-1', sessionId: 's1', toolName: 'bash' },
        })}\n\n`)
        res.end()
        return
      }
      if (url.pathname === AGENT_ROUTES.questionEvents) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: ready\ndata: ${JSON.stringify({ type: 'ready' })}\n\n`)
        // Same transport-level keepalive the approval stream uses.
        res.write('event: heartbeat\ndata: {}\n\n')
        res.write(`event: request\ndata: ${JSON.stringify({
          type: 'request',
          request: {
            id: 'question-1',
            sessionId: 's1',
            callId: 'call-1',
            questions: [{ id: 'q1', question: 'Which mode?', options: [{ label: 'fast' }, { label: 'safe' }] }],
          },
        })}\n\n`)
        // The real agent closes its replay with this frame, so the client test
        // below sees the wire shape it will actually be handed.
        res.write(`event: snapshot\ndata: ${JSON.stringify({ type: 'snapshot', pending: ['question-1'] })}\n\n`)
        res.end()
        return
      }
      if (url.pathname === AGENT_ROUTES.questionAnswer) {
        void readBody(req).then(body => {
          answeredQuestion = body
          json(res, 200, {
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            serverTime: new Date().toISOString(),
            data: { accepted: true },
          })
        })
        return
      }
      json(res, 404, {
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        serverTime: new Date().toISOString(),
        error: { code: 'route/not-found', message: 'not found', retryable: false },
      })
    })
    baseUrl = await listen(server)
  })

  after(async () => {
    await close(server)
  })

  it('fetches health and workspaces', async () => {
    const client = new RemoteAgentClient({ baseUrl, token, hostId: 'host-a' })
    const health = await client.health()
    assert.equal(health.hostId, 'host-a')
    assert.equal(health.workspaceCount, 1)
    const workspaces = await client.listWorkspaces()
    assert.equal(workspaces[0]?.workspaceId, 'w1')
  })

  it('archives a remote session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.archiveSession('s1')
    assert.equal(archivedPath, sessionArchivePath('s1'))
  })

  it('unarchives a remote session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.unarchiveSession('s1')
    assert.equal(unarchivedPath, sessionUnarchivePath('s1'))
  })

  it('starts a subagent through the agent route and drops the absent options', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const started = await client.startSubagent('s1', {
      provider: 'fork',
      label: 'Handoff document',
      prompt: [{ type: 'text', text: 'write the handoff document' }],
      delivery: 'caller',
      maxDepth: 1,
    })
    assert.equal(startedSubagentPath, sessionSubagentStartPath('s1'))
    // Only the fields the caller set cross the wire: an explicit `undefined`
    // would read as "the host should decide" in the body it parses.
    assert.deepEqual(startedSubagentBody, {
      provider: 'fork',
      label: 'Handoff document',
      prompt: [{ type: 'text', text: 'write the handoff document' }],
      delivery: 'caller',
      maxDepth: 1,
    })
    assert.deepEqual(started, { childId: 'child-remote-1', name: 'agent-1' })
  })

  /**
   * Send requests whose body IS the interface, and read back what crossed.
   *
   * The keys are compared against the interface as `tsc` reads it, not against
   * a list written here: a list would be a third copy of the same fields and
   * would agree with a hand-copied body while both disagreed with `types.ts`.
   *
   * Every call's body is merged into one key union, because some interfaces
   * describe calls that cannot all set every field at once — a prompt's
   * `continuation` and its `text` are opposite shapes. A field may be `undefined`
   * (the caller did not set it) and is then absent from the wire, which is the
   * value `JSON.stringify` gives it; what is checked is that each declared field
   * reaches the host in *some* call.
   *
   * @param interfaceName - the interface in `types.ts` the body must carry.
   * @param calls - one sender per body shape the interface allows.
   * @param captured - what the fake host received for the most recent call.
   */
  const forwardsEveryField = async (
    interfaceName: string,
    calls: ReadonlyArray<(client: RemoteAgentClient) => Promise<unknown>>,
    captured: () => unknown,
  ): Promise<void> => {
    const client = new RemoteAgentClient({ baseUrl, token })
    /** @type {Set<string>} */
    const reached = new Set<string>()
    for (const call of calls) {
      await call(client)
      const body = captured()
      assert.ok(typeof body === 'object' && body !== null, `${interfaceName} reached the host as an object`)
      for (const key of Object.keys(body as Record<string, unknown>)) reached.add(key)
    }
    assert.deepEqual(
      [...reached].sort(),
      interfaceFields(interfaceName).sort(),
      `every field of ${interfaceName} must cross the wire`,
    )
  }

  it('forwards every field of PromptSessionRequest', async () => {
    // Two calls, because a continuation carries no text and a plain prompt
    // carries no continuation — the interface describes both shapes, and a
    // whitelist would lose one of them entirely.
    await forwardsEveryField('PromptSessionRequest', [
      client => client.promptSession('s1', {
        text: 'hello',
        mode: 'steer',
        content: [{ type: 'text', text: 'hello' }],
        requestId: 'caller-minted-id',
      }),
      client => client.promptSession('s1', { continuation: true }),
    ], () => promptSessionBody)
    // The value the wire needs, and the reason the body is not a bare spread:
    // `undefined` is not JSON, so an absent text becomes `''` for the host's own
    // non-empty check to judge. A caller that mints no id sends none either, and
    // the host then mints its own — the shape a plain route caller has always
    // used.
    assert.deepEqual(promptSessionBody, { continuation: true, text: '' })
  })

  it('carries a caller-minted prompt identity to the host that writes the message', async () => {
    // The one field whose loss is invisible at this layer and fatal at the
    // client's: the host records whatever id it is given as the durable message's
    // `source.rpcId`, and a client settles its pending echo — and retires the
    // uploads it bound — only when it sees its own id come back. A hand-copied
    // body that dropped this would compile, pass every other case here, and leave
    // a second bubble on screen forever.
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.promptSession('s1', { text: 'hello', requestId: 'the-caller-id' })
    assert.deepEqual(promptSessionBody, { text: 'hello', requestId: 'the-caller-id' })
  })

  it('forwards every field of ForkSessionRequest', async () => {
    await forwardsEveryField('ForkSessionRequest', [
      client => client.forkSession('s1', { atSeq: 7, allowMigration: false }),
    ], () => forkSessionBody)
    assert.deepEqual(forkSessionBody, { atSeq: 7, allowMigration: false })
  })

  it('forwards every field of StartSubagentRequest', async () => {
    await forwardsEveryField('StartSubagentRequest', [
      client => client.startSubagent('s1', {
        provider: 'fork',
        label: 'Handoff document',
        prompt: [{ type: 'text', text: 'write the handoff document' }],
        delivery: 'caller',
        name: 'handoff',
        cwd: '/srv/project',
        agentPreset: 'reviewer',
        maxDepth: 2,
        outputSchema: { type: 'object' },
      }),
    ], () => startedSubagentBody)
  })

  it('observes a forwarded child and closes its activation', async () => {    const client = new RemoteAgentClient({ baseUrl, token })
    observation = { state: 'running' }
    assert.deepEqual(await client.observeSubagent('s1', 'child-remote-1'), { state: 'running' })
    assert.equal(observedSubagentPath, sessionSubagentPath('s1', 'child-remote-1'))

    observation = { state: 'settled', result: { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' } }
    assert.deepEqual(await client.observeSubagent('s1', 'child-remote-1'), {
      state: 'settled',
      result: { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' },
    })

    await client.disposeSubagent('s1', 'child-remote-1')
    assert.equal(disposedSubagentPath, sessionSubagentDisposePath('s1', 'child-remote-1'))
    observation = { state: 'running' }
  })

  it('rejects a settled observation whose stop reason this release cannot read', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    observation = { state: 'settled', result: { output: [], stopReason: 'teleported' } }
    await assert.rejects(client.observeSubagent('s1', 'child-remote-1'), (error: unknown) => {
      // A reason outside the union is not guessed at: `error` and `completed` are
      // not interchangeable, and a caller that mistook one for the other would
      // report a failed delegation as a successful one. The client treats the
      // unusable answer as a malformed response, which is what it is.
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      return true
    })
    observation = { state: 'running' }
  })

  it('routes an unarchive path distinctly from an archive path', () => {
    assert.deepEqual(matchAgentRoute(sessionUnarchivePath('s1')), { kind: 'session-unarchive', sessionId: 's1' })
    assert.deepEqual(matchAgentRoute(sessionArchivePath('s1')), { kind: 'session-archive', sessionId: 's1' })
  })

  it('surfaces stable auth errors', async () => {
    const client = new RemoteAgentClient({ baseUrl, token: 'wrong' })
    await assert.rejects(client.health(), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'auth/invalid')
      assert.equal(error.httpStatus, 401)
      return true
    })
  })

  it('streams session frames with cursors', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const controller = new AbortController()
    const frames = []
    for await (const frame of client.followSession('s1', 0, controller.signal)) frames.push(frame)
    assert.equal(frames.length, 2)
    assert.equal(frames[0]?.type, 'ready')
    assert.equal(frames[1]?.type, 'event')
  })

  it('skips approval-stream heartbeats instead of failing the stream', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const frames = []
    for await (const frame of client.followApprovals(new AbortController().signal)) frames.push(frame)
    assert.deepEqual(frames.map(frame => frame.type), ['ready', 'request'])
  })

  it('skips question-stream heartbeats instead of failing the stream', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const frames = []
    for await (const frame of client.followQuestions(new AbortController().signal)) frames.push(frame)
    assert.deepEqual(frames.map(frame => frame.type), ['ready', 'request', 'snapshot'])
    const request = frames[1]
    assert.ok(request?.type === 'request')
    // `callId` must survive the wire: the local card is keyed by it.
    assert.equal(request.request.callId, 'call-1')
    assert.equal(request.request.questions[0]?.id, 'q1')
    // The snapshot is the last frame of a replay and names what the sender holds.
    const snapshot = frames[2]
    assert.ok(snapshot?.type === 'snapshot')
    assert.deepEqual(snapshot.pending, ['question-1'])
  })

  it('posts a question outcome to the question route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.answerQuestion('question-1', { kind: 'delegated' })
    assert.deepEqual(answeredQuestion, { id: 'question-1', outcome: { kind: 'delegated' } })
  })

  it('routes question paths distinctly from approval paths', () => {
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.questionEvents), { kind: 'question-events' })
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.questionAnswer), { kind: 'question-answer' })
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.approvalEvents), { kind: 'approval-events' })
  })
})

describe('question expiry frame', () => {
  // A closed window must reach the card that is still showing it. Without this
  // frame the local wait never ends and the user submits into a rejection.
  it('accepts an expired frame carrying an id and a reason', () => {
    assert.equal(isRemoteQuestionFrame({ type: 'expired', id: 'q-1', reason: 'window closed' }), true)
  })

  it('rejects an expired frame without an id', () => {
    assert.equal(isRemoteQuestionFrame({ type: 'expired', reason: 'window closed' }), false)
  })

  it('rejects an expired frame with a non-string reason', () => {
    assert.equal(isRemoteQuestionFrame({ type: 'expired', id: 'q-1', reason: 7 }), false)
  })
})

describe('question snapshot frame', () => {
  // The frame exists for the state neither a request nor an expiry can express: a
  // card left over from a previous stream whose question the remote no longer has
  // at all (a restart clears both the pending table and the tombstones).
  it('accepts a list of pending ids, including an empty one', () => {
    assert.equal(isRemoteQuestionFrame({ type: 'snapshot', pending: ['q-1', 'q-2'] }), true)
    // Empty is the case the frame exists for, so it must be valid.
    assert.equal(isRemoteQuestionFrame({ type: 'snapshot', pending: [] }), true)
  })

  it('rejects a frame with no list', () => {
    // Absent would be ambiguous between "nothing is outstanding" and "I cannot
    // tell you", and those two mean opposite things to the receiver.
    assert.equal(isRemoteQuestionFrame({ type: 'snapshot' }), false)
  })

  it('rejects a list that is not made of ids', () => {
    assert.equal(isRemoteQuestionFrame({ type: 'snapshot', pending: 'q-1' }), false)
    assert.equal(isRemoteQuestionFrame({ type: 'snapshot', pending: [1] }), false)
  })
})

describe('discovery state v2', () => {
  const state = {
    version: DISCOVERY_STATE_VERSION,
    token: 'a'.repeat(64),
    port: 41_234,
    pid: 4_242,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    agentVersion: '2.2.3',
    dshVersion: '0.3.0-rc.2',
    url: 'http://127.0.0.1:41234',
  }

  it('accepts a bound version-2 record', () => {
    assert.equal(DISCOVERY_STATE_VERSION, 2)
    assert.equal(isAgentDiscoveryState(state), true)
  })

  it('rejects the removed stopped/null-port shapes and older versions', () => {
    assert.equal(isAgentDiscoveryState({ ...state, port: null }), false)
    assert.equal(isAgentDiscoveryState({ ...state, version: 1 }), false)
    assert.equal(isAgentDiscoveryState({ ...state, url: null }), false)
  })
})
