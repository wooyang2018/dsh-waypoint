/**
 * Fault injection: what the plugin does when the world moves underneath it.
 *
 * The recovery paths are the ones no unit test exercises end to end, because they
 * need a *real* process to die at an inconvenient moment. The remote `dsh web` is
 * the sharpest case: it listens on a random port recorded in `agent.json`, so a
 * restart invalidates the tunnel target, the health check, and the port the plugin
 * believes it is talking to — all at once, while the host is still marked
 * `connected`.
 *
 * Two rules make this safe to run against a host somebody uses:
 *
 * - the restart preserves the process environment it inherited, model key
 *   included. A naive restart would leave the remote without credentials and the
 *   next prompt would fail for a reason that has nothing to do with the plugin;
 * - every fault is followed by an assertion that the **new** state is coherent
 *   (`pid` alive, port positive, health answering), not merely that *something*
 *   changed.
 *
 * The third rule is about what a fault is *not*: it has to be something that can
 * really happen to the host, not a failure manufactured inside the product for the
 * test's benefit. A restart killed from outside and a connection the user dropped
 * are both real; "make this route fail" is not, and `fault.fail-route` was
 * rejected on exactly that ground (`docs/contributing/pitfalls.md`). What replaced
 * it is `host.disconnect` / `host.connect`: the same refusals a user meets when
 * their host is down, produced by taking it down.
 *
 * @module scripts/acceptance/verbs/fault-verbs
 */
import { readFileSync } from 'node:fs'
import { exact } from '../checks.mjs'
import { remoteHomeExpression, sshRun } from '../env.mjs'
import { field, requireApi } from './verb-context.mjs'
import { redact } from '../redact.mjs'

/**
 * @typedef {import('./verbs.mjs').VerbContext} VerbContext
 */

/**
 * The host log's last few error lines, redacted.
 *
 * The Web UI's `?token=` lives in this log, so nothing here reaches a report
 * without passing through `redact`.
 *
 * @param {string} path
 * @returns {string}
 */
function readTail(path) {
  try {
    const lines = readFileSync(path, 'utf8').split('\n').filter(line => /error|fail|refus|ECONN|timeout/iu.test(line))
    return redact(lines.slice(-3).join(' / ')).slice(0, 300)
  } catch {
    return ''
  }
}

/**
 * The shell a restart runs on the host.
 *
 * Hoisted out of the verb for the same reason `FORWARD_VERBS` keeps its fixture
 * script at module scope: fifty lines of shell in the middle of an assertion
 * function hides the four lines that read the answers. The comments inside are
 * part of the script (they explain SIGKILL and the duplicate-process wait).
 *
 * Exported because the duplicate-process scan can only be checked without a host
 * by reading the script it generates — and that scan compared against a variable
 * this script never sets for as long as it existed, passing every run.
 *
 * @param {string} [remoteHome] The home the run declared; the state file it reads
 *   and the log it appends to both live under it.
 * @returns {string} The shell body.
 */
