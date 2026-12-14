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
 * Three sites judge a run, and they are separate on purpose:
 *
 * 1. a verb's own `exact(...)` call, for an invariant of the call itself;
 * 2. `step.expect` in the scenario, folded by `applyExpect`;
 * 3. `scenario.judged`, which a reader finishes with `--judge` (or `--resume`).
 *
 * All three land in one `checks` array under different id prefixes, so a run
 * reports them together and a scenario may record the same fact twice without
 * the second copy silently replacing the first.
 *
 * {@link VERBS} is assembled from four modules, split by the medium a verb needs
 * rather than by the prefix in its name:
 *
 * - this file — `env`, `agent`, `workspace`, `remote`, `session`, `mirror`,
 *   `model`: plain SSH and authenticated HTTP;
 * - `ui-verbs.mjs` — `ui.*`, which needs a Chromium page;
 * - `forward-verbs.mjs` — `forward.*` plus the fixture server it opens;
 * - `fault-verbs.mjs` — `fault.*` and `host.*`, which kill and restart processes or
 *   take the connection down and bring it back.
 *
 * The two prefix exceptions are deliberate: `remote.*` stays here because it is
 * a plain host action, and `host.*` lives with the faults — `host.wait-connected`
 * because the wait is only necessary after one, and `host.disconnect` /
 * `host.connect` because they take a working host down on purpose. {@link VERBS}
 * asserts that no two registries claim the same key, so a duplicate fails at
 * import instead of silently overriding.
 *
 * @module scripts/acceptance/verbs
 */
import { exact, skipped } from './checks.mjs'
import { readAgentState, remoteHomeExpression } from './env.mjs'
import { sshRun } from './env.mjs'
import { FAULT_VERBS } from './fault-verbs.mjs'
import { FORWARD_VERBS } from './forward-verbs.mjs'
import { redact } from './redact.mjs'
import { UI_VERBS } from './ui-verbs.mjs'
import { requireApi } from './verb-context.mjs'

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
 * @property {Record<string, unknown>} args Per-step arguments from the scenario.
 * @property {Record<string, unknown>} scratch Values one step hands to the next.
 *   Keys in use, and who writes them: `remoteSessionId` / `localSessionId`
 *   (`session.create`), `blankLocalSessionId` (`session.blank`), `newSessionId`
 *   (`session.awaitNew`), and `sessionIds` (`session.list` with `record: true`).
 *   Every reader takes `args.<name>` first, so a scenario can override what the
 *   previous step recorded; `compare: true` / `useNew` / `blank` are the three
 *   arguments that choose between those sources.
 * @property {import('./drivers/host.mjs').HostApi | undefined} api Present only under the `host`/`ui`/`desktop` drivers.
 * @property {import('@playwright/test').Page | undefined} page Present under `ui` (a browser) and `desktop` (the shell).
 * @property {import('@playwright/test').Browser | undefined} [browser] The Playwright handle
 *   behind `page`. A verb that captures what a click opened needs the context, not
 *   the page: a claimed window is a sibling of the clicked document, and asking the
 *   clicked page for its children finds nothing.
 * @property {'web' | 'desktop' | undefined} [carrier] Which host rendered `page`. A verb that
 *   opens an address must read this: the two hosts deliver differently, so "did it
 *   work" has a different observable answer in each.
 * @property {(() => Promise<import('@playwright/test').Page>) | undefined} [reattach]
 *   Present under `desktop` only. A delivery the shell hands to the OS browser
 *   destroys the window this run drives, so a later step that needs a page asks for
 *   a fresh one rather than failing on a closed target.
 * @property {(() => Promise<string>) | undefined} [restart] Present under the `web`
 *   carrier only, because the host process is the driver's own child there. It stops
 *   that host and starts it again on the same home, resolving with the new address;
 *   a `desktop` run gets `undefined` and the verb that needs it refuses with the
 *   reason, since restarting that host means restarting the application.
 * @property {string | undefined} hostLogPath The DSH host's own log, for diagnosing a failure.
 * @property {string} outDir Where a ui verb writes its screenshots.
 * @property {string} [remoteHome] The isolated remote home this run talks to, when
 *   the scenario declares one. Absent means the operator's own `~/.dsh`.
 */

/**
 * @typedef {(context: VerbContext) => Promise<Record<string, unknown>>} Verb
 */

/**
 * The remote Session a step should act on.
 *
 * `args.sessionId` wins; `useNew` selects the one `session.awaitNew` recorded; the
 * rest of the time it is the Session `session.create` created. `session.prompt` and
 * `mirror.lookup` read `scratch.remoteSessionId` directly instead: they must not
 * treat "whatever ran last" as "the Session I meant".
 *
 * @param {VerbContext} context
 * @returns {string} the id, or `''` when nothing recorded one.
 */
function remoteSessionIdFor(context) {
  return String(
    context.args.sessionId
    ?? (context.args.useNew === true ? context.scratch.newSessionId : context.scratch.remoteSessionId)
    ?? '',
  )
}

/**
 * A step argument as a non-empty string.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function requireArg(value, label) {
  if (typeof value !== 'string' || value === '') throw new Error(`scenario is missing ${label}`)
  return value
}

/**
 * The title a workspace registered at this path gets when the Host mints one.
 *
 * The Host names a workspace after its directory, which is the name every scenario
 * then looks the row up by. Reusing a registration has to agree with that, or the two
 * paths through `workspace.create` produce rows with different names.
 *
 * @param {string} path Remote absolute directory.
 * @returns {string}
 */
function requirePathBasename(path) {
  const name = path.replace(/\/+$/u, '').split('/').pop() ?? ''
  if (name === '') throw new Error(`a remote path needs a directory name: ${JSON.stringify(path)}`)
  return name
}

/**
 * A remote absolute path safe to place in a shell word.
 *
 * The paths come from the runner, but this is the one place a scenario string
 * reaches a remote shell, so the shape is checked rather than trusted.
 *
 * @param {string} path
 * @returns {string}
 */
function safeRemotePath(path) {
  if (!/^\/[A-Za-z0-9._/-]{1,200}$/u.test(path)) throw new Error(`refusing an unsafe remote path: ${JSON.stringify(path)}`)
  return path
}

/**
 * Poll a remote read until it settles, tolerating a request that fails in flight.
 *
 * `timeoutMs` on the polling verbs means "how long may this take", not "how long
 * until the first error ends it" — and the difference is what made three verbs
 * flaky. Each pass is an SSH round trip, so one can fail for reasons that say
 * nothing about the fact being asserted: a health check landing in the same tick,
 * a tunnel that has not finished reconnecting, a host momentarily reporting
 * `agent/unavailable`. Treating the first such failure as the answer turned a
 * transient into a verdict, and did so inconsistently — `settings-workspaces`
 * failed three steps in a row on some runs and passed the same steps on others,
 * depending only on which poll collided with the noise.
 *
 * A read that never succeeds is still a failure, and reports the error it saw
 * rather than a bare timeout: "the host is not connected" is the useful sentence,
 * and a scenario that hides it behind `timed out after 30000ms` sends the next
 * reader to the wrong place.
 *
 * @template T
 * @param {(deadline: number) => Promise<T>} read - one attempt, which may throw.
 * @param {{ settled?: (value: T) => boolean, timeoutMs: number, intervalMs?: number }} options
 *   `settled` decides when to stop; without it the first successful read wins.
 * @returns {Promise<{ value: T | undefined, lastError: unknown }>} The last value
 *   that was read (successfully or not) and any error that ended the wait.
 */
