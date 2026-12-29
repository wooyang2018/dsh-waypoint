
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
 * @module scripts/acceptance/verbs/verbs
 */
import { exact } from '../checks.mjs'
import { readAgentState, sshRun } from '../env.mjs'
import { FAULT_VERBS } from './fault-verbs.mjs'
import { FORWARD_VERBS } from './forward-verbs.mjs'
import { UI_VERBS } from './ui-verbs.mjs'
import { MODEL_FIXTURE_VERBS } from './model-fixture-verbs.mjs'
import { LOCAL_MODEL_VERBS } from './local-model-verbs.mjs'
import {
  agentPost,
  agentRoute,
  pollRemote,
  remoteSessionIdFor,
  requireApi,
  requireArg,
  requirePathBasename,
  safeRemotePath,
} from './verb-context.mjs'
import {
  countAttachments,
  countContinuations,
  countPrompts,
  countBashCallsWithoutDescription,
  countQuestionResults,
  toolResultCounts,
  continuationSummary,
  isRecord,
  lastEventData,
  lastEventSeq,
  lastGoalChange,
  lastApprovalOutcome,
} from '../session-events.mjs'

/**
 * @typedef {import('../checks.mjs').Check} Check
 * @typedef {import('../env.mjs').EnvFacts} EnvFacts
 * @typedef {import('../env.mjs').AgentState} AgentState
 * @typedef {import('../env.mjs').Requirements} Requirements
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
 *   (`session.awaitNew`, `session.list`), `newLocalSessionId` (`ui.sessionRows`
 *   with `recordNew: true`), `visibleSessionRows` (`ui.sessionRows` with
 *   `record: true`), and `sessionIds` (`session.list` with `record: true`).
 *   Every reader takes `args.<name>` first, so a scenario can override what the
 *   previous step recorded; `compare: true` / `useNew` / `blank` are the three
 *   arguments that choose between those sources.
 * @property {import('../drivers/host.mjs').HostApi | undefined} api Present only under the `host`/`ui`/`desktop` drivers.
 * @property {import('../local-scripted-model.mjs').LocalScriptedModel | undefined} [localModel]
 *   Present only when the scenario declares `requires.localScriptedModel: true`;
 *   the in-process endpoint the local Host calls as its model.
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
 * @property {(() => Promise<EnvFacts>) | undefined} [reprobe] A fresh SSH probe
 *   of the host under test. Present under the drivers that own a connected host;
 *   used by a step that must read state changed by provisioning.
 */