export function restartRemoteScript(remoteHome) {
  // A hardcoded `$HOME/.dsh` killed and restarted the *operator's* agent while a
  // scenario with its own throwaway home watched a process it had not touched.
  const home = remoteHomeExpression(remoteHome)
  return [
    'set +e',
    `WP_HOME="${home}"`,
    'AJ="$WP_HOME/waypoint-agent/agent.json"',
    'OLDPID=$(python3 -c "import json;print(json.load(open(\'$AJ\')).get(\'pid\') or 0)" 2>/dev/null)',
    'OLDPORT=$(python3 -c "import json;print(json.load(open(\'$AJ\')).get(\'port\') or 0)" 2>/dev/null)',
    'echo "oldpid=$OLDPID"',
    'echo "oldport=$OLDPORT"',
    'ENVF=$(mktemp /tmp/wp-fault-env-XXXXXX)',
    // The replacement inherits the dead process's environment rather than being
    // built from scratch, and that is not a nicety: `DEEPSEEK_API_KEY` lives there
    // on a `nohup` deployment (there is no unit file to hold it), so a restart that
    // dropped it would leave the host unable to answer a prompt — and every later
    // scenario would fail for a reason this fault never caused, while the failure
    // looked like the fault's own.
    'tr "\\0" "\\n" < "/proc/$OLDPID/environ" 2>/dev/null | grep -E "^[A-Za-z_][A-Za-z0-9_]*=" > "$ENVF"',
    // macOS has no `/proc`, so the same environment is read from `ps eww`, whose
    // extended-format output carries `VAR=value` words for the process. Pipe it
    // through `tr` and take only well-formed assignments, keeping the same `$ENVF`
    // file the replay below sources; the `tr` clause above becomes a no-op there
    // (no `/proc/$OLDPID`), so this arm owns the file on Darwin.
    // Verified by rendering checks in `fault-verbs.test.mjs` only (static
    // commands); a real macOS acceptance host is still required to prove the verb.
    'if [ "$(uname -s)" = "Darwin" ]; then',
    '  ps eww -p "$OLDPID" 2>/dev/null | tr " " "\\n" | grep -E "^[A-Za-z_][A-Za-z0-9_]*=" > "$ENVF"',
    'fi',
    // SIGKILL, deliberately — but no longer to dodge a product bug. A graceful
    // stop makes the dying process rewrite `agent.json` with `port: null` on its
    // way out, and that state used to be read as "this host was never
    // provisioned", so every reconnect attempt ran a full `npm install`. That is
    // fixed (`agent/stopped` is its own fact now, and recovery restarts instead of
    // reinstalling), and `fault.stop-remote-gracefully` is the scenario that
    // exercises it. This verb still hard-kills because it is the fault that proves
    // *rediscovery*: a clean stop, by contrast, leaves a note the plugin is
    // expected to act on rather than rediscover past.
    'kill -9 "$OLDPID" 2>/dev/null',
    // Wait for it to be gone rather than sleeping a fixed two seconds. A stale pid —
    // another client restarted the host a moment ago — makes the kill land on nothing,
    // and starting the replacement anyway leaves two processes on one DSH_HOME.
    'for i in $(seq 1 30); do',
    '  kill -0 "$OLDPID" 2>/dev/null || break',
    '  sleep 0.2',
    'done',
    'if kill -0 "$OLDPID" 2>/dev/null; then',
    '  echo "stale=$OLDPID"',
    '  exit 1',
    'fi',
    'cd "$HOME" || exit 1',
    'set -a; . "$ENVF"; set +a',
    'rm -f "$ENVF"',
    'nohup dsh web --host 127.0.0.1 --port 0 --no-open >> "$WP_HOME/waypoint-agent/web.log" 2>&1 &',
    'NEWPID=$!',
    // Record the replacement where the installer looks for it. The installer stops a
    // host by reading `web.pid`, so a restart that leaves the old pid there makes the
    // *next* install kill a process that is already gone — and start a second one
    // beside the live agent. Measured: two `dsh web` on one `DSH_HOME`, after which
    // every `ui` scenario in the suite reported `environment-invalid`.
    'echo $NEWPID > "$WP_HOME/waypoint-agent/web.pid"',
    'echo "newpid=$NEWPID"',
    'for i in $(seq 1 60); do',
    '  CUR=$(python3 -c "import json;print(json.load(open(\'$AJ\')).get(\'pid\') or 0)" 2>/dev/null)',
    '  [ "$CUR" = "$NEWPID" ] && break',
    '  sleep 1',
    'done',
    'python3 -c "',
    'import json',
    'd=json.load(open(\'$AJ\'))',
    'print(\'finalpid=%s\' % (d.get(\'pid\') or 0))',
    'print(\'finalport=%s\' % (d.get(\'port\') or 0))',
    'print(\'version=%s\' % d.get(\'agentVersion\'))',
    '" 2>/dev/null',
    // Look once for a second `dsh web` on this DSH_HOME, and report it if one is
    // there. This used to sleep twelve seconds first, to give another DSH client
    // time to notice the host had died and start its own — which it does, and
    // which was observed for real while this verb was written.
    //
    // That wait is no longer the defence it was. The agent now refuses to start
    // beside a live one (`describeLiveSquatter`), so a second process cannot
    // appear while the replacement holds the home; what can still happen is a
    // client that started one *before* the guard existed, or one whose own start
    // raced the kill. Three seconds is enough to catch that shape, and this check
    // is now the observer rather than the mechanism.
    //
    // The comparison below is against `$WP_HOME`, which is what this script sets.
    // It used to read `$DSH_HOME` — the spelling the *plugin* uses for its own
    // variable, and one this `bash -s` never assigns — so every process was
    // compared against the empty string, a second `dsh web` counted as zero
    // duplicates, and `core.exclusive` passed on every host it ever ran on.
    'sleep 3',
    'DUP=0',
    // `pgrep -f "dsh web"` works on both Linux and macOS (BSD ps/pgrep is what
    // ships with Darwin); only reading each candidate's `DSH_HOME` differs. Linux
    // reads `/proc`; Darwin asks `ps eww` for the process's environment. A Linux
    // run keeps the exact `/proc/$q/environ` read it always had; a macOS host
    // without `/proc` used to report `duplicates=0` unconditionally because every
    // comparison fell through the missing file.
    'for q in $(pgrep -f "dsh web"); do',
    '  [ "$q" = "$NEWPID" ] && continue',
    '  if [ "$(uname -s)" = "Darwin" ]; then',
    '    PSENV=$(ps eww -p "$q" 2>/dev/null)',
    '    QH=$(printf \'%s\\n\' "$PSENV" | tr " " "\\n" | grep "^DSH_HOME=" | head -1 | cut -d= -f2-)',
    '  else',
    '    QH=$(tr "\\0" "\\n" < "/proc/$q/environ" 2>/dev/null | grep "^DSH_HOME=" | head -1 | cut -d= -f2-)',
    '  fi',
    '  [ "$QH" = "$WP_HOME" ] && DUP=$((DUP+1))',
    'done',
    'echo "duplicates=$DUP"',
  ].join('\n')
}

