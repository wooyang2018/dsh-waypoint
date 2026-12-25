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
import { PLUGIN_ADD_TIMEOUT_SECONDS, renderProfileLockGuard } from './profile-lock.ts'
import { shellLiteral, shellPath } from './shell.ts'
import { renderSystemdUnit, type StartBlockOptions } from './unit.ts'
import type { BootstrapOptions } from './bootstrap.ts'
import { remoteEnvironmentOf, type RemoteEnvironment } from './environment.ts'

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

/**
 * Refuse control characters in every value the remote scripts carry.
 *
 * `modelRoutes` is deliberately exempt: it is base64-encoded so operator-authored
 * JSON may contain newlines without reaching the shell as syntax.
 */
export function assertRemoteEnvironmentSafe(options: RemoteEnvironment): void {
  assertConfigSafe(options.dshHome, 'dshHome')
  assertConfigSafe(options.profile, 'profile')
  assertConfigSafe(options.dshVersion, 'dshVersion')
  if (options.globalPrefix !== undefined) assertConfigSafe(options.globalPrefix, 'globalPrefix')
  if (options.modelBaseUrl !== undefined) assertConfigSafe(options.modelBaseUrl, 'modelBaseUrl')
  if (options.modelApiKey !== undefined) assertConfigSafe(options.modelApiKey, 'modelApiKey')
  if (options.proxyUrl !== undefined) assertConfigSafe(options.proxyUrl, 'proxyUrl')
  if (options.noProxy !== undefined) assertConfigSafe(options.noProxy, 'noProxy')
}

/** Assignments every rendered script shares: paths, version, port and model environment. */
export function renderScriptEnvironment(options: RemoteEnvironment): string {
  // Emit an assignment only where this mode reads it; shellcheck reports an
  // assignment that no code path consumes, and `none` starts nothing that would
  // read PORT or the model variables.
  const starts = options.start !== 'none'
  const lines = [
    `DSH_HOME=${shellPath(options.dshHome)}`,
    ...options.profile === '' ? [] : [`PROFILE=${shellLiteral(options.profile)}`],
    ...starts ? [`PORT=${shellLiteral(String(options.port))}`] : [],
    `DSH_VERSION=${shellLiteral(options.dshVersion)}`,
    ...starts && options.modelBaseUrl !== undefined ? [`MODEL_BASE_URL=${shellLiteral(options.modelBaseUrl)}`] : [],
    ...starts && options.modelApiKey !== undefined ? [`MODEL_API_KEY=${shellLiteral(options.modelApiKey)}`] : [],
    'MODEL_ROUTES_FILE="$DSH_HOME/waypoint-agent/model-routes.json"',
    'STATE_FILE="$DSH_HOME/waypoint-agent/agent.json"',
  ]
  return lines.join('\n') + '\n'
}

/** One readiness wait for both scripts: a non-empty state file naming a live pid. */
export function renderAgentWait(): string {
  return `echo "dsh-waypoint: waiting for agent state"
i=0
while [ "$i" -lt 60 ]; do
  if [ -s "$STATE_FILE" ]; then
    STATE_PID=$(sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
    if [ -n "$STATE_PID" ] && kill -0 "$STATE_PID" 2>/dev/null; then break; fi
  fi
  sleep 1
  i=$((i + 1))
done
if [ -s "$STATE_FILE" ]; then
  STATE_PID=$(sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
  if [ -n "$STATE_PID" ] && kill -0 "$STATE_PID" 2>/dev/null; then
    echo "dsh-waypoint: agent ready"
    PORT_VALUE=$(sed -n 's/.*"port": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
    echo "dsh-waypoint: remote agent port \${PORT_VALUE:-unknown}"
  else
    echo "dsh-waypoint: warning: the agent state file is not ready; inspect $DSH_HOME/waypoint-agent/web.log" >&2
  fi
else
  echo "dsh-waypoint: warning: the agent state file is not ready; inspect $DSH_HOME/waypoint-agent/web.log" >&2
fi`
}

/** Indent every non-empty line of a fragment so it can sit inside a shell block. */
function indent(fragment: string, spaces = '  '): string {
  return fragment.split('\n').map(line => line === '' ? '' : `${spaces}${line}`).join('\n')
}

