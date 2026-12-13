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
 * @module scripts/acceptance/fault-verbs
 */
import { readFileSync } from 'node:fs'
import { exact } from './checks.mjs'
import { remoteHomeExpression, sshRun } from './env.mjs'
import { field, requireApi } from './verb-context.mjs'
import { redact } from './redact.mjs'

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
    'tr "\\0" "\\n" < "/proc/$OLDPID/environ" 2>/dev/null | grep -E "^[A-Za-z_][A-Za-z0-9_]*=" > "$ENVF"',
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
    // Give another DSH client time to react. A desktop app with
    // `autoProvision: true` sees the host die and starts its own `dsh web`,
    // which is the two-processes-one-agent.json condition — observed for real
    // while this verb was being written. Reporting it is the whole point:
    // silently continuing would corrupt the state file the next read depends on.
    //
    // The comparison below is against `$WP_HOME`, which is what this script sets.
    // It used to read `$DSH_HOME` — the spelling the *plugin* uses for its own
    // variable, and one this `bash -s` never assigns — so every process was
    // compared against the empty string, a second `dsh web` counted as zero
    // duplicates, and `core.exclusive` passed on every host it ever ran on.
    'sleep 12',
    'DUP=0',
    'for q in $(pgrep -f "dsh web"); do',
    '  [ "$q" = "$NEWPID" ] && continue',
    '  QH=$(tr "\\0" "\\n" < "/proc/$q/environ" 2>/dev/null | grep "^DSH_HOME=" | head -1 | cut -d= -f2-)',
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
 * @returns {string} The shell body.
 */
function stopRemoteGracefullyScript(remoteHome) {
  const home = remoteHomeExpression(remoteHome)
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

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const FAULT_VERBS = {

  /**
   * Disconnect the one registered host, and prove it stayed off the connection.
   *
   * A real reachability path, not a fabricated fault: every forwarded operation checks
   * the connection first (`#requireClient` / `#requireConnectedHost`) and answers with
   * a `LocalError` carrying a `ui` key. So a scenario can drive the *refusal* a user
   * would see without pretending the host misbehaved — which is what "inject a failing
   * route" was asked for, and never needed.
   *
   * The wait is not decoration. Reconnects run on their own timer, so a step that
   * disconnects and returns immediately would race one and then assert against a live
   * host, reading as "the refusal never happened".
   */
  'host.disconnect': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    await api.call('host/disconnect', { hostId: api.hostId })
    const deadline = Date.now() + timeoutMs
    let phase = ''
    while (Date.now() < deadline) {
      const state = await api.state()
      const host = Array.isArray(state.hosts) ? state.hosts[0] : undefined
      phase = String(host?.phase ?? '')
      if (phase === 'disconnected') break
      await new Promise(done => setTimeout(done, 250))
    }
    // A host the plugin is reconnecting leaves `disconnected` for `error` while its
    // attempt fails — and both mean the same thing here: the next step acts on a closed
    // connection. Requiring the exact word would fail this step on the reconnect timer
    // rather than on what it asserts.
    const disconnected = phase !== '' && phase !== 'connected'
    exact(
      context.checks,
      `${context.step}.core.disconnected`,
      'the host is off the connection, so the next step acts on a closed one',
      disconnected,
      disconnected ? phase : `phase stayed ${phase === '' ? 'unknown' : phase}`,
    )
    return { disconnected, phase }
  },

  /**
   * Reconnect the host and wait for the plugin to say so.
   *
   * Paired with `host.disconnect`: a scenario that closes the connection must leave it
   * usable, or every later scenario against this host inherits the damage.
   */
  'host.connect': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 120_000
    await api.call('host/connect', { hostId: api.hostId })
    const deadline = Date.now() + timeoutMs
    let phase = ''
    while (Date.now() < deadline) {
      const state = await api.state()
      const host = Array.isArray(state.hosts) ? state.hosts[0] : undefined
      phase = String(host?.phase ?? '')
      if (phase === 'connected') break
      await new Promise(done => setTimeout(done, 250))
    }
    const connected = phase === 'connected'
    exact(
      context.checks,
      `${context.step}.core.connected`,
      'the host reconnected, so the run leaves it as it found it',
      connected,
      connected ? 'connected' : `phase stayed ${phase === '' ? 'unknown' : phase}`,
    )
    return { connected, phase }
  },

  /**
   * Read the notices the plugin queued for the page, without going through the page.
   *
   * `host/session/open/claim` is the channel the sidebar itself polls, so a notice read
   * here is one a user would see — and unlike a toast it survives long enough to assert
   * on. That matters for refusals DSH renders as nothing at all: an archive whose remote
   * half failed keeps its row and produces no visible error in the sidebar, which is
   * exactly why the mirror queues `remoteArchiveFailed` instead of relying on a banner.
   *
   * Kinds are reported sorted, so a scenario asserts membership rather than ordering —
   * the queue is drained by whoever polls first, and this verb is one more poller.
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
    const output = await sshRun(context.destination, stopRemoteGracefullyScript(context.remoteHome), { timeoutMs: 120_000 })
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
    // The two facts that make the note a note: the listener is disowned, and the
    // exit is dated. The plugin's discovery reads exactly these.
    exact(
      context.checks,
      `${context.step}.core.note`,
      'the exit note records stoppedAt and a null port',
      stopped !== '' && notePort === 'null',
      `port=${notePort} stoppedAt=${stopped === '' ? '<none>' : stopped}`,
    )
    return {
      stopped: true,
      stoppedAtWritten: stopped !== '',
      portCleared: notePort === 'null',
      previousPid: Number(field(output, 'oldpid')),
      previousVersion: field(output, 'noteVersion'),
    }
  },

  /**
   * Poll the plugin's own state until the host reports connected.
   *
   * Used before a fault (to prove the starting state) and after it (to prove the
   * recovery), so a scenario cannot pass by never having been connected at all.
   *
   * The phase alone is not enough, and believing it was a false pass this verb
   * produced on a real host: after `fault.stop-remote-gracefully` the card still
   * said `connected` for a moment — the plugin had not yet noticed the process
   * was gone — so the call returned in **8 ms** while `agent.json` recorded a
   * dead pid and no listener. A recovery test that reads only the cached phase
   * measures the cache, not the recovery.
   *
   * So a pass now needs all three:
   *
   * - the phase is `connected`;
   * - the plugin holds a local tunnel port, which it drops the moment a check
   *   fails (`#onTunnelExit`, `#healthCheck`);
   * - when the run has a remote home, the agent answers `/health` on the host
   *   itself. That last one is what makes the assertion about the remote rather
   *   than about this process's opinion of it.
   */
  'host.wait-connected': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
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
    exact(
      context.checks,
      `${context.step}.core.connected`,
      'the host reports connected',
      connected,
      connected ? 'connected' : `${phases.join(' -> ')}${logTail === '' ? '' : ` | log: ${logTail}`}`,
    )
    return { connected, phases, logTail, waitedMs: timeoutMs - Math.max(0, deadline - Date.now()) }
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
}
