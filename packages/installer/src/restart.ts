/**
 * Restarting an already-installed remote agent with a new model environment.
 *
 * A host's model source decides two things the remote process reads only at
 * startup: `DEEPSEEK_BASE_URL`/`DEEPSEEK_API_KEY` and the provider overlay
 * handed to `dsh web` as `--patch`. Changing either one therefore needs a
 * restart — and nothing else. The install path re-runs `npm install` and
 * `dsh plugin add` to get there, which is minutes of work, touches the profile
 * lock, and can wedge on it, all for a host whose runtime and agent package are
 * exactly the ones it already has.
 *
 * This module renders and runs the other half: rewrite the overlay, rewrite the
 * unit (or the nohup environment) with the new variables, restart, and wait for
 * the state file the new process writes. It never installs anything.
 *
 * @module @dsh-waypoint/installer/restart
 */

import {
  assertConfigSafe,
  globalPrefixPrelude,
  nodePathPrelude,
  renderModelRoutesBlock,
  renderProxyEnvBlock,
  renderStartBlock,
  shellLiteral,
  shellPath,
} from './bootstrap.ts'
import { EXIT } from './errors.ts'
import type { StartMode } from './options.ts'
import { createLineEmitter } from './progress.ts'
import { parseTarget, runRemoteScript } from './ssh.ts'

/** Inputs for rendering one restart script. */
export interface RestartScriptOptions {
  readonly profile: string
  readonly port: number
  readonly dshHome: string
  readonly dshVersion: string
  readonly globalPrefix?: string
  readonly start: StartMode
  /** Remote model endpoint; absent leaves the remote on its own credentials. */
  readonly modelBaseUrl?: string
  /** Placeholder key for the credential proxy, or the direct key. */
  readonly modelApiKey?: string
  /** Provider overlay to publish; absent removes the one already published. */
  readonly modelRoutes?: string
  readonly proxyUrl?: string
  readonly noProxy?: string
}

/**
 * Render the restart script.
 *
 * Deliberately small: everything that could install is absent, so the only
 * failure modes left are "the runtime is gone" and "the process did not come
 * back". The state file is removed first because it names the process that
 * wrote it — reading a stale one would report the agent just replaced as ready.
 *
 * @param options - host identity, start mode and the model environment to apply.
 * @returns one bash script for `bash -s`.
 */