async function pollRemote(read, options) {
  const deadline = Date.now() + options.timeoutMs
  const intervalMs = options.intervalMs ?? 250
  let value
  let lastError
  let successes = 0
  for (;;) {
    try {
      const attempt = await read(deadline)
      value = attempt
      lastError = undefined
      successes += 1
      if (options.settled === undefined || options.settled(attempt)) return { value, lastError }
    } catch (error) {
      // Only remembered. The next pass may well answer, and a poll whose whole
      // purpose is to wait for an async operation must not be ended by the state
      // it is waiting through.
      lastError = error
    }
    if (Date.now() >= deadline) return { value, lastError: successes === 0 ? (lastError ?? new Error('no read completed before the deadline')) : lastError }
    await new Promise(done => setTimeout(done, intervalMs))
  }
}

/**
 * Ask the agent's own routes for its identity.
 *
 * One SSH round trip runs both requests, and the bearer token never leaves the
 * remote process: it is passed to `urllib` in memory rather than to a `curl`
 * argument, because an argv is visible in `ps` on a shared account.
 *
 * @param {string} destination
 * @param {string} route `health` or `host`.
 * @param {string} [remoteHome] The home the run declared, when it declared one.
 * @returns {Promise<{ status: number, body: Record<string, unknown> } | { error: string }>} One response.
 */
