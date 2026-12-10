/**
 * The three scripts the installer sends to a host, and the guard they share.
 *
 * `renderBootstrapScript` is the install itself; `renderStartBlock` is the piece of
 * it that starts `dsh web` and is spliced into the restart script too, so the
 * systemd and nohup launch paths exist once. Both read variables the preludes in
 * `prelude.ts` establish, which is why the templates still say `$DSH_PREFIX` and
 * `$DSH_PNPM`: the script is assembled from pieces that agree by shell variable,
 * not by function signature.
 *
 * @module @dsh-waypoint/installer/script
 */

import { EXIT } from './errors.ts'
import { minimumNodeCheckScript, minimumNodeFloor } from './node-runtime.ts'
import type { InstallerOptions } from './options.ts'
import {
  globalPrefixPrelude,
  nodePathPrelude,
  pnpmResolutionPrelude,
  renderModelRoutesBlock,
  renderProxyEnvBlock,
} from './prelude.ts'
import { shellLiteral, shellPath } from './shell.ts'
import { renderSystemdUnit, type StartBlockOptions } from './unit.ts'
import type { BootstrapOptions } from './bootstrap.ts'

/**
 * Refuse a configured value that could break out of the script that carries it.
 *
 * Every value below reaches the remote shell, and the systemd unit is written
 * with an unquoted heredoc that *expands* those variables: a newline inside
 * `remoteDshHome` ends the `Environment=` line and starts a new unit directive,
 * so `remoteDshHome: "/srv/dsh\nExecStartPre=curl … | sh"` runs that command as
 * the account. Quoting protects the shell assignment; it does not protect the
 * heredoc expansion. Rejecting the characters up front is the narrow fix —
 * a remote injection check would need a new exit code and its own message for a
 * value the operator typed into their own config.
 *
 * @param value the configured value.
 * @param field the option name, for the error message.
 * @throws when the value contains a control character.
 */
export function assertConfigSafe(value: string, field: string): void {
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(
      `${field} must not contain control characters (a newline there would inject a line into the remote service definition)`,
    )
  }
}

