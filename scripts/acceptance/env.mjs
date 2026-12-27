/**
 * Certify a real SSH host before any acceptance scenario runs on it.
 *
 * Every fact collected here exists because something in this repository has
 * already failed in that shape, and the failure looked like a plugin bug:
 *
 * - a profile installed with `npm install` instead of pnpm makes **every**
 *   Session resume fail with a duplicate `deployment:persona-prefix`;
 * - two `dsh web` processes sharing one `DSH_HOME` overwrite each other's
 *   `agent.json`, so discovery reports a port whose owner has just exited —
 *   observed on the first real host this harness touched;
 * - a `systemd --user` unit that exists but has no bus means the deployment is
 *   really `nohup`, and "Restart remote DSH" has no path there.
 *
 * The rules this module follows:
 *
 * - **Facts, not guesses.** Every value comes from one `bash -s` probe over the
 *   operator's own SSH configuration, and the probe is a fixed script with no
 *   interpolated user input beyond a pattern-validated profile name.
 * - **A whitelist, not a filter.** {@link readAgentState} names the fields it
 *   returns, so the bearer token in `agent.json` cannot travel by accident.
 *   Redaction covers the rest of the output.
 *
 * @module scripts/acceptance/env
 */
import { spawn } from 'node:child_process'
import { appExecutable } from '../lib/dsh-runtime.mjs'

/**
 * SSH options shared by every command this harness runs.
 *
 * `BatchMode` and `NumberOfPasswordPrompts=0` turn "would have asked for a
 * password" into an immediate failure: a harness that can block on a prompt is
 * a harness an unattended run hangs on.
 *
 * @type {readonly string[]}
 */
const SSH_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'NumberOfPasswordPrompts=0',
  '-o', 'ConnectTimeout=10',
  '-o', 'StrictHostKeyChecking=accept-new',
]

/**
 * One remote command, delivered on stdin.
 *
 * The script goes in as a stream rather than as an argument for the reason
 * `remote-forward.e2e.ts` records: a multi-line argument is re-parsed by the
 * remote login shell. Newlines are normalized because a caller on Windows can
 * hand over CRLF, and `cut -c1-80\r` is not a valid option.
 *
 * @param {string} destination SSH destination, exactly as `ssh` would accept it.
 * @param {string} script POSIX shell body.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<string>} Standard output.
 */
export async function sshRun(destination, script, options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000
  const body = script.replace(/\r\n/gu, '\n')
  return await new Promise((resolve, reject) => {
    const child = spawn('ssh', [...SSH_OPTIONS, destination, 'bash -s'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    /**
     * Finish once, and never hold the process open afterwards.
     *
     * Measured hang: `fault.restart-remote` runs a script that SIGKILLs the remote
     * agent, starts a new `dsh web`, and waits up to 60 s for its state file. When
     * that script outlived the timeout the promise rejected, the caller moved on,
     * and the run then **never exited** — `child.kill` left the stdout/stderr pipes
     * unread, and a `bash -s` whose stdout nobody drains blocks in `write(2)`. The
     * suite showed it as a scenario that had passed its assertions and then simply
     * stopped producing output.
     *
     * So: detach the listeners, destroy both streams, and kill the process. A
     * child that is still writing into a destroyed pipe gets an EPIPE and dies,
     * which `SIGKILL` makes redundant but harmless.
     *
     * @param {Error | null} error
     * @param {string} [value]
     */
    const settle = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout?.removeAllListeners()
      child.stderr?.removeAllListeners()
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (error === null) resolve(value ?? '')
      else reject(error)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      settle(new Error(`ssh ${destination} timed out after ${String(timeoutMs)}ms`))
    }, timeoutMs)
    timer.unref()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', error => {
      settle(new Error(`ssh ${destination} could not start: ${error.message}`))
    })
    child.once('close', code => {
      if (code !== 0 && stdout.trim() === '') {
        settle(new Error(`ssh ${destination} exited ${String(code)}: ${stderr.trim().slice(0, 400)}`))
        return
      }
      settle(null, stdout)
    })
    child.stdin.end(body)
  })
}