async function agentRoute(destination, route, remoteHome) {
  // The agent a scenario talks to lives in the run's home: reading the
  // operator's `~/.dsh` answered for a completely different process, and a
  // scenario that provisioned its own home was measuring someone else's agent.
  const home = remoteHomeExpression(remoteHome)
  const script = [
    'set +e',
    `AJ="${home}/waypoint-agent/agent.json"`,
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
 * The verbs that need nothing but SSH and authenticated HTTP.
 *
 * Exported separately from {@link VERBS} so a test can prove the four registries
 * do not overlap: once merged, a replaced key is indistinguishable from a key
 * that was never there.
 *
 * @type {Record<string, Verb>}
 */
export const CORE_VERBS = {
  /**
   * Probe the host and certify it against the scenario's requirements.
   *
   * The single check it adds is the gate: an environment that fails
   * certification stops the run as `environment-invalid`, not as a product
   * failure.
   */
  'env.certify': async context => {
    const facts = context.facts
    // The rule is *per DSH_HOME*: two `dsh web` processes sharing one home
    // overwrite each other's `agent.json`, which is the failure this guards
    // against. Two processes in two homes are two separate deployments, and the
    // one this run does not use (the operator's own agent, or another run's
    // throwaway home) must not fail certification — the message said "per
    // DSH_HOME" long before the count said otherwise.
    const perHome = new Map()
    for (const process of facts.processes) perHome.set(process.home, (perHome.get(process.home) ?? 0) + 1)
    const processes = Math.max(0, ...perHome.values())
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
    // The deployed agent package, reported here as the fact the whole run leans
    // on: a run whose agent is a different build is measuring two products.
    // `run.mjs` refuses such an environment before any step runs, so this check
    // documents the comparison rather than making it — a scenario that reaches
    // here has already passed the gate.
    //
    // A run that provisions on connect replaces this package before measuring
    // anything, so whatever is there now — nothing, for the throwaway home a
    // scenario declares; the previous run's build, for the second run against that
    // home — is not what this run reads. Comparing it against the archive would
    // fail the step for having done what the scenario declared, and `certify()`
    // already downgrades the same fact to a warning for this reason. What the
    // check is for — measuring a host that kept a different build — is caught
    // after the run by `run.identity-stable`, which reads the installed package.
    const wanted = context.requirements.agentVersion
    if (wanted !== undefined && facts.agentPackageVersion !== wanted
      && context.requirements.pluginConfig?.autoProvision === true) {
      skipped(
        context.checks,
        `${context.step}.core.agent-build`,
        'the host carries the agent build this checkout packed',
        `${facts.agentPackageVersion || '<none>'} is replaced on connect (autoProvision); ${wanted} is what this run installs`,
      )
    } else if (wanted !== undefined) {
      exact(
        context.checks,
        `${context.step}.core.agent-build`,
        'the host carries the agent build this checkout packed',
        facts.agentPackageVersion !== '' && facts.agentPackageVersion === wanted,
        `${facts.agentPackageVersion || '<none>'} vs ${wanted}`,
      )
    }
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
      agentPackageVersion: facts.agentPackageVersion,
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
    // A read is a snapshot, not a wait. A restarting process publishes its state
    // file before it has bound its port, and a UI that reports "connected" while
    // the agent is still coming up made the step after the click read that
    // half-written state: pid new, port 0. A scenario that needs the replacement
    // as a settled fact passes `args.until`, the same shape `session.list` uses.
    /** @type {Record<string, unknown>} */
    const until = context.args.until !== undefined && typeof context.args.until === 'object' && context.args.until !== null
      ? /** @type {Record<string, unknown>} */ (context.args.until)
      : {}
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const deadline = Date.now() + timeoutMs
    let state = await readAgentState(
      context.destination,
      context.remoteHome === undefined ? {} : { remoteHome: context.remoteHome },
    )
    for (;;) {
      const settled = Object.entries(until).every(([key, value]) => {
        if (key === 'pidChanged') return typeof context.scratch.agentPid !== 'number' || state.pid !== context.scratch.agentPid
        const field = /** @type {Record<string, unknown>} */ (state)[key]
        if (typeof value === 'object' && value !== null && 'min' in value) {
          return typeof field === 'number' && field >= Number(/** @type {{ min: number }} */ (value).min)
        }
        return field === value
      })
      if (settled || Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 500))
      state = await readAgentState(
        context.destination,
        context.remoteHome === undefined ? {} : { remoteHome: context.remoteHome },
      )
    }
    context.state = state
    // `record`/`compare` are the shape `session.count` already uses, and they are
    // what makes "the restart replaced the process" observable: the step before a
    // restart records the pid, the step after it compares. Comparing against a
    // hard-coded pid would assert about one machine's process, and comparing the
    // port would not do: a restarted host can be given the same port again.
    const recordedPid = typeof context.scratch.agentPid === 'number' ? context.scratch.agentPid : undefined
    // The build the agent reported before the fault. A recovery that reinstalls
    // answers with this build again (the plugin ships one tarball), but an
    // *upgrade* answers with a different one, and a fault scenario that changed the
    // build measured a reinstall rather than a recovery. Recording it is what lets
    // a later step tell the two apart.
    const recordedVersion = typeof context.scratch.agentVersion === 'string' ? context.scratch.agentVersion : undefined
    if (context.args.record === true) {
      context.scratch.agentPid = state.pid
      context.scratch.agentVersion = state.agentVersion
    }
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
      ...recordedPid === undefined ? {} : { pidChanged: state.pid !== recordedPid, previousPid: recordedPid },
      ...recordedVersion === undefined ? {} : { agentVersionUnchanged: state.agentVersion === recordedVersion },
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
    const answer = await agentRoute(context.destination, 'health', context.remoteHome)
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
    const answer = await agentRoute(context.destination, 'host', context.remoteHome)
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

  /**
   * How the plugin currently holds one remote workspace.
   *
   * The Settings row and the host API answer the same record; this verb reads the
   * API so a *state* assertion does not depend on pixels, while the ui steps prove
   * the click path that got there. `until` polls, because every row action starts
   * an async request whose completion is what the scenario is actually asserting.
   */
  'workspace.state': async context => {
    const api = requireApi(context)
    const path = requireArg(context.args.path, 'args.path')
    /** @type {Record<string, unknown>} */
    const until = context.args.until !== undefined && typeof context.args.until === 'object' && context.args.until !== null
      ? /** @type {Record<string, unknown>} */ (context.args.until)
      : {}
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const read = async () => {
      const rows = await api.workspaces()
      const row = rows.find(candidate => String(candidate.path ?? '') === path)
      return {
        path,
        present: row !== undefined,
        mirrored: row !== undefined && typeof row.localWorkspaceId === 'string',
        // The three states the Settings page renders. A null means the host no
        // longer lists the directory, which is not the same as "unmirrored".
        mirror: row === undefined ? null : String(row.mirror ?? ''),
        title: row === undefined ? null : String(row.title ?? ''),
        archivedSessionCount: row === undefined || typeof row.archivedSessionCount !== 'number'
          ? null
          : row.archivedSessionCount,
      }
    }
    /** @type {(state: Record<string, unknown>) => boolean} */
    const settled = state => Object.entries(until).every(([key, value]) => state[key] === value)
    const polled = await pollRemote(read, { settled, timeoutMs })
    if (polled.value === undefined) {
      // No read ever succeeded: the host is unreachable, and that is what the
      // failure should say. A bare timeout would hide it.
      throw polled.lastError instanceof Error ? polled.lastError : new Error(String(polled.lastError))
    }
    const state = polled.value
    exact(context.checks, `${context.step}.core.settled`, 'the workspace reached the expected state', settled(state), JSON.stringify(state))
    return state
  },

  /**
   * Prepare a directory on the remote host.
   *
   * `workspaceRegistry.create` registers an existing path rather than making
   * one, so a scenario that wants a workspace of its own has to create it first.
   * Idempotent by design: runs reuse one directory instead of accumulating.
   */
  'remote.mkdir': async context => {
    const path = safeRemotePath(requireArg(context.args.path, 'args.path'))
    await sshRun(context.destination, `mkdir -p '${path}' && test -d '${path}'`, { timeoutMs: 20_000 })
    // A check placed after a call cannot fail on a throw: if `mkdir` above threw,
    // `run.mjs` records `stepN.<verb>.threw` and skips this line entirely. The
    // assert therefore claims what it can — the call returned — and the detail
    // carries the path it returned.
    exact(context.checks, `${context.step}.core.created`, 'the remote mkdir call returned', true, path)
    return { path, exists: true }
  },

  /**
   * The plugin's own state, as the Settings page reads it.
   *
   * Every assertion a scenario can make about a *card* is ultimately an assertion
   * about one of these fields, and reading them through the route the panel reads
   * is what keeps a `ui` step honest: the click changes something, and the thing
   * it changed is observable here even when the pixel is ambiguous.
   *
   * Two shapes are returned on purpose:
   *
   * - `host` is the run's own host (`hosts[0]`), flattened, so a scenario writes
   *   `host.forwards.count` rather than a JSONPath;
   * - `hosts` is the raw list, for a step that needs to prove a host is *gone*.
   *
   * Nothing is asserted by the call itself beyond "it answered": a missing field
   * is the observation, and a scenario that expected it fails on the expectation
   * rather than on the verb.
   */
  /**
   * Stop this run's host process and start it again on the same home.
   *
   * The driver owns the child, so only it can do this; the verb exists so a
   * scenario can ask. What a scenario asserts afterwards is not "it restarted" but
   * the thing a restart is supposed to preserve — a locally-created blank Session
   * that has never reached the host must still promote on its first prompt.
   *
   * `carrier` must be `web`: the desktop carrier's Host is the application's own
   * child, and restarting that means stopping the application the caller started.
   */
  'session.restart-host': async context => {
    const restart = context.restart
    if (typeof restart !== 'function') {
      throw new Error('session.restart-host needs the web carrier (the desktop app owns its own Host)')
    }
    const before = String(context.args.beforeUrl ?? context.scratch.hostUrl ?? '')
    const next = await restart()
    context.scratch.hostUrl = next
    const replaced = before === '' || next !== before
    exact(
      context.checks,
      `${context.step}.core.restarted`,
      'the host came back as a new process',
      replaced,
      before === '' ? `now ${next}` : `${before} -> ${next}`,
    )
    return { url: next, replaced }
  },

  'state.view': async context => {
    const api = requireApi(context)
    // `args.until` polls until the named observations hold. A step that reads the
    // plugin state right after the page shows something is racy by construction:
    // the DOM and the service's own state settle independently, so
    // `ui.wait { selector: '.dshwp-dot-connected' }` can match while `phase` is
    // still the previous value. Measured in `host-restart-nohup`, where the dot
    // reappeared and the very next step read `connected: false`.
    const until = context.args.until !== undefined && typeof context.args.until === 'object' && context.args.until !== null
      ? /** @type {Record<string, unknown>} */ (context.args.until)
      : {}
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const deadline = Date.now() + timeoutMs
    /** @type {Record<string, any>} */
    let state = {}
    for (;;) {
      state = await api.state()
      const hosts$ = Array.isArray(state.hosts) ? state.hosts : []
      const host$ = hosts$[0] === undefined ? {} : { ...hosts$[0] }
      const phase$ = String(host$.phase ?? '')
      /** @type {Record<string, unknown>} */
      const flat = {
        connected: phase$ === 'connected',
        disconnected: phase$ === 'disconnected',
        failed: phase$ === 'error',
        phase: phase$,
        hostCount: hosts$.length,
        forwardCount: Array.isArray(host$.forwards) ? host$.forwards.length : 0,
        autoProvision: host$.autoProvision === true,
      }
      const holds = Object.entries(until).every(([key, value]) => flat[key] === value)
      if (holds || Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 500))
    }
    const hosts = Array.isArray(state.hosts) ? state.hosts : []
    /** @type {Record<string, unknown>} */
    const host = hosts[0] === undefined ? {} : { ...hosts[0] }
    const forwards = Array.isArray(host.forwards) ? host.forwards : []
    exact(context.checks, `${context.step}.core.readable`, 'the plugin state answered', true,
      `${String(hosts.length)} host(s), ${String(forwards.length)} forward(s)`)
    // Flat keys, not nested objects. The expectation dialect compares a named
    // observation, and a nested literal would be an expectation form it does not
    // have — the first draft of this verb answered `host: { connected: true }` and
    // the step failed with "unsupported expectation", which is the dialect working
    // as designed: a scenario format rich enough to express a nested comparison is
    // one nobody reads.
    const phase = String(host.phase ?? '')
    return {
      hostCount: hosts.length,
      hostIds: hosts.map(row => String((/** @type {Record<string, unknown>} */ (row)).id ?? '')),
      hosts,
      phase,
      connected: phase === 'connected',
      disconnected: phase === 'disconnected',
      failed: phase === 'error',
      label: String(host.label ?? ''),
      sshTarget: String(host.sshTarget ?? ''),
      agentVersion: String((/** @type {Record<string, unknown>} */ (host.hostInfo ?? {})).agentVersion ?? ''),
      dshVersion: String((/** @type {Record<string, unknown>} */ (host.hostInfo ?? {})).dshVersion ?? ''),
      modelSource: String(host.modelSource ?? ''),
      autoProvision: host.autoProvision === true,
      updateAvailable: host.dshUpdate !== null && host.dshUpdate !== undefined,
      forwardCount: forwards.length,
      forwardPorts: forwards.map(row => Number((/** @type {Record<string, unknown>} */ (row)).remotePort ?? 0)),
      fileRouting: String((/** @type {Record<string, unknown>} */ (state.fileRouting ?? {})).status ?? ''),
      workingDirectoryRouting: String((/** @type {Record<string, unknown>} */ (state.workingDirectoryRouting ?? {})).status ?? ''),
      agentToolsHosts: (/** @type {Record<string, unknown>} */ (state.agentTools ?? {})).hosts === true,
      agentToolsWorkspaces: (/** @type {Record<string, unknown>} */ (state.agentTools ?? {})).workspaces === true,
      agentToolsSessions: (/** @type {Record<string, unknown>} */ (state.agentTools ?? {})).sessions === true,
      mirroredWorkspaceCount: Array.isArray(state.mirroredWorkspaceIds) ? state.mirroredWorkspaceIds.length : 0,
    }
  },

  /**
   * Write a fixture file on the host, so a remote file panel has something to show.
   *
   * The file panel is a read of *the host's* disk; a scenario that wants to assert
   * the panel shows remote content needs content that only exists there. The text
   * is written through `base64` rather than a heredoc because the payload crosses
   * `bash -s` on stdin, where quoting a `$` or a backtick would change what the
   * shell receives instead of what the file contains.
   */
  'remote.write': async context => {
    const path = safeRemotePath(requireArg(context.args.path, 'args.path'))
    const text = String(context.args.text ?? '')
    const encoded = Buffer.from(text, 'utf8').toString('base64')
    await sshRun(
      context.destination,
      `mkdir -p "$(dirname '${path}')" && printf '%s' '${encoded}' | base64 -d > '${path}' && test -f '${path}'`,
      { timeoutMs: 20_000 },
    )
    const echo = await sshRun(context.destination, `cat '${path}'`, { timeoutMs: 20_000 })
    exact(context.checks, `${context.step}.core.written`, 'the remote file holds the text that was written',
      echo === text, `${String(echo.length)} chars at ${path}`)
    return { path, bytes: Buffer.byteLength(text, 'utf8'), roundTrip: echo === text }
  },

  /**
   * The workspaces the remote host already has.
   *
   * Answers for the remote registry, not the local sidebar: `localWorkspaceId`
   * appears only for a workspace this run has already mirrored.
   */
  'workspace.list': async context => {
    const api = requireApi(context)
    const rows = await api.workspaces()
    exact(context.checks, `${context.step}.core.listed`, 'the workspace listing returned', true, `${String(rows.length)} workspace(s)`)
    const wanted = typeof context.args.path === 'string' ? context.args.path : ''
    const row = wanted === '' ? undefined : rows.find(candidate => String(candidate.path ?? '') === wanted)
    return {
      count: rows.length,
      paths: rows.map(candidate => String(candidate.path ?? '')),
      ids: rows.map(candidate => String(candidate.workspaceId ?? '')),
      // Which workspaces this Host has mirrored, so a scenario can assert the
      // difference between "the remote still has it" and "the sidebar still shows it".
      mirroredCount: rows.filter(candidate => typeof candidate.localWorkspaceId === 'string').length,
      ...wanted === '' ? {} : {
        path: wanted,
        present: row !== undefined,
        mirrored: row !== undefined && typeof row.localWorkspaceId === 'string',
      },
    }
  },

  /**
   * Register a workspace remotely, reusing it when the path is already known.
   *
   * Reuse rather than re-create is what keeps repeated runs from filling the
   * remote registry with one entry per invocation.
   */
  'workspace.create': async context => {
    const api = requireApi(context)
    const path = requireArg(context.args.path, 'args.path')
    const existing = (await api.workspaces()).find(row => String(row.path ?? '') === path)
    if (existing !== undefined) {
      const workspaceId = String(existing.workspaceId ?? '')
      context.scratch.workspaceId = workspaceId
      exact(context.checks, `${context.step}.core.registered`, 'the workspace registration returned a row', true, `reused ${workspaceId}`)
      // A reused registration keeps whatever title a previous run left on it, and
      // every later step in a scenario finds the row by that title — the sidebar's
      // accessible name is the title, so a leftover `renamed-by-acceptance` makes a
      // `ui.wait` for the directory name time out for a full minute while the row is
      // right there. Restoring the name is what makes "create a workspace at this
      // path" mean the same thing whether or not the path was already registered.
      const wanted = requirePathBasename(path)
      const current = String(existing.title ?? '')
      if (current !== wanted) {
        await api.call('host/workspace/rename', { hostId: api.hostId, workspaceId, title: wanted })
      }
      return { path, created: false, workspaceId, reused: true, titleRestored: current !== wanted }
    }
    const created = await api.createWorkspace(path)
    const workspaceId = String(created.workspaceId ?? '')
    context.scratch.workspaceId = workspaceId
    exact(context.checks, `${context.step}.core.registered`, 'a workspace for the run path exists', workspaceId !== '', workspaceId)
    return { path, created: true, workspaceId, reused: false }
  },

  /**
   * Create a remote session and let the plugin mirror it.
   *
   * The route is `host/session/create`, which runs the remote create and then
   * asks the mirror for a local projection — the "remote first, local added"
   * path, not the lazy one a blank Session takes on its first prompt.
   */
  'session.create': async context => {
    const api = requireApi(context)
    const workspaceId = String(context.args.workspaceId ?? context.scratch.workspaceId ?? '')
    if (workspaceId === '') throw new Error('session.create needs args.workspaceId or a preceding workspace.create')
    const created = await api.createSession({ workspaceId })
    const remoteSessionId = String(created.sessionId ?? '')
    const localSessionId = typeof created.localSessionId === 'string' ? created.localSessionId : ''
    context.scratch.remoteSessionId = remoteSessionId
    context.scratch.localSessionId = localSessionId
    exact(context.checks, `${context.step}.core.remote`, 'the host created a remote session', remoteSessionId !== '', remoteSessionId)
    exact(context.checks, `${context.step}.core.local`, 'the plugin projected it into a local Session', localSessionId !== '', localSessionId)
    return { remoteSessionId, localSessionId, mirrored: localSessionId !== '' }
  },

  /**
   * Ask the plugin which remote session a local Session follows.
   *
   * This is the lookup the dev-server click uses, so it answers the question a
   * caller actually asks: given what the sidebar shows, which machine owns it.
   */
  'mirror.lookup': async context => {
    const api = requireApi(context)
    const localSessionId = String(
      context.args.localSessionId
      ?? (context.args.blank === true ? context.scratch.blankLocalSessionId : context.scratch.localSessionId)
      ?? '',
    )
    if (localSessionId === '') throw new Error('mirror.lookup needs args.localSessionId or a preceding session.create')
    const target = await api.mirrorFor(localSessionId)
    const mirrored = target !== null
    exact(context.checks, `${context.step}.core.mirrored`, 'the local Session maps to a remote one', mirrored, mirrored ? String(target.remoteSessionId) : 'no mirror record')
    return {
      mirrored,
      hostId: mirrored ? String(target.hostId) : '',
      remoteSessionId: mirrored ? String(target.remoteSessionId) : '',
      matchesCreated: mirrored && String(target.remoteSessionId) === String(context.scratch.remoteSessionId ?? ''),
    }
  },

  /**
   * Read the remote session's committed log.
   *
   * The counts are what a mirror has to keep up with, so they are reported
   * separately from the events themselves.
   */
  'session.snapshot': async context => {
    const api = requireApi(context)
    const sessionId = remoteSessionIdFor(context)
    if (sessionId === '') throw new Error('session.snapshot needs args.sessionId, args.useNew, or a preceding session.create')
    const limit = typeof context.args.limit === 'number' ? context.args.limit : undefined
    // `args.until` polls until the named observations hold, which a step that
    // asserts a *count* needs: `session.await` answers on the first matching event,
    // and a turn's events look exactly like its predecessor's, so the wait returns
    // while the next turn is still in flight and the count read immediately after
    // is one short. Measured: `promptCount: 1` for a list that ended up with two.
    const until = context.args.until !== undefined && typeof context.args.until === 'object' && context.args.until !== null
      ? /** @type {Record<string, unknown>} */ (context.args.until)
      : {}
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const deadline = Date.now() + timeoutMs
    /** @type {Record<string, unknown>} */
    let snapshot = {}
    for (;;) {
      snapshot = await api.snapshot(sessionId, limit)
      const seen = Array.isArray(snapshot.events) ? snapshot.events : []
      const holds = Object.entries(until).every(([key, value]) => {
        if (key === 'promptCount') return countPrompts(seen) === value
        if (key === 'eventCount') return seen.length === value
        if (typeof value === 'object' && value !== null && 'min' in value) {
          const field = key === 'promptCount' ? countPrompts(seen) : seen.length
          return field >= Number(/** @type {{ min: number }} */ (value).min)
        }
        return true
      })
      if (holds || Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 500))
    }
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const types = [...new Set(events.map(event => (isRecord(event) ? String(event.type ?? '') : '')))]
    exact(context.checks, `${context.step}.core.readable`, 'the snapshot call returned', true, `${String(events.length)} event(s)`)
    return {
      eventCount: events.length,
      types,
      truncated: snapshot.truncated === true,
      lastSeq: events.reduce((last, event) => (isRecord(event) && typeof event.seq === 'number' && event.seq > last ? event.seq : last), -1),
      // Attachments are what a prompt carries beyond text; counting them here is
      // what lets a scenario assert "the file crossed the tunnel" without pinning
      // the exact part shape, which is DSH's to change.
      attachmentParts: countAttachments(events),
      // The two Session-log facts a mirrored row renders but never shows as text of
      // its own: the title the *host* accepted, and the model selection a turn ran
      // under. Both are ordinary events in the log, so reading them here is the
      // same replay the sidebar does — no extra route, no plugin-side state.
      title: lastEventData(events, 'session/title', 'title'),
      model: lastEventData(events, 'model/selection', 'model'),
      selectionSeq: lastEventSeq(events, 'model/selection'),
      // The permission state, as the host's own log records it.
      //
      // A preset switch writes three durable keys, and a scenario has to be able to
      // see that they arrived: `sandboxMode` is what actually decides whether a tool
      // may write on the host, and `permissionPreset` is the name a picker shows. Both
      // are ordinary replayed events, so reading them here is the same replay the
      // sidebar does — no extra route, no plugin-side state.
      sandboxMode: lastEventData(events, 'sandbox/mode', 'mode'),
      permissionPreset: lastEventData(events, 'permission/preset', 'preset'),
      approvalPolicy: lastEventData(events, 'approval/policy', 'policy'),
      // The approval audit pair, counted rather than assumed.
      //
      // An approval that reached the card and travelled back leaves two durable
      // events in the *host's* log: `approval/asked` when the tool call blocked,
      // and `approval/decided` when the answer landed. Counting them here is what
      // lets a scenario distinguish the three ways this can look identical from
      // outside: the model never called a tool that needed approval (0/0), the
      // card appeared but the decision never returned (1/0), and the round trip
      // completed (1/1). `session.approval` only proves the policy was recorded —
      // it cannot see any of those.
      approvalAsked: events.filter(event => isRecord(event) && String(event.type ?? '') === 'approval/asked').length,
      approvalDecided: events.filter(event => isRecord(event) && String(event.type ?? '') === 'approval/decided').length,
      userMessageCount: events.filter(event => isRecord(event) && String(event.type ?? '') === 'user/message').length,
      // The count a multi-turn assertion actually wants.
      //
      // `userMessageCount` counts every `user/message` event, and DSH injects three
      // `<system-reminder>` user messages alongside each real prompt, so one prompt
      // answers 4 and two answer 6. A scenario asserting `=== 2` against that field
      // is asserting the reminder count, which is DSH's to change and not what the
      // step means. This filters to messages the user typed: `data.source.kind`
      // is `user` for those and `system` for an injected reminder, and a message
      // with no `source` is treated as the user's (the shape older agents write).
      promptCount: countPrompts(events),
      // The goal facts a scenario can check without folding anything itself.
      //
      // `goalRounds` counts the automatic continuation messages, the ones whose
      // `source.kind` is `goal`. They are the *only* event that advances the goal
      // fold's round counter, and a replay filter that drops them makes the next
      // `goal/change` fail its counter check — which the fold then latches for the
      // life of the log. So the two numbers below are the invariant: a change may
      // not claim more rounds than the log can show.
      goalRounds: events.filter(event => {
        if (!isRecord(event) || String(event.type ?? '') !== 'user/message') return false
        const source = isRecord(event.data) ? event.data.source : undefined
        return isRecord(source) && String(source.kind ?? '') === 'goal'
      }).length,
      // The last change's own numbers, read in one place: `roundsStarted` is a
      // number rather than a string, so the generic string reader next to this
      // would silently answer `null` for it.
      ...lastGoalChange(events),
      // The invariant itself, as one boolean a scenario can assert without doing
      // arithmetic: a `goal/change` may not claim more rounds than the transcript
      // holds goal-sourced messages for. `true` here means the replay dropped a
      // round, which is the failure that latches the fold permanently.
      goalRoundsShort: (() => {
        const { goalRoundsStarted } = lastGoalChange(events)
        if (goalRoundsStarted === null) return false
        const rounds = events.filter(event => {
          if (!isRecord(event) || String(event.type ?? '') !== 'user/message') return false
          const source = isRecord(event.data) ? event.data.source : undefined
          return isRecord(source) && String(source.kind ?? '') === 'goal'
        }).length
        return rounds < goalRoundsStarted
      })(),
      // A question has no audit pair like an approval's asked/decided. The
      // observable is the `tool/result` that closes the `ask_user_question` call:
      // until the human answers, that call blocks and the log holds the
      // `tool/call` with no result after it. Counting the results of the calls
      // the log itself names is what lets a scenario tell "the model asked and
      // nobody answered" (0) from "the answer came back" (1) without pinning the
      // answer text, which is the model's to choose.
      questionAnswered: countQuestionResults(events),
    }
  },

  /**
   * Wait for the remote session a UI action caused.
   *
   * The composer's first send materialises the remote Session, so the scenario has
   * to find *that* id among the ones the workspace already holds — "the latest" is
   * the wrong answer on any host that has been used before.
   */
  'session.awaitNew': async context => {
    const api = requireApi(context)
    const workspaceId = typeof context.args.workspaceId === 'string' ? context.args.workspaceId : undefined
    const baseline = Array.isArray(context.scratch.sessionIds) ? context.scratch.sessionIds.map(String) : []
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 90_000
    const deadline = Date.now() + timeoutMs
    /** @type {string[]} */
    let newIds = []
    while (Date.now() < deadline) {
      const rows = await api.sessions(workspaceId ?? String(context.scratch.workspaceId ?? ''))
      const ids = rows.map(row => String(row.sessionId ?? ''))
      newIds = ids.filter(candidate => !baseline.includes(candidate))
      if (newIds.length > 0) break
      await new Promise(done => setTimeout(done, 750))
    }
    const appeared = newIds.length > 0
    if (appeared) context.scratch.newSessionId = newIds[0]
    exact(
      context.checks,
      `${context.step}.core.appeared`,
      'the composer created a remote Session',
      appeared,
      appeared ? newIds.join(', ') : `no new session within ${String(timeoutMs)}ms (baseline ${String(baseline.length)})`,
    )
    return { appeared, newSessionId: newIds[0] ?? '', newIds }
  },

  /**
   * Poll the remote log until it contains the event types a step is waiting for.
   *
   * A prompt is accepted before the event it produces is committed, so "the host
   * said yes" and "the log holds the message" are different claims. This verb is
   * the second one, and it fails with what it did see rather than with a timeout
   * and no evidence.
   */
  'session.await': async context => {
    const api = requireApi(context)
    const sessionId = remoteSessionIdFor(context)
    if (sessionId === '') throw new Error('session.await needs args.sessionId, args.useNew, or a preceding session.create')
    const wanted = Array.isArray(context.args.types) ? context.args.types.map(String) : []
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    /** @type {string[]} */
    let seen = []
    const polled = await pollRemote(async () => {
      const snapshot = await api.snapshot(sessionId, 80)
      const events = Array.isArray(snapshot.events) ? snapshot.events : []
      return [...new Set(events.map(event => (isRecord(event) ? String(event.type ?? '') : '')))]
    }, {
      settled: types => wanted.every(type => types.includes(type)),
      timeoutMs,
      intervalMs: 500,
    })
    // A read that answered at least once tells us what the log holds even when the
    // wait expired, which is the more useful failure. Only a wait that never got an
    // answer at all rethrows the transport error.
    if (polled.value === undefined && polled.lastError !== undefined) {
      throw polled.lastError instanceof Error ? polled.lastError : new Error(String(polled.lastError))
    }
    seen = polled.value ?? []
    const found = wanted.every(type => seen.includes(type))
    exact(
      context.checks,
      `${context.step}.core.appeared`,
      `the remote log contains [${wanted.join(', ')}]`,
      found,
      found ? 'seen' : `saw [${seen.join(', ')}]`,
    )
    return { found, types: seen, wanted }
  },

  /**
   * The remote session list, and whether one session is in it.
   *
   * Archived sessions are filtered out of this list by the remote agent itself
   * (`#archivedSessionIds`), which makes "is it still listed?" the observable that
   * separates "the local sidebar hid it" from "the host archived it".
   */
  'session.list': async context => {
    const api = requireApi(context)
    const workspaceId = typeof context.args.workspaceId === 'string' ? context.args.workspaceId : undefined
    // Archiving is a write that lands asynchronously: the sidebar's shortcut asks
    // the Host, the Host appends to the Session log, and the *list* changes when
    // that append is durable. A single read right after the keypress therefore
    // races the write, which is how `session-archive` failed once in a suite run
    // while passing alone.
    //
    // `args.until` says what the list must eventually answer, and the read polls
    // for it. It is the same "wait for the symptom you assert" the `ui` verbs use,
    // applied to a route, and it is opt-in so a step that wants one snapshot still
    // gets one.
    const until = context.args.until !== undefined && typeof context.args.until === 'object' && context.args.until !== null
      ? /** @type {Record<string, unknown>} */ (context.args.until)
      : {}
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    const wantedId = String(context.args.sessionId ?? context.scratch.remoteSessionId ?? '')
    // One call answers both lists, so the settlement below compares the archive set
    // and the visible set from the *same* read. Reading them separately let a step
    // settle on `contains: false` while the archive set still said the Session was
    // unarchived — the transient where the host has dropped it from the list but not
    // yet marked it archived.
    const read = async () => {
      const raw = await api.call('host/sessions', {
        hostId: api.hostId,
        ...workspaceId === undefined ? {} : { workspaceId },
      })
      return {
        rows: Array.isArray(raw.sessions) ? /** @type {Record<string, unknown>[]} */ (raw.sessions) : [],
        archived: Array.isArray(raw.archivedSessionIds) ? raw.archivedSessionIds.map(String) : [],
      }
    }
    const settled = (/** @type {{ rows: Record<string, unknown>[], archived: string[] }} */ read_) => {
      const listed = read_.rows.map(row => String(row.sessionId ?? ''))
      return Object.entries(until).every(([key, value]) => {
        if (key === 'contains') return wantedId !== '' && listed.includes(wantedId) === (value === true)
        if (key === 'count') return listed.length === value
        // Relative to what this run last recorded: an absolute count would embed the
        // operator's own Session total, which differs per host and per run.
        if (key === 'countAboveBaseline') {
          const recordedCount = Array.isArray(context.scratch.sessionIds) ? context.scratch.sessionIds.length : 0
          return listed.length >= recordedCount + Number(value)
        }
        if (key === 'archivedWanted') return wantedId !== '' && read_.archived.includes(wantedId) === (value === true)
        return true
      })
    }
    const polled = await pollRemote(read, { settled, timeoutMs, intervalMs: 500 })
    // A listing that answered at least once is the answer, even when the wait
    // expired: the counts below describe what the host actually holds. Only a wait
    // that never got an answer rethrows, because then there is nothing to report.
    if (polled.value === undefined) {
      throw polled.lastError instanceof Error ? polled.lastError : new Error(String(polled.lastError ?? 'the session listing never answered'))
    }
    /** @type {Record<string, unknown>[]} */
    let rows = polled.value.rows
    /** @type {string[]} */
    let ids = rows.map(row => String(row.sessionId ?? ''))
    /** @type {string[]} */
    let archivedNow = polled.value.archived
    exact(context.checks, `${context.step}.core.listed`, 'the session listing returned', true, `${String(ids.length)} session(s)`)
    // `record` / `compare` are how a scenario states "this step added nothing"
    // without the runner having to remember values between steps.
    const recorded = typeof context.scratch.sessionCount === 'number' ? context.scratch.sessionCount : undefined
    const recordedIds = Array.isArray(context.scratch.sessionIds) ? context.scratch.sessionIds.map(String) : undefined
    if (context.args.record === true) {
      context.scratch.sessionCount = ids.length
      context.scratch.sessionIds = ids
    }
    // A new session's id is how a scenario finds the one *it* caused: the workspace
    // already holds sessions from earlier runs, so "the last one" is the wrong guess.
    const newIds = recordedIds === undefined ? [] : ids.filter(candidate => !recordedIds.includes(candidate))
    if (newIds.length > 0) context.scratch.newSessionId = newIds[0]
    // The host's archive set travels beside the list, and it is the only place an
    // archived Session remains visible: `sessions` deliberately leaves them out so
    // they stay out of the sidebar. An archive assertion that read only `ids`
    // would therefore pass for a Session that was *deleted*, which is why the set
    // is observed here rather than inferred from the list shrinking. It comes from
    // the same read the settlement used, so the two facts in one verdict are never
    // from two different instants.
    const archived = archivedNow
    return {
      count: ids.length,
      ids,
      archived,
      archivedCount: archived.length,
      ...wantedId === '' ? {} : {
        sessionId: wantedId,
        contains: ids.includes(wantedId),
        archivedWanted: archived.includes(wantedId),
      },
      ...context.args.compare === true && recorded !== undefined ? { unchanged: recorded === ids.length, baseline: recorded } : {},
      ...recordedIds === undefined ? {} : { newCount: newIds.length, newIds },
    }
  },

  /**
   * Open a blank Session against a mirrored workspace.
   *
   * The contract under test is *laziness*: `startBlankSession` creates a local
   * Session and nothing on the remote, so the UI opens instantly and the remote
   * Session appears only when the first prompt materialises it.
   */
  'session.blank': async context => {
    const api = requireApi(context)
    const workspaceId = String(context.args.workspaceId ?? context.scratch.workspaceId ?? '')
    if (workspaceId === '') throw new Error('session.blank needs args.workspaceId or a preceding workspace.create')
    const created = await api.call('host/session/blank', {
      hostId: api.hostId,
      workspaceId,
      ...typeof context.args.localWorkspaceId === 'string' ? { localWorkspaceId: context.args.localWorkspaceId } : {},
    })
    const localSessionId = String(created.localSessionId ?? '')
    const remoteSessionId = typeof created.sessionId === 'string' ? created.sessionId : ''
    context.scratch.blankLocalSessionId = localSessionId
    exact(context.checks, `${context.step}.core.local`, 'a local blank Session was created', localSessionId !== '', localSessionId)
    exact(
      context.checks,
      `${context.step}.core.lazy`,
      'the blank Session created no remote Session',
      remoteSessionId === '',
      remoteSessionId === '' ? 'no remote id' : `unexpected remote id ${remoteSessionId}`,
    )
    return { localSessionId, remoteSessionId, lazy: remoteSessionId === '' }
  },

  /**
   * The model catalog a mirrored Session's menu is built from.
   *
   * The menu in the composer reads `modelDirectories`, which the plugin fills from
   * the **remote** host's catalog rather than this machine's — otherwise a mirrored
   * Session would offer models only the local side can route. Asserting the shape
   * here catches the failure that matters: a catalog bridge that silently returns
   * nothing and leaves an empty menu.
   */
  'model.catalog': async context => {
    const api = requireApi(context)
    const catalog = await api.call('host/model-catalog', { hostId: api.hostId })
    const groups = Array.isArray(catalog.groups)
      ? catalog.groups.filter(isRecord).map(group => ({
        id: String(group.id ?? ''),
        name: String(group.name ?? ''),
        models: Array.isArray(group.models) ? group.models.filter(isRecord) : [],
      }))
      : []
    const models = groups.flatMap(group => group.models)
    const routable = Array.isArray(catalog.routableProviders) ? catalog.routableProviders.map(String) : []
    const failures = Array.isArray(catalog.failures) ? catalog.failures : []
    const defaultSelection = isRecord(catalog.default) ? catalog.default : {}
    const firstModel = models[0]
    const firstGroup = groups.find(group => group.models.length > 0)
    const selection = firstGroup === undefined || firstModel === undefined
      ? undefined
      : { provider: firstGroup.id, model: String(firstModel.id ?? '') }
    if (selection !== undefined) context.scratch.selection = selection
    exact(context.checks, `${context.step}.core.models`, 'the remote catalog offers at least one model', models.length > 0, `${String(models.length)} model(s) in ${String(groups.length)} group(s)`)
    exact(context.checks, `${context.step}.core.failures`, 'the catalog reports no provider failures', failures.length === 0, failures.length === 0 ? 'none' : JSON.stringify(failures).slice(0, 200))
    return {
      groupCount: groups.length,
      modelCount: models.length,
      providers: groups.map(group => group.id),
      routableCount: routable.length,
      failureCount: failures.length,
      defaultProvider: String(defaultSelection.provider ?? ''),
      defaultModel: String(defaultSelection.model ?? ''),
      defaultRoutable: routable.includes(String(defaultSelection.provider ?? '')),
      selection,
    }
  },

  /**
   * Record a model selection for one mirrored Session.
   *
   * The selection is forwarded to the host immediately, so "accepted" means the
   * remote took it — not that a later prompt will carry it. The remote's own
   * `model/selection` event is the second half, and `session.snapshot` reports its
   * seq as `selectionSeq`; a prompt never carries a selection at all.
   */
  'session.model': async context => {
    const api = requireApi(context)
    const localSessionId = String(context.args.localSessionId ?? context.scratch.localSessionId ?? '')
    if (localSessionId === '') throw new Error('session.model needs args.localSessionId or a preceding session.create')
    const selection = context.scratch.selection
    const provider = String(context.args.provider ?? (isRecord(selection) ? selection.provider : '') ?? '')
    const model = String(context.args.model ?? (isRecord(selection) ? selection.model : '') ?? '')
    if (provider === '' || model === '') throw new Error('session.model needs a provider and model, or a preceding model.catalog')
    const accepted = await api.call('host/session/model', { localSessionId, provider, model })
    const ok = accepted.accepted === true
    exact(context.checks, `${context.step}.core.stored`, 'the plugin accepted the model selection', ok, `${provider}/${model}`)
    return { accepted: ok, provider, model }
  },

  /**
   * Send one prompt to the remote session.
   *
   * Only a scenario that declares `requires.model` reaches this: the remote
   * calls its own model with its own credentials, so it spends real tokens on
   * somebody's machine. `run.mjs` refuses such a scenario without
   * `--allow-model`.
   */
  /**
   * Run one slash command on a mirrored Session, where the Session actually lives.
   *
   * `/goal` and `/compact` act on the Session *log*, so the process that holds
   * that log has to be the one that runs them. This goes through the mirror's own
   * bridge — the same one the browser's `/` menu uses — rather than forwarding the
   * line as prompt text, which would ask the remote model to answer a command
   * instead of executing it.
   *
   * `localSessionId` is the id this host created for the mirror, not the remote
   * one: the bridge is addressed the way the composer addresses it.
   */
  /**
   * Set the approval policy on the host that owns one remote Session.
   *
   * `ask` makes the host raise `approval/request` for a tool call that needs one,
   * which the mirror's approval bridge claims and replays to a card in this page.
   * A scenario that needs that card cannot wait for the model to volunteer a write:
   * the model chooses its own tools. It can set the policy, and then the host asks.
   *
   * The policy is the *host's* record, so a step that reads it back goes through
   * `session.snapshot.approvalState` rather than assuming the write landed.
   */
  'session.approval': async context => {
    const api = requireApi(context)
    const sessionId = remoteSessionIdFor(context)
    if (sessionId === '') throw new Error('session.approval needs args.sessionId, args.useNew, or a preceding session.create')
    const policy = String(context.args.policy ?? 'ask')
    if (policy !== 'ask' && policy !== 'never') {
      throw new Error('session.approval takes args.policy "ask" or "never"')
    }
    await api.call('host/session/approval', { hostId: api.hostId, sessionId, policy })
    exact(context.checks, `${context.step}.core.accepted`, 'the host accepted the approval policy', true, policy)
    return { policy, sessionId }
  },

  'session.command': async context => {
    const api = requireApi(context)
    const localSessionId = String(context.args.localSessionId ?? context.scratch.localSessionId ?? '')
    if (localSessionId === '') {
      throw new Error('session.command needs args.localSessionId or a preceding session.create')
    }
    const line = requireArg(context.args.line, 'args.line')
    const answered = await api.command(localSessionId, line)
    const kind = String(answered?.kind ?? '')
    // `unknown` is a real answer — the remote read the line and found no such
    // command — so it has to fail here rather than be reported as a refusal. A
    // command that quietly did nothing is exactly the shape this harness exists
    // to catch.
    const settled = kind === 'settled'
    exact(context.checks, `${context.step}.core.executed`, `the host executed ${line}`,
      settled, kind === '' ? 'no answer' : kind)
    const result = isRecord(answered) && isRecord(answered.result) ? answered.result : {}
    return {
      kind,
      commandId: isRecord(answered) && typeof answered.commandId === 'string' ? answered.commandId : '',
      outcome: String(result.kind ?? ''),
      text: typeof result.text === 'string' ? result.text : '',
    }
  },

  'session.prompt': async context => {
    const api = requireApi(context)
    const sessionId = String(context.args.sessionId ?? context.scratch.remoteSessionId ?? '')
    if (sessionId === '') throw new Error('session.prompt needs args.sessionId or a preceding session.create')
    const text = requireArg(context.args.text, 'args.text')
    const answer = await api.prompt(sessionId, text)
    exact(context.checks, `${context.step}.core.accepted`, 'the host accepted the prompt', answer.accepted === true, String(answer.accepted))
    return { accepted: answer.accepted === true, text }
  },
}

