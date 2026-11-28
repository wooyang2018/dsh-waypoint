/**
 * The step vocabulary a scenario is written in.
 *
 * A verb does three things and nothing else: it collects **observations** from
 * the host, it appends the subset of checks that are true of the verb by
 * definition (a state file that is absent, a health route that does not answer),
 * and it returns the observations so the scenario can assert on them.
 *
 * Keeping assertions out of the verbs is what lets the same scenario run
 * against a fake host, a container and a real machine: the driver changes, the
 * verb → observation mapping and the scenario's expectations do not.
 *
 * This is the S1 vocabulary — environment and agent identity. Workspace,
 * session, prompt, attachment and forward verbs arrive with the drivers that
 * need them.
 *
 * @module scripts/acceptance/verbs
 */
import { exact } from './checks.mjs'
import { readAgentState } from './env.mjs'
import { sshRun } from './env.mjs'
import { redact } from './redact.mjs'

/**
 * @typedef {import('./checks.mjs').Check} Check
 * @typedef {import('./env.mjs').EnvFacts} EnvFacts
 * @typedef {import('./env.mjs').AgentState} AgentState
 * @typedef {import('./env.mjs').Requirements} Requirements
 */

/**
 * Everything a verb may read.
 *
 * @typedef {object} VerbContext
 * @property {string} step Step label, used as a check-id prefix.
 * @property {string} destination SSH destination.
 * @property {EnvFacts} facts
 * @property {AgentState} state
 * @property {Requirements} requirements
 * @property {Check[]} checks
 */

/**
 * @typedef {(context: VerbContext) => Promise<Record<string, unknown>>} Verb
 */

/**
 * Ask the agent's own routes for its identity.
 *
 * One SSH round trip runs both requests, and the bearer token never leaves the
 * remote process: it is passed to `urllib` in memory rather than to a `curl`
 * argument, because an argv is visible in `ps` on a shared account.
 *
 * @param {string} destination
 * @param {string} route `health` or `host`.
 * @returns {Promise<{ status: number, body: Record<string, unknown> } | { error: string }>} One response.
 */
async function agentRoute(destination, route) {
  const script = [
    'set +e',
    'AJ="$HOME/.dsh/waypoint-agent/agent.json"',
    'if [ ! -f "$AJ" ]; then printf "%s" \'{"error":"agent.json absent"}\'; exit 0; fi',
    'python3 - "$AJ" "$ROUTE" <<"PY"',
    'import json, sys, urllib.request, urllib.error',
    'path, route = sys.argv[1], sys.argv[2]',
    'try:',
    '    state = json.load(open(path))',
    'except Exception as error:',
    '    print(json.dumps({"error": "state unreadable: %s" % error}))',
    '    raise SystemExit(0)',
    'port = state.get("port")',
    'if not isinstance(port, int):',
    '    print(json.dumps({"error": "no port in agent.json"}))',
    '    raise SystemExit(0)',
    'url = "http://127.0.0.1:%d/dsh-waypoint-agent/api/v1/%s" % (port, route)',
    'request = urllib.request.Request(url, headers={',
    '    "authorization": "Bearer " + str(state.get("token", "")),',
    '    "x-dsh-waypoint-protocol": "1",',
    '})',
    'try:',
    '    with urllib.request.urlopen(request, timeout=5) as response:',
    '        print(json.dumps({"status": response.status, "body": json.loads(response.read().decode())}))',
    'except urllib.error.HTTPError as error:',
    '    print(json.dumps({"status": error.code, "body": {"error": "http %d" % error.code}}))',
    'except Exception as error:',
    '    print(json.dumps({"error": repr(error)[:200]}))',
    'PY',
  ].join('\n').replace('$ROUTE', route)
  const output = await sshRun(destination, script, { timeoutMs: 20_000 })
  const text = output.trim().split('\n').at(-1) ?? ''
  try {
    return JSON.parse(text)
  } catch {
    return { error: `unparseable answer: ${redact(text).slice(0, 200)}` }
  }
}

/**
 * The verb registry.
 *
 * @type {Record<string, Verb>}
 */