/**
 * One `dsh web` process found on the host.
 *
 * @typedef {object} RemoteProcess
 * @property {string} pid
 * @property {string} home The `DSH_HOME` it was started with, or `default` when unset.
 * @property {string} cwd
 */

/**
 * What the host says about itself.
 *
 * @typedef {object} EnvFacts
 * @property {string} os
 * @property {string} arch
 * @property {string} kernel
 * @property {string} user
 * @property {string} nodePath
 * @property {string} nodeVersion
 * @property {string} npmPrefix
 * @property {string} dshPath
 * @property {string} dshVersion
 * @property {string} pnpm
 * @property {string} python
 * @property {string} git
 * @property {string} profiles
 * @property {number} deepseekModules Packages in the profile's `@deepseek-ai` scope.
 * @property {boolean} npmLockfile A `package-lock.json` in the profile (npm damage).
 * @property {boolean} pnpmLockfile
 * @property {boolean} agentPackage `waypoint-agent/agent-package.tgz` is on the host.
 * @property {string} agentPackageVersion The build that package carries, from its
 *   manifest. Empty when the file is absent or could not be read.
 * @property {boolean} systemdBus A `systemd --user` bus is reachable for this account.
 * @property {number} tmpFreeGb
 * @property {number} homeFreeGb
 * @property {RemoteProcess[]} processes
 */

/**
 * The profile an acceptance run installs into.
 *
 * Validated before interpolation: this string reaches a shell, and the only
 * caller is a CLI flag.
 *
 * @param {string} profile
 * @returns {string} The profile name, unchanged.
 */
function safeProfile(profile) {
  if (!/^[A-Za-z0-9_-]{1,40}$/u.test(profile)) throw new Error(`unsafe profile name: ${JSON.stringify(profile)}`)
  return profile
}

/**
 * The remote DSH home as a shell word.
 *
 * Every site that reads a path under the run's `remoteDshHome` used to spell
 * `$HOME/.dsh` itself, so a scenario that declares a throwaway home
 * (`requires.pluginConfig.remoteDshHome`) read the operator's own agent in some
 * places and the run's in others — a run that measured the wrong process and
 * reported it as the right one. This is the one place that decides.
 *
 * The default is the `$HOME` expression rather than a resolved path: the home
 * is reached by the remote account's own login shell, and only that shell knows
 * where it is. A declared home is an absolute path from the scenario, and it
 * reaches a shell, so it is validated rather than trusted.
 *
 * @param {string} [remoteHome] Absolute home the run declared, or nothing.
 * @returns {string} A shell word for the home, safe inside double quotes.
 */
export function remoteHomeExpression(remoteHome) {
  if (remoteHome === undefined || remoteHome === '') return '$HOME/.dsh'
  if (!/^\/[A-Za-z0-9._/-]{1,200}$/u.test(remoteHome)) {
    throw new Error(`refusing an unsafe remote home: ${JSON.stringify(remoteHome)}`)
  }
  return remoteHome
}

/**
 * The probe.
 *
 * Emits `fact<TAB>key<TAB>value` and `proc<TAB>pid<TAB>home<TAB>cwd` lines, so
 * one parse handles both shapes and a value containing `=` stays intact.
 *
 * @param {string} profile Profile name to inspect.
 * @param {string} [remoteHome] DSH home to inspect, when the run declared one.
 * @returns {string} The shell body.
 */