/**
 * The verb registry a run dispatches through.
 *
 * The four parts are separate modules because they need different media; see the
 * module comment. The order below decides which verb wins if two parts ever claim
 * the same key — which {@link assertNoVerbCollisions} refuses instead of leaving
 * to a reader.
 *
 * @type {Record<string, Verb>}
 */
export const VERBS = {
  ...CORE_VERBS,
  // The browser half lives in its own module: same registry, different medium.
  ...UI_VERBS,
  // The forwarding half: a real `ssh -L` carrying a real payload.
  ...FORWARD_VERBS,
  // The recovery half: faults a unit test cannot schedule.
  ...FAULT_VERBS,
}

/**
 * Refuse a registry whose spreads overwrote each other.
 *
 * `{ ...a, ...b }` keeps only `b`'s value for a shared key, and a scenario that
 * names the verb still passes — the duplicate stays invisible until somebody
 * wonders why a step ran the wrong verb. A count is enough: a collision is the
 * only way the merged total comes out smaller than the sum of the parts.
 *
 * @param {readonly Record<string, Verb>[]} parts - registries merged into {@link VERBS}.
 * @param {Record<string, Verb>} merged - the merged registry.
 * @returns {void}
 * @throws when two parts claim one key.
 */
export function assertNoVerbCollisions(parts, merged) {
  const contributed = parts.reduce((total, part) => total + Object.keys(part).length, 0)
  if (Object.keys(merged).length === contributed) return
  const seen = new Set()
  /** @type {string[]} */
  const duplicates = []
  for (const part of parts) {
    for (const key of Object.keys(part)) {
      if (seen.has(key)) duplicates.push(key)
      seen.add(key)
    }
  }
  throw new Error(
    `acceptance verbs: ${duplicates.join(', ')} claimed by more than one registry; `
    + 'the later spread would silently replace the earlier verb',
  )
}