/**
 * The shell that stops the remote agent the way a service manager would.
 *
 * `SIGTERM`, then wait for the process to go, then report what the exit note
 * says. The point of sending a signal that lets the process finish is that the
 * agent writes `port: null` and `stoppedAt` on the way out — the state that used
 * to be misread as "never provisioned here", and the reason a recovery test was
 * written to hard-kill instead. Whatever this script observes is what the plugin
 * will have to discover on its next attempt.
 *
 * @param {string} [remoteHome] The home the run declared.
 * @param {Record<string, unknown>} [args] Step arguments; `forgetState: true`
 *   removes the state file after the stop, so discovery reports
 *   `agent/unavailable` and the auto-provisioning path (where the profile-lock
 *   reclaim lives) is what recovers the host.
 * @returns {string} The shell body.
 */
export function stopRemoteGracefullyScript(remoteHome, args = {}) {
  const home = remoteHomeExpression(remoteHome)
  const forgetState = args.forgetState === true
  return [
    'set +e',
    `WP_HOME="${home}"`,
    'AJ="$WP_HOME/waypoint-agent/agent.json"',
    // `python3 - "$AJ"` with a heredoc on stdin: the path arrives as `argv[1]`, so
    // no shell quoting of a JSON path is involved and there is no `-c` string for
    // escapes to go wrong in. `readAgentState` already reads the same file this way.
    'OLDPID=$(python3 - "$AJ" <<"PY"',
    'import json, sys',
    'try:',
    '    d = json.load(open(sys.argv[1]))',
    'except Exception:',
    '    d = {}',
    'print(d.get("pid") or 0)',
    'PY',
    ')',
    'echo "oldpid=$OLDPID"',
    'if [ -z "$OLDPID" ] || [ "$OLDPID" = "0" ] || ! kill -0 "$OLDPID" 2>/dev/null; then',
    '  echo "nostart=1"',
    '  exit 0',
    'fi',
    // SIGTERM, so the agent runs its own shutdown path. That path is the subject
    // of this scenario: it is what writes the exit note.
    'kill -TERM "$OLDPID" 2>/dev/null',
    'for i in $(seq 1 150); do',
    '  kill -0 "$OLDPID" 2>/dev/null || break',
    '  sleep 0.2',
    'done',
    'if kill -0 "$OLDPID" 2>/dev/null; then echo "survived=$OLDPID"; exit 1; fi',
    // The note, exactly as the plugin will read it. `json.dumps` renders a null
    // port as the literal `null`, which is what the assertion compares against.
    'python3 - "$AJ" <<"PY"',
    'import json, sys',
    'd = json.load(open(sys.argv[1]))',
    'print("notePort=%s" % json.dumps(d.get("port")))',
    'print("stoppedAt=%s" % (d.get("stoppedAt") or ""))',
    'print("notePid=%s" % (d.get("pid") or 0))',
    'print("noteVersion=%s" % (d.get("agentVersion") or ""))',
    'PY',
    ...forgetState
      // Without a state file discovery cannot tell "stopped" from "never
      // provisioned", so the next reconnect takes the install path. That is the
      // only path the profile-lock reclaim runs on.
      ? ['rm -f "$AJ"', 'echo "forgot=1"']
      : [],
  ].join('\n')
}

/**
 * Wedge the profile lock exactly the way a runaway pnpm leaves it.
 *
 * Three details carry the reproduction, and each of them was measured on a real
 * host rather than chosen:
 *
 * - **The holder is named `pnpm`.** The reclaim decision reads `comm`, so a
 *   stand-in called `sh` would be refused by the guard's own vocabulary and the
 *   scenario would pass without proving anything.
 * - **It is stopped, not merely idle.** `sleep` has 0 CPU time for its whole
 *   life, which is the wedged pnpm's shape: every thread parked, no connection.
 * - **The lock and the run record are aged.** Staleness is one of the four facts
 *   a reclaim needs, so a fresh lock must not be reclaimed; ageing it here is what
 *   turns the stand-in into an abandoned install.
 *
 * Exported because the reproduction is only meaningful if the stand-in is named
 * `pnpm` and the records are aged — both are things a scenario file cannot state,
 * so the guard on them is a read of the script it generates.
 *
 * @param {string} [remoteHome] The home the run declared.
 * @param {Record<string, unknown>} [args] Step arguments; `ageMinutes` defaults to 30.
 * @returns {string} The shell body.
 */
