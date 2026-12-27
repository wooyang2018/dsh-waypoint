/**
 * End-to-end check: a Session's forwarded subagent, over one real SSH host.
 *
 * The unit tests stub one side of every boundary, and this feature's failure mode
 * lives exactly there: a child that exists nowhere, or one that exists here with
 * the wrong directory. This run composes the real pieces:
 *
 *   `RemoteHostsService.startRemoteSubagent`     (the call `forwardSubagentStart` makes)
 *     → `RemoteAgentClient.startSubagent`        (real wire, over SSH)
 *     → `POST /sessions/:id/subagents`           (real agent route)
 *     → `RemoteAgentService.startSubagent`       (real service)
 *     → `ctx.subagents.startActivation`          (the host's own subagent runtime)
 *     → the child is listed by `GET /sessions`   (what mirroring the child reads)
 *
 * and then the handle that start created:
 *
 *   `observeSubagent`                            (GET …/subagents/:childId)
 *   `disposeSubagent`                            (POST …/subagents/:childId/dispose)
 *
 * Three questions only a real host can answer, and all are asked below: whether the
 * installed agent advertises `subagent.start` and `subagent.control`, whether that
 * host's profile composes the backend a caller names — `fork` in particular — and
 * whether closing a **finished** child is the legal release `dispose()` promises,
 * which is exactly what a Session cancel was not.
 *
 * No model call is required for the plumbing: a `spawn` child is created before its
 * first step runs, and `fork`-without-a-completed-turn tells "backend missing" apart
 * from "backend refused" (the first is `subagent/unknown-provider`, the second is
 * anything else). The cases that need a completed parent turn — a real `fork` child
 * and closing a *running* one — default to a loopback scripted model reached through
 * the plugin's reverse credential proxy: no provider credential is read or copied.
 * `SUBAGENT_START_E2E_MODEL=1` plus `DEEPSEEK_API_KEY` remains the optional
 * provider-backed smoke; neither branch touches the account's primary profile.
 *
 * Isolated on purpose: the host is added and removed inside one process, and the
 * remote side — a throwaway global npm prefix, a throwaway DSH home, a `nohup`
 * `dsh web` — lives under `/tmp/waypoint-e2e` and is deleted at the end.
 *
 * Usage:
 *   node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
 *   SUBAGENT_START_E2E_MODEL=1 DEEPSEEK_API_KEY=… node --import tsx … <ssh-target>
 *   node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { resolveConfig } from '../src/config.ts'
import { RemoteHostsService } from '../src/service.ts'
import { findAgentTarball } from '../src/remote/provisioner.ts'

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: subagent-start.e2e.ts <ssh-target>')
  process.exit(2)
}
/** Non-optional spelling, so the helpers need no repeated guard. */
const sshTarget: string = target

/** Throwaway workspace path the run creates on the host. */
const WORKSPACE = '/tmp/waypoint-e2e'

const cleanup: (() => Promise<void> | void)[] = []
let failures = 0

function check(name: string, condition: boolean, detail?: string | null): void {
  if (condition) {
    process.stdout.write(`  PASS  ${name}\n`)
    return
  }
  failures += 1
  process.stdout.write(`  FAIL  ${name}${detail === undefined || detail === null || detail === '' ? '' : ` — ${detail}`}\n`)
}

/**
 * Run one bash script on the remote host, delivered on stdin.
 *
 * Piping into `bash -s` keeps the body a single argument-free stream; a
 * multi-line script passed as an ssh argument is re-parsed by the login shell.
 * @param script - POSIX shell body.
 * @returns the remote stdout.
 */
async function remoteBash(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', sshTarget, 'bash -s'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('remote script timed out')) }, 90_000)
    timer.unref()
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`remote script exited ${String(code)}: ${stderr.trim() || stdout.trim()}`))
    })
    child.stdin.end(script.replace(/\r\n/gu, '\n'))
  })
}