export function renderRestartScript(options: RestartScriptOptions): string {
  // The same guard, with the same implementation, as the install path: this
  // script rewrites the very same systemd unit with an expanding heredoc, so a
  // newline in any of these values ends one `Environment=` line and starts a
  // directive the remote account then runs. `modelRoutes` is exempt for the same
  // reason it is there — it is base64-encoded and never reaches the script as
  // text.
  assertConfigSafe(options.dshHome, 'dshHome')
  assertConfigSafe(options.profile, 'profile')
  assertConfigSafe(options.dshVersion, 'dshVersion')
  if (options.globalPrefix !== undefined) assertConfigSafe(options.globalPrefix, 'globalPrefix')
  if (options.modelBaseUrl !== undefined) assertConfigSafe(options.modelBaseUrl, 'modelBaseUrl')
  if (options.modelApiKey !== undefined) assertConfigSafe(options.modelApiKey, 'modelApiKey')
  if (options.proxyUrl !== undefined) assertConfigSafe(options.proxyUrl, 'proxyUrl')
  if (options.noProxy !== undefined) assertConfigSafe(options.noProxy, 'noProxy')
  // `remoteStart: none` means nobody starts the DSH web, so waiting for a state
  // file would always sit out the full 60 seconds and then warn about a process
  // the operator chose not to start. The start block already says so in that
  // mode; the wait has nothing to wait for.
  const waitForAgent = options.start === 'none'
    ? ''
    : `echo "dsh-waypoint: waiting for agent state"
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
  echo "dsh-waypoint: agent ready"
  PORT_VALUE=$(sed -n 's/.*"port": *\\([0-9][0-9]*\\).*/\\1/p' "$STATE_FILE" | head -1)
  echo "dsh-waypoint: remote agent port \${PORT_VALUE:-unknown}"
else
  echo "dsh-waypoint: warning: the agent state file is not ready; inspect $DSH_HOME/waypoint-agent/web.log" >&2
fi`
  // `PROFILE` was assigned and never read: this script deliberately never runs
  // `dsh plugin --profile …`, so the name it rendered went nowhere. `PORT` and
  // the two model variables are emitted only where the start block reads them —
  // `remoteStart: none` starts nothing, so a port it never passes and a key it
  // never injects were the same kind of orphan.
  const portLine = options.start === 'none' ? '' : `PORT=${shellLiteral(String(options.port))}\n`
  const startReadsModel = options.start !== 'none'
  const modelLines = [
    options.modelBaseUrl === undefined || !startReadsModel ? '' : `MODEL_BASE_URL=${shellLiteral(options.modelBaseUrl)}\n`,
    options.modelApiKey === undefined || !startReadsModel ? '' : `MODEL_API_KEY=${shellLiteral(options.modelApiKey)}\n`,
  ].join('')
  return `#!/usr/bin/env bash
# dsh-waypoint restart — generated. Nothing here installs: the dsh runtime and
# the agent package are the ones already on this host, and only the environment
# they run with changed.
set -euo pipefail

DSH_HOME=${shellPath(options.dshHome)}
${portLine}DSH_VERSION=${shellLiteral(options.dshVersion)}
${modelLines}MODEL_ROUTES_FILE="$DSH_HOME/waypoint-agent/model-routes.json"
STATE_FILE="$DSH_HOME/waypoint-agent/agent.json"

export DSH_HOME
${nodePathPrelude()}
${globalPrefixPrelude(options.globalPrefix)}
${renderProxyEnvBlock(options, false)}

# Nothing here can install a runtime, so a missing one is not a slow start: the
# profile was removed or the prefix changed under us, and only a reinstall fixes
# that.
if [ ! -x "$DSH_BIN" ]; then
  echo "dsh-waypoint: $DSH_BIN is missing, so only a reinstall can start this host" >&2
  exit ${EXIT.runtimeMissing}
fi

mkdir -p "$DSH_HOME/waypoint-agent"
${renderModelRoutesBlock(options)}

# The state file names the process that wrote it. Dropping it first is what makes
# the wait below mean something.
rm -f "$STATE_FILE"
${renderStartBlock(options)}

${waitForAgent}
`
}

/** Inputs for one restart run. */
export interface RestartRemoteOptions extends RestartScriptOptions {
  /** SSH destination (`user@host[:port]` or an SSH config alias). */
  readonly target: string
  readonly sshBinary: string
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly timeoutMs?: number
  readonly verbose?: boolean
  /** Human-readable script lines, used by the Settings progress card. */
  readonly onProgress?: (line: string) => void
}

/** Result of a restart run. */
export interface RestartRemoteResult {
  readonly stdout: string
  readonly stderr: string
}

/**
 * Apply a model environment by restarting the remote agent in place.
 *
 * @param options - SSH settings, host identity, start mode and the environment.
 * @returns the script's own output, for diagnostics.
 */
export async function restartRemoteAgent(options: RestartRemoteOptions): Promise<RestartRemoteResult> {
  const target = parseTarget(options.target)
  const script = renderRestartScript(options)
  const result = await runRemoteScript(target, script, {
    binary: options.sshBinary,
    strictHostKeyChecking: options.strictHostKeyChecking,
    // A restart is a stop and a start: nothing here downloads or links, so the
    // install path's ten-minute ceiling would only delay a diagnosis.
    timeoutMs: options.timeoutMs ?? 180_000,
    verbose: options.verbose ?? false,
    // The card reads the same needles the install path prints.
    onOutput: createLineEmitter(options.onProgress),
  })
  return { stdout: result.stdout, stderr: result.stderr }
}