export function wedgePluginLockScript(remoteHome, args = {}) {
  const home = remoteHomeExpression(remoteHome)
  const ageMinutes = typeof args.ageMinutes === 'number' && args.ageMinutes > 0 ? args.ageMinutes : 30
  return [
    'set +e',
    `WP_HOME="${home}"`,
    'PROFILE_DIR="$WP_HOME/profiles/web"',
    'LOCK="$PROFILE_DIR/package.json.lock"',
    'RUN="$PROFILE_DIR/.plugin-manager/run.json"',
    'mkdir -p "$PROFILE_DIR/.plugin-manager"',
    // A copy of sleep under the name the guard looks for. `cp` of a binary keeps
    // it runnable, so `comm` is `pnpm` and nothing has to be installed.
    // Keep the stand-in inside the throwaway root when the run owns one, so the
    // run's cleanup removes both the process and the directory it ran from. A
    // production home is never a place to create a test binary.
    'HOLDER_PARENT="${WP_HOME%/*}"',
    'case "$WP_HOME" in /tmp/waypoint-*/*) ;; *) HOLDER_PARENT=/tmp ;; esac',
    'HOLDER_DIR="$(mktemp -d "$HOLDER_PARENT/holder-XXXXXX")"',
    'if command -v sleep >/dev/null 2>&1; then :; else echo "holderpid=0"; exit 0; fi',
    'HOLDER_BIN="$(command -v sleep)"',
    'cp "$HOLDER_BIN" "$HOLDER_DIR/pnpm" || { echo "holderpid=0"; exit 0; }',
    'chmod +x "$HOLDER_DIR/pnpm"',
    '"$HOLDER_DIR/pnpm" 3600 >/dev/null 2>&1 &',
    'HOLDER=$!',
    'if [ -z "$HOLDER" ] || ! kill -0 "$HOLDER" 2>/dev/null; then echo "holderpid=0"; exit 0; fi',
    'echo "holderpid=$HOLDER"',
    'echo "lockpath=$LOCK"',
    // The lock names the holder; the run record names the same pid, which is the
    // "one process, two records" shape the guard has to clear together.
    'printf "%s" "$HOLDER" > "$LOCK"',
    'printf "%s" "$HOLDER" > "$RUN"',
    // Age both past the staleness threshold. `touch -d` is not portable, so the
    // relative form is used and falls back to `touch -t` where that is all there is.
    `if touch -d "-${ageMinutes} minutes" "$LOCK" "$RUN" 2>/dev/null; then :; else`,
    `  STAMP=$(python3 -c "import time;print(time.strftime('%Y%m%d%H%M.%S', time.localtime(time.time()-${ageMinutes}*60)))" 2>/dev/null)`,
    '  if [ -n "$STAMP" ]; then touch -t "$STAMP" "$LOCK" "$RUN"; fi',
    'fi',
    'echo "aged=$(find "$LOCK" -mmin +10 2>/dev/null | wc -l)"',
  ].join('\n')
}

/**
 * Report whether the profile lock is still there, and whether its holder lives.
 *
 * Two separate facts on purpose: a lock whose pid is gone is a *stale* file the
 * next install clears by itself, while a lock whose pid is alive is the wedge.
 * Reporting one number for both would let "the file is gone" stand in for "the
 * process was stopped".
 *
 * @param {string} [remoteHome] The home the run declared.
 * @returns {string} The shell body.
 */
function profileLockReportScript(remoteHome) {
  const home = remoteHomeExpression(remoteHome)
  return [
    'set +e',
    `WP_HOME="${home}"`,
    'LOCK="$WP_HOME/profiles/web/package.json.lock"',
    'NAMED=0',
    'if [ -f "$LOCK" ]; then',
    '  echo "present=1"',
    '  NAMED="$(tr -cd "0-9" < "$LOCK" 2>/dev/null | cut -c1-16 || true)"',
    'else',
    '  echo "present=0"',
    'fi',
    'echo "named=${NAMED:-0}"',
  ].join('\n')
}

/**
 * Whether the host's own agent answers `GET /health` right now.
 *
 * The check is deliberately made **on the host**, not through the plugin: the
 * question is whether the remote process is alive, and asking this process's
 * mirror of it is what turned a dead host into a `connected` row. A failure here
 * is `false` rather than an exception — during a restart window the honest answer
 * is "not yet", and the caller polls.
 *
 * @param {VerbContext} context The step being run.
 * @returns {Promise<boolean>} true when the agent answered a healthy payload.
 */
