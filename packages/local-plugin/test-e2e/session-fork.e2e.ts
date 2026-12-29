/**
 * End-to-end check: forking a mirrored Session, over one real SSH host.
 *
 * Every unit test stubs one side of the boundary, which is exactly where this
 * feature's interesting failures hide: the cut has to happen in the process that
 * owns the log, the child has to be mirrorable through the ordinary catalog, and
 * a refused cut has to arrive as the code the browser branches on. This run
 * composes the real pieces:
 *
 *   `RemoteHostsService.forkSession`                 (the call `forwardFork` makes)
 *     → `RemoteAgentClient.forkSession`              (real wire, over SSH)
 *     → `POST /sessions/:id/fork`                    (real agent route)
 *     → `RemoteAgentService.forkSession`             (real service)
 *     → `ctx.sessionController.fork`                 (real DSH cut: seed + closers)
 *     → the child is listed by `GET /sessions`       (what mirroring the child reads)
 *
 * The local half of a fork — the `sessionController` adapter and the creation of
 * the child's mirror — needs the local DSH stores, so it is covered by
 * `remote-refusals.test.ts` and by the `session-fork` acceptance scenario, which
 * drives the real sidebar action against a real host. What only this script can
 * prove is the plumbing: the capability is advertised by a real agent, the cut is
 * performed by the host's own DSH at the boundary that was asked for, the child
 * is visible to the catalog the mirror uses, and a bad boundary is refused with
 * DSH's own code rather than flattened.
 *
 * Isolated on purpose: the host is added and removed inside one process, and the
 * whole remote side — a throwaway global npm prefix, a throwaway DSH home, and a
 * `nohup`-started `dsh web` — lives under `/tmp/waypoint-e2e`. The default and
 * explicit-boundary fork checks need a *completed turn* on the source Session,
 * so they are gated on `SESSION_FORK_E2E_MODEL=1` and spend one model call; that
 * call needs `DEEPSEEK_API_KEY` in this process, and the key is written into the
 * throwaway home's environment — never into the user's profile or their running
 * agent. The V3 `session/migration-required` check is model-free and runs without
 * those variables.
 *
 * Usage:
 *   SESSION_FORK_E2E_MODEL=1 node --import tsx \
 *     packages/local-plugin/test-e2e/session-fork.e2e.ts <ssh-target>
 *   node --import tsx packages/local-plugin/test-e2e/session-fork.e2e.ts <ssh-target>
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { resolveConfig } from '../src/config.ts'
import { RemoteHostsService } from '../src/service.ts'
import { findAgentTarball } from '../src/remote/provisioner.ts'
import { v3SessionBytes } from './v3-session-fixture.ts'

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: session-fork.e2e.ts <ssh-target>')
  process.exit(2)
}
/** Non-optional spelling, so the helpers need no repeated guard. */
const sshTarget: string = target

/** Throwaway workspace path the test-visibility manifest hides from the sidebar. */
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

/** One path segment in the JSONL provider's project-key spelling. */
function projectKey(cwd: string): string {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const ch = cwd[i]!
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/u, '') || 'root').slice(0, 251)}--`
}

/** Encode a Session id as one JSONL-provider path segment. */
function encodeSegment(raw: string): string {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (const ch of raw) {
    out += ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)
      ? ch
      : `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Publish one V3 Session artifact in the throwaway remote home.
 *
 * The JSONL provider selects the numerically highest canonical generation and
 * classifies a v3 header as `migration-required`. The file is written through
 * base64 so its compressed bytes cannot be altered by the shell.
 */
async function publishV3Session(id: string): Promise<string> {
  const bytes = v3SessionBytes(id, WORKSPACE)
  const path = `${WORKSPACE}/dsh-home/sessions/${projectKey(WORKSPACE)}/${encodeSegment(id)}/session.v3.jsonl.zstd`
  await remoteBash(
    `set -e\nmkdir -p "$(dirname '${path}')"\nprintf '%s' '${bytes.toString('base64')}' | base64 -d > '${path}'\ntest -s '${path}'`,
  )
  return path
}

/** One event as the agent's snapshot carries it. */
interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data?: unknown
}

/**
 * Poll one remote Session's snapshot until it has a `turn/end`.
 *
 * The prompt is accepted before the step runs, so "accepted" and "a completed
 * turn exists" are different claims — and only the second one makes a fork legal.
 * @param client - agent client for the host.
 * @param sessionId - remote Session the prompt was sent to.
 * @param timeoutMs - how long the model may take.
 * @returns the inclusive seq of the last `turn/end`, or undefined on timeout.
 */