function probeScript(profile, remoteHome) {
  // The profile checks are about the DSH home the *run* installs into, which is
  // not necessarily the operator's: a scenario that provisions a throwaway home
  // under `/tmp` was certifying a profile inside a home it never used.
  const home = remoteHomeExpression(remoteHome)
  return [
    'set +e',
    `WP_HOME="${home}"`,
    'say() { printf "fact\\t%s\\t%s\\n" "$1" "$2"; }',
    'say os "$(. /etc/os-release 2>/dev/null; printf "%s" "$PRETTY_NAME")"',
    'say arch "$(uname -m)"',
    'say kernel "$(uname -r)"',
    'say user "$(id -un)"',
    // One login shell for every version-manager-resolved command: nvm, fnm,
    // Volta and mise only answer under a login shell, which is the same reason
    // the installer asks the account's own shell before giving up.
    'LOGIN=$(bash -lic \'printf "NODE_PATH=%s\\nNODE_VER=%s\\nNPM_PREFIX=%s\\nDSH_PATH=%s\\nDSH_VER=%s\\nPNPM=%s\\n" "$(command -v node)" "$(node -v)" "$(npm prefix -g)" "$(command -v dsh)" "$(dsh --version)" "$(pnpm -v)"\' 2>/dev/null)',
    'printf "%s\\n" "$LOGIN" | awk -F= \'/^(NODE_PATH|NODE_VER|NPM_PREFIX|DSH_PATH|DSH_VER|PNPM)=/{k=$1; sub(/^[^=]*=/,"",$0); printf "fact\\t%s\\t%s\\n", tolower(k), $0}\'',
    'say python "$(bash -lic "python3 -V" 2>/dev/null | tail -1)"',
    'say git "$(git --version 2>/dev/null)"',
    `say profile "${safeProfile(profile)}"`,
    `say profiles "$(ls -1 "$WP_HOME/profiles" 2>/dev/null | tr "\\n" " ")"`,
    `say deepseekModules "$(ls -1 "$WP_HOME/profiles/${safeProfile(profile)}/node_modules/@deepseek-ai" 2>/dev/null | wc -l | tr -d " ")"`,
    `say npmLockfile "$(test -e "$WP_HOME/profiles/${safeProfile(profile)}/package-lock.json" && echo yes || echo no)"`,
    `say pnpmLockfile "$(test -e "$WP_HOME/profiles/${safeProfile(profile)}/pnpm-lock.yaml" && echo yes || echo no)"`,
    // The deployed agent package, not `agent.json`: the state file records what
    // was *installed at the time*, and another DSH client rewrites it on every
    // reconnect, while the tarball on disk is the build that client pushes. This
    // is the fact AGENTS.md asks an operator to compare by hand before an
    // end-to-end run; certifying it here is what makes it a gate instead of a
    // habit. `tar` is the same binary the installer unpacked with, so a host
    // that can provision can answer this; an unreadable archive answers '' and
    // is reported as "could not read" rather than as a mismatch.
    `say agentPackage "$(test -f "$WP_HOME/waypoint-agent/agent-package.tgz" && echo yes || echo no)"`,
    `say agentPackageVersion "$(tar -xzOf "$WP_HOME/waypoint-agent/agent-package.tgz" package/package.json 2>/dev/null | awk -F'"' '/"version"/{print $4; exit}')"`,
    // A unit file on disk proves nothing: without a user bus, `systemctl --user`
    // cannot run, and the deployment is really nohup.
    'say systemdBus "$(test -d /run/user/$(id -u) && echo yes || echo no)"',
    'say tmpFreeGb "$(df -Pk /tmp 2>/dev/null | awk \'NR==2{print int($4/1048576)}\')"',
    'say homeFreeGb "$(df -Pk "$HOME" 2>/dev/null | awk \'NR==2{print int($4/1048576)}\')"',
    'for p in $(pgrep -f "dsh web" 2>/dev/null); do',
    '  home=$(tr "\\0" "\\n" < "/proc/$p/environ" 2>/dev/null | grep "^DSH_HOME=" | head -1 | cut -d= -f2-)',
    '  cwd=$(readlink "/proc/$p/cwd" 2>/dev/null)',
    '  printf "proc\\t%s\\t%s\\t%s\\n" "$p" "$(test -n "$home" && echo "$home" || echo default)" "$cwd"',
    'done',
  ].join('\n')
}