/** Render the complete bootstrap script. */
export function renderBootstrapScript(options: BootstrapOptions): string {
  assertConfigSafe(options.dshHome, 'dshHome')
  assertConfigSafe(options.profile, 'profile')
  assertConfigSafe(options.dshVersion, 'dshVersion')
  assertConfigSafe(options.pnpmVersion, 'pnpmVersion')
  assertConfigSafe(options.agentTarball, 'agentTarball')
  if (options.globalPrefix !== undefined) assertConfigSafe(options.globalPrefix, 'globalPrefix')
  if (options.modelBaseUrl !== undefined) assertConfigSafe(options.modelBaseUrl, 'modelBaseUrl')
  if (options.modelApiKey !== undefined) assertConfigSafe(options.modelApiKey, 'modelApiKey')
  // `modelRoutes` is deliberately not passed through assertConfigSafe: it is
  // arbitrary operator-authored YAML/JSON that may legitimately contain
  // newlines and punctuation, and it never reaches the script as text — it is
  // base64-encoded into the MODEL_ROUTES_B64 assignment below.
  if (options.proxyUrl !== undefined) assertConfigSafe(options.proxyUrl, 'proxyUrl')
  if (options.noProxy !== undefined) assertConfigSafe(options.noProxy, 'noProxy')
  const startBlock = renderStartBlock(options)
  const minimumNodeVersion = `${minimumNodeFloor().major}.${minimumNodeFloor().minor}.0`
  // Emitted only where something reads them. shellcheck found all four of these
  // assigned and unused in some configuration — `PROFILE` and `PORT` in
  // `remoteStart: none`, the two model variables when the remote runs on its own
  // credentials, `GLOBAL_PREFIX` always. An assignment left in place because
  // "another mode reads it" is exactly the shape that hides a real orphan, so
  // each one is conditional and `GLOBAL_PREFIX` is gone.
  const profileLine = options.start === 'none'
    ? ''
    : `PROFILE=${shellLiteral(options.profile)}\n`
  // `none` starts nothing, so no port is passed to anything. The state-file
  // readout still prints a port, but it parses it out of `agent.json`.
  const portLine = options.start === 'none' ? '' : `PORT=${shellLiteral(String(options.port))}\n`
  const startReadsModel = options.start !== 'none'
  const modelLines = [
    options.modelBaseUrl === undefined || !startReadsModel ? '' : `MODEL_BASE_URL=${shellLiteral(options.modelBaseUrl)}\n`,
    options.modelApiKey === undefined || !startReadsModel ? '' : `MODEL_API_KEY=${shellLiteral(options.modelApiKey)}\n`,
  ].join('')
  return `#!/usr/bin/env bash
# dsh-waypoint installer bootstrap — generated. It carries the model API key in
# direct-key mode (MODEL_API_KEY below); it never carries the agent's bearer
# credential, which the local plugin reads from the state file instead.
set -euo pipefail

DSH_HOME=${shellPath(options.dshHome)}
${profileLine}${portLine}DSH_VERSION=${shellLiteral(options.dshVersion)}
DSH_UPGRADE=${options.upgrade === true ? '1' : '0'}
AGENT_TARBALL=${shellLiteral(options.agentTarball)}
${modelLines}MODEL_ROUTES_FILE="$DSH_HOME/waypoint-agent/model-routes.json"
STATE_FILE="$DSH_HOME/waypoint-agent/agent.json"
WAIT_FOR_STATE=${options.start === 'none' ? 0 : 1}

export DSH_HOME
${nodePathPrelude()}
${renderProxyEnvBlock(options)}

mkdir -p "$DSH_HOME/waypoint-agent"
echo "dsh-waypoint: preparing remote install"
${renderModelRoutesBlock(options)}

# Node.js is a prerequisite, never something this script installs. Downloading
# and unpacking a runtime is the kind of change an operator should make
# deliberately, and a silently chosen version is exactly what leaves two
# runtimes fighting over one command. Settings offers the deliberate version:
# an explicit "install the remote Node.js" action backed by nvm.
#
# The messages carry the evidence, not just the conclusion: which shell
# answered and what it resolved is what makes the failure actionable, and the
# last line is the only one an operator reliably sees in a truncated log.
if ! command -v node >/dev/null 2>&1; then
  echo "dsh-waypoint: Node.js was not found through this account's shell (shell: \${LOGIN_SHELL:-unknown})." >&2
  echo "dsh-waypoint: an nvm Node.js would have been found; use the host's menu > install remote Node.js, or install Node.js ${minimumNodeVersion}+ yourself." >&2
  exit ${EXIT.nodeMissing}
fi
if ! ${minimumNodeCheckScript()}; then
  echo "dsh-waypoint: Node.js ${minimumNodeVersion}+ is required (found $(node --version) at $(command -v node))" >&2
  echo "dsh-waypoint: use the host's menu > install remote Node.js, or upgrade it yourself." >&2
  exit ${EXIT.nodeOutdated}
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "dsh-waypoint: npm is required; install a Node.js distribution that includes npm" >&2
  exit ${EXIT.npmMissing}
fi
echo "dsh-waypoint: node ready ($(node --version))"

# Everything below installs exactly once, globally. There is no per-case
# branch: an unwritable prefix must fail here instead of quietly landing the
# command somewhere the operator will not find it later.
${globalPrefixPrelude(options.globalPrefix?.trim())}
export PATH="$DSH_PREFIX/bin:$PATH"

if [ "$DSH_UPGRADE" -eq 1 ]; then
  echo "dsh-waypoint: stopping the remote DSH service before upgrading"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet dsh-waypoint-agent.service 2>/dev/null; then
    systemctl --user stop dsh-waypoint-agent.service || true
  fi
  if [ -f "$DSH_HOME/waypoint-agent/web.pid" ]; then
    kill "$(cat "$DSH_HOME/waypoint-agent/web.pid")" 2>/dev/null || true
    rm -f "$DSH_HOME/waypoint-agent/web.pid"
  fi
  # A stale state file would let the local plugin connect to the old listener
  # before the upgraded service publishes its new port and credentials.
  rm -f "$STATE_FILE"
fi

${pnpmResolutionPrelude(options.pnpmVersion)}

echo "dsh-waypoint: installing @deepseek-ai/dsh@$DSH_VERSION globally into $DSH_PREFIX"
if ! npm install --global --prefix "$DSH_PREFIX" --no-audit --no-fund "@deepseek-ai/dsh@$DSH_VERSION"; then
  echo "dsh-waypoint: npm could not install @deepseek-ai/dsh into $DSH_PREFIX" >&2
  # A writable prefix can still fail here, and the usual reason is not permissions:
  # npm removes the previous install before writing the new one, and stops with
  # ENOTEMPTY when a directory it is removing still has contents (observed on a
  # real host, where the prefix belonged to the account and was fully writable).
  # Naming the path lets the reader tell that apart from a genuine denial.
  echo "dsh-waypoint: npm names the cause in the error above; the two that are not permissions:" >&2
  echo "dsh-waypoint:   ENOTEMPTY  a previous @deepseek-ai/dsh under $DSH_PREFIX/lib/node_modules could not be cleared - remove that directory and retry" >&2
  echo "dsh-waypoint:   anything else  set remoteGlobalPrefix to an empty directory this account owns (npm writes <prefix>/lib/node_modules and <prefix>/bin)" >&2
  # Installer code install/dsh-missing, shared with the version check below:
  # both mean "the install did not produce a usable dsh", and the distinction
  # belongs in the operator-facing stderr rather than in a second code.
  exit ${EXIT.dshMissing}
fi

# The only sound proof of a usable install is the command answering with the
# version that was just requested. Two real causes are worth naming: dsh runs
# under a "#!/usr/bin/env node" shebang, and its manifest requires a newer
# Node.js than the shell prelude's minimum.
# Only stdout is compared: a Node.js deprecation warning on stderr would
# otherwise become the "last line" and be reported as a version mismatch.
DSH_ACTUAL="$(PATH="$DSH_NODE_BIN_DIR:$PATH" "$DSH_BIN" -V 2>/dev/null | tail -n 1 || true)"
if [ "$DSH_ACTUAL" != "$DSH_VERSION" ]; then
  echo "dsh-waypoint: $DSH_BIN did not report $DSH_VERSION (got: \${DSH_ACTUAL:-no output})" >&2
  echo "dsh-waypoint: check that node is on PATH for this account and that it satisfies the @deepseek-ai/dsh engines range (found $(node --version 2>/dev/null || echo none))" >&2
  # Echo whatever the command actually printed, so the cause is visible once.
  PATH="$DSH_NODE_BIN_DIR:$PATH" "$DSH_BIN" -V || true
  # The same install/dsh-missing code as the npm failure above: the install
  # step ran but did not yield a command that reports the requested version.
  exit ${EXIT.dshMissing}
fi
echo "dsh-waypoint: dsh command is $DSH_BIN"
echo "dsh-waypoint: to run dsh in your own shell: export PATH=\\"$DSH_PREFIX/bin:\\$PATH\\""

PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
# Remove a profile entry an earlier remote agent left behind. The backup and the
# lockfile rename are part of it: pnpm re-resolves from a state that no longer
# names a package that is not installed. Any failure other than "nothing to
# migrate" is fatal, because installing beside a stale entry is how two agents
# end up registered.
migrate_legacy_profile() {
LEGACY_CHANGED=0
if [ -f "$PROFILE_DIR/package.json" ]; then
  if node - "$PROFILE_DIR/package.json" <<'DSH_WAYPOINT_MIGRATE'
const fs = require('node:fs')
const file = process.argv[2]
const raw = fs.readFileSync(file, 'utf8')
const data = JSON.parse(raw)
// Older remote agents were published under the unscoped name and, after that,
// under a scope belonging to this project's upstream. Both are stale entries
// this run replaces; the name this installer is about to add is deliberately
// not in this list, or the cleanup would delete the install it precedes.
const LEGACY_AGENTS = ['dsh-remote-agent', '@goldenpigeon/dsh-remote-agent', '@dsh-waypoint/dsh-remote-agent']
let changed = false
for (const name of LEGACY_AGENTS) {
  if (data.dependencies !== undefined && Object.hasOwn(data.dependencies, name)) {
    delete data.dependencies[name]
    changed = true
  }
}
const bundles = data.dsh?.profile?.bundles
if (Array.isArray(bundles)) {
  const next = bundles.filter(name => !LEGACY_AGENTS.includes(name))
  if (next.length !== bundles.length) {
    data.dsh.profile.bundles = next
    changed = true
  }
}
// A sentinel, not 1. Node exits 1 for every uncaught error as well — a malformed
// manifest, an unreadable file, a failed write — so "nothing to migrate" and
// "the migration crashed" used to be the same number, and the shell read a
// corrupt profile as "no legacy entry" and installed beside it.
if (!changed) process.exit(3)
fs.writeFileSync(file + '.legacy-backup', raw)
fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\\n')
DSH_WAYPOINT_MIGRATE
  then
    LEGACY_CHANGED=1
  else
    MIGRATE_STATUS=$?
    if [ "$MIGRATE_STATUS" -ne 3 ]; then
      echo "dsh-waypoint: could not migrate the legacy remote-agent profile entry" >&2
      exit ${EXIT.profileMigrateFailed}
    fi
  fi
fi
if [ "$LEGACY_CHANGED" -eq 1 ]; then
  if [ -f "$PROFILE_DIR/pnpm-lock.yaml" ]; then
    mv "$PROFILE_DIR/pnpm-lock.yaml" "$PROFILE_DIR/pnpm-lock.yaml.legacy-backup"
  fi
  echo "dsh-waypoint: removed the legacy remote-agent profile entry"
fi
}

migrate_legacy_profile

# \`dsh plugin add\` takes a lock beside the profile manifest and waits on it
# without a bound. A previous run whose pnpm finished but never exited keeps
# that lock for as long as its process lives, so the add would sit here until
# this script's own ten-minute timeout — the card showing "installing" and
# saying nothing else. Ask the lock first and answer in about a minute, naming
# the pid that holds it: no retry can clear a lock, only a person can.
PROFILE_LOCK="$PROFILE_DIR/package.json.lock"
if [ -f "$PROFILE_LOCK" ]; then
  LOCK_PID="$(tr -cd '0-9' < "$PROFILE_LOCK" 2>/dev/null | cut -c1-16 || true)"
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    # A lock whose owner is not running protects nothing. A SIGKILL leaves one
    # behind, and the next add would otherwise wait on it forever.
    echo "dsh-waypoint: removing $PROFILE_LOCK, left behind by pid $LOCK_PID which is not running"
    rm -f "$PROFILE_LOCK"
  fi
fi
if [ -f "$PROFILE_LOCK" ]; then
  LOCK_PID="$(tr -cd '0-9' < "$PROFILE_LOCK" 2>/dev/null | cut -c1-16 || true)"
  echo "dsh-waypoint: the profile is locked by pid \${LOCK_PID:-unknown}; waiting up to 60s"
  LOCK_WAIT=0
  while [ -f "$PROFILE_LOCK" ] && [ "$LOCK_WAIT" -lt 60 ]; do
    sleep 1
    LOCK_WAIT=$((LOCK_WAIT + 1))
  done
  if [ -f "$PROFILE_LOCK" ]; then
    echo "dsh-waypoint: pid \${LOCK_PID:-unknown} has held $PROFILE_LOCK for 60s without progressing" >&2
    echo "dsh-waypoint: dsh plugin add waits on that file forever; end that process, or delete the file once it is gone, then retry" >&2
    exit ${EXIT.profileLocked}
  fi
fi

# \`dsh plugin add\` refuses to start while \`.plugin-manager/run.json\` names a
# package run it believes is alive, and it decides that with \`kill -0 <pid>\`.
# That cannot tell a live pnpm from an unrelated process the kernel has since
# given the same pid, so one killed pnpm poisons every later install for as long
# as something else happens to hold that number: reproduced on a real host,
# where the add answered "process 1528515 ... is still running" and never
# spawned pnpm at all. Judge the record the way this script already judges
# \`web.pid\` — a pid that is gone, or whose command is no longer node/pnpm,
# protects nothing.
RUN_RECORD="$PROFILE_DIR/.plugin-manager/run.json"
if [ -f "$RUN_RECORD" ]; then
  RUN_PID="$(tr -cd '0-9' < "$RUN_RECORD" 2>/dev/null | cut -c1-16 || true)"
  RUN_STALE=0
  if [ -z "$RUN_PID" ] || ! kill -0 "$RUN_PID" 2>/dev/null; then
    RUN_STALE=1
  elif command -v ps >/dev/null 2>&1; then
    RUN_CMD="$(ps -p "$RUN_PID" -o comm= 2>/dev/null || true)"
    case "$RUN_CMD" in
      # An empty answer means \`ps\` could not name it; keep the record rather
      # than delete the guard of a run that might still be writing.
      '') RUN_STALE=0 ;;
      *node*|*pnpm*) RUN_STALE=0 ;;
      *) RUN_STALE=1 ;;
    esac
  fi
  if [ "$RUN_STALE" -eq 1 ]; then
    echo "dsh-waypoint: removing $RUN_RECORD, left behind by pid \${RUN_PID:-unknown} which is not a package run"
    rm -f "$RUN_RECORD"
  fi
fi

echo "dsh-waypoint: adding plugin to profile $PROFILE"
# A pnpm that answered during resolution must still answer here, because the
# plugin add drives it through PATH. Checking once turns "the install hangs or
# fails later" into a named cause with a named version.
if ! $DSH_PNPM --version >/dev/null 2>&1; then
  echo "dsh-waypoint: pnpm ($DSH_PNPM) is not usable; refusing to run dsh plugin add" >&2
  echo "dsh-waypoint: install pnpm@$DSH_PNPM_VERSION into $DSH_PREFIX, or make $DSH_PNPM runnable (it resolved earlier in this run)" >&2
  exit ${EXIT.pnpmMissing}
fi
# The upload path carries this run's timestamp, so the dependency spec differs
# on every provisioning and "dsh plugin add" cannot treat it as already met.
#
# Deliberately no "dsh plugin remove": on this profile it edits the manifest and
# then hangs inside pnpm (observed 9+ minutes, no output, killed by timeout),
# leaving a half-written manifest. Re-adding a different spec replaces the
# dependency without ever needing the removal step.
"$DSH_BIN" plugin --profile "$PROFILE" add "$AGENT_TARBALL"

echo "dsh-waypoint: starting dsh web"
${startBlock}

if [ "$WAIT_FOR_STATE" -eq 1 ]; then
  echo "dsh-waypoint: waiting for agent state"
  i=0
  while [ "$i" -lt 60 ]; do
    if [ -s "$STATE_FILE" ]; then break; fi
    sleep 1
    i=$((i + 1))
  done
fi

echo "dsh-waypoint: installed"
echo "dsh-waypoint: state file $STATE_FILE"
if [ "$WAIT_FOR_STATE" -eq 1 ] && [ -s "$STATE_FILE" ]; then
  echo "dsh-waypoint: agent ready"
  PORT_VALUE=$(sed -n 's/.*"port": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
  echo "dsh-waypoint: remote agent port \${PORT_VALUE:-unknown}"
elif [ "$WAIT_FOR_STATE" -eq 1 ]; then
  echo "dsh-waypoint: warning: the agent state file is not ready yet; inspect the remote DSH log" >&2
else
  # remoteStart: none asked for exactly this — nothing was started, so there is
  # no state file to wait for. Calling it a warning would blame the operator for
  # the setting they chose.
  echo "dsh-waypoint: start mode none; the remote DSH was not started" >&2
fi
`
}