async function awaitTurnEnd(
  client: ReturnType<RemoteHostsService['agentFor']>,
  sessionId: string,
  timeoutMs = 180_000,
): Promise<{ endSeq: number | undefined; events: readonly WireEvent[] }> {
  const deadline = Date.now() + timeoutMs
  let events: readonly WireEvent[] = []
  while (Date.now() < deadline) {
    const snapshot = await client.snapshotSession(sessionId)
    events = snapshot.events as unknown as readonly WireEvent[]
    const ends = events.filter(event => event.type === 'turn/end').map(event => event.seq)
    if (ends.length > 0) return { endSeq: Math.max(...ends), events }
    await new Promise(resolve => setTimeout(resolve, 1_500))
  }
  return { endSeq: undefined, events }
}

async function main(): Promise<void> {
  const modelAllowed = process.env.SESSION_FORK_E2E_MODEL === '1' && (process.env.DEEPSEEK_API_KEY ?? '') !== ''
  if (!modelAllowed) {
    process.stdout.write(
      'session-fork e2e: skipping the model-backed default/exact fork checks (needs DEEPSEEK_API_KEY and SESSION_FORK_E2E_MODEL=1); '
        + 'still running the model-free V3 migration refusal check.\n',
    )
  }

  const stateDir = await mkdtemp(join(tmpdir(), 'dshwp-fork-e2e-'))
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }))

  const config = resolveConfig({
    stateDir,
    autoProvision: true,
    reconnect: false,
    connectTimeoutMs: 20_000,
    // The single prompt runs on the throwaway DSH home through the local model
    // proxy: the key stays in this process, and `remoteDshHome` below is the
    // `/tmp` directory this run deletes.
    // The documented isolated variant: a throwaway global npm prefix and DSH home
    // under /tmp, started with nohup. A host the desktop app manages must not be
    // touched — the app re-pushes its own agent on every connection.
    remoteGlobalPrefix: `${WORKSPACE}/global`,
    remoteDshHome: `${WORKSPACE}/dsh-home`,
    remoteStart: 'nohup',
  })
  const service = new RemoteHostsService(
    { logger: { info() {}, warn() {}, error() {}, debug() {} }, emit() {} } as never,
    config,
    {
      localDshVersion: '0.4.0-rc.1',
      // Stands in for the Host's own credential resolver: the DSH app answers
      // from its credential store, and this run answers from its environment.
      resolveModelKey: async () => process.env.DEEPSEEK_API_KEY,
    },
  )
  cleanup.push(() => service.dispose())

  await remoteBash(`set -e\nmkdir -p ${WORKSPACE}\necho ready`)
  check('the throwaway workspace exists on the host', true)

  await service.start()
  const added = await service.add({
    sshTarget,
    label: 'e2e-session-fork',
    autoConnect: false,
    modelSource: 'direct',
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
  // Advertised only when the host's own controller has `fork`, so this is the
  // capability the mirror checks before it forwards anything.
  check('the host advertises session.fork', health.capabilities.includes('session.fork'))

  // A real V3 stored generation with a completed turn: `allowMigration: false`
  // must be refused by the host's own `sessionController.fork`, and both the
  // service and the raw wire must keep `session/migration-required`. This is
  // model-free and runs even when the paid fork checks are skipped.
  const v3Source = `session-${randomUUID()}`
  const v3Path = await publishV3Session(v3Source)
  const beforeV3 = (await client.listSessions()).sessions.map(session => session.sessionId)
  let serviceRefusal: unknown
  try {
    await service.forkSession(added.id, v3Source, { allowMigration: false })
  } catch (error: unknown) {
    serviceRefusal = error
  }
  const serviceMigrationCode = (serviceRefusal as { details?: { remoteCode?: unknown } } | undefined)?.details?.remoteCode
  check(
    'a V3 source is refused as session/migration-required by the service',
    serviceMigrationCode === 'session/migration-required',
    `${String(serviceMigrationCode ?? serviceRefusal)} (${v3Path})`,
  )
  const rawMigrationRefusal = await client.forkSession(v3Source, { allowMigration: false }).then(
    () => undefined,
    (error: unknown) => error,
  )
  check(
    'the raw wire answer carries session/migration-required for the V3 source',
    (rawMigrationRefusal as { code?: unknown } | undefined)?.code === 'session/migration-required',
    String((rawMigrationRefusal as { code?: unknown } | undefined)?.code ?? rawMigrationRefusal),
  )
  const afterV3 = (await client.listSessions()).sessions.map(session => session.sessionId)
  check(
    'the V3 refusal creates no child Session',
    afterV3.filter(id => !beforeV3.includes(id)).length === 0,
    afterV3.filter(id => !beforeV3.includes(id)).join(', ') || 'no new session',
  )
  if (!modelAllowed) return

  const workspaces = await client.listWorkspaces()
  const workspace = workspaces.find(entry => entry.path === WORKSPACE)
    ?? await client.createWorkspace({ path: WORKSPACE, title: 'waypoint e2e' })
  check('a test workspace exists under /tmp', workspace.path === WORKSPACE, workspace.path)

  const created = await client.createSession({ workspaceId: workspace.workspaceId })
  const source = created.sessionId
  cleanup.push(async () => { await client.archiveSession(source).catch(() => {}) })
  check('a remote Session exists to fork', source !== '', source)

  // The precondition no fixture can fake: a completed turn on the source log.
  const accepted = await service.promptSession(added.id, source, 'Reply with the single word: ok')
  check('the host accepted the prompt that opens a turn', accepted.accepted === true)
  const { endSeq, events } = await awaitTurnEnd(client, source)
  check(
    'the source Session has a completed turn',
    endSeq !== undefined,
    endSeq === undefined ? `no turn/end after 180s; saw ${events.map(event => event.type).join(', ')}` : `turn/end at ${String(endSeq)}`,
  )
  if (endSeq === undefined) return

  // 1. The default boundary: the host cuts at its own latest completed turn.
  const defaultChild = await service.forkSession(added.id, source, {})
  cleanup.push(async () => { await client.archiveSession(defaultChild.sessionId).catch(() => {}) })
  check('the host answers a child id', defaultChild.sessionId !== '' && defaultChild.sessionId !== source)
  const defaultSnapshot = await client.snapshotSession(defaultChild.sessionId)
  const defaultTypes = defaultSnapshot.events.map(event => event.type)
  check('the child inherited the source turn', defaultTypes.includes('turn/end'))
  check('the child carries DSH fork seed marker', defaultTypes.includes('session/end-seed'))

  // 2. An explicit boundary: the cut has to honour the seq that was asked for.
  // `buildForkSeed` appends `session/end-seed` at `boundary + 1`, which is what
  // makes this an assertion about the requested boundary rather than about
  // "some fork happened".
  const exactChild = await service.forkSession(added.id, source, { atSeq: endSeq })
  cleanup.push(async () => { await client.archiveSession(exactChild.sessionId).catch(() => {}) })
  const exactSnapshot = await client.snapshotSession(exactChild.sessionId)
  const seed = exactSnapshot.events.find(event => event.type === 'session/end-seed')
  check(
    'the child is cut at the requested boundary',
    seed !== undefined && seed.seq === endSeq + 1,
    seed === undefined ? 'no end-seed event' : `end-seed at ${String(seed.seq)}, boundary ${String(endSeq)}`,
  )

  // 3. The parent's catalog has to list the children, because that is the read
  // `ensureRemoteSession` performs before it creates a local mirror.
  const listed = await client.listSessions(workspace.workspaceId)
  const ids = listed.sessions.map(session => session.sessionId)
  check(
    'the mirrored child is in the catalog the mirror reads',
    ids.includes(defaultChild.sessionId) && ids.includes(exactChild.sessionId),
    ids.join(', '),
  )

  // 4. A boundary that names no event is refused with DSH's own code, and the
  // service keeps that code where the browser branches on it.
  let refusal: unknown
  try {
    await service.forkSession(added.id, source, { atSeq: endSeq + 10_000 })
  } catch (error: unknown) {
    refusal = error
  }
  const remoteCode = (refusal as { details?: { remoteCode?: unknown } } | undefined)?.details?.remoteCode
  check(
    'an impossible boundary is refused as session/fork-unavailable',
    remoteCode === 'session/fork-unavailable',
    String(remoteCode ?? refusal),
  )
  const rawRefusal = await client.forkSession(source, { atSeq: endSeq + 10_000 }).then(
    () => undefined,
    (error: unknown) => error,
  )
  check(
    'the raw wire answer carries the same code',
    (rawRefusal as { code?: unknown } | undefined)?.code === 'session/fork-unavailable',
    String((rawRefusal as { code?: unknown } | undefined)?.code),
  )
  assert.ok(refusal !== undefined, 'an impossible boundary must not fork')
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
