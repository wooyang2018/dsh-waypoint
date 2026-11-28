/**
 * End-to-end check: a mirrored Session's working-directory change reaches the
 * host that owns it, over one real SSH host.
 *
 * The unit tests stub one side of the boundary, which is where this feature's
 * interesting failures would hide. This run composes the real pieces:
 *
 *   `installRemoteWorkingDirectory`'s `set`            (real adapter)
 *     → `RemoteHostsService.setWorkingDirectory`       (real service)
 *     → `RemoteAgentClient.setWorkingDirectory`        (real wire, over SSH)
 *     → `POST /sessions/:id/working-directory`         (real agent route)
 *     → `ctx.workingDirectory.set`                     (real DSH service)
 *     → `working-directory/change` appended on the host (real Session log)
 *
 * The adapter's mirror registry is a double, because mounting a full local
 * mirror needs the local DSH stores; everything below the adapter — the route,
 * the guard, the live-Agent resolution, the directory service, the event it
 * appends — is the real thing on a real Linux x64 host.
 *
 * Isolated on purpose: the host is added and removed inside one process, and the
 * whole remote side — a throwaway global npm prefix, a throwaway DSH home, and
 * a `nohup`-started `dsh web` — lives under `/tmp/waypoint-e2e`, the same
 * throwaway path the repository's test-visibility manifest already hides from
 * the user's sidebar. Nothing touches the user's own runtime, profile, or the
 * agent the DSH Desktop app provisions for that host.
 *
 * Usage:
 *   node --import tsx packages/local-plugin/test-e2e/working-directory.e2e.ts <ssh-target>
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { resolveConfig } from '../src/config.ts'
import { RemoteHostsService } from '../src/service.ts'
import { findAgentTarball } from '../src/remote/provisioner.ts'
import { installRemoteWorkingDirectory } from '../src/remote/working-directory.ts'

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: working-directory.e2e.ts <ssh-target>')
  process.exit(2)
}
/** Non-optional spelling, so the helpers need no repeated guard. */
const sshTarget: string = target

/** Throwaway workspace path the test-visibility manifest hides from the sidebar. */
const WORKSPACE = '/tmp/waypoint-e2e'
/** One run's subdirectory; the change commits here. */
const STAMP = `wd-${String(Date.now())}`
const DIR = `${WORKSPACE}/${STAMP}`
const LOCAL_SESSION = 'e2e-mirror-session'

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

/**
 * One fake mirrored workspace's answer for `workspaceOf` / `remotePathOf`.
 *
 * The adapter only asks two questions for a set: which host owns the anchor,
 * and which remote Session the local record names. Everything else — capability
 * check, wire call, event — is real.
 */
function fakeMirrors(hostId: string, remoteSessionId: () => string) {
  const anchor = '/home/e2e/anchors/mirror'
  return {
    remoteFileContext(path: string) {
      return path === anchor ? { hostId, remoteRoot: WORKSPACE, anchor } : undefined
    },
    mirrorFor(localSessionId: string) {
      if (localSessionId !== LOCAL_SESSION) return undefined
      return { hostId, remoteSessionId: remoteSessionId() }
    },
    resolveHostForRemotePath() { return undefined },
    ownsMirroredRemotePath() { return false },
    remoteContextForRemotePath(path: string, owner: string) {
      return path === WORKSPACE || path.startsWith(`${WORKSPACE}/`)
        ? { hostId: owner, remoteRoot: WORKSPACE, anchor }
        : undefined
    },
  }
}

/** One local `workingDirectory` double, so a local write would be visible. */
function localDirectory() {
  const calls: string[] = []
  return {
    calls,
    get: () => '/anchor',
    ensure: async () => '/anchor',
    set: async (_agent: unknown, path: string) => { calls.push(`set:${path}`); return path },
  }
}