/** The remote code a refused call carries, when the hosts service wrapped one. */
function remoteCodeOf(error: unknown): unknown {
  return (error as { details?: { remoteCode?: unknown } } | undefined)?.details?.remoteCode
}

/**
 * Poll one remote Session's snapshot until it has a `turn/end`.
 *
 * The prompt is accepted before the step runs, so "accepted" and "a completed turn
 * exists" are different claims — and only the second makes a `fork` child legal.
 * @param client - agent client for the host.
 * @param sessionId - remote Session the prompt was sent to.
 * @param timeoutMs - how long the model may take.
 * @returns the inclusive seq of the last `turn/end`, or undefined on timeout.
 */
async function awaitTurnEnd(
  client: ReturnType<RemoteHostsService['agentFor']>,
  sessionId: string,
  timeoutMs = 180_000,
): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = await client.snapshotSession(sessionId)
    const ends = snapshot.events
      .filter(event => event.type === 'turn/end')
      .map(event => event.seq)
    if (ends.length > 0) return Math.max(...ends)
    await new Promise(resolve => setTimeout(resolve, 1_500))
  }
  return undefined
}

/**
 * Poll one forwarded child's activation until the host reports it settled.
 *
 * The observation answers immediately — the host reads the promise it attached to
 * at creation — so waiting is this caller's job, exactly as DSH's own `result`
 * makes it the caller's job.
 * @param service - hosts service connected to the host.
 * @param hostId - the host under test.
 * @param parentSessionId - Session that owns the activation.
 * @param childId - the child the start answered with.
 * @param timeoutMs - how long the child may take.
 * @returns the last observation, or `timeout` when none settled in time.
 */
async function awaitSettled(
  service: RemoteHostsService,
  hostId: string,
  parentSessionId: string,
  childId: string,
  timeoutMs = 20_000,
): Promise<{ state: string; result?: { stopReason?: unknown }; message?: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const observation = await service.observeRemoteSubagent(hostId, parentSessionId, childId)
    if (observation.state !== 'running') return observation
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return { state: 'timeout' }
}

const START = {
  label: 'Handoff document',
  prompt: [{ type: 'text' as const, text: 'Say ok.' }],
  delivery: 'caller' as const,
}

async function main(): Promise<void> {
  const paidRequested = process.env.SUBAGENT_START_E2E_MODEL === '1'
  if (paidRequested && (process.env.DEEPSEEK_API_KEY ?? '') === '') {
    process.stdout.write('subagent-start e2e: provider-backed smoke needs DEEPSEEK_API_KEY; nothing was started.\n')
    process.exit(2)
  }
  const scripted = paidRequested
    ? undefined
    : await (await import('../../../scripts/acceptance/local-scripted-model.mjs' as string) as {
        startLocalScriptedModel(): Promise<NonNullable<Parameters<typeof run>[0]>>
      }).startLocalScriptedModel()
  try {
    await run(scripted)
  } finally {
    await scripted?.close().catch(() => {})
  }
}

