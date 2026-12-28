/**
 * Native3 probe for the bounded receipt table under real load.
 *
 * Independent from the per-PR suites and runs only against a throwaway
 * `/tmp/waypoint-pressure-*` home. The receiving host's DSH concurrency is
 * raised for this profile only by a test-owned provisioner overlay appended to
 * `--patch`; neither the plugin defaults nor the installer write it. Each child
 * gets a short scripted bash tool call that stays pending in its real shell.
 * This host has no workspace-write sandbox backend, so the probe first requests
 * the built-in full-access permission on its isolated parent through the normal
 * command route. DSH captures that prospective permission for delegated
 * children. It has no effect on the operator's profile, and the shell only
 * calls the harmless test `sleep`. The model HTTP response finishes while the
 * real child's tool stays running. The scripted endpoint is reached through the
 * plugin's own reverse proxy, so the probe
 * consumes no provider credential. If the host's default npm mirror returns
 * truncated metadata, this probe alone may route its SSH calls through a POSIX
 * wrapper giving npm a fresh cache and the public registry; neither the host's
 * npm configuration nor the shipping installer is changed.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { resolveConfig, type ResolvedConfig } from '../src/config.ts'
import { RemoteHostsService } from '../src/service.ts'
import { RemoteProvisioner, findAgentTarball } from '../src/remote/provisioner.ts'
import type { ParsedSshTarget } from '../src/ssh/target.ts'
import type { AgentCapability } from '@dsh-waypoint/protocol'

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: subagent-pressure.e2e.ts <ssh-target>')
  process.exit(2)
}
const sshTarget: string = target
const ROOT = `/tmp/waypoint-pressure-${String(Date.now())}-${String(process.pid)}`
const WORKSPACE = `${ROOT}/workspace`
const COUNT = 256
const RUNNER = `wp-pressure-${String(process.pid)}`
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

function remoteBash(script: string): Promise<string> {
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
 * Extend only this run's profile patch list. The ordinary installer receives
 * the unchanged model environment plus the test's explicit DSH row.
 */