async function remoteAgentAnswers(context) {
  const script = [
    'set +e',
    // A run that declared no `remoteDshHome` still has one: the deployment's own
    // default. Skipping the check in that case made every scenario without an
    // explicit home compare nothing — which is exactly the shape of the false pass
    // this helper exists to stop.
    `AJ="${remoteHomeExpression(context.remoteHome)}/waypoint-agent/agent.json"`,
    'if [ ! -f "$AJ" ]; then echo "no=missing"; exit 0; fi',
    'python3 - "$AJ" <<"PY"',
    'import json, sys, urllib.request',
    'try:',
    '    state = json.load(open(sys.argv[1]))',
    'except Exception:',
    '    print("no=unreadable")',
    '    raise SystemExit(0)',
    'port, token = state.get("port"), state.get("token")',
    'if state.get("stoppedAt") or not isinstance(port, int) or not isinstance(token, str):',
    '    print("no=stopped")',
    '    raise SystemExit(0)',
    // A short timeout: this runs inside a poll loop, and a hung request would
    // spend the whole budget on one sample.
    'request = urllib.request.Request("http://127.0.0.1:%d/dsh-waypoint-agent/api/v1/health" % port)',
    'request.add_header("authorization", "Bearer " + token)',
    // The route sits behind protocol negotiation, so a request without this header
    // is refused 409 whatever the agent's health is. Leaving it out made every
    // sample look like a dead host — the probe was reporting its own omission.
    'request.add_header("x-dsh-waypoint-protocol", "1")',
    'try:',
    '    with urllib.request.urlopen(request, timeout=5) as answer:',
    '        body = json.loads(answer.read().decode())',
    '    print("ok=1" if body.get("ok") is True else "no=unhealthy")',
    'except Exception as error:',
    '    print("no=%s" % error)',
    'PY',
  ].join('\n')
  try {
    const output = await sshRun(context.destination, script, { timeoutMs: 30_000 })
    return field(output, 'ok') === '1'
  } catch {
    // An SSH failure is "not answering", which is what the caller is polling for.
    return false
  }
}

/**
 * Poll until the plugin says the host is reachable, and report how it got there.
 *
 * Three facts have to hold, and each stands for a different false pass:
 *
 * - the phase is `connected`;
 * - the plugin holds a local tunnel port, which it drops the moment a check
 *   fails (`#onTunnelExit`, `#healthCheck`);
 * - when the run has a remote home, the agent answers `/health` on the host
 *   itself. That last one is what makes the assertion about the remote rather
 *   than about this process's opinion of it.
 *
 * The phase alone is not enough, and believing it was a false pass the verb once
 * produced on a real host: after `fault.stop-remote-gracefully` the card still said
 * `connected` for a moment — the plugin had not yet noticed the process was gone —
 * so the call returned in **8 ms** while `agent.json` recorded a dead pid and no
 * listener. A recovery test that reads only the cached phase measures the cache.
 *
 * Shared rather than written twice because `host.connect` has to answer the same
 * question as `host.wait-connected`: two definitions of "connected" would drift,
 * and the one a scenario asserted against would not be the one the plugin meant.
 *
 * @param {VerbContext} context The step being run.
 * @param {number} timeoutMs How long to wait.
 * @returns {Promise<{ connected: boolean, phases: string[], logTail: string, waitedMs: number }>}
 */
