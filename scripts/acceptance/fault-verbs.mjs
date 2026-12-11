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
 * @param {string} [remoteHome] The home the run declared; the state file it reads
 *   and the log it appends to both live under it.
 * @returns {string} The shell body.
 */
function restartRemoteScript(remoteHome) {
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
    // SIGKILL, deliberately. A graceful stop lets the dying process rewrite
    // `agent.json` on its way out — with `port: null`, because it no longer
    // holds a listener — and the plugin then spends every reconnect attempt
    // discovering a state file that describes nothing. That race is real and is
    // recorded in docs/contributing/acceptance.md, but baking it into this scenario would
    // make a recovery test that fails one run in three for an unrelated reason.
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
    'sleep 12',
    'DUP=0',
    'for q in $(pgrep -f "dsh web"); do',
    '  [ "$q" = "$NEWPID" ] && continue',
    '  QH=$(tr "\\0" "\\n" < "/proc/$q/environ" 2>/dev/null | grep "^DSH_HOME=" | head -1 | cut -d= -f2-)',
    '  [ "$QH" = "$DSH_HOME" ] && DUP=$((DUP+1))',
    'done',
    'echo "duplicates=$DUP"',
  ].join('\n')
}

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const FAULT_VERBS = {
  /**
   * Poll the plugin's own state until the host reports connected.
   *
   * Used before a fault (to prove the starting state) and after it (to prove the
   * recovery), so a scenario cannot pass by never having been connected at all.
   */
  'host.wait-connected': async context => {
    const api = requireApi(context)
    const timeoutMs = typeof context.args.timeoutMs === 'number' ? context.args.timeoutMs : 60_000
    const deadline = Date.now() + timeoutMs
    /** @type {string[]} */
    const phases = []
    let connected = false
    /** @type {string} */
    let lastDetail = ''
    while (Date.now() < deadline) {
      const state = await api.state()
      const host = state.hosts[0]
      const phase = host?.phase ?? 'absent'
      const detail = host?.detail === undefined ? '' : JSON.stringify(host.detail).slice(0, 120)
      if (phases.at(-1) !== phase || (detail !== '' && detail !== lastDetail)) phases.push(detail === '' ? phase : `${phase}:${detail}`)
      lastDetail = detail
      if (phase === 'connected') {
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
        : `${String(duplicates)} extra process(es): another client is managing this host (close it, or set autoConnect:false for this host, before a fault scenario)`,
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