class ProbeProvisioner extends RemoteProvisioner {
  readonly #testRows: readonly Record<string, unknown>[]
  constructor(config: ResolvedConfig, rows: readonly Record<string, unknown>[]) {
    super(config, '0.3.0-rc.5', { warn() {} } as never)
    this.#testRows = rows
  }
  #overlay(options: { readonly modelRoutes?: string }): string {
    let original: unknown[] = []
    if (options.modelRoutes !== undefined) {
      const parsed: unknown = JSON.parse(options.modelRoutes)
      if (!Array.isArray(parsed)) throw new Error('the model overlay was not a patch list')
      original = parsed
    }
    return `${JSON.stringify([...original, ...this.#testRows], null, 2)}\n`
  }
  override ensureInstalled(
    target: ParsedSshTarget,
    options: Parameters<RemoteProvisioner['ensureInstalled']>[1] = {},
  ): Promise<void> {
    return super.ensureInstalled(target, { ...options, modelRoutes: this.#overlay(options) })
  }
  override restartRemote(
    target: ParsedSshTarget,
    options: Parameters<RemoteProvisioner['restartRemote']>[1] = {},
  ): Promise<void> {
    return super.restartRemote(target, { ...options, modelRoutes: this.#overlay(options) })
  }
}

interface ScriptedFacts {
  active: number
  heldStreams: unknown[]
  toolCalls: number
  toolResults: number
  byModel: Record<string, { requests: number, toolCalls: number, toolResults: number, completed: number, aborted: number, held: number, tools: string }>
}
interface ScriptedEndpoint {
  port: number
  arm(config: Record<string, unknown>): void
  requests(): ScriptedFacts
  release(): Promise<number>
  abort(model?: string): number
  close(): Promise<void>
}

/**
 * This run's SSH client only forwards to the real client. The bootstrap is the
 * plugin's own script; a test-only npm source keeps the run out of the host's
 * user npm configuration and cache while reproducing install/mirror failures.
 */
async function probeSshClient(dir: string, real: string): Promise<string> {
  if (process.platform === 'win32') return real
  const client = join(dir, 'probe-ssh')
  if (process.env.WP_PRESSURE_NPM_SOURCE !== 'public') return real
  await writeFile(client, [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    bash\\ -s)',
    // Replace only npm invocations in this script; never export these overrides
    // into the background DSH process or touch the user's ~/.npmrc and cache.
    `      exec bash -c 'npm() { env -u npm_config_cache npm_config_cache=${ROOT}/dshwp-npm-cache npm_config_registry=https://registry.npmjs.org/ command npm "$@"; }; eval "$(cat)"' ;;`,
    '  esac',
    'done',
    `exec ${JSON.stringify(real)} "$@"`,
    '',
  ].join('\n'), 'utf8')
  await chmod(client, 0o755)
  return client
}

async function main(): Promise<void> {
  // The provider refuses new connections after this run's port is released.
  const { startLocalScriptedModel } = await import('../../../scripts/acceptance/local-scripted-model.mjs' as string) as {
    startLocalScriptedModel(): Promise<ScriptedEndpoint>
  }
  const scripted = await startLocalScriptedModel()
  cleanup.push(() => scripted.close())
  // No provider key is passed: the host's model URL points to this test peer
  // through the local tunnel, authenticated with only the plugin's per-host token.
  // The parent's explicit full-access permission is captured by DSH delegation
  // before the child starts. Approval is pinned to never for delegated children;
  // this command is not an escalation request from an already-started child.
  scripted.arm({
    anchor: '', title: 'Pressure title', reply: 'WP-PRESSURE-RELEASED',
    toolCalls: [{
      toolId: 'toolu_pressure_sleep', toolName: 'bash',
      toolInput: {
        command: `bash -c 'exec -a ${RUNNER}-child sleep 600'`,
        description: 'Hold this real child activation while its unconfined test command runs',
      },
    }],
    hold: false,
  })
  const port = 48_500 + (process.pid % 700)
  const stateDir = await mkdtemp(join(tmpdir(), 'dshwp-pressure-e2e-'))
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }))
  const config = resolveConfig({
    stateDir,
    autoProvision: true,
    reconnect: false,
    connectTimeoutMs: 20_000,
    // This probe measures retention with 256 real child executions pending; it is not a health
    // check latency test. Keep the supported slow-monitor setting so the
    // periodic read cannot tear down the fixture during that pressure window.
    healthIntervalMs: 600_000,
    provisionTimeoutMs: 600_000,
    remoteGlobalPrefix: `${ROOT}/global`,
    remoteDshHome: `${ROOT}/dsh-home`,
    remoteStart: 'nohup',
    mirrorLocalProviders: false,
    credentialProxyUpstream: `http://127.0.0.1:${scripted.port}/v1`,
    credentialProxyRemotePort: port,
    sshBinary: await probeSshClient(stateDir, 'ssh'),
  })
  const provisioner = new ProbeProvisioner(config, [
    { id: 'subagent', config: { maxActiveSubagents: 260, maxDepth: 1 } },
  ])
  const service = new RemoteHostsService(
    { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never,
    config,
    {
      provisioner,
      resolveModelKey: async () => 'wp-pressure-scripted-placeholder',
    },
  )
  cleanup.push(() => service.dispose())
  await remoteBash(`set -e\nmkdir -p ${WORKSPACE}\necho ready`)
  await service.start()
  const added = await service.add({ sshTarget, label: 'e2e-pressure', autoConnect: false, modelSource: 'proxy' })
  const connected = await service.connect(added.id)
  check('the throwaway host connects before provisioning', connected.phase === 'connected', connected.error)
  let provisioned = await service.provision(added.id).catch(async (error: unknown) => {
    process.stdout.write(`  note  first provisioning attempt did not answer: ${String(error)}; retrying connect\n`)
    await new Promise(resolve => setTimeout(resolve, 3_000))
    return await service.connect(added.id)
  })
  if (provisioned.phase !== 'connected') provisioned = await service.connect(added.id)
  check('the host is connected with the test profile patch', provisioned.phase === 'connected', provisioned.error)
  const client = service.agentFor(added.id)
  const health = await client.health()
  const expectedVersion = /dsh-waypoint-agent-(.+)\.tgz$/u.exec(findAgentTarball())?.[1]
  check('the host runs the agent built here', health.agentVersion === expectedVersion, `host=${health.agentVersion} local=${String(expectedVersion)}`)
  check('the host advertises receipt lifecycle', health.capabilities.includes('subagent.receipt-lifecycle'))
  const workspaces = await client.listWorkspaces()
  const workspace = workspaces.find(entry => entry.path === WORKSPACE)
    ?? await client.createWorkspace({ path: WORKSPACE, title: 'waypoint pressure e2e' })
  // Only this throwaway profile's parent receives the built-in full-access
  // preset through the ordinary slash command. Native DSH captures it for each
  // new delegated child; no sandbox backend is installed on this host. No key,
  // operator state, production profile, or deployment default is switched.
  const parent = (await client.createSession({ workspaceId: workspace.workspaceId })).sessionId
  const permission = await client.executeCommand({ sessionId: parent, line: '/permission danger-full-access' })
  check('the throwaway parent accepted the native full-access test permission', permission.kind === 'settled' && permission.result.kind === 'success', JSON.stringify(permission))
  const setPermission = await client.snapshotSession(parent)
  const modeRecord = setPermission.events.filter(event => event.type === 'sandbox/mode').at(-1)
  process.stdout.write(`  info  parent permission evidence: ${JSON.stringify(modeRecord)}\n`)
  cleanup.push(async () => { await client.archiveSession(parent).catch(() => {}) })
  const children: string[] = []
  try {
    const wanted: readonly AgentCapability[] = ['session.command', 'subagent.start', 'subagent.control']
    check('the host composes command execution and child control for this pressure probe',
      wanted.every(capability => health.capabilities.includes(capability)),
      health.capabilities.join(','))
    await fillAndPress(service, client, scripted, added.id, parent, children)
  } finally {
    try {
      const view = service.view(added.id)
      process.stdout.write(`  info  host before cleanup: phase=${view.phase} detail=${String(view.detail)} errorCode=${String(view.errorCode)} error=${String(view.error)}\n`)
    } catch { /* the harness may have removed it already */ }
    try {
      const log = await remoteBash(`tail -n 35 ${WORKSPACE}/../dsh-home/waypoint-agent/web.log 2>/dev/null | sed -E 's/token=[A-Za-z0-9_-]+/token=REDACTED/g; s/(Bearer|sk-)[A-Za-z0-9_.-]+/REDACTED/g'`)
      if (log.trim() !== '') process.stdout.write(`  info  isolated host log tail (redacted):\n${log.split('\n').slice(-30).join('\n')}\n`)
    } catch { /* the isolated host may have vanished */ }
    try {
      const ps = await remoteBash(`ps -eo pid,ppid,rss,stat,args | grep '${ROOT}' | grep -v grep | sed -E 's/token=[A-Za-z0-9_-]+/token=REDACTED/g' | cut -c1-260 || true`)
      process.stdout.write(`  info  isolated process before cleanup:\n${ps}\n`)
    } catch { /* diagnostic only */ }
    // Stop the isolated nohup PID, then remove the throwaway directories. The
    // scripted endpoint holds no model work; test tool processes are stopped here.
    try { await scripted.close() } catch { /* already closed */ }
    try { await service.remove(added.id) } catch { /* best effort once the run ends */ }
    try { await service.dispose() } catch { /* may already be disposed */ }
    try {
      const state = JSON.parse(await remoteBash(`cat ${config.remoteStateFile} 2>/dev/null || true`)) as { pid?: unknown }
      if (typeof state.pid === 'number') await remoteBash(`kill -TERM ${String(state.pid)} 2>/dev/null || true; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 ${String(state.pid)} 2>/dev/null || break; sleep 1; done; kill -KILL ${String(state.pid)} 2>/dev/null || true`)
    } catch { /* only the PID recorded in this run's isolated state is ever signalled */ }
    try { await remoteBash(`rm -rf ${ROOT} 2>/dev/null || true`) } catch { /* recorded by the runner if SSH blipped */ }
  }
}

