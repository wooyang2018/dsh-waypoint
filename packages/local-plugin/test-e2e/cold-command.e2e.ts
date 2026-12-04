/**
 * End-to-end check: a write reaches a remote Session whose Agent was unloaded.
 *
 * A mirrored Session's permission chip submits `/permission <preset>`, which the
 * mirror forwards as `POST /commands/execute`; its sandbox-mode switch forwards
 * `POST /sessions/:id/sandbox`. Both routes used to require a *live* in-memory
 * Session and answer `session/not-live` for a cold one, while every sibling write
 * route (goals, Team mode, rename, a forwarded working directory) resumed the
 * Session first. A cold Session is the ordinary state after a remote restart, and
 * the permission chip reverts on any failure, so the observed symptom was not an
 * error but nothing at all: the local preset stayed put, the remote kept running
 * tools under the old one, and the switch only "worked" after the user opened the
 * remote UI — which resumes the Session — and changed it there.
 *
 * No fixture can fake the interesting half: the Agent has to be *gone* from the
 * remote process while its log survives, which is what a real restart produces.
 * This run therefore provisions a throwaway host (a global npm prefix and a DSH
 * home under `/tmp`, started with `nohup`), creates a Session, restarts that DSH,
 * and then drives both routes against the now-cold Session.
 *
 * Usage:
 *   node --import tsx packages/local-plugin/test-e2e/cold-command.e2e.ts <ssh-target>
 *
 * The throwaway home is deleted at the end unless `KEEP_REMOTE=1`. The target's
 * own `~/.dsh` is never touched: the plugin only ever sees the `/tmp` home.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { resolveConfig } from '../src/config.ts'
import { RemoteHostsService } from '../src/service.ts'
import { findAgentTarball } from '../src/remote/provisioner.ts'

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: cold-command.e2e.ts <ssh-target>')
  process.exit(2)
}
/** Non-optional spelling, so the helpers need no repeated guard. */
const sshTarget: string = target

/** Throwaway workspace path; the DSH home and prefix live beside it. */
const WORKSPACE = '/tmp/waypoint-cold-e2e'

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
 * Run one bash script on the host, delivered on stdin.
 * @param script - POSIX shell body.
 * @returns the remote stdout.
 */
async function remoteBash(script: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', sshTarget], {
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

/** One event as the agent's snapshot carries it. */
interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data?: { readonly preset?: string; readonly mode?: string }
}

/**
 * Read one Session's snapshot and report its liveness plus its events asked for.
 * @param client - agent client for the host.
 * @param sessionId - remote Session to read.
 * @returns the snapshot's `live` flag and its events.
 */
async function snapshot(
  client: ReturnType<RemoteHostsService['agentFor']>,
  sessionId: string,
): Promise<{ live: boolean; events: readonly WireEvent[] }> {
  const page = await client.snapshotSession(sessionId)
  return { live: page.live, events: page.events as unknown as readonly WireEvent[] }
}

/**
 * Restart the throwaway DSH under `/tmp`, leaving its Sessions cold.
 *
 * Deliberately not `RemoteHostsService.restart`: that restarts the
 * installer-owned `dsh-waypoint-agent.service` in the target account, which is
 * the *production* instance — a test must never take that down. This repeats the
 * bootstrap's own `nohup` start line against the throwaway home instead, so the
 * process keeps its own `DSH_HOME` and profile.
 */
async function restartThrowawayDsh(): Promise<void> {
  await remoteBash(`set -e
DSHP_HOME=${WORKSPACE}/dsh-home
PREFIX=${WORKSPACE}/global
PID_FILE="$DSHP_HOME/waypoint-agent/web.pid"
STATE_FILE="$DSHP_HOME/waypoint-agent/agent.json"
# A non-login SSH shell need not have the Node.js bin dir on PATH, and \`dsh\` is a
# "#!/usr/bin/env node" script. The instance that is about to be replaced names
# the interpreter it runs with, so take it from there.
NODE_BIN_DIR=""
if [ -s "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE")
  NODE_EXE=$(readlink -f "/proc/$PID/exe" 2>/dev/null || true)
  if [ -n "$NODE_EXE" ]; then NODE_BIN_DIR=$(dirname "$NODE_EXE"); fi
  kill "$PID" 2>/dev/null || true
fi
if [ -s "$STATE_FILE" ]; then
  STATE_PID=$(sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
  if [ -n "$STATE_PID" ]; then kill "$STATE_PID" 2>/dev/null || true; fi
fi
# The state file names the process that wrote it; a stale one would report the
# instance that is about to be replaced as ready.
rm -f "$STATE_FILE"
PATH="\${NODE_BIN_DIR:+$NODE_BIN_DIR:}$PREFIX/bin:$PATH" DSH_HOME="$DSHP_HOME" DSH_WAYPOINT_DSH_VERSION=0.2.2-rc.5 \\
  nohup "$PREFIX/bin/dsh" web --host 127.0.0.1 --port 0 --no-open > "$DSHP_HOME/waypoint-agent/web.log" 2>&1 &
echo $! > "$PID_FILE"
i=0
while [ "$i" -lt 60 ]; do
  if [ -s "$STATE_FILE" ]; then
    NEW_PID=$(sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
    if [ -n "$NEW_PID" ] && kill -0 "$NEW_PID" 2>/dev/null; then echo "ready $NEW_PID"; exit 0; fi
  fi
  sleep 1
  i=$((i + 1))
done
echo "the throwaway DSH did not come back; last lines of web.log:" >&2
tail -20 "$DSHP_HOME/waypoint-agent/web.log" >&2 2>/dev/null || true
exit 1`);
}