export function renderStartBlock(options: StartBlockOptions): string {
  if (options.start === 'none') {
    return 'echo "dsh-waypoint: start mode none; start dsh web yourself"'
  }
  if (options.start === 'nohup') {
    return renderNohup(options)
  }
  const unit = renderSystemdUnit(options)
  return `UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
umask 077
cat > "$UNIT_DIR/dsh-waypoint-agent.service" <<DSH_WAYPOINT_UNIT
${unit}DSH_WAYPOINT_UNIT
chmod 600 "$UNIT_DIR/dsh-waypoint-agent.service"

echo "dsh-waypoint: restarting systemd user unit"
if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1; then
  if systemctl --user enable dsh-waypoint-agent.service >/dev/null 2>&1 \
    && systemctl --user restart dsh-waypoint-agent.service; then
    echo "dsh-waypoint: restarted systemd user unit dsh-waypoint-agent.service"
  else
    # The unit was enabled before the restart failed, so it can still be
    # enabled now. Starting nohup on top of it would leave two dsh web processes
    # writing one agent.json — the state doctor reports as dsh_web_processes.
    # Withdraw the unit first, and refuse the fallback if it will not stop:
    # failing this install is better than creating that state.
    echo "dsh-waypoint: systemd user unit failed; withdrawing it before the nohup fallback" >&2
    systemctl --user disable --now dsh-waypoint-agent.service >/dev/null 2>&1 || true
    STOPPED=0
    for _ in 1 2 3 4 5 6; do
      if ! systemctl --user is-active dsh-waypoint-agent.service >/dev/null 2>&1; then STOPPED=1; break; fi
      sleep 1
    done
    if [ "$STOPPED" -ne 1 ]; then
      echo "dsh-waypoint: dsh-waypoint-agent.service is still running; refusing to start a second dsh web" >&2
      exit ${EXIT.serviceStillRunning}
    fi
    ${renderNohup(options)}
  fi
else
  echo "dsh-waypoint: systemd user manager unavailable; falling back to nohup" >&2
  ${renderNohup(options)}
fi`
}