async function fillAndPress(
  service: RemoteHostsService,
  client: ReturnType<RemoteHostsService['agentFor']>,
  scripted: ScriptedEndpoint,
  hostId: string,
  parent: string,
  children: string[],
): Promise<void> {
  const runnerCount = async (): Promise<number> => {
    const count = await remoteBash(`ps -eo args= | awk '$1 == "${RUNNER}-child" { n += 1 } END { print n + 0 }'`)
    return Number(count.trim())
  }
  void client
  const totalToolCalls = (facts: ScriptedFacts): number => Object.values(facts.byModel).reduce((sum, model) => sum + model.toolCalls, 0)
  const settledBefore = async (): Promise<number> => {
    let settled = 0
    for (const childId of children) {
      const observed = await service.observeRemoteSubagent(hostId, parent, childId)
      if (observed.state !== 'running') settled += 1
    }
    return settled
  }
  process.stdout.write(`  info  filling ${String(COUNT)} real activations under one parent\n`)
  const fillStarted = Date.now()
  // Bound startup bursts: prove the real shell is pending for small cohorts
  // before growing to the retained working set. Start earlier requests without
  // waiting; only the small readiness polls are serialized.
  for (let index = 0; index < COUNT; index += 1) {
    const started = await service.startRemoteSubagent(hostId, parent, {
      label: `Pressure ${String(index + 1)}`,
      provider: 'spawn',
      delivery: 'caller',
      prompt: [{ type: 'text', text: `Pressure child ${String(index + 1)} stays on a held scripted response.` }],
    })
    children.push(started.childId)
    if (index === 0 || index === 3 || index === 15) {
      const readyDeadline = Date.now() + 60_000
      let readyCount = 0
      while (Date.now() < readyDeadline && readyCount < children.length) {
        await new Promise(resolve => setTimeout(resolve, 250))
        readyCount = await runnerCount()
      }
      process.stdout.write(`  info  cohort ${String(children.length)}: running_tools=${String(readyCount)} scripted=${JSON.stringify(scripted.requests().byModel)}\n`)
    }
    if ((index + 1) % 32 === 0) process.stdout.write(`  info  started ${String(index + 1)} / ${String(COUNT)} activations\n`)
  }
  process.stdout.write(`  info  all starts accepted in ${String(Date.now() - fillStarted)}ms; waiting for real child tools\n`)
  const deadline = Date.now() + 180_000
  let facts = scripted.requests()
  let runningTools = await runnerCount()
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500))
    facts = scripted.requests()
    runningTools = await runnerCount()
    if (runningTools === COUNT && totalToolCalls(facts) >= COUNT && facts.active === 0) break
  }
  check('every child returned a real tool call and its model HTTP response has finished',
    totalToolCalls(facts) >= COUNT && facts.active === 0 && facts.heldStreams.length === 0,
    JSON.stringify({ active: facts.active, toolCalls: totalToolCalls(facts), byModel: facts.byModel, tools: runningTools }))
  check('all 256 real shell tool executions are pending on the host', runningTools === COUNT, `runningTools=${String(runningTools)}`)
  const settledAtFull = await settledBefore()
  check('every retained receipt reports its real activation as running', settledAtFull === 0,
    `not-running=${String(settledAtFull)}`)
  const before = await service.sessions(hostId, undefined, true)
  const idsBefore = before.sessions.map(session => session.sessionId).sort()
  const factsBefore = scripted.requests()
  const refused = await service.startRemoteSubagent(hostId, parent, {
    label: 'Pressure overflow', provider: 'spawn', delivery: 'caller',
    prompt: [{ type: 'text', text: 'A request the host must never create.' }],
  }).then(() => undefined, (error: unknown) => error) as { details?: Record<string, unknown> } | undefined
  check('the next start is refused as subagent/refused with RECEIPT_LIMIT_REACHED',
    refused !== undefined && refused.details?.remoteCode === 'subagent/refused' && refused.details?.reason === 'RECEIPT_LIMIT_REACHED',
    JSON.stringify({ code: refused?.details?.remoteCode, reason: refused?.details?.reason, message: refused instanceof Error ? refused.message : String(refused) }))
  const after = await service.sessions(hostId, undefined, true)
  const idsAfter = after.sessions.map(session => session.sessionId).sort()
  facts = scripted.requests()
  check('the refused start neither reached the provider nor created a catalog Session',
    facts.toolResults === 0 && facts.active === 0 && facts.heldStreams.length === 0
      && JSON.stringify(facts.byModel) === JSON.stringify(factsBefore.byModel)
      && await runnerCount() === COUNT
      && JSON.stringify(idsAfter) === JSON.stringify(idsBefore),
    JSON.stringify({ active: facts.active, provider: facts.byModel,
      before: idsBefore.length, after: idsAfter.length }))
  const oldest = await service.observeRemoteSubagent(hostId, parent, children[0]!)
  check('the oldest running handle is still observable while the table is full', oldest.state === 'running', JSON.stringify(oldest))
  await service.disposeRemoteSubagent(hostId, parent, children[0]!)
  let released = await service.observeRemoteSubagent(hostId, parent, children[0]!)
  while (released.state === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200))
    released = await service.observeRemoteSubagent(hostId, parent, children[0]!)
  }
  const freedTools = await runnerCount()
  check('releasing one running receipt settles the activation and cancels its real tool execution',
    released.state === 'settled' && released.result?.stopReason === 'aborted' && freedTools === COUNT - 1,
    JSON.stringify({ released, runningTools: freedTools }))
  const replacement = await service.startRemoteSubagent(hostId, parent, {
    label: 'Pressure replacement', provider: 'spawn', delivery: 'caller',
    prompt: [{ type: 'text', text: 'Pressure replacement after one release.' }],
  })
  check('a start succeeds in the freed slot', replacement.childId !== '' && !children.includes(replacement.childId), replacement.childId)
  children.push(replacement.childId)
  const replacementSeen = Date.now() + 60_000
  let afterReleaseTools = 0
  while (Date.now() < replacementSeen) {
    await new Promise(resolve => setTimeout(resolve, 250))
    afterReleaseTools = await runnerCount()
    if (afterReleaseTools === COUNT) break
  }
  facts = scripted.requests()
  check('the replacement reaches the provider and stays running as the 256th real shell activation',
    afterReleaseTools === COUNT && totalToolCalls(facts) >= COUNT + 1 && facts.active === 0,
    JSON.stringify({ runningTools: afterReleaseTools, toolCalls: totalToolCalls(facts), active: facts.active }))
  const evicted = await service.observeRemoteSubagent(hostId, parent, children[0]!).then(
    value => `observed:${value.state}`, (error: unknown) => {
      const failure = error as { code?: string; details?: { remoteCode?: string } }
      return `remote:${String(failure.details?.remoteCode)} local:${String(failure.code)}`
    })
  check('the replacement evicts the oldest terminal receipt and leaves only its tombstone',
    evicted === 'remote:subagent/unknown-child local:agent/error', evicted)
  const stillTerminal = await service.observeRemoteSubagent(hostId, parent, children[1]!)
  const duplicate = await service.disposeRemoteSubagent(hostId, parent, children[0]!)
    .then(() => 'accepted', (error: unknown) => error)
  check('repeating dispose on the tombstoned receipt is accepted', duplicate === 'accepted', String(duplicate))
  check('the tombstoned disposal did not release another running activation',
    await runnerCount() === COUNT && stillTerminal.state === 'running',
    JSON.stringify({ runningTools: await runnerCount(), sibling: stillTerminal.state }))
  const snapshot = await service.sessions(hostId, undefined, true)
  check('the catalog contains the parent and all 256 real children',
    snapshot.sessions.some(session => session.sessionId === parent)
      && children.every(childId => snapshot.sessions.some(session => session.sessionId === childId)),
    JSON.stringify({ listed: snapshot.sessions.length, parentFound: snapshot.sessions.some(session => session.sessionId === parent) }))
  const newest = await service.observeRemoteSubagent(hostId, parent, replacement.childId)
  check('the replacement is still running after the duplicate dispose', newest.state === 'running', JSON.stringify(newest))
}
await main().catch((error: unknown) => { failures += 1; console.error(error) })
  .finally(() => { process.exit(failures === 0 ? 0 : 1) })