async function main(): Promise<void> {
  const stateDir = await mkdtemp(join(tmpdir(), 'dshwp-wd-e2e-'))
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }))

  const config = resolveConfig({
    stateDir,
    autoProvision: true,
    reconnect: false,
    connectTimeoutMs: 20_000,
    // No model environment travels with this provisioning: a test must not
    // rewrite the host's provider configuration.
    credentialProxy: false,
    copyModelKey: false,
    // The documented isolated variant: a throwaway global npm prefix and DSH
    // home under /tmp, started with nohup. A host the desktop app manages must
    // not be touched — the app re-pushes its own agent on every connection, and
    // its install would race this one's bootstrap.
    remoteGlobalPrefix: `${WORKSPACE}/global`,
    remoteDshHome: `${WORKSPACE}/dsh-home`,
    remoteStart: 'nohup',
  })
  const service = new RemoteHostsService(
    { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never,
    config,
    { localDshVersion: '0.2.2-rc.5' },
  )
  cleanup.push(() => service.dispose())

  await remoteBash(`set -e\nmkdir -p ${DIR}\necho ready`)
  check('the remote subdirectory exists', true)
  cleanup.push(() => remoteBash(`rmdir ${DIR} 2>/dev/null || true`).then(() => {}))

  await service.start()
  const added = await service.add({ sshTarget, label: 'e2e-working-directory', autoConnect: false })
  cleanup.push(async () => { await service.remove(added.id).catch(() => {}) })

  const connected = await service.connect(added.id)
  check('the host connects before provisioning', connected.phase === 'connected', connected.error)

  // Install this build's agent into the isolated remote home, so the route
  // under test exists without touching the user's own agent or runtime.
  cleanup.push(() => process.env.KEEP_REMOTE === '1'
    ? undefined
    : remoteBash(`rm -rf ${WORKSPACE}/global ${WORKSPACE}/dsh-home 2>/dev/null || true`).then(() => {}))
  const expectedVersion = /dsh-waypoint-agent-(.+)\.tgz$/u.exec(findAgentTarball())?.[1]
  // A `nohup` start can race the health check: the agent writes its state file
  // and the first tunnel request may arrive before the listener settles. One
  // retry separates that from a genuinely dead isolated instance.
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
  check(
    'the host advertises session.working-directory',
    health.capabilities.includes('session.working-directory'),
  )

  const workspaces = await client.listWorkspaces()
  let workspace = workspaces.find(entry => entry.path === WORKSPACE)
  if (workspace === undefined) {
    workspace = await client.createWorkspace({ path: WORKSPACE, title: 'waypoint e2e' })
    check('a test workspace is created under /tmp', workspace.path === WORKSPACE)
  } else {
    check('the existing /tmp test workspace is reused', true)
  }

  // `workspaceId` and `cwd` are mutually exclusive: the workspace already names
  // the directory, so the session starts in its root.
  const created = await client.createSession({ workspaceId: workspace.workspaceId })
  const remoteSessionId = created.sessionId
  cleanup.push(async () => { await client.archiveSession(remoteSessionId).catch(() => {}) })
  check('a remote Session exists to change', remoteSessionId !== '')

  // The adapter over the real host service: only the mirror registry is a double.
  const local = localDirectory()
  const ctx = { get: (name: string) => name === 'workingDirectory' ? local : undefined }
  const mirrors = fakeMirrors(added.id, () => remoteSessionId)
  const restore = installRemoteWorkingDirectory(ctx as never, mirrors as never, service)
  cleanup.push(() => restore())
  const agent = { session: { id: LOCAL_SESSION, header: { cwd: '/home/e2e/anchors/mirror' } } }

  const committed = await local.set(agent, DIR)
  check('the change commits on the remote host', committed === DIR, String(committed))
  check('nothing was written locally', local.calls.length === 0, local.calls.join(','))

  const snapshot = await client.snapshotSession(remoteSessionId)
  const change = snapshot.events.find(event => event.type === 'working-directory/change')
  check('the remote log recorded working-directory/change', change !== undefined)
  check(
    'the recorded directory is the committed one',
    change !== undefined && (change.data as { cwd?: unknown }).cwd === committed,
    JSON.stringify(change?.data),
  )

  // A draft mirror has no remote Session to change, so the adapter must refuse
  // before any wire call rather than commit a local copy.
  const draft = localDirectory()
  const draftCtx = { get: (name: string) => name === 'workingDirectory' ? draft : undefined }
  const draftRestore = installRemoteWorkingDirectory(
    draftCtx as never,
    fakeMirrors(added.id, () => '') as never,
    service,
  )
  try {
    await assert.rejects(
      () => draft.set(agent, DIR),
      (error: unknown) => (error as { code?: string }).code === 'WORKING_DIRECTORY_REMOTE',
    )
    check('a draft mirror refuses instead of writing locally', draft.calls.length === 0)
  } finally {
    draftRestore()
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
