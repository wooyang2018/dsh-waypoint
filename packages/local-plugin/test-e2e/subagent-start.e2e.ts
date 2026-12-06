/**
 * End-to-end check: starting a subagent for a Session, over one real SSH host.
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
 * Two questions only a real host can answer, and both are asked below: whether the
 * installed agent advertises `subagent.start`, and whether that host's profile
 * composes the backend a caller names — `fork` in particular, because a guest
 * profile that mounts no such backend makes the handoff impossible no matter how
 * correct this side is.
 *
 * No model call is required for the plumbing: a `spawn` child is created before its
 * first step runs, and `fork`-without-a-completed-turn tells "backend missing" apart
 * from "backend refused" (the first is `subagent/unknown-provider`, the second is
 * anything else). The one case that needs a completed parent turn — a real `fork`
 * child — is gated on `SUBAGENT_START_E2E_MODEL=1` plus `DEEPSEEK_API_KEY`, the
 * statement that two model calls on the target are acceptable.
 *
 * Isolated on purpose: the host is added and removed inside one process, and the
 * remote side — a throwaway global npm prefix, a throwaway DSH home, a `nohup`
 * `dsh web` — lives under `/tmp/waypoint-e2e` and is deleted at the end.
 *
 * Usage:
 *   node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
 *   SUBAGENT_START_E2E_MODEL=1 DEEPSEEK_API_KEY=… node --import tsx … <ssh-target>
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

const START = {
  label: 'Handoff document',
  prompt: [{ type: 'text' as const, text: 'Say ok.' }],
  delivery: 'caller' as const,
}

async function main(): Promise<void> {
  const wantsModel = process.env.SUBAGENT_START_E2E_MODEL === '1'
  if (wantsModel && (process.env.DEEPSEEK_API_KEY ?? '') === '') {
    process.stdout.write(
      'subagent-start e2e: the model-gated case needs DEEPSEEK_API_KEY in this process;\n'
        + 'rerun without SUBAGENT_START_E2E_MODEL=1 to check the plumbing only.\n',
    )
    process.exit(2)
  }

  const stateDir = await mkdtemp(join(tmpdir(), 'dshwp-subagent-e2e-'))
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }))

  const config = resolveConfig({
    stateDir,
    autoProvision: true,
    reconnect: false,
    connectTimeoutMs: 20_000,
    credentialProxy: false,
    copyModelKey: wantsModel,
    // The documented isolated variant: a throwaway global npm prefix and DSH home
    // under /tmp, started with nohup. A host the desktop app manages must not be
    // touched — the app re-pushes its own agent on every connection.
    remoteGlobalPrefix: `${WORKSPACE}/global`,
    remoteDshHome: `${WORKSPACE}/dsh-home`,
    remoteStart: 'nohup',
  })
  const service = new RemoteHostsService(
    { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never,
    config,
    {
      localDshVersion: '0.2.2-rc.5',
      // Only the model-gated case prompts, and its key lives in this process and
      // dies with the throwaway home.
      ...wantsModel ? { resolveModelKey: async () => process.env.DEEPSEEK_API_KEY } : {},
    },
  )
  cleanup.push(() => service.dispose())

  await remoteBash(`set -e\nmkdir -p ${WORKSPACE}\necho ready`)
  check('the throwaway workspace exists on the host', true)

  await service.start()
  const added = await service.add({ sshTarget, label: 'e2e-subagent-start', autoConnect: false })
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
  cleanup.push(async () => { await service.cancelSession(added.id, spawned.childId).catch(() => {}) })
  check('the host starts a spawn child and answers its id', spawned.childId !== '' && spawned.childId !== parent, spawned.childId)

  // 2. The catalog the mirror reads has to list that child as a subagent of the
  //    parent, or `ensureRemoteSession` answers undefined and the local mirror is
  //    never built — the failure this check exists for.
  const listed = await service.sessions(added.id, undefined, true)
  const summary = listed.sessions.find(session => session.sessionId === spawned.childId)
  check('the child is listed by the catalog the mirror reads', summary !== undefined, listed.sessions.length.toString())
  check('the child reports itself as a subagent of the parent', summary?.origin === 'subagent', String(summary?.origin))
  check('the child names the parent Session', summary?.parentSession === parent, String(summary?.parentSession))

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

  // 5. Stop is a cancel of the remote child, and the host answers it. A child that
  //    already finished has no active turn, and DSH refuses to cancel one — so the
  //    assertion is that the call reaches DSH and comes back, not that it always
  //    succeeds. The mirror's own `dispose` tolerates that refusal and still settles
  //    its result, which is what a caller waiting on it needs.
  const cancelled = await service.cancelSession(added.id, spawned.childId).then(
    () => 'accepted',
    (error: unknown) => String(remoteCodeOf(error) ?? error),
  )
  check(
    'the child can be told to stop (accepted, or refused by DSH for an idle turn)',
    cancelled === 'accepted' || cancelled === 'internal',
    cancelled,
  )

  if (!wantsModel) {
    process.stdout.write(
      '  skip  the real fork child needs a completed parent turn:\n'
        + '        SUBAGENT_START_E2E_MODEL=1 DEEPSEEK_API_KEY=… reruns with it\n',
    )
    return
  }

  // 6. A real fork child: the handoff path itself. Two model calls: one to complete
  //    the parent's turn (the fork seed), one for the child's own step.
  const accepted = await service.promptSession(added.id, parent, 'Reply with the single word: ok')
  check('the host accepted the prompt that opens the parent turn', accepted.accepted === true)
  const endSeq = await awaitTurnEnd(client, parent)
  check('the parent has a completed turn to seed from', endSeq !== undefined, String(endSeq))
  if (endSeq === undefined) return

  const forked = await service.startRemoteSubagent(added.id, parent, { ...START, provider: 'fork' })
  cleanup.push(async () => { await service.cancelSession(added.id, forked.childId).catch(() => {}) })
  check('the host starts a fork child under the completed turn', forked.childId !== '', forked.childId)
  const forkedListed = await service.sessions(added.id, undefined, true)
  const forkedSummary = forkedListed.sessions.find(session => session.sessionId === forked.childId)
  check('the fork child is listed as a subagent of the parent', forkedSummary?.origin === 'subagent', String(forkedSummary?.origin))
  const forkedSnapshot = await client.snapshotSession(forked.childId)
  const forkedTypes = forkedSnapshot.events.map(event => event.type)
  // The seed is what makes a fork child able to read the parent conversation, and
  // it is the reason the handoff menu asks for this backend at all.
  check('the fork child carries the parent turn as its seed', forkedTypes.includes('session/end-seed'), forkedTypes.join(', '))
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