assertNoVerbCollisions([CORE_VERBS, UI_VERBS, FORWARD_VERBS, FAULT_VERBS], VERBS)

/**
 * Which registry owns which verb prefixes.
 *
 * Prefixes mostly follow the file, but some verbs are filed by what they *need*
 * rather than by their name: `remote.serve-fixture` / `remote.stop-fixture` belong
 * with `forward.*` because they open a server behind the forwarded port,
 * `remote.mkdir` is a plain host action in the core file, and the whole `host.*`
 * family lives with `fault.*` because those verbs take a working host down or
 * restart it — waiting for `connected` is only a question after one of them.
 * Listing the prefixes per file turns that from folklore into an assertion
 * (`verbs.test.mjs`): a verb whose prefix is not in its file's list fails, so
 * moving one to the wrong registry is caught.
 *
 * `state` is here for the same reason as `remote.mkdir`: it reads the plugin's own
 * document over the same authenticated route as everything else on this side, and
 * needs neither a page nor a process to kill.
 */
export const VERB_OWNERSHIP = {
  core: ['env', 'agent', 'state', 'workspace', 'remote', 'session', 'mirror', 'model'],
  ui: ['ui'],
  forward: ['forward', 'remote'],
  fault: ['fault', 'host'],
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

/**
 * Count the messages a person typed, not the reminders DSH injects.
 *
 * `userMessageCount` counts every `user/message` event, and DSH injects three
 * `<system-reminder>` user messages alongside each real prompt, so one prompt
 * answers 4 and two answer 6. This filters on `data.source.kind`: `user` for what
 * a person typed, `system` for an injected reminder, and a missing `source` counts
 * as the user's (the shape an older agent writes).
 *
 * Shared rather than inlined because `args.until` polls on it: a step that settles
 * on `promptCount` and the value it reports have to use one definition, or a poll
 * can stop on a number the assertion then computes differently.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {number} How many prompts the log records.
 */
function countPrompts(events) {
  return events.filter((event) => {
    if (!isRecord(event) || String(event.type ?? '') !== 'user/message') return false
    const data = event.data
    if (!isRecord(data)) return true
    const source = data.source
    if (!isRecord(source)) return true
    return String(source.kind ?? 'user') === 'user'
  }).length
}

/**
 * How many `tool/result` events close a call the remote logged as
 * `ask_user_question`.
 *
 * The tool is named once, in the `tool/call` that opens it; a result carries only
 * the `toolCallId` that pairs with it. Reading the pairing here is what makes the
 * count a fact about questions rather than about tools in general, and it is also
 * why this lives in the harness: a scenario should not reimplement the pairing.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {number} How many answered question calls the log holds.
 */
function countQuestionResults(events) {
  /** @type {Set<string>} */
  const questionCalls = new Set()
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/call') continue
    const data = isRecord(event.data) ? event.data : {}
    if (String(data.name ?? '') !== 'ask_user_question') continue
    const callId = data.callId
    if (typeof callId === 'string' && callId !== '') questionCalls.add(callId)
  }
  const answered = new Set()
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/result') continue
    const data = isRecord(event.data) ? event.data : {}
    const message = isRecord(data.message) ? data.message : {}
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
    if (callId !== '' && questionCalls.has(callId)) answered.add(callId)
  }
  return answered.size
}