async function run(scripted: {
  readonly port: number
  arm(config: Record<string, unknown>): void
  requests(): Record<string, unknown>
  release(): Promise<number>
  abort(model?: string): number
  close(): Promise<void>
} | undefined): Promise<void> {
  const wantsModel = scripted !== undefined || process.env.SUBAGENT_START_E2E_MODEL === '1'

  const stateDir = await mkdtemp(join(tmpdir(), 'dshwp-subagent-e2e-'))
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }))

  const config = resolveConfig({
    stateDir,
    autoProvision: true,
    reconnect: false,
    connectTimeoutMs: 20_000,
    // The documented isolated variant: a throwaway global npm prefix and DSH home
    // under /tmp, started with nohup. A host the desktop app manages must not be
    // touched — the app re-pushes its own agent on every connection.
    remoteGlobalPrefix: `${WORKSPACE}/global`,
    ...scripted === undefined ? {} : {
      mirrorLocalProviders: false,
      credentialProxyUpstream: `http://127.0.0.1:${scripted.port}`,
      credentialProxyRemotePort: 47829 + (process.pid % 200),
    },
    remoteDshHome: `${WORKSPACE}/dsh-home`,
    remoteStart: 'nohup',
  })
  const service = new RemoteHostsService(
    { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never,
    config,
    {
      localDshVersion: '0.3.0-rc.5',
      // The scripted branch passes a non-secret placeholder to the reverse proxy;
      // paid smoke resolves its own credential in memory.
      ...wantsModel ? {
        resolveModelKey: async () => scripted === undefined ? process.env.DEEPSEEK_API_KEY : 'wp-e2e-scripted-placeholder',
      } : {},
    },
  )
  cleanup.push(() => service.dispose())

  await remoteBash(`set -e\nmkdir -p ${WORKSPACE}\necho ready`)
  check('the throwaway workspace exists on the host', true)

  await service.start()
  const added = await service.add({
    sshTarget,
    label: 'e2e-subagent-start',
    autoConnect: false,
    // Only the model-gated case uses the local proxy and has a key to forward.
    modelSource: wantsModel ? 'proxy' : 'direct',
  })
  cleanup.push(async () => { await service.remove(added.id).catch(() => {}) })

  const connected = await service.connect(added.id)
  check('the host connects before provisioning', connected.phase === 'connected', connected.error)

  cleanup.push(() => process.env.KEEP_REMOTE === '1'
    ? undefined
    : remoteBash(`rm -rf ${WORKSPACE}/global ${WORKSPACE}/dsh-home 2>/dev/null || true`).then(() => {}))
  const expectedVersion = /dsh-waypoint-agent-(.+)\.tgz$/u.exec(findAgentTarball())?.[1]
  // A `nohup` start can race the health check: the agent writes its state file and
  // the first tunnel request may arrive before the listener settles.
  const provisioned = await service.provision(added.id).catch(async (error: unknown) => {
    process.stdout.write(`  probe: provisioning failed on the first attempt (${String(error)}); retrying connect\n`)
    await new Promise(resolve => setTimeout(resolve, 3_000))
    return await service.connect(added.id)
  })
  check('the host reconnects after provisioning', provisioned.phase === 'connected', provisioned.error)
  cleanup.push(async () => {
    if (process.env.KEEP_REMOTE === '1') return
    try {
      const state = JSON.parse(await remoteBash(`cat ${config.remoteStateFile} 2>/dev/null || true`)) as { pid?: unknown }
      if (typeof state.pid === 'number') await remoteBash(`kill ${String(state.pid)} 2>/dev/null || true`)
    } catch {
      // The isolated instance never started, or is already gone.
    }
  })

  const client = service.agentFor(added.id)
  const health = await client.health()
  check(
    'the host runs the agent built here',
    health.agentVersion === expectedVersion,
    `host=${health.agentVersion} local=${String(expectedVersion)}`,
  )
  // Advertised only when this host's own `subagents` service can start a child;
  // the mirror checks it before it forwards anything.
  check('the host advertises subagent.start', health.capabilities.includes('subagent.start'))
  // The other half of the handle: without it a caller can create a child and can
  // neither observe what it said nor close it.
  check('the host advertises subagent.control', health.capabilities.includes('subagent.control'))
  check('the host advertises subagent.receipt-lifecycle', health.capabilities.includes('subagent.receipt-lifecycle'))

  const workspaces = await client.listWorkspaces()
  const workspace = workspaces.find(entry => entry.path === WORKSPACE)
    ?? await client.createWorkspace({ path: WORKSPACE, title: 'waypoint e2e' })
  check('a test workspace exists under /tmp', workspace.path === WORKSPACE, workspace.path)

  const created = await client.createSession({ workspaceId: workspace.workspaceId })
  const parent = created.sessionId
  cleanup.push(async () => { await client.archiveSession(parent).catch(() => {}) })
  check('a remote Session exists to become the child everywhere', parent !== '', parent)

  // 1. The backend this host certainly has: `spawn` needs no completed turn, so the
  //    child exists before its first step runs. No model key is needed to prove it.
  const spawned = await service.startRemoteSubagent(added.id, parent, { ...START, provider: 'spawn' })
  cleanup.push(async () => { await service.disposeRemoteSubagent(added.id, parent, spawned.childId).catch(() => {}) })
  check('the host starts a spawn child and answers its id', spawned.childId !== '' && spawned.childId !== parent, spawned.childId)

  // 2. The catalog the mirror reads has to list that child as a subagent of the
  //    parent, or `ensureRemoteSession` answers undefined and the local mirror is
  //    never built — the failure this check exists for.
  const listed = await service.sessions(added.id, undefined, true)
  const summary = listed.sessions.find(session => session.sessionId === spawned.childId)
  check('the child is listed by the catalog the mirror reads', summary !== undefined, listed.sessions.length.toString())
  check('the child reports itself as a subagent of the parent', summary?.origin === 'subagent', String(summary?.origin))
  check('the child names the parent Session', summary?.parentSession === parent, String(summary?.parentSession))

  // 2b. Forwarded child control and feedback on the same real wire. The routes
  //     carry the browser's complete request; the host's own services validate
  //     it and answer with their own result unions.
  const capabilities = health.capabilities
  check('the host advertises subagent.prompt', capabilities.includes('subagent.prompt'))
  check('the host advertises subagent.interrupt', capabilities.includes('subagent.interrupt'))
  check('the host advertises session.message-feedback', capabilities.includes('session.message-feedback'))
  check('the host advertises session.feedback', capabilities.includes('session.feedback'))

  const forwardedPrompt = await service.promptRemoteSubagent(added.id, parent, spawned.childId, {
    requestId: 'e2e-child-prompt-1',
    delivery: 'queue',
    content: [{ type: 'text', text: 'Continue, child.' }],
    clientTimeZone: 'UTC',
  })
  check('a forwarded child prompt answers the host inbox message id', typeof forwardedPrompt.messageId === 'string' && forwardedPrompt.messageId !== '', JSON.stringify(forwardedPrompt))
  const acceptedPrompt = await service.interruptRemoteSubagent(added.id, parent, spawned.childId)
  check('a forwarded child interrupt answers accepted', acceptedPrompt.accepted === true, JSON.stringify(acceptedPrompt))
  const wrongParent = await service
    .promptRemoteSubagent(added.id, parent, 'session-never-started', {
      requestId: 'e2e-child-prompt-missing',
      delivery: 'queue',
      content: [{ type: 'text', text: 'Nowhere.' }],
    })
    .then(() => 'accepted', (error: unknown) => String(remoteCodeOf(error) ?? error))
  check('a prompt addressed to a child that does not exist is refused from the host', wrongParent !== 'accepted', wrongParent)

  const recorded = await service.recordSessionFeedback(added.id, parent, { text: 'e2e session feedback', category: 'task-result' })
  check('session feedback is recorded on the host Session log', recorded.ok === true && recorded.value.recorded === true, JSON.stringify(recorded))
  const afterFeedback = await client.snapshotSession(parent, { limit: 500 })
  const feedbackTypes = afterFeedback.events.map(event => event.type)
  check('the remote log carries the recorded feedback event', feedbackTypes.includes('feedback/record'), feedbackTypes.join(', '))
  const absentMessage = await service.putMessageFeedback(added.id, parent, {
    messageId: 'e2e-message-never-written',
    rating: 'positive',
    ifVersion: null,
  })
  check('message feedback for a missing message answers the host business failure', absentMessage.ok === false && absentMessage.error.code === 'target-not-found', JSON.stringify(absentMessage))

  // 3. A backend this profile never composed is named, not floored into a generic
  //    failure: the caller's next move differs (compose the backend) from every
  //    other refusal.
  const unknown = await service.startRemoteSubagent(added.id, parent, { ...START, provider: 'no-such-backend' })
    .then(() => undefined, (error: unknown) => error)
  check('an unknown backend is refused by name', remoteCodeOf(unknown) === 'subagent/unknown-provider', String(remoteCodeOf(unknown) ?? unknown))

  // 4. And the question this run exists for: does the *guest* profile compose
  //    `fork`? A turn-less parent cannot produce a fork child, but the answer tells
  //    the two states apart — a missing backend answers `unknown-provider`, a
  //    present one refuses for its own reason.
  const forkOnColdParent = await service
    .startRemoteSubagent(added.id, parent, { ...START, provider: 'fork' })
    .then(() => 'started', (error: unknown) => String(remoteCodeOf(error) ?? error))
  check(
    'this host composes the fork backend',
    forkOnColdParent !== 'subagent/unknown-provider',
    `fork answered ${forkOnColdParent}`,
  )
  process.stdout.write(`  note  fork on a turn-less parent answered: ${forkOnColdParent}\n`)

  // 5. The handle the start created is observable and closable, which is the whole
  //    point of keeping it host-side. A child that already finished is exactly where
  //    a Session cancel used to be refused as "no active turn", so closing it here
  //    is the regression this run pins.
  const opened = await service.observeRemoteSubagent(added.id, parent, spawned.childId)
  check(
    'the host reports the activation it created',
    opened.state === 'running' || opened.state === 'settled',
    opened.state,
  )
  const closed = await service.disposeRemoteSubagent(added.id, parent, spawned.childId)
    .then(() => 'closed', (error: unknown) => String(remoteCodeOf(error) ?? error))
  check('closing the activation succeeds, finished child or not', closed === 'closed', closed)
  const settled = await awaitSettled(service, added.id, parent, spawned.childId)
  check('the activation settles after being closed', settled.state === 'settled', JSON.stringify(settled))
  check(
    'the result carries the host\u2019s own stop reason',
    settled.state === 'settled' && typeof settled.result?.stopReason === 'string',
    JSON.stringify(settled),
  )
  process.stdout.write(`  note  the spawn child settled as ${JSON.stringify(settled)}\n`)

  // An activation this host never created is `unknown-child`, not a retryable
  // fault: there is nothing to observe and nothing to close.
  const missing = await service.observeRemoteSubagent(added.id, parent, 'session-never-started')
    .then(() => 'answered', (error: unknown) => String(remoteCodeOf(error) ?? error))
  check('an activation this host never created is unknown-child', missing === 'subagent/unknown-child', missing)
  const disposedMissing = await service.disposeRemoteSubagent(added.id, parent, 'session-never-started')
    .then(() => 'closed', (error: unknown) => String(remoteCodeOf(error) ?? error))
  check('closing one is unknown-child too', disposedMissing === 'subagent/unknown-child', disposedMissing)

  if (!wantsModel) {
    process.stdout.write(
      '  skip  the real fork child needs a completed parent turn:\n'
        + '        SUBAGENT_START_E2E_MODEL=1 DEEPSEEK_API_KEY=… reruns with it\n',
    )
    return
  }

  // 6. A real fork child: the handoff path itself. Two model calls: one to complete
  //    the parent's turn (the fork seed), one for the child's own step.
  scripted?.arm({ anchor: '', title: 'WP E2E Scripted', reply: 'WP-PARENT-SCRIPTED-DONE', toolCalls: [] })
  const accepted = await service.promptSession(added.id, parent, 'Reply with the single word: ok')
  check('the host accepted the prompt that opens the parent turn', accepted.accepted === true)
  const endSeq = await awaitTurnEnd(client, parent)
  check('the parent has a completed turn to seed from', endSeq !== undefined, String(endSeq))
  if (endSeq === undefined) return

  if (scripted !== undefined) {
    // Hold the child's first model turn open, so "running" and disposing a live
    // activation are facts the host reports before it ever replies.
    scripted.arm({ anchor: '', title: 'WP E2E Scripted', reply: 'WP-CHILD-SCRIPTED-DONE', toolCalls: [], hold: true })
  }
  const forked = await service.startRemoteSubagent(added.id, parent, { ...START, provider: 'fork' })
  cleanup.push(async () => { await service.disposeRemoteSubagent(added.id, parent, forked.childId).catch(() => {}) })
  check('the host starts a fork child under the completed turn', forked.childId !== '', forked.childId)

  // A child with a prompt to run is a *live* activation: closing it has to stop the
  // run, and the host's own result has to say so.
  const running = await service.observeRemoteSubagent(added.id, parent, forked.childId)
  check('a running fork child reports running', running.state === 'running', running.state)
  if (scripted !== undefined) {
    // `startActivation` resolves when the child is published, before its model
    // bridge necessarily reaches the provider through the reverse tunnel. Wait
    // for that request instead of assuming the two are ordered.
    const heldDeadline = Date.now() + 30_000
    let facts: Record<string, any> = scripted.requests()
    while (Date.now() < heldDeadline && (facts.active !== 1 || !Array.isArray(facts.heldStreams) || facts.heldStreams.length !== 1)) {
      await new Promise(resolve => setTimeout(resolve, 200))
      facts = scripted.requests()
    }
    check('the scripted model reached the held running child turn',
      facts.active === 1 && Array.isArray(facts.heldStreams) && facts.heldStreams.length === 1,
      JSON.stringify({ active: facts.active, held: facts.heldStreams, byModel: facts.byModel }))
  }
  await service.disposeRemoteSubagent(added.id, parent, forked.childId)
  const stopped = await awaitSettled(service, added.id, parent, forked.childId)
  check('closing a running child settles it', stopped.state === 'settled', JSON.stringify(stopped))
  if (scripted !== undefined) {
    let settledFacts: Record<string, any> | undefined
    const deadline = Date.now() + 10_000
    do {
      settledFacts = scripted.requests() as Record<string, any>
      if (settledFacts.active === 0) break
      await new Promise(resolve => setTimeout(resolve, 200))
    } while (Date.now() < deadline)
    check('cancelling the remote child closes the upstream scripted stream through the proxy',
      settledFacts.active === 0
        && Object.values(settledFacts.byModel as Record<string, { aborted: number }>).some(model => model.aborted >= 1),
      JSON.stringify({ active: settledFacts.active, streams: settledFacts.heldStreams, byModel: settledFacts.byModel }))
  }
  process.stdout.write(`  note  the closed fork child settled as ${JSON.stringify(stopped)}\n`)
  const forkedListed = await service.sessions(added.id, undefined, true)
  const forkedSummary = forkedListed.sessions.find(session => session.sessionId === forked.childId)
  check('the fork child is listed as a subagent of the parent', forkedSummary?.origin === 'subagent', String(forkedSummary?.origin))
  const forkedSnapshot = await client.snapshotSession(forked.childId)
  const forkedTypes = forkedSnapshot.events.map(event => event.type)
  // The seed is what makes a fork child able to read the parent conversation, and
  // it is the reason the handoff menu asks for this backend at all.
  check('the fork child carries the parent turn as its seed', forkedTypes.includes('session/end-seed'), forkedTypes.join(', '))
  if (scripted !== undefined) {
    // Close the proxy's held SSE peek with its normal terminal frames. This is
    // test-fixture cleanup after cancellation, not a recovery step for the abort.
    const facts = scripted.requests() as Record<string, any>
    if (facts.active > 0) await scripted.release()
    const healthAfter = await client.health()
    check('the real host advertises dedicated subagent model selection', healthAfter.capabilities.includes('subagent.model-selection'))
    const models = await client.modelCatalog()
    const group = models.groups.find(entry => entry.id === 'deepseek-official' || entry.id === 'acceptance-scripted')
    check('the host model catalog includes a callable model', group !== undefined && group.models.length > 0,
      JSON.stringify(models.groups.map(entry => ({ id: entry.id, count: entry.models.length }))))
  }
}

try {
  await main()
} catch (error) {
  failures += 1
  console.error(error)
} finally {
  for (const step of cleanup.reverse()) {
    try { await step() } catch (error) { console.error('cleanup:', error) }
  }
}

process.exit(failures === 0 ? 0 : 1)