export const VERBS = {
  /**
   * Probe the host and certify it against the scenario's requirements.
   *
   * The single check it adds is the gate: an environment that fails
   * certification stops the run as `environment-invalid`, not as a product
   * failure.
   */
  'env.certify': async context => {
    const facts = context.facts
    const processes = facts.processes.length
    exact(
      context.checks,
      `${context.step}.core.reachable`,
      'the host answers SSH with key authentication',
      facts.user !== '',
      `${facts.user}@${facts.os}`,
    )
    exact(
      context.checks,
      `${context.step}.core.toolchain`,
      'node and dsh resolve on a login shell',
      facts.nodePath !== '' && facts.dshPath !== '',
      `node ${facts.nodeVersion || '<none>'}, dsh ${facts.dshVersion || '<none>'}`,
    )
    exact(
      context.checks,
      `${context.step}.core.profile-clean`,
      'the remote profile is pnpm-managed, not hand-installed',
      facts.deepseekModules === 0 && !facts.npmLockfile,
      `${String(facts.deepseekModules)} @deepseek-ai packages, npm lockfile ${facts.npmLockfile ? 'present' : 'absent'}`,
    )
    exact(
      context.checks,
      `${context.step}.core.process-hygiene`,
      'at most one dsh web process per DSH_HOME',
      processes <= 1,
      `${String(processes)} process(es)`,
    )
    return {
      user: facts.user,
      os: facts.os,
      arch: facts.arch,
      nodeVersion: facts.nodeVersion,
      dshVersion: facts.dshVersion,
      pnpm: facts.pnpm,
      python: facts.python,
      profileClean: facts.deepseekModules === 0 && !facts.npmLockfile,
      processCount: processes,
      systemdBus: facts.systemdBus,
      tmpFreeGb: facts.tmpFreeGb,
    }
  },

  /**
   * Re-read the agent's state and check that its recorded process is alive.
   *
   * A stale `agent.json` is the exact failure the process-hygiene rule protects
   * against: a dying `dsh web` writes its own state on the way out, so the file
   * can name a pid that no longer exists.
   */
  'agent.state': async context => {
    const state = await readAgentState(context.destination)
    context.state = state
    exact(
      context.checks,
      `${context.step}.core.present`,
      'the remote agent state file exists',
      state.present,
      state.present ? `pid ${String(state.pid)}` : 'absent — the host has never been provisioned',
    )
    exact(
      context.checks,
      `${context.step}.core.pid-alive`,
      'the pid recorded in agent.json is running',
      state.pidAlive,
      state.present ? `pid ${String(state.pid)} alive=${String(state.pidAlive)}` : 'no state file',
    )
    exact(
      context.checks,
      `${context.step}.core.port`,
      'agent.json records a listening port',
      state.port > 0,
      String(state.port),
    )
    return {
      present: state.present,
      agentVersion: state.agentVersion,
      dshVersion: state.dshVersion,
      port: state.port,
      pid: state.pid,
      pidAlive: state.pidAlive,
      startedAt: state.startedAt,
    }
  },

  /**
   * Ask `GET /health` on the remote agent.
   *
   * Runs on the host rather than through a local tunnel: the probe then needs no
   * token on this machine at all, and a tunnel failure cannot be mistaken for an
   * agent failure.
   */
  'agent.health': async context => {
    const answer = await agentRoute(context.destination, 'health')
    if ('error' in answer) {
      exact(context.checks, `${context.step}.core.reachable`, 'GET /health answers', false, answer.error)
      return { httpStatus: 0, error: answer.error }
    }
    const body = answer.body
    exact(context.checks, `${context.step}.core.reachable`, 'GET /health answers 200', answer.status === 200, String(answer.status))
    return {
      httpStatus: answer.status,
      ok: body.ok === true,
      protocolVersion: body.protocolVersion,
      agentVersion: isRecord(body.data) ? body.data.agentVersion : undefined,
      dshVersion: isRecord(body.data) ? body.data.dshVersion : undefined,
    }
  },

  /**
   * Ask `GET /host` for the full identity, including the capability list.
   *
   * Capabilities are what make version skew a decision rather than a crash, so a
   * scenario pins the ones it depends on.
   */
  'agent.info': async context => {
    const answer = await agentRoute(context.destination, 'host')
    if ('error' in answer) {
      exact(context.checks, `${context.step}.core.reachable`, 'GET /host answers', false, answer.error)
      return { httpStatus: 0, error: answer.error }
    }
    const data = isRecord(answer.body.data) ? answer.body.data : {}
    const capabilities = Array.isArray(data.capabilities) ? data.capabilities.map(String) : []
    exact(context.checks, `${context.step}.core.reachable`, 'GET /host answers 200', answer.status === 200, String(answer.status))
    exact(
      context.checks,
      `${context.step}.core.capabilities`,
      'the agent advertises a capability list',
      capabilities.length > 0,
      `${String(capabilities.length)} capabilities`,
    )
    return {
      httpStatus: answer.status,
      ok: answer.body.ok === true,
      protocolVersion: answer.body.protocolVersion,
      agentVersion: data.agentVersion,
      dshVersion: data.dshVersion,
      hostId: data.hostId,
      platform: data.platform,
      capabilities,
      capabilityCount: capabilities.length,
    }
  },
}

/**
 * Narrow an unknown to a string-keyed record.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