/**
 * The `data[key]` of the last event of one type, or `null` when the log has none.
 *
 * Events arrive oldest-first, so the last match is the current value: a Session
 * renamed twice must answer with the second title, and a log that answered the
 * first would make a rename scenario pass without the second rename landing.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @param {string} type Event type.
 * @param {string} key Field inside `data`.
 * @returns {string | null}
 */
/**
 * The fields one scenario asserts about the newest `goal/change`.
 *
 * Deliberately the last event rather than a maximum: a goal's phase and counter
 * only ever move forward within a revision, and reading the tail is what makes
 * "the mirror agrees with the host" a statement about the end state rather than
 * about history.
 *
 * @param {readonly unknown[]} events the snapshot's events.
 * @returns {{ goalRoundsStarted: number | null, goalOperation: string, goalPhase: string }}
 */
function lastGoalChange(events) {
  let roundsStarted = null
  let operation = ''
  let phase = ''
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'goal/change') continue
    const data = event.data
    if (!isRecord(data)) continue
    if (typeof data.operation === 'string') operation = data.operation
    if (typeof data.roundsStarted === 'number') roundsStarted = data.roundsStarted
    const goal = data.goal
    if (isRecord(goal) && typeof goal.phase === 'string') phase = goal.phase
  }
  return { goalRoundsStarted: roundsStarted, goalOperation: operation, goalPhase: phase }
}