/**
 * Probe one host.
 *
 * @param {string} destination SSH destination.
 * @param {{ profile?: string, remoteHome?: string, timeoutMs?: number }} [options]
 * @returns {Promise<EnvFacts>} The host's facts.
 */
export async function probe(destination, options = {}) {
  const output = await sshRun(destination, probeScript(options.profile ?? 'web', options.remoteHome), options)
  /** @type {Record<string, string>} */
  const facts = {}
  /** @type {RemoteProcess[]} */
  const processes = []
  for (const line of output.split('\n')) {
    const fields = line.split('\t')
    if (fields[0] === 'fact' && fields.length >= 3) {
      // Keys are lowercased on the way in: the probe writes `say deepseekModules …`
      // because camelCase reads best in shell, and every read below uses the
      // lowercased form. One spelling, so a `|| facts.deepseek_modules` fallback
      // never has to exist.
      facts[(fields[1] ?? '').toLowerCase()] = fields.slice(2).join('\t')
      continue
    }
    if (fields[0] === 'proc' && fields.length >= 4) {
      processes.push({ pid: fields[1] ?? '', home: fields[2] ?? '', cwd: fields[3] ?? '' })
    }
  }
  return {
    os: facts.os ?? '',
    arch: facts.arch ?? '',
    kernel: facts.kernel ?? '',
    user: facts.user ?? '',
    nodePath: facts.node_path ?? '',
    nodeVersion: facts.node_ver ?? '',
    npmPrefix: facts.npm_prefix ?? '',
    dshPath: facts.dsh_path ?? '',
    dshVersion: facts.dsh_ver ?? '',
    pnpm: facts.pnpm ?? '',
    python: facts.python ?? '',
    git: facts.git ?? '',
    profiles: facts.profiles ?? '',
    deepseekModules: Number(facts.deepseekmodules ?? '0'),
    npmLockfile: facts.npmlockfile === 'yes',
    pnpmLockfile: facts.pnpmlockfile === 'yes',
    agentPackage: facts.agentpackage === 'yes',
    agentPackageVersion: facts.agentpackageversion ?? '',
    systemdBus: facts.systemdbus === 'yes',
    tmpFreeGb: Number(facts.tmpfreegb ?? '0'),
    homeFreeGb: Number(facts.homefreegb ?? '0'),
    processes,
  }
}

/**
 * The agent's own state file, minus its secret.
 *
 * Fields are named on purpose. `agent.json` carries the bearer token the whole
 * agent API trusts; a `cat` of it has already leaked other secrets in this
 * repository's tooling once, so the token is never read here at all.
 *
 * @typedef {object} AgentState
 * @property {boolean} present
 * @property {string} agentVersion
 * @property {string} dshVersion
 * @property {number} port
 * @property {number} pid
 * @property {boolean} pidAlive
 * @property {string} startedAt
 */

/**
 * Read the remote agent's state, whitelisted.
 *
 * @param {string} destination SSH destination.
 * @param {{ remoteHome?: string, timeoutMs?: number }} [options]
 * @returns {Promise<AgentState>} The state, or `present: false` when absent.
 */