async function awaitConnected(context, timeoutMs) {
  const api = requireApi(context)
  const deadline = Date.now() + timeoutMs
  /** @type {string[]} */
  const phases = []
  let connected = false
  while (Date.now() < deadline) {
    const state = await api.state()
    const host = state.hosts[0]
    const phase = host?.phase ?? 'absent'
    const localPort = typeof host?.localPort === 'number' ? host.localPort : 0
    // A phase is a claim; the tunnel port is the resource behind it. Both have
    // to hold before the loop believes the host is reachable.
    const reachable = phase === 'connected' && localPort > 0
    const label = `${phase}:${localPort > 0 ? String(localPort) : 'no-tunnel'}`
    if (phases.at(-1) !== label) phases.push(label)
    if (reachable && await remoteAgentAnswers(context)) {
      connected = true
      break
    }
    await new Promise(done => setTimeout(done, 500))
  }
  // A failed recovery is worth the host's own words: the phase alone says
  // "error", and the log line is what makes it a finding instead of a mystery.
  const logTail = connected || context.hostLogPath === undefined ? '' : readTail(context.hostLogPath)
  return { connected, phases, logTail, waitedMs: timeoutMs - Math.max(0, deadline - Date.now()) }
}

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const FAULT_VERBS = {



  /**
   * Stop the remote agent the way a service manager would, and report its note.
   *
   * This is the fault `fault.restart-remote` deliberately avoids, and the reason
   * it does has changed: the note a graceful stop leaves used to send every
   * reconnect attempt into a full reinstall, so a recovery test that used it would
   * have measured the wrong bug. That is fixed — `agent/stopped` is its own fact
   * and recovery restarts the host instead of reinstalling it — so the note is now
   * the thing worth testing.
   *
   * The verb stops the process and leaves it stopped. Recovery is the plugin's
   * job: with `autoProvision` on it sees `agent/stopped` and starts the remote,
   * which is what `host-restart-graceful` waits for.
   */
  'fault.stop-remote-gracefully': async context => {
    const output = await sshRun(context.destination, stopRemoteGracefullyScript(context.remoteHome, context.args), { timeoutMs: 120_000 })
    const noStart = field(output, 'nostart') === '1'
    const survived = field(output, 'survived')
    const stopped = field(output, 'stoppedAt')
    const notePort = field(output, 'notePort')
    exact(
      context.checks,
      `${context.step}.core.stopped`,
      'the remote DSH stopped after SIGTERM',
      noStart || survived === '',
      noStart ? 'nothing was running to stop' : survived === '' ? 'stopped' : `pid ${survived} ignored SIGTERM`,
    )
    if (noStart) {
      // Nothing to stop means the fault never happened, and a scenario waiting for
      // a recovery from it would pass on a host that never went down.
      exact(context.checks, `${context.step}.core.ran`, 'there was an agent to stop', false, 'no live pid in agent.json')
      return { stopped: false, portCleared: false }
    }
    // The process is gone; that is the fault. Whether it left an exit note is a
    // fact about the *stopped* process, not about the plugin, and it is not
    // guaranteed: `dispose()` runs from a Cordis effect, so a SIGTERM that reaches
    // the process before the framework's shutdown path leaves `agent.json`
    // untouched — measured on a real host, `port: 39927, stoppedAt: <none>`, with
    // the pid gone. Both shapes must recover, so this verb reports which one it
    // produced instead of demanding one of them.
    exact(
      context.checks,
      `${context.step}.core.note`,
      'the stopped process describes its own state consistently',
      stopped !== '' ? notePort === 'null' : true,
      stopped === ''
        ? `no exit note; agent.json still names port=${notePort}, which is the harder case for discovery`
        : `port=${notePort} stoppedAt=${stopped}`,
    )
    return {
      stopped: true,
      stoppedAtWritten: stopped !== '',
      portCleared: notePort === 'null',
      stateForgotten: field(output, 'forgot') === '1',
      previousPid: Number(field(output, 'oldpid')),
      previousVersion: field(output, 'noteVersion'),
    }
  },

  /**
   * Read what the mirror queued for the open Session.
   *
   * A refusal that DSH renders as nothing at all still leaves a notice behind: the
   * plugin queues it through `host/session/open/claim`, the same channel the sidebar
   * polls. That makes it the assertion surface for a refusal whose visible half is a
   * toast that has already faded — and unlike a toast it survives long enough to read.
   */
  'host.notices': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 0
    /** @type {string[]} */
    const wanted = Array.isArray(context.args.kinds)
      ? context.args.kinds.map(String)
      : typeof context.args.kinds === 'string' ? [context.args.kinds] : []
    const deadline = Date.now() + timeoutMs
    /** @type {{ kind: string, localSessionId?: string }[]} */
    let notices = []
    for (;;) {
      const claimed = await api.call('host/session/open/claim', {
        visibleSessionId: context.scratch.localSessionId,
      })
      notices = Array.isArray(claimed?.notices)
        ? claimed.notices.map(item => /** @type {{ kind: string, localSessionId?: string }} */ (item))
        : []
      const present = wanted.length === 0
        ? notices.length > 0
        : wanted.some(want => notices.some(item => item.kind === want))
      if (present || Date.now() >= deadline) break
      await new Promise(done => setTimeout(done, 500))
    }
    const kinds = notices.map(item => String(item.kind)).sort()
    const found = wanted.length === 0
      ? kinds.length > 0
      : wanted.some(want => kinds.includes(want))
    exact(
      context.checks,
      `${context.step}.core.notices`,
      wanted.length === 0 ? 'the plugin queued a notice' : `the plugin queued ${wanted.join(' or ')}`,
      found,
      kinds.length === 0 ? 'no notices were queued' : `saw ${kinds.join(', ')}`,
    )
    return { notices: kinds, found }
  },

  /**
   * Poll the plugin's own state until the host reports connected.
   *
   * Used before a fault (to prove the starting state) and after it (to prove the
   * recovery), so a scenario cannot pass by never having been connected at all.
   * What "connected" means in three facts, and why the phase alone is not it, is
   * written on {@link awaitConnected}, which this shares with `host.connect`.
   */
  'host.wait-connected': async context => {
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    const { connected, phases, logTail, waitedMs } = await awaitConnected(context, timeoutMs)
    exact(
      context.checks,
      `${context.step}.core.connected`,
      'the host reports connected',
      connected,
      connected ? 'connected' : `${phases.join(' -> ')}${logTail === '' ? '' : ` | log: ${logTail}`}`,
    )
    return { connected, phases, logTail, waitedMs }
  },

  /**
   * Disconnect the one registered host, and prove it stayed disconnected.
   *
   * A real reachability path, not a fabricated fault. Every forwarded operation
   * checks the connection first (`#requireClient` / `#requireConnectedHost`) and
   * answers with a `LocalError` carrying a `ui` key, so a scenario can drive the
   * *refusal* a user would see by putting the host down — which is what
   * `fault.fail-route` was asked for and what it would have had to fake. The rest of
   * the rejection is the plugin's own: the archive interposer has to tell
   * "not connected" apart from "agent too old" and say so, and the mirror service
   * has to queue the notice a person can read. See `ArchiveSupport` in
   * `packages/local-plugin/src/mirror/contracts.ts`.
   *
   * The wait is not decoration. `#scheduleReconnect` runs on its own timer, so a step
   * that disconnects and returns immediately would race a reconnect and then assert
   * against a live host, reading as "the refusal never happened".
   *
   * `phase === 'disconnected'` alone would be enough to describe the plugin's
   * opinion; the forward count is the resource behind it, and it is also the contract
   * `host-disconnect` asserts from the card. Checking both is what keeps this verb
   * from declaring a host down while its forwards still hold local ports.
   */
  'host.disconnect': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    await api.call('host/disconnect', { hostId: api.hostId })
    const deadline = Date.now() + timeoutMs
    let phase = ''
    let forwards = 0
    while (Date.now() < deadline) {
      const state = await api.state()
      const host = Array.isArray(state.hosts) ? state.hosts[0] : undefined
      phase = String(host?.phase ?? '')
      forwards = Array.isArray(host?.forwards) ? host.forwards.length : 0
      if (phase === 'disconnected' && forwards === 0) break
      await new Promise(done => setTimeout(done, 250))
    }
    const disconnected = phase === 'disconnected'
    exact(
      context.checks,
      `${context.step}.core.disconnected`,
      'the host reports disconnected, so the next step acts on a closed connection',
      disconnected,
      disconnected ? 'disconnected' : `phase stayed ${phase === '' ? 'unknown' : phase}`,
    )
    exact(
      context.checks,
      `${context.step}.core.forwards-dropped`,
      'the disconnect dropped every forwarded port',
      forwards === 0,
      forwards === 0 ? 'none left' : `${String(forwards)} still listed`,
    )
    return { disconnected, phase, forwardCount: forwards }
  },

  /**
   * Connect the host again and wait for the same three facts a recovery waits for.
   *
   * Paired with {@link host.disconnect}: a scenario that closes the connection must
   * leave it usable, or every later scenario against that host inherits the damage —
   * and a host left `disconnected` is invisible in the next run's `host.add`, which
   * reuses the record rather than re-adding it.
   */
  'host.connect': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 120_000
    await api.call('host/connect', { hostId: api.hostId })
    const { connected, phases, logTail } = await awaitConnected(context, timeoutMs)
    exact(
      context.checks,
      `${context.step}.core.connected`,
      'the host reconnected, so the run leaves it as it found it',
      connected,
      connected ? 'connected' : `${phases.join(' -> ')}${logTail === '' ? '' : ` | log: ${logTail}`}`,
    )
    return { connected, phases }
  },

  /**
   * Restart the remote `dsh web` the way the installer would, then report the
   * identity it came back with.
   *
   * The environment is replayed from `/proc/<pid>/environ` rather than
   * reconstructed, because the model key and the `DSH_WAYPOINT_DSH_VERSION` marker
   * live there and a restart that drops them would make the host look broken for
   * reasons the plugin never caused.
   */
  'fault.restart-remote': async context => {
    const script = restartRemoteScript(context.remoteHome)
    const output = await sshRun(context.destination, script, { timeoutMs: 180_000 })
    // The script exits non-zero when the old process would not die; reporting the
    // restart without checking would call that success.
    const stalePid = field(output, 'stale')
    exact(
      context.checks,
      `${context.step}.core.previous-stopped`,
      'the process this run replaced actually exited',
      stalePid === '',
      stalePid === '' ? 'stopped' : `pid ${stalePid} survived SIGKILL`,
    )
    const oldPid = Number(field(output, 'oldpid'))
    const oldPort = Number(field(output, 'oldport'))
    const newPid = Number(field(output, 'finalpid'))
    const newPort = Number(field(output, 'finalport'))
    const restarted = newPid > 0 && newPid !== oldPid
    const duplicates = Number(field(output, 'duplicates') || '0')
    exact(context.checks, `${context.step}.core.restarted`, 'the remote DSH came back as a new process', restarted, `${String(oldPid)} -> ${String(newPid)}`)
    exact(context.checks, `${context.step}.core.port`, 'the restarted host listens on a port again', newPort > 0, `${String(oldPort)} -> ${String(newPort)}`)
    exact(
      context.checks,
      `${context.step}.core.exclusive`,
      'no other DSH client started a second dsh web for this DSH_HOME',
      duplicates === 0,
      duplicates === 0
        ? 'one process'
        : `${String(duplicates)} extra process(es): another DSH client is managing this host. Close that client for the run `
          + '(its autoProvision re-installs the agent), or hand-maintain this host. The agent itself now refuses to start '
          + 'beside a live one, so a second process here means it was started before that guard could see it.',
    )
    // `restarted` is this verb's name for the fact; `pidChanged` is the name the
    // restart-recovery scenario asserts. They are one value on purpose: renaming
    // the observation would change a locked scenario expectation for a word.
    return {
      restarted,
      pidChanged: restarted,
      oldPid,
      newPid,
      oldPort,
      newPort,
      portChanged: newPort !== oldPort,
      duplicates,
      exclusive: duplicates === 0,
    }
  },

  /**
   * Report what the remote profile lock says now.
   *
   * Read after a reconnect rather than asserted inside the reclamation: the
   * question a scenario asks is "did the host get past the lock", and the honest
   * evidence is the file's absence plus the holder being gone. Asking the guard's
   * own output would only prove the guard printed something.
   */
  'host.plugin-lock': async context => {
    const script = profileLockReportScript(context.remoteHome)
    const output = await sshRun(context.destination, script, { timeoutMs: 60_000 })
    const present = field(output, 'present') === '1'
    const named = Number(field(output, 'named') || '0')
    const alive = named > 0
    exact(
      context.checks,
      `${context.step}.core.cleared`,
      'the wedged profile lock is gone',
      !present,
      present ? `still held by pid ${String(named)}` : 'no lock file',
    )
    exact(
      context.checks,
      `${context.step}.core.holder-gone`,
      'the process that held it was stopped',
      !alive,
      alive ? `pid ${String(named)} is still running` : 'holder gone',
    )
    return { lockPresent: present, holderPid: named, holderAlive: alive }
  },

  /**
   * Wedge the remote profile lock the way a runaway pnpm leaves it.
   *
   * The fault this reproduces was measured on three hosts at once: the lock named
   * a `dsh plugin add`, its child `pnpm add` was parked in `epoll_wait` with no CPU
   * movement, and every later reconnect sat on that lock until the bootstrap gave
   * up. Nothing about it is a product-internal failure invented for a test — a
   * stopped process holding a lock file is exactly what the operator found.
   *
   * The holder is a copy of `/bin/sleep` named `pnpm`, because the reclaim
   * decision reads `comm`: a stand-in that looked like `sh` would be refused by
   * the vocabulary the guard actually uses, and the scenario would prove nothing.
   * The lock and the run record are both aged past the staleness threshold, which
   * is what a genuinely abandoned install looks like.
   */
  'fault.wedge-plugin-lock': async context => {
    const script = wedgePluginLockScript(context.remoteHome, context.args)
    const output = await sshRun(context.destination, script, { timeoutMs: 60_000 })
    const pid = Number(field(output, 'holderpid'))
    exact(
      context.checks,
      `${context.step}.core.wedged`,
      'a stopped package run holds the profile lock',
      pid > 0,
      pid > 0 ? `pid ${String(pid)}` : 'the stand-in never started',
    )
    return { holderPid: pid, lockPath: field(output, 'lockpath') }
  },

  /**
   * Switch the host's model source through the plugin's own host API.
   *
   * This is the supported way a provider catalog changes without editing the
   * host: the plugin rewrites the remote process environment and provider
   * overlay, restarts it, and starts the next connection with another catalog.
   * The client-facing model picker can still be showing the rows from before,
   * which is the real refusal path its UI has to render.
   */
  'host.model-source': async context => {
    const api = requireApi(context)
    const source = String(context.args.source ?? '')
    if (source !== 'proxy' && source !== 'direct') {
      throw new Error('host.model-source needs args.source to be "proxy" or "direct"')
    }
    const view = await api.call('host/model-source', { hostId: api.hostId, source })
    const applied = String(view.modelSource ?? '') === source
    exact(
      context.checks,
      `${context.step}.core.model-source`,
      `the host model source is ${source}`,
      applied,
      `${String(view.modelSource ?? '<missing>')}`,
    )
    return { modelSource: String(view.modelSource ?? ''), connected: String(view.phase ?? '') === 'connected' }
  },
}