/**
 * Read one last string field out of a Session log's events.
 *
 * Wide on purpose: the harness reads whichever field a scenario names, and the
 * event shape belongs to the host's contract rather than to this file.
 * @param {readonly unknown[]} events the Session's events, oldest first.
 * @param {string} type the event type to match.
 * @param {string} key the field inside that event's `data`.
 * @returns the last matching string, or null when none did.
 */
function lastEventData(events, type, key) {
  let value = null
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== type) continue
    const data = event.data
    if (!isRecord(data)) continue
    const field = data[key]
    if (typeof field === 'string') value = field
  }
  return value
}

/**
 * The `seq` of the last event of one type, or `-1`.
 *
 * Needed to assert *ordering* rather than mere presence: "the model selection
 * preceded the first user message" is the whole content of the promise that a
 * choice travels with the turn, and presence alone cannot prove it.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @param {string} type Event type.
 * @returns {number}
 */
function lastEventSeq(events, type) {
  let seq = -1
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== type) continue
    if (typeof event.seq === 'number' && event.seq > seq) seq = event.seq
  }
  return seq
}

/**
 * Count file-like parts anywhere in a snapshot's events.
 *
 * Deliberately shape-agnostic: a part is "an attachment" if it carries a media
 * type plus a name or bytes, or names itself `file`. Matching one exact DSH shape
 * would make the scenario fail the day that shape gains a field, which is a change
 * the plugin is supposed to survive.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {number}
 */
function countAttachments(value, depth = 0) {
  if (depth > 6) return 0
  if (Array.isArray(value)) return value.reduce((total, entry) => total + countAttachments(entry, depth + 1), 0)
  if (!isRecord(value)) return 0
  let total = 0
  const kind = String(value.kind ?? value.type ?? '')
  const named = typeof value.name === 'string' && (typeof value.bytes === 'number' || typeof value.mimeType === 'string')
  if (kind === 'file' || kind === 'attachment' || named) total += 1
  for (const entry of Object.values(value)) {
    if (isRecord(entry) || Array.isArray(entry)) total += countAttachments(entry, depth + 1)
  }
  return total
}