export async function readAgentState(destination, options = {}) {
  const statePath = `${remoteHomeExpression(options.remoteHome)}/waypoint-agent/agent.json`
  const script = [
    'set +e',
    `AJ="${statePath}"`,
    'if [ ! -f "$AJ" ]; then echo "state=absent"; exit 0; fi',
    'echo "state=present"',
    'python3 - "$AJ" <<"PY"',
    'import json, os, sys',
    'try:',
    '    d = json.load(open(sys.argv[1]))',
    'except Exception:',
    '    print("agent.parse=failed")',
    '    raise SystemExit(0)',
    'pid = d.get("pid")',
    'alive = "no"',
    'if isinstance(pid, int) and os.path.isdir("/proc/%d" % pid): alive = "yes"',
    'for k in ("agentVersion", "dshVersion", "port", "pid", "startedAt", "updatedAt"):',
    '    print("agent.%s=%s" % (k, d.get(k)))',
    'print("agent.pidAlive=%s" % alive)',
    'PY',
  ].join('\n')
  const output = await sshRun(destination, script, options)
  /** @type {Record<string, string>} */
  const fields = {}
  for (const line of output.split('\n')) {
    const index = line.indexOf('=')
    if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1)
  }
  const present = fields.state === 'present'
  return {
    present,
    agentVersion: fields['agent.agentVersion'] ?? '',
    dshVersion: fields['agent.dshVersion'] ?? '',
    port: Number(fields['agent.port'] ?? '0') || 0,
    pid: Number(fields['agent.pid'] ?? '0') || 0,
    pidAlive: fields['agent.pidAlive'] === 'yes',
    startedAt: fields['agent.startedAt'] ?? '',
  }
}

/**
 * Requirements a scenario places on an environment.
 *
 * @typedef {object} Requirements
 * @property {string} [dshVersion] Exact DSH version the build targets.
 * @property {boolean} [agent] The remote agent must be installed and live.
 * @property {boolean} [singleProcess] At most one `dsh web` **on the host**. The
 *   per-`DSH_HOME` rule is always enforced; this is the stricter fact a scenario
 *   states when it needs the machine to itself.
 * @property {'agent' | 'host' | 'ui' | 'desktop'} [driver] Which driver must run the scenario.
 * @property {boolean} [model] The scenario sends a prompt, which spends a real model call.
 * @property {boolean} [scriptedModel] The scenario talks to its own scripted
 *   model endpoint instead of a real provider, so no `--allow-model` gate applies.
 * @property {boolean} [localScriptedModel] The scenario talks to the driver's
 *   in-process scripted endpoint on the local Host's loopback, injected as the
 *   throwaway profile's default model. Used for local model tools such as the
 *   `remote_*` family; no real provider call and no `--allow-model` gate.
 * @property {boolean} [fault] The scenario changes the host on purpose (a restart), so
 *   `run.identity-stable` reports `skipped` instead of failing.
 * @property {boolean} [noHost] Boot the driver's host **without registering the SSH
 *   destination** on it, so the states that only exist before a host is added can be
 *   reached. Screenshots of a first use are one example; another is the refusal an
 *   action owes when there is nothing to act on.
 * @property {string | false} [agentVersion] The exact `dsh-waypoint-agent` build the
 *   host must carry, so the run measures one build on both sides of the tunnel.
 *   `run.mjs` fills it from the agent bundled in the plugin archive this run
 *   installs; a scenario names it only to pin an older one, and `false` opts out
 *   for a run that measures provisioning itself.
 * @property {Record<string, unknown>} [pluginConfig] Plugin settings the scenario needs.
 * @property {readonly string[]} [officialBundles] Optional official bundles
 *   installed and selected natively in the throwaway local profile only.
 * @property {Record<string, unknown>} [localModelConfig] Local provider profiles
 *   seeded into the throwaway `ui` host's `llm-pi-ai` row for a model-source
 *   switch test; not sent to the plugin.
 */

/**
 * The verdict on an environment.
 *
 * @typedef {object} Certification
 * @property {'ok' | 'invalid'} status
 * @property {string[]} problems Why the environment cannot be used.
 * @property {string[]} warnings Facts worth reporting that do not block.
 */

/**
 * Judge the facts against the scenario's requirements.
 *
 * `invalid` is deliberately a separate outcome from a failed check: an
 * environment problem is not a product defect, and reporting one as the other
 * is the single most expensive mistake an automated acceptance run can make.
 *
 * @param {EnvFacts} facts
 * @param {AgentState} state
 * @param {Requirements} requirements
 * @returns {Certification} The certification.
 */