function renderNohup(options: StartBlockOptions): string {
  const modelEnv = options.modelBaseUrl === undefined
    ? ''
    : `DEEPSEEK_BASE_URL="$MODEL_BASE_URL" DEEPSEEK_API_KEY="$MODEL_API_KEY" `
  const patchArgs = options.modelRoutes === undefined
    ? ''
    : ' --patch "$DSH_HOME/waypoint-agent/model-routes.json"'
  // The pid file survives a reboot, and pids are recycled: the number it holds
  // may belong to something else entirely by the time the next install reads it.
  // Killing that would take out an unrelated process on a shared host, which is
  // why the command line is checked before the signal. `ps` is not guaranteed
  // (minimal containers), so a host without it keeps the old behaviour rather
  // than skipping the stop — a stale agent that keeps running is worse.
  return `if [ -f "$DSH_HOME/waypoint-agent/web.pid" ]; then
  OLD_PID="$(cat "$DSH_HOME/waypoint-agent/web.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    if command -v ps >/dev/null 2>&1; then
      OLD_CMD="$(ps -p "$OLD_PID" -o comm= 2>/dev/null || true)"
      case "$OLD_CMD" in
        *node*|*dsh*)
          echo "dsh-waypoint: stopping the previous dsh web (pid $OLD_PID)"
          kill "$OLD_PID" 2>/dev/null || true
          ;;
        '')
          # \`ps\` answered nothing; the pid is alive but unnamed. Stop it: this is
          # the shape a container without a readable /proc gives, and a running
          # second agent is the failure this whole block exists to prevent.
          kill "$OLD_PID" 2>/dev/null || true
          ;;
        *)
          echo "dsh-waypoint: pid $OLD_PID in web.pid is now $OLD_CMD, not dsh; leaving it alone" >&2
          ;;
      esac
    else
      kill "$OLD_PID" 2>/dev/null || true
    fi
  fi
fi
echo "dsh-waypoint: starting dsh web under nohup"
# $DSH_NODE_BIN_DIR is explicit because dsh runs under a "#!/usr/bin/env node"
# shebang, and a non-login SSH session need not have that directory on PATH.
${modelEnv}DSH_WAYPOINT_DSH_VERSION="$DSH_VERSION" PATH="$DSH_PREFIX/bin:$DSH_NODE_BIN_DIR:$PATH" \\
  nohup "$DSH_BIN" web${patchArgs} --host 127.0.0.1 --port "$PORT" --no-open > "$DSH_HOME/waypoint-agent/web.log" 2>&1 &
echo $! > "$DSH_HOME/waypoint-agent/web.pid"
echo "dsh-waypoint: started dsh web under nohup (pid $(cat "$DSH_HOME/waypoint-agent/web.pid"))"`
}

/** Render from parsed CLI options; `agentTarball` must be the remote path. */
export function fromOptions(options: InstallerOptions, agentTarball: string): string {
  return renderBootstrapScript({
    profile: options.profile,
    port: options.port,
    dshHome: options.dshHome,
    dshVersion: options.dshVersion,
    pnpmVersion: options.pnpmVersion,
    start: options.start,
    ...options.globalPrefix === undefined ? {} : { globalPrefix: options.globalPrefix },
    agentTarball,
  })
}