/**
 * @typedef {(context: VerbContext) => Promise<Record<string, unknown>>} Verb
 */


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
    // A run that provisions on connect replaces this package before this step
    // runs, so the pre-run probe is not what the host holds any more — nothing,
    // for the throwaway home a scenario declares; the previous run's build, for
    // the second run against that home. The claim is about the deployed build, so
    // read the package again now that the driver has connected and provisioned
    // it, instead of skipping the comparison. `certify()` still downgrades the
    // stale pre-run fact to a warning for the same reason.
    const wanted = context.requirements.agentVersion
    const reprobe = context.reprobe
    let deployed = facts.agentPackageVersion
    const provisioned = wanted !== undefined && deployed !== wanted
      && context.requirements.pluginConfig?.autoProvision === true
      && reprobe !== undefined
    if (provisioned && reprobe !== undefined) deployed = (await reprobe()).agentPackageVersion
    if (wanted !== undefined) {
      exact(
        context.checks,
        `${context.step}.core.agent-build`,
        'the host carries the agent build this checkout packed',
        deployed !== '' && deployed === wanted,
        provisioned
          ? `${facts.agentPackageVersion || '<none>'} -> ${deployed || '<none>'} after provisioning (autoProvision) vs ${wanted}`
          : `${deployed || '<none>'} vs ${wanted}`,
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
      agentPackageVersion: deployed,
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
    const hostId = String(host.id ?? '')
    if (hostId !== '' && (typeof context.scratch.hostId !== 'string' || context.scratch.hostId === '')) {
      context.scratch.hostId = hostId
    }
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
      hostId,
      hostIds: hosts.map(row => String((/** @type {Record<string, unknown>} */ (row)).id ?? '')),
      hostLabels: hosts.map(row => String((/** @type {Record<string, unknown>} */ (row)).label ?? '')),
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
   * Change the Agent tools switches through the plugin's own authenticated route.
   *
   * The Settings card's click path is covered by `settings-agent-tools`; this
   * verb exists so a scenario can change one group and immediately ask the local
   * model what the next request actually carried, without routing every assertion
   * through the settings UI.
   */
  'agent-tools.set': async context => {
    const api = requireApi(context)
    /** @type {Record<string, boolean>} */
    const patch = {}
    for (const group of ['hosts', 'workspaces', 'sessions']) {
      const value = context.args[group]
      if (typeof value === 'boolean') patch[group] = value
    }
    if (Object.keys(patch).length === 0) {
      throw new Error('agent-tools.set needs at least one of args.hosts, args.workspaces or args.sessions as a boolean')
    }
    const saved = await api.call('agent-tools', patch)
    /** @type {Record<string, boolean>} */
    const result = {
      hosts: saved.hosts === true,
      workspaces: saved.workspaces === true,
      sessions: saved.sessions === true,
    }
    exact(
      context.checks,
      `${context.step}.core.saved`,
      'the Agent tools endpoint returned the persisted switches',
      Object.entries(patch).every(([group, wanted]) => result[group] === wanted),
      `hosts=${String(result.hosts)}, workspaces=${String(result.workspaces)}, sessions=${String(result.sessions)}`,
    )
    return result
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
   * Reconcile a freshly registered isolated workspace into the mirror. This is
   * scenario preparation, equivalent to the Settings refresh, never a browser
   * input or stop action under test.
   */
  'workspace.reconcile': async context => {
    const api = requireApi(context)
    const result = await api.call('host/mirror/sync', { hostId: api.hostId })
    exact(context.checks, `${context.step}.core.reconciled`, 'the real mirror pass synchronized this run workspace', isRecord(result) && typeof result.workspaces === 'number', JSON.stringify(result ?? null))
    return result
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
      ?? (context.args.useNew === true ? context.scratch.newLocalSessionId : undefined)
      ?? (context.args.blank === true ? context.scratch.blankLocalSessionId : context.scratch.localSessionId)
      ?? '',
    )
    if (localSessionId === '') throw new Error('mirror.lookup needs args.localSessionId or a preceding session.create')
    const target = await api.mirrorFor(localSessionId)
    const mirrored = target !== null
    const remoteSessionId = mirrored ? String(target.remoteSessionId) : ''
    const newestRemoteId = String(context.scratch.newSessionId ?? '')
    exact(context.checks, `${context.step}.core.mirrored`, 'the local Session maps to a remote one', mirrored, mirrored ? String(target.remoteSessionId) : 'no mirror record')
    return {
      mirrored,
      hostId: mirrored ? String(target.hostId) : '',
      remoteSessionId,
      matchesCreated: mirrored && String(target.remoteSessionId) === String(context.scratch.remoteSessionId ?? ''),
      matchesNewest: mirrored && newestRemoteId !== '' && remoteSessionId === newestRemoteId,
    }
  },

  /**
   * Read the remote session's committed log.
   *
   * The counts are what a mirror has to keep up with, so they are reported
   * separately from the events themselves.
   */
  'session.export-guard': async context => {
    const page = context.page
    if (page === undefined) throw new Error('session.export-guard needs a browser page')
    const localSessionId = String(
      context.args.localSessionId
      ?? context.scratch.localSessionId
      ?? '',
    )
    if (localSessionId === '') throw new Error('session.export-guard needs args.localSessionId or a preceding session.create')
    const path = `/api/session.export?sessionId=${encodeURIComponent(localSessionId)}`
    const unauth = await fetch(`${new URL(page.url()).origin}${path}`, { redirect: 'manual' })
    const unauthText = await unauth.text()
    const authed = /** @type {{ status: number, text: string }} */ (await page.evaluate(async (target) => {
      const response = await fetch(target, { credentials: 'same-origin' })
      return { status: response.status, text: await response.text() }
    }, path))
    exact(
      context.checks,
      `${context.step}.core.unauthenticated-refused`,
      'an unauthenticated request is not answered with a local export',
      unauth.status === 401 || unauth.status === 403,
      String(unauth.status),
    )
    exact(
      context.checks,
      `${context.step}.core.mirror-refused`,
      'an authenticated owner request for a mirrored Session is refused by the HTTP guard',
      authed.status === 403 && authed.text.includes('mirror/unsupported'),
      `${String(authed.status)} ${authed.text.slice(0, 160)}`,
    )
    return {
      unauthStatus: unauth.status,
      unauthText: unauthText.slice(0, 160),
      authStatus: authed.status,
      authText: authed.text.slice(0, 200),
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
      const summary = /** @type {Record<string, number | string | null>} */ ({ ...continuationSummary(seen) })
      const holds = Object.entries(until).every(([key, value]) => {
        if (key === 'promptCount') return countPrompts(seen) === value
        if (key === 'eventCount') return seen.length === value
        if (key === 'continuationCount') return countContinuations(seen) === value
        const known = key in summary && typeof summary[key] === 'number' && typeof value === 'number'
        if (typeof value === 'object' && value !== null && 'min' in value) {
          const field = key === 'promptCount'
            ? countPrompts(seen)
            : key === 'continuationCount'
              ? countContinuations(seen)
              : key in summary && typeof summary[key] === 'number'
                ? summary[key]
                : seen.length
          return field >= Number(/** @type {{ min: number }} */ (value).min)
        }
        if (known) return summary[key] === value
        return true
      })
      if (holds || Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 500))
    }
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const types = [...new Set(events.map(event => (isRecord(event) ? String(event.type ?? '') : '')))]
    const continuation = continuationSummary(events)
    const selectionSeq = lastEventSeq(events, 'model/selection')
    const recordedSelectionSeq = typeof context.scratch.selectionSeq === 'number'
      ? context.scratch.selectionSeq
      : undefined
    if (context.args.recordSelection === true) context.scratch.selectionSeq = selectionSeq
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
      selectionSeq,
      ...recordedSelectionSeq === undefined
        ? {}
        : { selectionUnchanged: selectionSeq === recordedSelectionSeq },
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
      approvalOutcome: lastApprovalOutcome(events),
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
      // A continuation is an empty `retry` user message: it must neither add to
      // `promptCount` nor be mistaken for a typed prompt. The turn and attempt
      // counts are what separate a continuation from an ordinary new turn.
      continuationCount: continuation.continuationCount,
      turnStartCount: continuation.turnStartCount,
      turnEndCount: continuation.turnEndCount,
      assistantAttemptCount: continuation.assistantAttemptCount,
      assistantMessageCount: continuation.assistantMessageCount,
      lastTurnEndKind: continuation.lastTurnEndKind,
      lastTurnEndError: continuation.lastTurnEndError,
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
      // A named tool result proves the model fixture's tool use actually ran
      // and finished without error. The observations are flattened because
      // scenario expectations do not express nested objects.
      ...(() => {
        const bash = toolResultCounts(events).bash ?? { toolCalls: 0, toolResults: 0, toolErrors: 0 }
        return { bashCalls: bash.toolCalls, bashResults: bash.toolResults, bashErrors: bash.toolErrors }
      })(),
      bashOmittedDescriptionCalls: countBashCallsWithoutDescription(events),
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
   * Unarchive one Session on the remote host's own agent API, as the remote Web
   * UI would. Local mirroring only observes the result: the next sync sees the
   * Session listed again and seeds a fresh shadow from its snapshot.
   */
  'session.remote-unarchive': async context => {
    requireApi(context)
    const sessionId = remoteSessionIdFor(context)
    if (sessionId === '') throw new Error('session.remote-unarchive needs a remote Session id')
    const answer = await agentPost(
      context.destination,
      `sessions/${encodeURIComponent(sessionId)}/unarchive`,
      {},
      context.remoteHome,
    )
    exact(
      context.checks,
      `${context.step}.core.unarchived`,
      'the remote Session was unarchived',
      'status' in answer && answer.status >= 200 && answer.status < 300,
    )
    return { status: 'status' in answer ? answer.status : 0, sessionId }
  },

  /**
   * Stage a continuable real child on this run's isolated host, explicitly only
   * as scenario preparation. Browser Send and Stop remain the behaviors verified.
   */
  'session.stage-continuable-child': async context => {
    const api = requireApi(context)
    // The freshly typed main conversation was claimed by its real materialized
    // remote Session. Keep the browser's `session.awaitNew` id authoritative.
    const parentId = String(context.scratch.remoteSessionId ?? context.scratch.newSessionId ?? context.args.parent ?? '')
    const label = requireArg(context.args.label, 'args.label')
    if (parentId === '') throw new Error('session.stage-continuable-child needs a browser-materialized parent')
    const answer = await agentPost(context.destination, `sessions/${encodeURIComponent(parentId)}/subagents`, {
      provider: 'spawn',
      label,
      name: String(context.args.name ?? 'wp-child'),
      delivery: 'caller',
      prompt: [{ type: 'text', text: String(context.args.prompt ?? 'A staged continuable child fixture.') }],
    }, context.remoteHome)
    const body = 'status' in answer && isRecord(answer.body) ? answer.body : undefined
    const envelope = isRecord(body?.data) ? body.data : body
    const childId = body?.ok === true && isRecord(envelope) && typeof envelope.childId === 'string' ? envelope.childId : ''
    exact(context.checks, `${context.step}.core.staged`, 'the real host started a continuable child only for scenario preparation', childId !== '', childId || JSON.stringify(body?.error ?? body))
    if (childId === '') throw new Error('the continuable child could not be staged on the isolated host')
    context.scratch.remoteSessionId = parentId
    context.scratch.childRemoteSessionId = childId
    context.scratch.parentRemoteSessionId = parentId
    // The child's initial prompt is a real turn. Let it settle before the
    // browser opens the child, so the continuation under test is a new turn.
    const deadline = Date.now() + 60_000
    let childInitialEnded = false
    while (Date.now() < deadline) {
      const snapshot = await api.snapshot(childId, 80)
      const events = Array.isArray(snapshot.events) ? snapshot.events : []
      childInitialEnded = events.some(event => isRecord(event) && event.type === 'turn/end')
      if (childInitialEnded) break
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    exact(context.checks, `${context.step}.core.child-initial-ended`, 'the staged child initial turn settled before browser continuation', childInitialEnded, childInitialEnded ? 'turn/end observed' : 'no turn/end within 60000ms')
    // The remote catalog can expose the child a moment after its first turn
    // settles. Poll the real mirror projection until the native sidebar can
    // discover it under the browser-materialized parent.
    let childMirrored = false
    const mirrorDeadline = Date.now() + 60_000
    while (Date.now() < mirrorDeadline) {
      await api.call('host/mirror/sync', { hostId: api.hostId })
      const target = await api.mirrorFor(childId)
      if (target?.remoteSessionId === childId) {
        childMirrored = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    exact(context.checks, `${context.step}.core.mirrored`, 'the real mirror projected the staged child under its parent', childMirrored, childMirrored ? childId : 'no local mirror within 60000ms')
    // `mirrorFor` sees the durable record before the runtime has finished
    // mounting. Give the real child mirror a moment to become openable by the
    // native UI before the browser clicks its activity row.
    if (childMirrored) await new Promise(resolve => setTimeout(resolve, 12_000))
    // Staging prepares a real continuable child on the host. Browser Send and
    // Stop are the behaviors under test, not this API call.
    return { stagedOnly: true, parentId, childId, childMirrored, childInitialEnded }
  },

  /**
   * Remember the remote Session id reported by the plugin after a real browser
   * first turn materialized a blank mirror. This is a bookkeeping alias only;
   * the browser, catalog and remote log are the sources of the identity.
   */
  'session.remote-parent': async context => {
    const remoteId = typeof context.args.remoteId === 'string' && context.args.remoteId !== ''
      ? context.args.remoteId
      : String(context.scratch.newSessionId ?? '')
    if (remoteId === '') throw new Error('session.remote-parent needs a browser-materialized newSessionId')
    context.scratch.parentRemoteSessionId = remoteId
    context.scratch.remoteSessionId = remoteId
    return { parentId: remoteId }
  },

  /**
   * Inspect the real remote durable Session logs for the browser-authored
   * continuation marker and independent parent/child turn outcomes. These are
   * remote protocol snapshots, not the local mirror projection.
   */
  'session.remote-proof': async context => {
    const api = requireApi(context)
    const parentId = String(context.scratch.parentRemoteSessionId ?? context.args.parent ?? context.scratch.remoteSessionId ?? '')
    const childId = String(context.scratch.childRemoteSessionId ?? '')
    /** @param {string} id */
    const snapshotWithRetry = async id => {
      const deadline = Date.now() + 20_000
      let lastError
      while (Date.now() < deadline) {
        try {
          return await api.snapshot(id, 160)
        } catch (error) {
          lastError = error
          await new Promise(resolve => setTimeout(resolve, 500))
        }
      }
      throw lastError
    }
    const parent = parentId === '' ? undefined : await snapshotWithRetry(parentId)
    const child = childId === '' ? undefined : await snapshotWithRetry(childId)
    /** @typedef {Record<string, any>} RawEvent */
    /** @type {RawEvent[]} */
    const events = Array.isArray(child?.events) ? child.events.filter(isRecord) : []
    /** @type {RawEvent[]} */
    const parentEvents = Array.isArray(parent?.events) ? parent.events.filter(isRecord) : []
    /** @param {RawEvent} event @param {string} type */
    const hasType = (event, type) => event.type === type
    const typed = events.filter(event => hasType(event, 'turn/start') || hasType(event, 'turn/end') || hasType(event, 'user/message'))
    const sentinel = String(context.args.sentinel ?? '')
    /** @param {RawEvent} event */
    const hasText = event => {
      const content = event.data?.content
      return typeof content === 'string'
        ? content.includes(sentinel)
        : Array.isArray(content) && content.some(block => isRecord(block) && block.type === 'text' && String(block.text ?? '').includes(sentinel))
    }
    /** @param {RawEvent[]} rows @param {string} type */
    const count = (rows, type) => rows.filter(event => hasType(event, type)).length
    /** @param {RawEvent[]} rows @param {string} type */
    const kinds = (rows, type) => rows.filter(event => hasType(event, type)).map(event => event.data?.reason?.kind ?? event.data?.stopReason ?? null)
    const picked = childId !== '' && events.some(event => hasType(event, 'user/message') && hasText(event))
    const parentText = sentinel !== '' && parentEvents.some(event => hasType(event, 'user/message') && hasText(event))
    const sentinelAttachmentParts = sentinel === ''
      ? 0
      : events
        .filter(event => hasType(event, 'user/message') && hasText(event))
        .reduce((total, event) => total + countAttachments(event.data?.content ?? event.data), 0)
    if (childId !== '') exact(context.checks, `${context.step}.core.readable`, 'both real host logs answered a snapshot', parentId !== '' && parent !== undefined && child !== undefined, JSON.stringify({ parent: parentEvents.length, child: events.length }))
    if (context.args.expectMarker === true && childId !== '') {
      exact(context.checks, `${context.step}.core.received`, 'the real remote child durable log holds the marker from the browser message', picked, JSON.stringify({ child: events.length, parent: parentEvents.length }))
      exact(context.checks, `${context.step}.core.parentUntouched`, 'the parent durable log holds neither this marker nor an extra completed turn', !parentText, JSON.stringify({ parent: parentEvents.length, parentEnds: count(parentEvents, 'turn/end') }))
    }
    return {
      childId,
      parentId,
      childEvents: events.length,
      childLastSeq: events.at(-1)?.seq ?? null,
      childTurnStarts: count(typed, 'turn/start'),
      childTurnEnds: count(typed, 'turn/end'),
      childEndKinds: kinds(typed, 'turn/end').join(','),
      markerReceivedByChild: picked,
      markerReceivedByParent: parentText,
      sentinelAttachmentParts,
      parentTurns: count(parentEvents, 'turn/end'),
      parentLastSeq: parentEvents.at(-1)?.seq ?? null,
      parentEndKinds: kinds(parentEvents, 'turn/end').join(','),
      childTruncated: child?.truncated === true,
    }
  },
  /** Wait for the origin:subagent Session the real parent's delegation just made. */
  'session.await-subagent': async context => {
    const api = requireApi(context)
    const parentId = String(context.scratch.remoteSessionId ?? context.args.parent ?? '')
    if (parentId === '') throw new Error('session.await-subagent needs a preceding session.create')
    context.scratch.parentRemoteSessionId = parentId
    /** @type {Record<string, unknown>[]} */
    let children = []
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      children = (await api.sessions()).filter(row => String(row.sessionId ?? '') !== parentId
        && row.origin === 'subagent' && row.parentSession === parentId)
      if (children.length > 0) break
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    const childId = children.length === 1 ? String(children[0]?.sessionId ?? '') : ''
    exact(context.checks, `${context.step}.core.child`, 'the native parent delegation produced one subagent-origin child in the host catalog', childId !== '', JSON.stringify(children.map(row => ({ id: row.sessionId, parent: row.parentSession, origin: row.origin }))))
    if (childId === '') throw new Error('the real parent produced no unambiguous child catalog row')
    context.scratch.childRemoteSessionId = childId
    return { childId, parentId, children: children.length }
  },

  /**
   * Archive one Session on the remote host's own agent API, as the remote Web UI
   * would. This lets a scenario prepare a remote-archived Session without first
   * driving the local sidebar row.
   */
  'session.remote-archive': async context => {
    requireApi(context)
    const sessionId = remoteSessionIdFor(context)
    if (sessionId === '') throw new Error('session.remote-archive needs a remote Session id')
    const answer = await agentPost(
      context.destination,
      `sessions/${encodeURIComponent(sessionId)}/archive`,
      {},
      context.remoteHome,
    )
    exact(
      context.checks,
      `${context.step}.core.archived`,
      'the remote Session was archived',
      'status' in answer && answer.status >= 200 && answer.status < 300,
    )
    return { status: 'status' in answer ? answer.status : 0, sessionId }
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
  // The model half: a scripted model endpoint on the remote loopback.
  ...MODEL_FIXTURE_VERBS,
  // The local-model half: the in-process endpoint for tools on this Host.
  ...LOCAL_MODEL_VERBS,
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

assertNoVerbCollisions([CORE_VERBS, UI_VERBS, FORWARD_VERBS, FAULT_VERBS, MODEL_FIXTURE_VERBS, LOCAL_MODEL_VERBS], VERBS)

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
  core: ['env', 'agent', 'state', 'agent-tools', 'workspace', 'remote', 'session', 'mirror', 'model'],
  ui: ['ui'],
  forward: ['forward', 'remote'],
  fault: ['fault', 'host'],
  model: ['model'],
}