export function certify(facts, state, requirements) {
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const warnings = []

  const nodeMajor = Number(/^v(\d+)/u.exec(facts.nodeVersion)?.[1] ?? '0')
  if (facts.nodePath === '') problems.push('no node on the login shell PATH (version managers need a login shell)')
  else if (nodeMajor > 0 && nodeMajor < 22) problems.push(`node ${facts.nodeVersion} is older than 22.19`)
  if (facts.dshPath === '') problems.push('no `dsh` on the login shell PATH')
  if (requirements.dshVersion !== undefined && facts.dshVersion !== requirements.dshVersion) {
    problems.push(`dsh ${facts.dshVersion || '<unknown>'} != required ${requirements.dshVersion}`)
  }

  // The npm-vs-pnpm damage: a pnpm profile has no `@deepseek-ai` scope directory
  // and no package-lock.json.
  if (facts.deepseekModules > 0) {
    problems.push(`profile has ${String(facts.deepseekModules)} packages under node_modules/@deepseek-ai (installed by hand)`)
  }
  if (facts.npmLockfile) problems.push('profile carries a package-lock.json (npm install, not pnpm)')

  // The `desktop` carrier drives a real application, so a machine without one
  // cannot run the scenario — and that is an environment fact, not a product
  // defect. Reporting it as `invalid` is what keeps a missing Electron away from
  // the verdict the run is actually about.
  if (requirements.driver === 'desktop' && appExecutable?.() === undefined) {
    problems.push('the desktop driver needs the DSH Desktop application; set DSH_APP_EXECUTABLE')
  }

  // One `dsh web` per DSH_HOME. Two write the same agent.json, so the recorded
  // port can belong to a process that has already exited.
  /** @type {Map<string, number>} */
  const byHome = new Map()
  for (const process of facts.processes) byHome.set(process.home, (byHome.get(process.home) ?? 0) + 1)
  for (const [home, count] of byHome) {
    if (count > 1) problems.push(`${String(count)} dsh web processes share DSH_HOME=${home} (they overwrite one agent.json)`)
  }
  // The same rule across every home is what a scenario can ask for. A second
  // process in *another* home is usually the operator's own agent and harmless —
  // which is why this is not the default — but a scenario that restarts the
  // remote, or reads `agent.json` from one home while another client is managing
  // it, cannot tell which process answered. `requires.singleProcess` is how it
  // says so; without the requirement the fact is not checked at all.
  //
  // The restart scenarios declare it, and a throwaway `remoteDshHome` does not
  // remove the reason: `fault.restart-remote` and `fault.stop-remote-gracefully`
  // kill a process and wait for a replacement, which cannot be measured while
  // another client is restarting something on the same machine — and every
  // reachable test host runs a production `~/.dsh` managed by one. Moving to a
  // throwaway home took the operator's agent out of the blast radius; it did not
  // take the ambiguity out of "who restarted what".
  if (requirements.singleProcess === true && facts.processes.length > 1) {
    problems.push(
      `${String(facts.processes.length)} dsh web processes are running; this scenario declares `
      + 'requires.singleProcess (at most one on the host)',
    )
  }
  if (facts.processes.length === 0) warnings.push('no dsh web process is running; provisioning or a restart is required')

  if (!facts.systemdBus) warnings.push('no systemd --user bus: the deployment is nohup, so a restart re-runs the nohup launch rather than a unit')
  // Not a per-scenario requirement: the harness itself cannot answer without it.
  // `readAgentState` parses `agent.json` with a `python3` heredoc, `agentRoute`
  // speaks the agent's own HTTP through one, and `fault.restart-remote` reads and
  // kills the host's pid through one — and `run.mjs` calls `readAgentState`
  // *before* this function runs. Without `python3` the read yields an empty pid,
  // which surfaces as "agent.json records pid 0, which is not running": a
  // confident diagnosis of a defect that is not there, on every scenario that
  // declares `requires.agent`.
  if (facts.python === '') {
    problems.push('python3 is missing on the host; the harness reads agent.json, calls the agent routes and restarts the host through it')
  }
  if (facts.tmpFreeGb > 0 && facts.tmpFreeGb < 2) warnings.push(`/tmp has ${String(facts.tmpFreeGb)} GB free`)

  // One build on both sides of the tunnel. `AGENTS.md` states this as a rule and
  // `docs/contributing/acceptance.md` explains how the harness enforces it; it was the one
  // precondition of an acceptance run that nothing enforced. The failure it
  // prevents is silent rather than red: a scenario then measures the plugin from
  // this checkout against an agent another client pushed, and a protocol drift
  // between the two halves reads as a product defect in whichever half reports it.
  //
  // The comparison is the version, and only when a requirement names one. A
  // checkout with no packed plugin archive cannot be certified against anything,
  // so it refuses rather than passing on an empty comparison.
  //
  // `pluginConfig.autoProvision: true` is the exception, and it is not one of
  // convenience: the driver then reconciles the agent to this build on connect,
  // so a stale package is not a fact the run will measure — it is a fact the run
  // is about to replace. Every other shape gets the refusal, including the
  // harness default (`autoProvision: false`), where nothing in the run installs
  // anything and a stale agent therefore stays stale for all of it.
  if (requirements.agentVersion !== undefined) {
    const replaces = requirements.pluginConfig?.autoProvision === true
    /** @param {string} message */
    const find = message => {
      if (replaces) warnings.push(`${message} (replaced on connect: the run provisions with autoProvision)`)
      else problems.push(message)
    }
    if (requirements.agentVersion === '') {
      find('this checkout has no plugin archive to read an agent build from: run `pnpm build` and `node scripts/release/release-plugin.mjs`')
    } else if (!facts.agentPackage) {
      find('the host holds no waypoint-agent/agent-package.tgz: the agent was never provisioned there')
    } else if (facts.agentPackageVersion === '') {
      find('could not read the version of the host\'s waypoint-agent/agent-package.tgz')
    } else if (facts.agentPackageVersion !== requirements.agentVersion) {
      find(
        `the host carries agent ${facts.agentPackageVersion}, the plugin archive this run installs carries ${requirements.agentVersion}`
        + ' (re-provision through the plugin before the run measures a mixed build)',
      )
    }
    // `agent.json` is written by whichever process started, so it can still name a
    // build the package on disk no longer is — that is the "desktop overwrote it"
    // fingerprint documented in docs/contributing/acceptance.md, and only the package decides.
    if (state.present && state.agentVersion !== '' && state.agentVersion !== facts.agentPackageVersion) {
      warnings.push(
        `agent.json records ${state.agentVersion} but the deployed package is ${facts.agentPackageVersion || '<unreadable>'}`,
      )
    }
  }

  if (requirements.agent === true) {
    // A run that provisions on connect is about to create this state, so "never
    // provisioned" is not a fact it will measure — it is a fact it will replace. This
    // is the same exception the build comparison above takes, and for the same reason.
    //
    // Without it a scenario cannot declare a isolated remote home at all: a throwaway
    // `remoteDshHome` starts empty by definition, so the gate refused every such run
    // for the absence it was designed to create.
    const replaces = requirements.pluginConfig?.autoProvision === true
    if (!state.present) {
      const message = 'the remote agent state file is absent: the host has never been provisioned'
      if (replaces) warnings.push(`${message} (created on connect: the run provisions with autoProvision)`)
      else problems.push(message)
    } else if (!state.pidAlive) {
      // A throwaway home outlives its process: the next run finds the previous
      // agent's state naming a pid that is gone. With autoProvision the connect
      // that follows replaces the agent anyway, so this is not a fact the run
      // will measure — the same reason an absent file is a warning there.
      const message = `agent.json records pid ${String(state.pid)}, which is not running`
      if (replaces) warnings.push(`${message} (replaced on connect: the run provisions with autoProvision)`)
      else problems.push(message)
    }
  }

  return { status: problems.length === 0 ? 'ok' : 'invalid', problems, warnings }
}