/** Render the complete bootstrap script. */
export function renderBootstrapScript(options: BootstrapOptions): string {
  assertRemoteEnvironmentSafe(options)
  assertConfigSafe(options.pnpmVersion, 'pnpmVersion')
  assertConfigSafe(options.agentTarball, 'agentTarball')
  const startBlock = renderStartBlock(options)
  const minimumNodeVersion = `${minimumNodeFloor().major}.${minimumNodeFloor().minor}.0`
  return `#!/usr/bin/env bash
# dsh-waypoint installer bootstrap — generated. It carries the model API key in
# direct-key mode (MODEL_API_KEY below); it never carries the agent's bearer
# credential, which the local plugin reads from the state file instead.
set -euo pipefail
${renderScriptEnvironment(options)}
DSH_UPGRADE=${options.upgrade === true ? '1' : '0'}
AGENT_TARBALL=${shellLiteral(options.agentTarball)}
WAIT_FOR_STATE=${options.start === 'none' ? 0 : 1}

export DSH_HOME
${nodePathPrelude({ timeoutShim: true })}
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

${renderProfileLockGuard()}

echo "dsh-waypoint: adding plugin to profile $PROFILE"
# A pnpm that answered during resolution must still answer here, because the
# plugin add drives it through PATH. Checking once turns "the install hangs or
# fails later" into a named cause with a named version.
if ! $DSH_PNPM --version >/dev/null 2>&1; then
  echo "dsh-waypoint: pnpm ($DSH_PNPM) is not usable; refusing to run dsh plugin add" >&2
  echo "dsh-waypoint: install pnpm@$DSH_PNPM_VERSION into $DSH_PREFIX, or make $DSH_PNPM runnable (it resolved earlier in this run)" >&2
  exit ${EXIT.pnpmMissing}
fi
# \`dsh plugin add\` has no ceiling of its own, and a pnpm that outlives its parent
# keeps the profile lock for as long as it lingers — which is how three hosts
# ended up unable to reconnect for hours. \`timeout\` puts the add in its own
# process group and signals the group, so the pnpm goes with it. The bound is
# below this script's own ceiling on purpose: the add must give up first and say
# why, rather than let the SSH session time out with the pnpm still running.
PLUGIN_ADD_TIMEOUT=${PLUGIN_ADD_TIMEOUT_SECONDS}
if [ "$DSH_TIMEOUT_SHIM" = "1" ]; then
  echo "dsh-waypoint: no \\\`timeout\\\` on this host; the plugin add is unbounded" >&2
fi
# The upload path carries this run's timestamp, so the dependency spec differs
# on every provisioning and "dsh plugin add" cannot treat it as already met.
#
# Deliberately no "dsh plugin remove": on this profile it edits the manifest and
# then hangs inside pnpm (observed 9+ minutes, no output, killed by timeout),
# leaving a half-written manifest. Re-adding a different spec replaces the
# dependency without ever needing the removal step.
ADD_STATUS=0
timeout "$PLUGIN_ADD_TIMEOUT" "$DSH_BIN" plugin --profile "$PROFILE" add "$AGENT_TARBALL" || ADD_STATUS=$?
if [ "$ADD_STATUS" -eq 124 ]; then
  echo "dsh-waypoint: dsh plugin add did not finish within $PLUGIN_ADD_TIMEOUT seconds" >&2
  echo "dsh-waypoint: the add and everything it started were stopped; the profile lock it held is gone with them" >&2
  echo "dsh-waypoint: retrying is safe. If this repeats, the host is reaching the npm registry slowly" >&2
  exit ${EXIT.pluginAddTimeout}
fi
if [ "$ADD_STATUS" -ne 0 ]; then
  exit "$ADD_STATUS"
fi

echo "dsh-waypoint: starting dsh web"
${startBlock}

if [ "$WAIT_FOR_STATE" -eq 1 ]; then
${indent(renderAgentWait())}
fi

echo "dsh-waypoint: installed"
echo "dsh-waypoint: state file $STATE_FILE"
if [ "$WAIT_FOR_STATE" -ne 1 ]; then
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
    ...remoteEnvironmentOf(options),
    pnpmVersion: options.pnpmVersion,
    agentTarball,
  })
}