async function main(): Promise<void> {
  const stateDir = await mkdtemp(join(tmpdir(), 'dshwp-cold-e2e-'))
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }))

  const config = resolveConfig({
    stateDir,
    autoProvision: true,
    reconnect: false,
    connectTimeoutMs: 20_000,
    credentialProxy: false,
    copyModelKey: false,
    // The documented isolated variant: a throwaway global npm prefix and DSH home
    // under /tmp, started with nohup. A host the desktop app manages must not be
    // touched — that app re-pushes its own agent on every connection.
    remoteGlobalPrefix: `${WORKSPACE}/global`,
    remoteDshHome: `${WORKSPACE}/dsh-home`,
    remoteStart: 'nohup',
  })
  const service = new RemoteHostsService(
    { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never,
    config,
    {
      localDshVersion: '0.2.2-rc.5',
      resolveModelKey: async () => undefined,
    },
  )
  cleanup.push(() => service.dispose())

  await remoteBash(`set -e\nmkdir -p ${WORKSPACE}\necho ready`)
  check('the throwaway workspace exists on the host', true)

  await service.start()
  const added = await service.add({ sshTarget, label: 'e2e-cold-command', autoConnect: false })
  cleanup.push(async () => { await service.remove(added.id).catch(() => {}) })

  const connected = await service.connect(added.id)
  check('the host connects before provisioning', connected.phase === 'connected', connected.error)

  cleanup.push(() => process.env.KEEP_REMOTE === '1'
    ? undefined
    : remoteBash(`rm -rf ${WORKSPACE}/global ${WORKSPACE}/dsh-home 2>/dev/null || true`).then(() => {}))
  const expectedVersion = /dsh-waypoint-agent-(.+)\.tgz$/u.exec(findAgentTarball())?.[1]
  const provisioned = await service.provision(added.id).catch(async (error: unknown) => {
    process.stdout.write(`  probe: provisioning failed on the first attempt (${String(error)}); retrying connect\n`)
    await new Promise(resolve => setTimeout(resolve, 3_000))
    return await service.connect(added.id)
  })
  check('the host reconnects after provisioning', provisioned.phase === 'connected', provisioned.error)

  const client = service.agentFor(added.id)
  const health = await client.health()
  check(
    'the host runs the agent built here',
    health.agentVersion === expectedVersion,
    `host=${health.agentVersion} local=${String(expectedVersion)}`,
  )

  const workspaces = await client.listWorkspaces()
  const workspace = workspaces.find(entry => entry.path === WORKSPACE)
    ?? await client.createWorkspace({ path: WORKSPACE, title: 'waypoint cold e2e' })
  const created = await client.createSession({ workspaceId: workspace.workspaceId })
  const sessionId = created.sessionId
  check('a remote Session exists to go cold', sessionId !== '', sessionId)
  cleanup.push(async () => { await client.archiveSession(sessionId).catch(() => {}) })

  // The ordinary state this fix is about: the log is on the host, the Agent is
  // not. Restarting the throwaway DSH is the only faithful way to produce it.
  await restartThrowawayDsh()
  const restarted = await service.refresh(added.id)
  check('the host comes back after its own DSH restarts', restarted.phase === 'connected', restarted.error)
  const coldClient = service.agentFor(added.id)
  const before = await snapshot(coldClient, sessionId)
  check('the Session is cold: its log is there, its Agent is not', before.live === false)

  // 1. The permission chip's own submission. Before the fix this answered
  //    `session/not-live` and left the remote preset alone.
  const answered = await coldClient.executeCommand({ sessionId, line: '/permission workspace-write' })
  check('a cold Session accepts a forwarded command', answered.kind === 'settled', answered.kind)
  const afterCommand = await snapshot(coldClient, sessionId)
  const preset = [...afterCommand.events].reverse()
    .find(event => event.type === 'permission/preset')?.data?.preset
  check('the remote Session records the new permission preset', preset === 'workspace-write', String(preset))
  check('the command lifecycle reached the remote log', afterCommand.events.some(event => event.type === 'command/done'))
  check('the Session is live now that it was resumed', afterCommand.live === true)

  // 2. The sandbox-mode bypass the mirror uses for its own composer. It failed
  //    silently on a cold Session for the same reason.
  await restartThrowawayDsh()
  await service.refresh(added.id)
  const again = await snapshot(service.agentFor(added.id), sessionId)
  check('a second restart leaves the Session cold again', again.live === false)
  await service.agentFor(added.id).setSandboxMode(sessionId, { mode: 'read-only' })
  const afterSandbox = await snapshot(service.agentFor(added.id), sessionId)
  const mode = [...afterSandbox.events].reverse()
    .filter(event => event.type === 'sandbox/mode').at(0)?.data?.mode
  check('a cold Session accepts a forwarded sandbox mode', mode === 'read-only', String(mode))

  assert.equal(failures, 0, `${String(failures)} check(s) failed`)
}

try {
  await main()
  process.stdout.write('cold-command e2e: all checks passed\n')
} catch (error) {
  process.stderr.write(`cold-command e2e failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  for (const dispose of cleanup.reverse()) {
    try {
      await dispose()
    } catch {
      // Teardown failures must not mask the assertion that failed.
    }
  }
}
